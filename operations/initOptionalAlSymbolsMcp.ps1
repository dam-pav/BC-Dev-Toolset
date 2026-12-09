param([string]$EncodedContext = $env:BCDEVTOOLSET_OPTIONAL_AL_SYMBOLS_CONTEXT)

if ($env:BCDEVTOOLSET_NON_INTERACTIVE -eq 'true') { exit 0 }

$answer = Read-Host -Prompt 'Install or configure the optional AL Dependency MCP server for GitHub Copilot? [y/N]'
if ($answer -notmatch '^(?i:y|yes)$') { exit 0 }

try {
    $runtimeRoot = Split-Path -Parent $PSScriptRoot
    . (Join-Path $runtimeRoot 'common/PublishingDiagnostics.ps1')
    . (Join-Path $runtimeRoot 'common/OptionalAlSymbolsMcp.ps1')

    # The elevated Windows prerequisites may have installed Node after the initiating shell started.
    $pathEntries = @(
        $env:PATH
        [Environment]::GetEnvironmentVariable('PATH', 'Machine')
        [Environment]::GetEnvironmentVariable('PATH', 'User')
    )
    $env:PATH = ($pathEntries | Where-Object { $_ } | Select-Object -Unique) -join ';'
    $registration = Install-OptionalAlSymbolsMcp -EncodedContext $EncodedContext -RuntimeRoot $runtimeRoot
    if ($registration -eq 'preserved') {
        Write-Host 'The existing GitHub Copilot AL Dependency MCP registration was preserved.' -ForegroundColor Green
    }
    else {
        Write-Host 'The AL Dependency MCP server is registered for GitHub Copilot.' -ForegroundColor Green
    }
    Write-Host 'Open a new Copilot chat to verify the server launches. Run Configure Codex MCP Integration to make it available in Codex.'
    exit 0
}
catch {
    Write-Host 'Optional AL Dependency MCP setup failed' -ForegroundColor Red
    $cause = $_.Exception
    if ($cause.Data['BcDevToolsetExpectedFailure'] -eq $true) {
        Write-Host $cause.Message
    }
    else {
        Write-Host 'Inspect the global npm installation and Copilot configuration before rerunning Install/Update Prerequisites.'
    }
    exit 1
}
