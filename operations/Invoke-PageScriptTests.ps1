$scriptRoot = (get-item $PSScriptRoot).Parent
. $scriptRoot/common/WorkspaceMgt.ps1
. $scriptRoot/common/BackupMgt.ps1
. $scriptRoot/common/PublishApps.ps1
. $scriptRoot/common/TestMgt.ps1
. $scriptRoot/common/PageScriptSettings.ps1

$settingsJSON = @{}
$workspaceJSON = @{}
Initialize-Context `
    -scriptPath $scriptRoot  `
    -settingsJSON ([ref]$settingsJSON)  `
    -workspaceJSON ([ref]$workspaceJSON)

$pageScriptSettings = Resolve-BcPageScriptReplaySettings -ScriptPath $scriptRoot -WorkspaceJSON $workspaceJSON -SettingsJSON $settingsJSON
$baselineVersion = Get-BcWorkspaceBaselineApplicationVersion -ScriptPath $scriptRoot -WorkspaceJSON $workspaceJSON
$suite = if ($env:BCDEVTOOLSET_TEST_SUITE -eq 'Compatibility') { 'Compatibility' } else { 'Development' }
$testContainerSelection = Request-TestExecutionContainerSelection `
    -settingsJSON $settingsJSON `
    -BaselineApplicationVersion $baselineVersion `
    -Suite $suite

if ($null -eq $testContainerSelection) {
    Write-Done
    return
}

& (Join-Path $scriptRoot 'operations/BuildAllApps.ps1') -SkipOperationUI

$targetResults = @()
foreach ($selection in @($testContainerSelection.Targets)) {
    $status = 'failed'
    $errorText = ''
    $testSettingsJSON = $null
    try {
        $targetResultPath = $pageScriptSettings.ResultsPath
        if ($suite -eq 'Compatibility') {
            $targetResultPath = New-BcPageScriptResultsSubdirectory -ValidatedRoot $targetResultPath -Name "BC-$($selection.Platform)"
        }
        $testSettingsJSON = Initialize-TestExecutionContainer `
            -scriptPath $scriptRoot `
            -settingsJSON $settingsJSON `
            -workspaceJSON $workspaceJSON `
            -Selection $selection
        Invoke-PageScriptTests -settingsJSON $testSettingsJSON -ReplayPatterns $pageScriptSettings.ReplayPatterns -ResultsPath $targetResultPath
        $status = 'passed'
    } catch {
        $errorText = if ($_.Exception.Data['BcDevToolsetExpectedFailure']) {
            $_.Exception.Message
        } else {
            'Target preparation or replay failed. Review the preceding operation output and inspect the target and results before retrying.'
        }
        Write-Host "Page script target '$($selection.Configuration.name)' (BC $($selection.Platform)) failed: $errorText" -ForegroundColor Red
    }
    $targetResults += [PSCustomObject]@{
        name = $selection.Configuration.name
        container = $selection.Configuration.container
        targetPlatform = [string]$selection.Platform
        actualApplicationVersion = if ($testSettingsJSON) { [string]$testSettingsJSON.bcDevToolsetActualPlatformVersion } else { '' }
        status = $status
        error = $errorText
    }
}
foreach ($target in $targetResults) {
    Write-Host "Page script target '$($target.name)' (configured $($target.targetPlatform), actual $($target.actualApplicationVersion)): $($target.status). $($target.error)" -ForegroundColor $(if ($target.status -eq 'passed') { 'Green' } else { 'Red' })
}
if (@($targetResults | Where-Object status -ne 'passed').Count -gt 0) {
    $targetErrors = @($targetResults | Where-Object { -not [string]::IsNullOrWhiteSpace($_.error) } | ForEach-Object { "$($_.name): $($_.error)" }) -join '; '
    throw (New-BcExpectedFailure -Stage 'page script test execution' -Message (
        "One or more $($suite.ToLowerInvariant()) page script targets failed. Review per-target outcomes above. $targetErrors"))
}

Write-Done
