. (Join-Path $PSScriptRoot 'ContainerLifecycle.ps1')
. (Join-Path $PSScriptRoot 'TestTargets.ps1')
. (Join-Path $PSScriptRoot 'PublishingDiagnostics.ps1')

function Get-BcConfigurationCredentialValues {
    param(
        [Parameter(Mandatory=$true)]
        [PSObject] $configuration
    )

    $credential = Get-BcConfigurationCredential -configuration $configuration
    return [PSCustomObject]@{ User=$credential.UserName; Password=$credential.GetNetworkCredential().Password }

}

function Copy-BcDevToolsetPsObject {
    Param (
        [Parameter(Mandatory=$true)]
        [PSObject] $InputObject
    )

    $copy = [PSCustomObject]@{}
    foreach ($property in $InputObject.PSObject.Properties) {
        $copy | Add-Member -MemberType NoteProperty -Name $property.Name -Value $property.Value
    }
    return $copy
}

function Select-TestContainerConfiguration {
    Param (
        [Parameter(Mandatory=$true)] [PSObject] $settingsJSON,
        [Parameter(Mandatory=$true)] [string] $BaselineApplicationVersion
    )

    $targets = @(Resolve-BcTestTargetConfigurations `
        -SettingsJSON $settingsJSON `
        -BaselineApplicationVersion $BaselineApplicationVersion `
        -Suite Development `
        -RequireTestToolkit:$true)
    if ($targets.Count -eq 0) {
        throw "No Container configurations with includeTestToolkit set to true and a non-empty container value found. Cannot execute tests."
    }
    return [PSCustomObject]@{
        Configuration = $targets[0].Configuration
        Platform = $targets[0].Platform
    }
}

function New-TestExecutionSettings {
    Param (
        [Parameter(Mandatory=$true)]
        [PSObject] $settingsJSON,
        [Parameter(Mandatory=$true)]
        [PSObject] $configuration
    )

    $testSettings = Copy-BcDevToolsetPsObject -InputObject $settingsJSON
    $testSettings.configurations = @($configuration)
    return $testSettings
}

function Assert-BcTestContainerPlatform {
    param(
        [Parameter(Mandatory=$true)] [PSObject] $Configuration,
        [Parameter(Mandatory=$true)] [string] $ExpectedApplicationVersion
    )

    $installedApps = @(Get-BcContainerAppInfo -containerName $Configuration.container -installedOnly)
    $application = @($installedApps | Where-Object { $_.Publisher -eq 'Microsoft' -and $_.Name -eq 'Application' } | Select-Object -First 1)
    if ($application.Count -ne 1 -or [string]::IsNullOrWhiteSpace([string]$application[0].Version)) {
        throw (New-BcExpectedFailure -Stage 'test container platform verification' -Message (
            "Could not determine the installed Microsoft Application version in test container '$($Configuration.container)'. Verify the Microsoft Application app is installed and queryable before retrying. Restore and app deployment did not start."))
    }

    $expected = ConvertTo-BcReleaseVersion -Value $ExpectedApplicationVersion -SettingName "Expected platform for '$($Configuration.name)'"
    $actual = ConvertTo-BcReleaseVersion -Value ([string]$application[0].Version) -SettingName "Installed Microsoft Application version in '$($Configuration.container)'"
    # A configured major-only release such as 23.0 selects the latest artifact
    # in that BC major line (for example 23.18), so its cumulative app minor
    # is not an exact release constraint. Non-zero minors such as 27.1 remain exact.
    $minorMismatch = $expected.Minor -ne 0 -and $actual.Minor -ne $expected.Minor
    if ($actual.Major -ne $expected.Major -or $minorMismatch) {
        throw (New-BcExpectedFailure -Stage 'test container platform verification' -Message (
            "Test container '$($Configuration.container)' has Business Central application release '$actual', but configuration '$($Configuration.name)' targets '$expected'. Configure a test container with the target release before retrying. Restore and app deployment did not start."))
    }
    return $actual.ToString()
}

function Restore-TestContainerBackupIfExists {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $scriptPath,
        [Parameter(Mandatory=$true)]
        [PSObject] $configuration,
        [PSObject] $settingsJSON
    )

    if (-not $configuration.PSObject.Properties['sqlBackupPath'] -or [string]::IsNullOrWhiteSpace($configuration.sqlBackupPath)) {
        Write-Host "No sqlBackupPath is configured for '$($configuration.name)'. Skipping database restore." -ForegroundColor Gray
        return
    }

    $backupRootPath = Get-SqlBackupRootPath `
        -scriptPath $scriptPath `
        -sqlBackupPath $configuration.sqlBackupPath

    if ([string]::IsNullOrWhiteSpace($backupRootPath) -or -not (Test-Path -Path $backupRootPath -PathType Container)) {
        Write-Host "No SQL backup set folder found for '$($configuration.name)'. Skipping database restore." -ForegroundColor Gray
        return
    }

    $backupEntries = @(Get-SqlBackupSetEntries -backupRootPath $backupRootPath)
    if ($backupEntries.Count -eq 0) {
        Write-Host "No compatible .bak files found in '$backupRootPath'. Skipping database restore." -ForegroundColor Gray
        return
    }

    $sharedRestorePath = Copy-SqlBackupSetToSharedFolder `
        -containerName $configuration.container `
        -backupRootPath $backupRootPath `
        -sharedFolderName "TestRestore"

    Write-Host ""
    Write-Host "Restoring SQL backup set to container '$($configuration.container)'." -ForegroundColor Green
    Write-Host "Backup folder: $backupRootPath" -ForegroundColor Gray
    Restore-BcContainerSqlBackupEntries `
        -containerName $configuration.container `
        -bakFolder $sharedRestorePath `
        -backupEntries $backupEntries `
        -configuration $configuration `
        -settingsJSON $settingsJSON

    Write-Host "SQL backup set restored to container '$($configuration.container)'." -ForegroundColor Green
}

function Get-TestWorkspaceAppJson {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $scriptPath,
        [Parameter(Mandatory=$true)]
        [PSObject] $workspaceJSON
    )

    $appJSON = @{}
    foreach ($appPath in $workspaceJSON.folders.path) {
        Get-AppJSON `
            -scriptPath $scriptPath `
            -appPath $appPath `
            -appJSON ([ref]$appJSON)

        if ($appJSON.application) {
            return $appJSON
        }
    }

    throw "Artifact URL could not be determined because no app.json with an application version was found."
}

function Get-TestSelectArtifact {
    Param (
        [Parameter(Mandatory=$true)]
        [PSObject] $workspaceJSON
    )

    $workspaceToolsetSettings = $workspaceJSON.settings.bcDevToolset
    if ($null -eq $workspaceToolsetSettings) { $workspaceToolsetSettings = $workspaceJSON.settings."dam-pav.bcdevtoolset" }

    if ($workspaceToolsetSettings.selectArtifact) {
        return $workspaceToolsetSettings.selectArtifact
    }

    return "Latest"
}

function New-TestExecutionContainerIfMissing {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $scriptPath,
        [Parameter(Mandatory=$true)]
        [PSObject] $settingsJSON,
        [Parameter(Mandatory=$true)]
        [PSObject] $workspaceJSON,
        [Parameter(Mandatory=$true)]
        [PSObject] $testSettings,
        [Parameter(Mandatory=$true)]
        [PSObject] $configuration
    )

    try {
        $null = Get-ConfiguredContainerState -ContainerName $configuration.container
        return $false
    } catch {
        if (-not $_.Exception.Data['DockerContainerMissing']) {
            $reason = if ($_.Exception.Data['BcDevToolsetExpectedFailure']) { $_.Exception.Message } else {
                'Docker did not confirm the configured test container identity. Check the active Docker context and target before retrying.'
            }
            throw (New-BcExpectedFailure -Stage 'test container discovery' -Message (
                "$reason Artifact cleanup, container creation, and test execution did not start."))
        }
    }

    Write-Host "Container '$($configuration.container)' does not exist. Creating it before executing tests." -ForegroundColor Yellow

    Remove-RedundantAppRegionSettings `
        -scriptPath $scriptPath `
        -workspaceJSON $workspaceJSON

    Clear-Artifacts -scriptPath $scriptPath -workspaceJSON $workspaceJSON

    $pullFullArtifact = (Confirm-Option `
        -question "Do you want to perform a complete pull of all artifacts? This will take longer but ensure you have the latest base image and artifacts. Do this if your previous pull attempt resulted in errors during container deployment, such as version mismatches between data and components." `
        -defaultYes:$false `
        -PromptId "tests.createMissingContainer.pullFullArtifact" `
        -Risk "Downloads fresh artifacts and can significantly increase container creation time.")
    if ($pullFullArtifact) {
        Write-Host "All artifacts will be pulled." -ForegroundColor Blue
    }

    $appJSON = Get-TestWorkspaceAppJson `
        -scriptPath $scriptPath `
        -workspaceJSON $workspaceJSON

    $selectArtifact = Get-TestSelectArtifact -workspaceJSON $workspaceJSON

    $success = New-DockerContainer `
        -testMode $false `
        -scriptPath $scriptPath `
        -appJSON $appJSON `
        -settingsJSON $testSettings `
        -workspaceJSON $workspaceJSON `
        -selectArtifact $selectArtifact `
        -pullFullArtifact $pullFullArtifact `
        -honorAutoRestoreBackup $false `
        -deferInitialBackupExport $true

    if ($success -ne $true) {
        throw (New-BcExpectedFailure -Stage 'test container creation' -Message (
            "Container '$($configuration.container)' could not be created. Review the container creation output and check whether the target exists before retrying. App deployment and test execution did not start."))
    }

    Write-Host ""
    Write-Host "Applying server configuration to the new test container." -ForegroundColor Green
    Update-ContainerServerConfiguration `
        -settingsJSON $testSettings

    $createdState = Get-ConfiguredContainerState -ContainerName $configuration.container
    if ($createdState.Status -ne 'running') {
        throw (New-BcExpectedFailure -Stage 'test container readiness' -Message (
            "Container '$($configuration.container)' was created but is not running. Inspect the new container's startup logs and resolve the startup failure before retrying. App deployment and test execution did not start."))
    }

    if (Test-ShouldExportInitialTestContainerBackup `
        -configuration $configuration `
        -creationTriggeredByTestOperation $true) {
        Export-InitialTestContainerSqlBackupSet `
            -scriptPath $scriptPath `
            -configuration $configuration
    }

    return $true
}

function Request-TestExecutionContainerSelection {
    Param (
        [Parameter(Mandatory=$true)]
        [PSObject] $settingsJSON,
        [Parameter(Mandatory=$true)] [string] $BaselineApplicationVersion,
        [ValidateSet('Development', 'Compatibility')] [string] $Suite = 'Development'
    )

    $targets = @(Resolve-BcTestTargetConfigurations `
        -SettingsJSON $settingsJSON `
        -BaselineApplicationVersion $BaselineApplicationVersion `
        -Suite $Suite `
        -RequireTestToolkit:$true)
    if ($targets.Count -eq 0) {
        $description = if ($Suite -eq 'Compatibility') { 'explicitly configured platforms newer than the workspace baseline' } else { "the workspace baseline '$BaselineApplicationVersion'" }
        throw "No eligible test Container configuration targets $description."
    }
    if ($Suite -eq 'Development' -and $targets.Count -ne 1) {
        throw "Development test target resolution expected exactly one Container configuration for '$BaselineApplicationVersion'; found $($targets.Count)."
    }

    $selections = @($targets | ForEach-Object {
        [PSCustomObject]@{ Configuration=$_.Configuration; Platform=$_.Platform }
    })
    $targetList = ($selections | ForEach-Object { "$($_.Configuration.name) ($($_.Configuration.container), BC $($_.Platform))" }) -join '; '
    if (-not (Confirm-Option `
        -question "Do you want to execute the $($Suite.ToLowerInvariant()) test suite on: $targetList?" `
        -PromptId "tests.executeInContainer" `
        -Risk "Builds workspace apps, creates missing containers if needed, restores configured SQL backups, publishes dependencies and all workspace apps, then executes tests sequentially on the listed platform targets." `
        -AgentAllowed $true `
        -Destructive $true)) {
        Write-Host "Test execution aborted." -ForegroundColor Yellow
        return $null
    }

    return [PSCustomObject]@{ Suite=$Suite; Targets=$selections }
}

function Initialize-TestExecutionContainer {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $scriptPath,
        [Parameter(Mandatory=$true)]
        [PSObject] $settingsJSON,
        [Parameter(Mandatory=$true)]
        [PSObject] $workspaceJSON,
        [switch] $BuildAppsBeforeDeployment,
        [PSObject] $Selection,
        [ValidateSet('Development', 'Compatibility')] [string] $Suite = 'Development'
    )

    $selection = $Selection
    if ($null -eq $selection) {
        $baselineVersion = Get-BcWorkspaceBaselineApplicationVersion -ScriptPath $scriptPath -WorkspaceJSON $workspaceJSON
        $requestedSelection = Request-TestExecutionContainerSelection `
            -settingsJSON $settingsJSON `
            -BaselineApplicationVersion $baselineVersion `
            -Suite $Suite
        if ($null -ne $requestedSelection) { $selection = $requestedSelection.Targets[0] }
    }
    if ($null -eq $selection) {
        return $null
    }
    $configuration = $selection.Configuration
    $containerName = $configuration.container

    if ($BuildAppsBeforeDeployment) {
        Write-Host ""
        Write-Host "Building all workspace apps before preparing the test container." -ForegroundColor Green
        & (Join-Path $scriptPath 'operations/BuildAllApps.ps1') -SkipOperationUI
    }

    Test-DockerProcess

    $testSettings = New-TestExecutionSettings `
        -settingsJSON $settingsJSON `
        -configuration $configuration

    $containerWasCreated = New-TestExecutionContainerIfMissing `
        -scriptPath $scriptPath `
        -settingsJSON $settingsJSON `
        -workspaceJSON $workspaceJSON `
        -testSettings $testSettings `
        -configuration $configuration

    # Defer companion deployment until target platform verification and any
    # restore have completed. Container readiness itself must not publish apps.
    Ensure-ConfiguredContainers -SettingsJSON $testSettings -SkipBcDataProvisioning

    $containerState = Get-ConfiguredContainerState -ContainerName $containerName
    if ($containerState.Status -ne 'running') {
        throw (New-BcExpectedFailure -Stage 'test container readiness' -Message (
            "Container '$containerName' exists but is not running. Check its Docker state and startup logs before retrying. Restore, app deployment, and test execution did not start."))
    }

    $expectedPlatform = if ($selection.PSObject.Properties['Platform']) { [string]$selection.Platform } else {
        Get-BcWorkspaceBaselineApplicationVersion -ScriptPath $scriptPath -WorkspaceJSON $workspaceJSON
    }
    $actualPlatform = Assert-BcTestContainerPlatform -Configuration $configuration -ExpectedApplicationVersion $expectedPlatform
    $testSettings | Add-Member -MemberType NoteProperty -Name bcDevToolsetActualPlatformVersion -Value $actualPlatform -Force
    Write-Host "Verified test container application release '$actualPlatform' against target '$expectedPlatform'." -ForegroundColor Gray

    if (-not (Test-AutoRestoreBeforeTest -configuration $configuration)) {
        Write-Host "Skipping automatic SQL backup restore because autoRestoreBeforeTest is false for '$containerName'." -ForegroundColor Gray
    } elseif ($containerWasCreated) {
        Write-Host "Skipping SQL backup restore because the container was just created." -ForegroundColor Gray
    } else {
        Restore-TestContainerBackupIfExists `
            -scriptPath $scriptPath `
            -configuration $configuration `
            -settingsJSON $testSettings
    }

    Write-Host ""
    Write-Host "Deploying dependencies to '$containerName'." -ForegroundColor Green
    if ($null -ne $configuration.bcData) {
        . (Join-Path $scriptPath 'common/BcDataMgt.ps1')
        Sync-ConfiguredBcData -ToolsetRoot $scriptPath -Configuration $configuration
    }
    Publish-Dependencies `
        -settingsJSON $testSettings

    Write-Host ""
    Write-Host "Deploying all workspace apps to '$containerName'." -ForegroundColor Green
    Publish-Apps `
        -scriptPath $scriptPath `
        -settingsJSON $testSettings `
        -workspaceJSON $workspaceJSON `
        -publishAsDev $true `
        -IncludeTestApps

    return $testSettings
}

function Get-BcDevToolsetTestResultDirectory {
    $configuredHostHelperFolder = [string]$env:BCDEVTOOLSET_HOST_HELPER_FOLDER
    if ([string]::IsNullOrWhiteSpace($configuredHostHelperFolder)) {
        throw "BC Dev Toolset host helper folder is unavailable; JUnit test results cannot be captured."
    }

    # The extension validates and supplies the configurable host-helper root. Only a fixed child is used here.
    $authorizedRoot = [System.IO.Path]::GetFullPath($configuredHostHelperFolder).TrimEnd(
        [System.IO.Path]::DirectorySeparatorChar,
        [System.IO.Path]::AltDirectorySeparatorChar)
    $resultDirectory = [System.IO.Path]::GetFullPath((Join-Path $authorizedRoot 'bc-dev-toolset-test-results'))
    $authorizedPrefix = $authorizedRoot + [System.IO.Path]::DirectorySeparatorChar
    if (-not $resultDirectory.StartsWith($authorizedPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "The test-result directory escaped the configured host helper folder."
    }

    New-Item -ItemType Directory -Path $resultDirectory -Force | Out-Null
    return $resultDirectory
}

function ConvertFrom-BcDevToolsetJUnitResult {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $ResultPath,
        [Parameter(Mandatory=$true)]
        [string] $AppName
    )

    if (-not (Test-Path -LiteralPath $ResultPath -PathType Leaf)) {
        throw "Run-TestsInBcContainer did not create the expected JUnit result for '$AppName'."
    }

    [xml]$resultDocument = Get-Content -LiteralPath $ResultPath -Raw
    if ($resultDocument.DocumentElement.Name -notin @('testsuites', 'testsuite')) {
        throw "Malformed JUnit result for '$AppName': expected testsuites or testsuite."
    }
    $testSuites = @($resultDocument.SelectNodes('//testsuite'))
    $failures = @()
    $total = 0
    $failed = 0
    $skipped = 0
    $durationSeconds = 0.0

    foreach ($testSuite in $testSuites) {
        foreach ($attribute in @('tests', 'failures', 'errors', 'skipped')) {
            $count = 0
            if (-not [int]::TryParse($testSuite.GetAttribute($attribute), [ref]$count) -or $count -lt 0) {
                throw "Malformed JUnit result for '$AppName': invalid $attribute count."
            }
        }
        $cases = @($testSuite.SelectNodes('./testcase'))
        if ([int]$testSuite.GetAttribute('tests') -ne $cases.Count -or
            [int]$testSuite.GetAttribute('failures') -ne @($testSuite.SelectNodes('./testcase[failure]')).Count -or
            [int]$testSuite.GetAttribute('errors') -ne @($testSuite.SelectNodes('./testcase[error]')).Count -or
            [int]$testSuite.GetAttribute('skipped') -ne @($testSuite.SelectNodes('./testcase[skipped]')).Count) {
            throw "Malformed JUnit result for '$AppName': counts do not match test cases."
        }
        $total += [int]$testSuite.GetAttribute('tests')
        $failed += [int]$testSuite.GetAttribute('failures') + [int]$testSuite.GetAttribute('errors')
        $skipped += [int]$testSuite.GetAttribute('skipped')
        $suiteDuration = 0.0
        if (-not [double]::TryParse(
            $testSuite.GetAttribute('time'),
            [System.Globalization.NumberStyles]::Float,
            [System.Globalization.CultureInfo]::InvariantCulture,
            [ref]$suiteDuration) -or $suiteDuration -lt 0 -or [double]::IsNaN($suiteDuration) -or [double]::IsInfinity($suiteDuration)) {
            throw "Malformed JUnit result for '$AppName': invalid duration."
        }
        $durationSeconds += $suiteDuration

        foreach ($testCase in @($testSuite.SelectNodes('./testcase[failure or error]'))) {
            $failureNode = $testCase.SelectSingleNode('./failure | ./error')
            $failures += [pscustomobject]@{
                app = $AppName
                codeunit = [string]$testCase.GetAttribute('classname')
                method = [string]$testCase.GetAttribute('name')
                message = [string]$failureNode.GetAttribute('message')
                stackTrace = ([string]$failureNode.InnerText).Trim()
            }
        }
    }

    return [pscustomobject]@{
        total = $total
        passed = $total - $failed - $skipped
        failed = $failed
        skipped = $skipped
        durationSeconds = [Math]::Round($durationSeconds, 3)
        failures = @($failures)
    }
}

function Get-TestBuildWarningsAsErrors {
    Param ([PSObject] $SettingsJSON, [PSObject] $WorkspaceJSON)

    $value = $SettingsJSON.testBuildWarningsAsErrors
    if ($null -eq $value) {
        $workspaceSettings = $WorkspaceJSON.settings.bcDevToolset
        if ($null -eq $workspaceSettings) { $workspaceSettings = $WorkspaceJSON.settings.'dam-pav.bcdevtoolset' }
        $value = $workspaceSettings.testBuildWarningsAsErrors
    }
    if ($null -eq $value) { return $false }
    if ($value -isnot [bool]) { throw 'testBuildWarningsAsErrors must be a JSON boolean (true or false).' }
    return $value
}

function Get-TestIsolationDisabledCodeunits {
    Param ([PSObject] $SettingsJSON, [PSObject] $WorkspaceJSON)

    $source = $SettingsJSON
    if (-not $source.PSObject.Properties['testIsolationDisabledCodeunits']) {
        $source = $WorkspaceJSON.settings.bcDevToolset
        if ($null -eq $source) { $source = $WorkspaceJSON.settings.'dam-pav.bcdevtoolset' }
        if ($null -eq $source -or -not $source.PSObject.Properties['testIsolationDisabledCodeunits']) { return }
    }
    $value = $source.testIsolationDisabledCodeunits
    $message = 'testIsolationDisabledCodeunits must be a JSON array of integer codeunit IDs from 1 to 2147483647.'
    if ($value -isnot [array]) { throw $message }
    foreach ($id in $value) {
        if (($id -isnot [int] -and $id -isnot [long] -and $id -isnot [double] -and $id -isnot [decimal]) -or
            $id -lt 1 -or $id -gt [int]::MaxValue -or [Math]::Truncate($id) -ne $id) { throw $message }
    }
    return @($value | ForEach-Object { [int]$_ } | Sort-Object -Unique)
}

function ConvertTo-BcTestCodeunitIds {
    param($Value)

    $message = 'codeunitIds must be a non-empty JSON array of integer codeunit IDs from 1 to 2147483647. Choose valid test codeunits or request all tests. No build, container preparation, or test execution was started.'
    if ($Value -isnot [array] -or $Value.Count -eq 0) {
        throw (New-BcExpectedFailure -Stage 'test selection validation' -Message $message)
    }
    foreach ($id in $Value) {
        if (($id -isnot [int] -and $id -isnot [long] -and $id -isnot [double] -and $id -isnot [decimal]) -or
            $id -lt 1 -or $id -gt [int]::MaxValue -or [Math]::Truncate($id) -ne $id) {
            throw (New-BcExpectedFailure -Stage 'test selection validation' -Message $message)
        }
    }
    return @($Value | ForEach-Object { [int]$_ } | Sort-Object -Unique)
}

function Assert-TestIsolationCapabilities {
    foreach ($entry in @(
        @{ Command = 'Get-TestsFromBcContainer'; Parameters = @('extensionId', 'testCodeunitRange', 'ignoreGroups') },
        @{ Command = 'Run-TestsInBcContainer'; Parameters = @('extensionId', 'testCodeunitRange', 'testRunnerCodeunitId', 'JUnitResultFileName', 'returnTrueIfAllPassed') }
    )) {
        $command = Get-Command $entry.Command -ErrorAction SilentlyContinue
        foreach ($parameter in $entry.Parameters) {
            if ($null -eq $command -or -not $command.Parameters.ContainsKey($parameter)) {
                throw "Unsupported test isolation capability: $($entry.Command) requires parameter '$parameter'. Update BcContainerHelper and the BC test toolkit."
            }
        }
    }
}

function Reset-TestIsolation {
    Param ([string] $ContainerName, [pscredential] $Credential, [string] $ResultDirectory)

    # DEFAULT persists its runner. Codeunit 0 cannot contain tests: selecting it clears
    # the suite without executing tests, and restores the safe codeunit-isolated runner.
    $resultPath = Join-Path $ResultDirectory "$([guid]::NewGuid().ToString('N')).junit.xml"
    try {
        Write-Host 'Resetting test suite: runner=130450, codeunit filter=0 (no tests).'
        $passed = Run-TestsInBcContainer -containerName $ContainerName -credential $Credential `
            -testRunnerCodeunitId 130450 -testCodeunitRange '0' `
            -JUnitResultFileName $resultPath -returnTrueIfAllPassed -ErrorAction Stop
        $result = ConvertFrom-BcDevToolsetJUnitResult -ResultPath $resultPath -AppName 'suite reset'
        if ($passed -isnot [bool] -or -not $passed -or $result.total -ne 0) { throw 'Empty suite reset failed.' }
    } catch {
        throw "Could not reset test suite to codeunit isolation: $($_.Exception.Message)"
    } finally {
        Remove-Item -LiteralPath $resultPath -Force -ErrorAction SilentlyContinue
    }
}

function Get-BcWorkspaceAppTestInventory {
    param($WorkspaceApp, $InstalledApps, [string] $Container, [pscredential] $Credential)

    $appId = [string]$WorkspaceApp.AppId
    $installedApp = $InstalledApps | Where-Object { [string]$_.AppId -eq $appId } | Select-Object -First 1
    if ($null -eq $installedApp) {
        throw "Workspace app '$($WorkspaceApp.Name)' ($appId) is not installed in container '$Container'; tests cannot be discovered."
    }

    # Range validation can replace extension discovery, rather than intersecting it.
    # Discover by extension alone, then use only the IDs belonging to that app.
    $discovered = @(Get-TestsFromBcContainer -containerName $Container -credential $Credential `
        -extensionId $appId -testCodeunitRange '' -ignoreGroups -ErrorAction Stop)
    $ids = @($discovered | ForEach-Object {
        $id = 0
        if (-not [int]::TryParse([string]$_.Id, [ref]$id) -or $id -le 0 -or -not $_.PSObject.Properties['Tests']) {
            throw "Malformed test discovery for '$($WorkspaceApp.Name)'."
        }
        $id
    } | Sort-Object -Unique)
    return [pscustomobject]@{ InstalledName = [string]$installedApp.Name; Codeunits = $discovered; Ids = $ids }
}

function Invoke-Tests {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $scriptPath,
        [Parameter(Mandatory=$true)]
        [PSObject] $settingsJSON,
        [Parameter(Mandatory=$true)]
        [PSObject] $workspaceJSON,
        [ValidateSet("Dev", "Test", "Production")]
        [string] $targetType,
        $CodeunitIds
    )

    $selectedIds = $null
    if ($PSBoundParameters.ContainsKey('CodeunitIds')) {
        $selectedIds = @(ConvertTo-BcTestCodeunitIds -Value $CodeunitIds)
    }
    $disabledIds = @(Get-TestIsolationDisabledCodeunits -SettingsJSON $settingsJSON -WorkspaceJSON $workspaceJSON)
    Assert-TestIsolationCapabilities
    $foundIds = [System.Collections.Generic.HashSet[int]]::new()
    $workspaceApps = @(Get-SortedApps -workspaceJSON $workspaceJSON)
    if ($workspaceApps.Count -eq 0) {
        throw "No workspace apps were found for AL test discovery."
    }

    $targetConfigurations = @($settingsJSON.configurations)
    if (-not [string]::IsNullOrWhiteSpace($targetType)) {
        $targetConfigurations = @($targetConfigurations | Where-Object { $_.targetType -eq $targetType })
    }

    $resultDirectory = if ($null -eq $selectedIds) { Get-BcDevToolsetTestResultDirectory }
    $compiledResult = [ordered]@{
        applicationCount = 0
        total = 0
        passed = 0
        failed = 0
        skipped = 0
        durationSeconds = 0.0
        failures = @()
        omittedFailureCount = 0
        allPassed = $true
        selectedCodeunitIds = $selectedIds
        testIsolationDisabledCodeunits = @($disabledIds)
        groups = @()
        unmatchedCodeunitIds = @()
    }
    $maximumFailureDetails = 20

    foreach ($configuration in $targetConfigurations) {
        Write-Host "Running tests on '$($configuration.name)'." -ForegroundColor Blue
        switch ($configuration.serverType) {
            'Container' {
                if (-not (Test-DockerContainerExists -containerName $configuration.container)) {
                    throw "Test container '$($configuration.container)' does not exist."
                }

                $credential = Get-BcConfigurationCredential -configuration $configuration
                $installedApps = @(Get-BcContainerAppInfo `
                    -containerName $configuration.container `
                    -installedOnly)

                $testInventory = @{}
                if ($null -ne $selectedIds) {
                    foreach ($workspaceApp in $workspaceApps) {
                        $testInventory[[string]$workspaceApp.AppId] = Get-BcWorkspaceAppTestInventory `
                            -WorkspaceApp $workspaceApp -InstalledApps $installedApps -Container $configuration.container -Credential $credential
                    }
                    $targetIds = @($testInventory.Values | ForEach-Object { $_.Ids })
                    $missingIds = @($selectedIds | Where-Object { $_ -notin $targetIds })
                    if ($missingIds.Count -gt 0) {
                        throw (New-BcExpectedFailure -Stage 'deployed test selection validation' -Message "Selected test codeunit IDs were not discovered in the deployed workspace apps: $($missingIds -join ', '). Refresh the test selection and check that the target contains the intended app versions before retrying. Build and container preparation may already have completed. No tests were executed on this target.")
                    }
                }

                foreach ($workspaceApp in $workspaceApps) {
                    $discoveredApp = $testInventory[[string]$workspaceApp.AppId]
                    if ($null -eq $discoveredApp) {
                        $discoveredApp = Get-BcWorkspaceAppTestInventory `
                            -WorkspaceApp $workspaceApp -InstalledApps $installedApps -Container $configuration.container -Credential $credential
                    }
                    $discovered = $discoveredApp.Codeunits
                    $ids = $discoveredApp.Ids
                    foreach ($id in $ids) { $null = $foundIds.Add($id) }
                    if ($null -ne $selectedIds) {
                        $ids = @($ids | Where-Object { $_ -in $selectedIds })
                        if ($ids.Count -eq 0) { continue }
                    }
                    $compiledResult.applicationCount++
                    foreach ($policy in @(
                        @{ isolation = 'Codeunit'; runner = 130450; ids = @($ids | Where-Object { $_ -notin $disabledIds }) },
                        @{ isolation = 'Disabled'; runner = 130451; ids = @($ids | Where-Object { $_ -in $disabledIds }) }
                    )) {
                        $filter = $policy.ids -join '|'
                        $group = [pscustomobject]@{
                            app = [string]$workspaceApp.Name
                            extensionId = [string]$workspaceApp.AppId
                            container = [string]$configuration.container
                            isolation = $policy.isolation; runner = $policy.runner; codeunitFilter = $filter
                            total = 0; passed = 0; failed = 0; skipped = 0; durationSeconds = 0.0
                            allPassed = $true; status = 'empty'
                        }
                        $compiledResult.groups += $group
                        Write-Host "App '$($workspaceApp.Name)': isolation=$($policy.isolation), runner=$($policy.runner), codeunit filter='$filter'." -ForegroundColor Blue
                        if ($policy.ids.Count -eq 0) { continue }
                        if ($null -eq $resultDirectory) { $resultDirectory = Get-BcDevToolsetTestResultDirectory }
                        $resultPath = Join-Path $resultDirectory "$([guid]::NewGuid().ToString('N')).junit.xml"
                        $params = @{
                            containerName = $configuration.container
                            credential = $credential
                            extensionId = [string]$workspaceApp.AppId
                            appName = $discoveredApp.InstalledName
                            JUnitResultFileName = $resultPath
                            returnTrueIfAllPassed = $true
                            detailed = $true
                            testRunnerCodeunitId = $policy.runner
                            testCodeunitRange = $filter
                        }

                        Write-Host ""
                        Write-Host "Discovering and running tests in '$($workspaceApp.Name)' ($($workspaceApp.AppId))." -ForegroundColor Green
                        Write-Host "Running " -ForegroundColor Green -NoNewline
                        Write-Host "Run-TestsInBcContainer" -ForegroundColor Blue -NoNewline
                        Write-Host " with extension-scoped test discovery:" -ForegroundColor Green
                        try {
                            $appPassed = Run-TestsInBcContainer -ErrorAction Stop @params
                            if ($appPassed -isnot [bool]) { throw 'Test invocation did not return a boolean result.' }
                            $appResult = ConvertFrom-BcDevToolsetJUnitResult `
                                -ResultPath $resultPath `
                                -AppName ([string]$workspaceApp.Name)
                            $expectedCount = 0
                            foreach ($codeunit in $discovered) {
                                if ([int]$codeunit.Id -in $policy.ids) { $expectedCount += @($codeunit.Tests).Count }
                            }
                            if ($appResult.total -ne $expectedCount) {
                                throw "Incomplete test results: discovered $expectedCount tests but received $($appResult.total)."
                            }
                            foreach ($metric in @('total', 'passed', 'failed', 'skipped', 'durationSeconds')) { $group.$metric = $appResult.$metric }
                            $group.allPassed = $appPassed -and ($appResult.failed -eq 0)
                            $group.status = if ($group.allPassed) { 'passed' } else { 'failed' }
                            $compiledResult.total += $appResult.total
                            $compiledResult.passed += $appResult.passed
                            $compiledResult.failed += $appResult.failed
                            $compiledResult.skipped += $appResult.skipped
                            $compiledResult.durationSeconds += $appResult.durationSeconds
                            $compiledResult.allPassed = $compiledResult.allPassed -and ($appPassed -eq $true) -and ($appResult.failed -eq 0)

                            foreach ($failure in @($appResult.failures)) {
                                $failure | Add-Member -NotePropertyName isolation -NotePropertyValue $policy.isolation
                                $failure | Add-Member -NotePropertyName runner -NotePropertyValue $policy.runner
                                if ($compiledResult.failures.Count -lt $maximumFailureDetails) {
                                    $compiledResult.failures += $failure
                                } else {
                                    $compiledResult.omittedFailureCount++
                                }
                            }
                        } catch {
                            throw "Test infrastructure failure for '$($workspaceApp.Name)', runner $($policy.runner): $($_.Exception.Message)"
                        } finally {
                            Remove-Item -LiteralPath $resultPath -Force -ErrorAction SilentlyContinue
                            if ($policy.runner -eq 130451) {
                                Reset-TestIsolation -ContainerName $configuration.container -Credential $credential -ResultDirectory $resultDirectory
                            }
                        }
                    }
                }
            }
            Default {
                throw "Cannot run tests on serverType '$($configuration.serverType)'."
            }
        }
    }

    if ($compiledResult.applicationCount -eq 0) { throw 'No workspace applications were tested.' }
    $compiledResult.unmatchedCodeunitIds = @($disabledIds | Where-Object { -not $foundIds.Contains($_) })
    if ($compiledResult.unmatchedCodeunitIds.Count -gt 0) {
        $compiledResult.allPassed = $false
        Write-Warning "Configured non-isolated codeunits were not discovered in workspace tests: $($compiledResult.unmatchedCodeunitIds -join ', ')."
    }
    $compiledResult.durationSeconds = [Math]::Round($compiledResult.durationSeconds, 3)
    return [pscustomobject]$compiledResult
}

function Invoke-PageScriptTests {
    Param (
        [Parameter(Mandatory=$true)]
        [PSObject] $settingsJSON,
        [Parameter(Mandatory=$true)]
        [string[]] $ReplayPatterns,
        [Parameter(Mandatory=$true)]
        [string] $ResultsPath,
        [ValidateSet("Dev", "Test", "Production")]
        [string] $targetType
    )

    $PSNativeCommandUseErrorActionPreference = $false
    $recovery = "Run the 'Install prerequisites' operation, refresh PowerShell, and try again. Replay did not start for this target."
    if (-not (Get-Command npm -ErrorAction Ignore) -or -not (Get-Command node -ErrorAction Ignore)) {
        throw (New-BcExpectedFailure -Stage 'page script replay prerequisites' -Message "Node.js and npm must be available in PATH. $recovery")
    }

    $nodeVersionOutput = node --version
    $nodeExitCode = $LASTEXITCODE
    $nodeVersion = $null
    if ($nodeExitCode -ne 0 -or -not [version]::TryParse(([string]$nodeVersionOutput).TrimStart('v'), [ref]$nodeVersion)) {
        throw (New-BcExpectedFailure -Stage 'page script replay prerequisites' -Message "Could not determine the Node.js version (exit code $nodeExitCode). $recovery")
    }

    if ($nodeVersion.Major -lt 24 -or -not (Get-Command replay -ErrorAction Ignore)) {
        throw (New-BcExpectedFailure -Stage 'page script replay prerequisites' -Message "Node.js 24 or higher and the @microsoft/bc-replay command are required. The current Node.js version is $nodeVersion. $recovery")
    }

    $npmGlobalRootOutput = & npm root -g
    if ($LASTEXITCODE -ne 0) {
        throw (New-BcExpectedFailure -Stage 'page script replay prerequisites' -Message "npm could not determine the global package root (exit code $LASTEXITCODE). $recovery")
    }
    try {
        $npmGlobalRoot = ($npmGlobalRootOutput | Out-String).Trim()
        if (-not [IO.Path]::IsPathFullyQualified($npmGlobalRoot)) {
            throw (New-BcPageScriptPathException 'npm did not return an absolute package root.')
        }
        $validatedNpmRoot = ConvertTo-BcPageScriptPath -Value $npmGlobalRoot -BasePath (Get-Location -PSProvider FileSystem).ProviderPath
        $physicalNpmRoot = Resolve-BcPageScriptAuthorizedDirectory -ValidatedPath $validatedNpmRoot
        if (-not $physicalNpmRoot) { throw (New-BcPageScriptPathException 'The npm package root does not exist.') }
        $bcReplayPackageRoot = [IO.Path]::Combine($physicalNpmRoot, '@microsoft', 'bc-replay')
        $manifestPath = [IO.Path]::Combine($bcReplayPackageRoot, 'package.json')
        Assert-BcPageScriptPhysicalPath -ValidatedPath $manifestPath
        $manifest = Get-BcPageScriptPathItem -ValidatedPath $manifestPath
    } catch {
        $reason = Get-BcPageScriptPathFailureReason $_
        throw (New-BcExpectedFailure -Stage 'page script replay prerequisites' -Message "Could not validate the npm package root. $reason $recovery")
    }
    if ($null -eq $manifest -or $manifest.PSIsContainer) {
        throw (New-BcExpectedFailure -Stage 'page script replay prerequisites' -Message "The global @microsoft/bc-replay package was not found in the npm package root. $recovery")
    }

    $targetConfigurations = @($settingsJSON.configurations)
    if (-not [string]::IsNullOrWhiteSpace($targetType)) {
        $targetConfigurations = @($targetConfigurations | Where-Object { $_.targetType -eq $targetType })
    }

    foreach ($configuration in $targetConfigurations) {
        Write-Host "Running page script tests on '$($configuration.name)'." -ForegroundColor Blue
        
        $baseUrl = $null
        $user = ""
        $password = ""

        switch ($configuration.serverType) {
            'Container' {
                if (-not (Test-DockerContainerExists -containerName $configuration.container)) {
                    throw (New-BcExpectedFailure -Stage 'page script replay endpoint' -Message (
                        "The selected container '$($configuration.container)' is unavailable. Check its state and confirm the test target configuration before retrying. Replay for this target did not start."))
                }

                if (Get-Command Get-BcContainerUrl -ErrorAction SilentlyContinue) {
                     try {
                        $baseUrl = Get-BcContainerUrl -containerName $configuration.container -ErrorAction Stop
                     } catch {
                        Write-Host "Get-BcContainerUrl failed: $_" -ForegroundColor Yellow
                     }
                }
                
                if (-not $baseUrl) {
                     # Fallback logic
                     $baseUrl = "http://$($configuration.container)/BC/" 
                }
            }
            Default {
                # Try to construct from config if fields exist
                if ($configuration.server -and $configuration.serverInstance) {
                    # e.g. http://server:port/instance/
                    # This is a guess, might need refinement for SaaS/OnPrem
                    $portPart = ""
                    if ($configuration.port) { $portPart = ":$($configuration.port)" }
                    $baseUrl = "http://$($configuration.server)$($portPart)/$($configuration.serverInstance)/"
                }
            }
        }
        
        if (-not $baseUrl) {
            throw (New-BcExpectedFailure -Stage 'page script replay endpoint' -Message (
                "Could not determine the Business Central web client URL for '$($configuration.name)'. Check the selected target configuration and its server instance. Replay for this target did not start."))
        }

        # Ensure trailing slash and web client path
        if (-not $baseUrl.EndsWith("/BC") -and -not $baseUrl.EndsWith("/BC/")) {
             $baseUrl = $baseUrl.TrimEnd('/') + "/BC/"
        } elseif (-not $baseUrl.EndsWith("/")) {
             $baseUrl = $baseUrl + "/"
        }

        # For Container, ensure tenant parameter is present
        if ($configuration.serverType -eq 'Container' -and $baseUrl -notmatch "tenant=") {
             $baseUrl = $baseUrl + "?tenant=default"
        }

        $bcCredentials = Get-BcConfigurationCredentialValues -configuration $configuration
        $user = $bcCredentials.User
        $password = $bcCredentials.Password


        Write-Host "Running tests against $baseUrl" -ForegroundColor Cyan
        
        $previousBcUser = $env:BC_USER
        $previousBcPassword = $env:BC_PASSWORD
        # Replay uses the Playwright version bundled in its npm package.
        Push-Location -LiteralPath $bcReplayPackageRoot -ErrorAction Stop
        try {
            $env:BC_USER = $user
            $env:BC_PASSWORD = $password
            for ($batchIndex = 0; $batchIndex -lt $ReplayPatterns.Count; $batchIndex++) {
                $batchResults = $ResultsPath
                if ($ReplayPatterns.Count -gt 1) {
                    $batchResults = New-BcPageScriptResultsSubdirectory -ValidatedRoot $ResultsPath -Name "batch-$($batchIndex + 1)"
                }
                $replayArgs = @(
                    "-Tests", $ReplayPatterns[$batchIndex],
                    "-StartAddress", $baseUrl,
                    "-Authentication", "UserPassword",
                    "-UserNameKey", "BC_USER",
                    "-PasswordKey", "BC_PASSWORD",
                    "-ResultDir", [Management.Automation.WildcardPattern]::Escape($batchResults)
                )
                if ($settingsJSON.pageScriptTestHeaded) {
                    $replayArgs += "-Headed"
                }
                try {
                    # Preserve normal replay output and keep child PowerShell
                    # exception decoration out of the operation diagnostics.
                    $global:LASTEXITCODE = 0
                    & replay @replayArgs 2>$null
                    $replayExitCode = $LASTEXITCODE
                } catch {
                    $replayExitCode = $LASTEXITCODE
                    if ($replayExitCode -eq 0) {
                        throw (New-BcExpectedFailure -Stage 'page script replay' -Message (
                            "Replay could not complete for '$($configuration.name)'. Check the replay output and inspect '$batchResults' for partial results before retrying."))
                    }
                }
                if ($replayExitCode -ne 0) {
                    throw (New-BcExpectedFailure -Stage 'page script replay' -Message (
                        "Page script tests failed for '$($configuration.name)' (replay exit code $replayExitCode). Check the Playwright output and page script test results in '$batchResults' before retrying."))
                }
            }
        } finally {
            Pop-Location
            $env:BC_USER = $previousBcUser
            $env:BC_PASSWORD = $previousBcPassword
            $password = $null
            $bcCredentials = $null
        }

    }
}
