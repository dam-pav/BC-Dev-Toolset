[CmdletBinding()]
param(
    [Parameter(Mandatory=$false)]
    [string] $Operation,

    [Parameter(Mandatory=$false)]
    [string] $WorkspacePath = (Get-Location).Path,

    [Parameter(Mandatory=$false)]
    [string] $WorkspaceFile = '',

    [Parameter(Mandatory=$false)]
    [string] $ProjectSettingsPath = '',

    [Parameter(Mandatory=$false)]
    [string] $LocalSettingsPath = '',

    [Parameter(Mandatory=$false)]
    [string] $SettingsPath = '',

    [Parameter(Mandatory=$false)]
    [string] $ValidatedAlToolPath = '',

    [Parameter(Mandatory=$false)]
    [switch] $ListOperations,

    [Parameter(Mandatory=$false)]
    [switch] $NonInteractive
)

$scriptPath = $PSScriptRoot
. (Join-Path (Join-Path $scriptPath 'common') 'WorkspaceMgt.ps1')
. (Join-Path (Join-Path $scriptPath 'common') 'PublishingDiagnostics.ps1')

$operations = @(Get-OperationDefinitions -ScriptPath $scriptPath)

if ($ListOperations) {
    $operations |
        Select-Object id, title, category, script, requiresConfirmation |
        Format-Table -AutoSize
    return
}

if ([string]::IsNullOrWhiteSpace($Operation)) {
    throw "Please specify -Operation, or use -ListOperations to show available operation IDs."
}

if (-not (Test-Path -LiteralPath $WorkspacePath -PathType Container)) {
    throw "Workspace path not found: $WorkspacePath"
}

$matchingOperations = @(
    $operations | Where-Object {
        $script = if ([string]::IsNullOrWhiteSpace($_.script)) { '' } else { $_.script }
        $_.id -eq $Operation -or
        $_.title -eq $Operation -or
        $script -eq $Operation -or
        (-not [string]::IsNullOrWhiteSpace($script) -and (Split-Path $script -Leaf) -eq $Operation)
    }
)

if ($matchingOperations.Count -eq 0) {
    throw "Operation '$Operation' was not found. Use -ListOperations to show available operation IDs."
}

if ($matchingOperations.Count -gt 1) {
    $matches = ($matchingOperations | ForEach-Object { $_.id }) -join ', '
    throw "Operation '$Operation' matched multiple operations: $matches"
}

$selectedOperation = $matchingOperations[0]
if ([string]::IsNullOrWhiteSpace($selectedOperation.script)) {
    throw "Operation '$Operation' is handled by the VS Code extension and cannot be run through Invoke-BcDevToolsetOperation.ps1."
}

if (-not (Test-Path -LiteralPath $selectedOperation.ScriptPath -PathType Leaf)) {
    throw "Operation script not found: $($selectedOperation.ScriptPath)"
}

$previousWorkspacePath = $env:BCDEVTOOLSET_WORKSPACE_PATH
$previousWorkspaceFile = $env:BCDEVTOOLSET_WORKSPACE_FILE
$previousProjectSettingsPath = $env:BCDEVTOOLSET_PROJECT_SETTINGS_PATH
$previousLocalSettingsPath = $env:BCDEVTOOLSET_LOCAL_SETTINGS_PATH
$previousSettingsPath = $env:BCDEVTOOLSET_SETTINGS_PATH
$previousAlToolPath = $env:BCDEVTOOLSET_ALTOOL_PATH
$previousNonInteractive = $env:BCDEVTOOLSET_NON_INTERACTIVE

try {
    $env:BCDEVTOOLSET_WORKSPACE_PATH = (Get-Item -LiteralPath $WorkspacePath).FullName
    $env:BCDEVTOOLSET_WORKSPACE_FILE = $WorkspaceFile
    $env:BCDEVTOOLSET_PROJECT_SETTINGS_PATH = $ProjectSettingsPath
    $env:BCDEVTOOLSET_LOCAL_SETTINGS_PATH = $LocalSettingsPath
    $env:BCDEVTOOLSET_SETTINGS_PATH = $SettingsPath
    if (-not [string]::IsNullOrWhiteSpace($ValidatedAlToolPath)) {
        # The extension validated this fixed child path against the Microsoft AL Language extension root.
        $env:BCDEVTOOLSET_ALTOOL_PATH = [System.IO.Path]::GetFullPath($ValidatedAlToolPath)
    } elseif ($PSBoundParameters.ContainsKey('ValidatedAlToolPath')) {
        # An empty path represents a missing prerequisite and must clear any inherited value.
        $env:BCDEVTOOLSET_ALTOOL_PATH = $null
    }
    $env:BCDEVTOOLSET_NON_INTERACTIVE = if ($NonInteractive) { 'true' } else { '' }

    if ($NonInteractive) {
        # Child operation scripts inherit these overrides; the caller's commands remain intact.
        function local:Clear-Host {}
        Set-Alias -Name clear -Value Clear-Host -Scope Local -Force
        Set-Alias -Name cls -Value Clear-Host -Scope Local -Force
    }

    # Clear once here so scripts (including nested test/build steps) retain the operation title.
    if (-not $NonInteractive) {
        Clear-Host
    }
    $operationHeading = "!!!!  $($selectedOperation.title)  !!!!"
    $operationBorder = '!' * $operationHeading.Length
    Write-Host $operationBorder -ForegroundColor Green
    Write-Host $operationHeading -ForegroundColor Green
    Write-Host $operationBorder -ForegroundColor Green
    Write-Host "Operation ID: $($selectedOperation.id)" -ForegroundColor Gray
    Write-Host "Workspace: $($env:BCDEVTOOLSET_WORKSPACE_PATH)" -ForegroundColor Gray

    & $selectedOperation.ScriptPath
} catch {
    if (-not $_.Exception.Data['BcDevToolsetExpectedFailure']) { throw }
    # Render reviewed diagnostics without PowerShell's exception/source decoration.
    # Keep a failed script exit status for terminal, task and MCP callers.
    Write-Host "$($selectedOperation.title) failed during $($_.Exception.Data['Stage'])." -ForegroundColor Red
    Write-Host $_.Exception.Message -ForegroundColor Yellow
    exit 1
} finally {
    $env:BCDEVTOOLSET_WORKSPACE_PATH = $previousWorkspacePath
    $env:BCDEVTOOLSET_WORKSPACE_FILE = $previousWorkspaceFile
    $env:BCDEVTOOLSET_PROJECT_SETTINGS_PATH = $previousProjectSettingsPath
    $env:BCDEVTOOLSET_LOCAL_SETTINGS_PATH = $previousLocalSettingsPath
    $env:BCDEVTOOLSET_SETTINGS_PATH = $previousSettingsPath
    $env:BCDEVTOOLSET_ALTOOL_PATH = $previousAlToolPath
    $env:BCDEVTOOLSET_NON_INTERACTIVE = $previousNonInteractive
}
