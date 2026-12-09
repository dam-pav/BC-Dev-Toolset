function Get-OptionalAlSymbolsUserSid {
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    try { return $identity.User.Value }
    finally { $identity.Dispose() }
}

function Test-OptionalAlSymbolsElevated {
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    try {
        $principal = [System.Security.Principal.WindowsPrincipal]::new($identity)
        return $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
    }
    finally { $identity.Dispose() }
}

function Invoke-OptionalAlSymbolsHelper {
    param(
        [Parameter(Mandatory)][string]$NodePath,
        [Parameter(Mandatory)][string]$HelperPath,
        [Parameter(Mandatory)][ValidateSet('probe', 'install', 'copilot')][string]$Action,
        [Parameter(Mandatory)][string]$EncodedContext
    )
    $PSNativeCommandUseErrorActionPreference = $false
    $LASTEXITCODE = $null
    $output = & $NodePath $HelperPath $Action $EncodedContext 2>$null
    $exitCode = $LASTEXITCODE
    try {
        $result = ($output -join "`n") | ConvertFrom-Json -ErrorAction Stop
    }
    catch {
        return @{ status = 'failed'; stage = 'setup-helper'; exitCode = $exitCode }
    }
    if ($exitCode -eq 0 -or $result.status -eq 'failed') { return $result }
    return @{ status = 'failed'; stage = 'setup-helper'; exitCode = $exitCode }
}

function Get-OptionalAlSymbolsFailureStatus {
    param($Result)

    $exitCode = 0
    if ([int]::TryParse([string]$Result.exitCode, [ref]$exitCode) -and $exitCode -ne 0) { return " (exit code $exitCode)" }
    if ([string]$Result.code -cmatch '^E[A-Z0-9_]{1,29}$') { return " ($($Result.code))" }
    return ''
}

function Install-OptionalAlSymbolsMcp {
    param(
        [string]$EncodedContext,
        [Parameter(Mandatory)][string]$RuntimeRoot
    )

    $context = $null
    try {
        if ($EncodedContext -and $EncodedContext.Length -le 16384) {
            $context = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($EncodedContext)) | ConvertFrom-Json -ErrorAction Stop
        }
    }
    catch {
        # A missing or invalid context cannot authorize changing another user's npm or Copilot profile.
    }
    $currentSid = Get-OptionalAlSymbolsUserSid
    if (!$context.initiatingUserSid -or $context.initiatingUserSid -ne $currentSid -or (Test-OptionalAlSymbolsElevated)) {
        throw (New-BcExpectedFailure -Stage 'AL Dependency MCP account verification' -Message 'The AL Dependency MCP setup stopped before changing npm or Copilot. Run Install/Update Prerequisites from VS Code as your normal, non-administrator user.')
    }

    $helper = Join-Path $RuntimeRoot 'common/optional-al-symbols-mcp.js'
    if (-not (Test-Path -LiteralPath $helper -PathType Leaf)) {
        $helper = Join-Path $RuntimeRoot 'vscode-extension/optional-al-symbols-mcp.js'
    }
    if (-not (Test-Path -LiteralPath $helper -PathType Leaf)) {
        throw (New-BcExpectedFailure -Stage 'AL Dependency MCP setup' -Message 'The AL Dependency MCP setup helper is missing. Update or reinstall BC Dev Toolset and rerun Install/Update Prerequisites. No npm or Copilot change was attempted.')
    }

    $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue
    if (-not $node) {
        throw (New-BcExpectedFailure -Stage 'AL Dependency MCP setup' -Message 'Node.js is unavailable. Restart VS Code after installing Node.js, then rerun Install/Update Prerequisites. No npm or Copilot change was attempted.')
    }
    $probe = Invoke-OptionalAlSymbolsHelper -NodePath $node.Source -HelperPath $helper -Action probe -EncodedContext $EncodedContext
    if ($probe.status -eq 'missing') {
        Write-Host 'Installing al-mcp-server@2.5.0 globally with npm...'
        $install = Invoke-OptionalAlSymbolsHelper -NodePath $node.Source -HelperPath $helper -Action install -EncodedContext $EncodedContext
        if ($install.stage -eq 'npm-launcher') {
            throw (New-BcExpectedFailure -Stage 'AL Dependency MCP npm installation' -Message 'The npm launcher bundled with Node.js was not found. Repair Node.js and rerun Install/Update Prerequisites. No npm or Copilot change was attempted.')
        }
        if ($install.status -ne 'installed') {
            $status = Get-OptionalAlSymbolsFailureStatus $install
            throw (New-BcExpectedFailure -Stage 'AL Dependency MCP npm installation' -Message "npm could not install al-mcp-server@2.5.0$status. Inspect the global npm package and check npm registry access before rerunning Install/Update Prerequisites. Copilot registration was not attempted.")
        }
        $probe = Invoke-OptionalAlSymbolsHelper -NodePath $node.Source -HelperPath $helper -Action probe -EncodedContext $EncodedContext
    }
    if ($probe.status -ne 'installed') {
        $status = Get-OptionalAlSymbolsFailureStatus $probe
        throw (New-BcExpectedFailure -Stage 'AL Dependency MCP package verification' -Message "The Toolset could not verify the installed AL Dependency MCP package$status. Check the global npm package and its launch command, then rerun Install/Update Prerequisites. Copilot registration was not attempted.")
    }

    Write-Host 'The AL Dependency MCP package is installed and its launcher was verified.'
    $result = Invoke-OptionalAlSymbolsHelper -NodePath $node.Source -HelperPath $helper -Action copilot -EncodedContext $EncodedContext
    if ($result.status -notin @('added', 'updated', 'preserved')) {
        $status = Get-OptionalAlSymbolsFailureStatus $result
        $recovery = if ($result.stage -eq 'altool-verification') {
            'Update or repair the Microsoft AL Language extension and reload VS Code.'
        }
        elseif ($result.stage -eq 'copilot-registration') {
            'Check that the Copilot MCP configuration is valid and writable.'
        }
        else {
            'Check the global npm package and its launcher.'
        }
        throw (New-BcExpectedFailure -Stage 'AL Dependency MCP Copilot registration' -Message "The AL Dependency MCP package was verified, but Copilot registration could not be completed$status. $recovery Rerun Install/Update Prerequisites to retry setup.")
    }
    return $result.status
}
