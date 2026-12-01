$ErrorActionPreference = 'Stop'
$scriptRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $scriptRoot 'common/WorkspaceMgt.ps1')
. (Join-Path $scriptRoot 'common/PublishingDiagnostics.ps1')
. (Join-Path $scriptRoot 'common/WorkspaceSymbols.ps1')

$settingsJSON = @{}
$workspaceJSON = @{}
try {
    $initialRoot = (Get-WorkspaceRootPath -scriptPath $scriptRoot -WorkspacePath $env:BCDEVTOOLSET_WORKSPACE_PATH).FullName
    Assert-SymbolPathWithoutLinks -ValidatedPath $initialRoot
    $workspaceFile = Resolve-BcDevToolsetWorkspaceFile -WorkspaceRootPath $initialRoot -WorkspaceFile $env:BCDEVTOOLSET_WORKSPACE_FILE
    $resolvedWorkspaceFile = if ($null -ne $workspaceFile) { $workspaceFile.FullName } else { '' }
    if ($resolvedWorkspaceFile) { Assert-SymbolPathWithoutLinks -ValidatedPath $resolvedWorkspaceFile }
    Initialize-Context -scriptPath $scriptRoot -WorkspacePath $initialRoot -WorkspaceFile $resolvedWorkspaceFile `
        -settingsJSON ([ref]$settingsJSON) -workspaceJSON ([ref]$workspaceJSON)
    $workspaceRoot = (Get-WorkspaceRootPath -scriptPath $scriptRoot).FullName
    $downloads = @(Get-WorkspaceSymbolDownloads -ScriptRoot $scriptRoot -WorkspaceRoot $workspaceRoot `
        -Workspace $workspaceJSON -Settings $settingsJSON -FolderMode:(!$resolvedWorkspaceFile))
} catch {
    if ($_.Exception.Data['UnsafeSymbolPath']) {
        throw (New-BcExpectedFailure -Stage 'symbol download paths' -Message (
            "$($_.Exception.Message) Check the workspace project paths and al.packageCachePath. Symbol downloads and package cache writes were not started."))
    }
    if ($_.Exception.Data['BcDevToolsetExpectedFailure']) { throw }
    throw (New-BcExpectedFailure -Stage 'symbol download planning' -Message (
        "Could not read the workspace app or target configuration (error code $($_.Exception.HResult)). " +
        'Check the workspace file, app.json files and BC Dev Toolset and AL settings for valid JSON and readable paths. Symbol downloads and package cache writes were not started.'))
}

try {
    $validatedAlToolPath = if ($env:BCDEVTOOLSET_ALTOOL_PATH) { [IO.Path]::GetFullPath($env:BCDEVTOOLSET_ALTOOL_PATH) }
    # This executable is supplied by the launcher after validation against the installed Microsoft AL extension.
    if (-not $validatedAlToolPath -or -not (Test-Path -LiteralPath $validatedAlToolPath -PathType Leaf)) { throw 'ALTool unavailable' }
} catch {
    throw (New-BcExpectedFailure -Stage 'symbol download prerequisites' -Message (
        'Microsoft ALTool is unavailable. Install or repair the Microsoft AL Language extension and run this operation through BC Dev Toolset in VS Code. Symbol downloads and package cache writes were not started.'))
}

try {
    Get-Command Get-BcContainerApp -ErrorAction Stop 3>$null 4>$null 5>$null 6>$null | Out-Null
} catch {
    throw (New-BcExpectedFailure -Stage 'symbol download prerequisites' -Message (
        'The BcContainerHelper package download command could not be loaded. Run Initialize Prerequisites or repair the BcContainerHelper module, then retry. Symbol downloads and package cache writes were not started.'))
}

$completed = 0
foreach ($download in $downloads) {
    Save-WorkspaceAppSymbols -Download $download -ValidatedAlToolPath $validatedAlToolPath -CompletedApps $completed
    $completed++
}
Write-Done
