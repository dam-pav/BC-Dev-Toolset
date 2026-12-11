. (Join-Path $PSScriptRoot 'PublishingDiagnostics.ps1')

function Invoke-ConfiguredContainerDocker {
    param([string[]] $DockerArguments)

    $ErrorActionPreference = 'Stop'
    $PSNativeCommandUseErrorActionPreference = $false
    $stage = 'Docker container readiness'
    $step = switch ($DockerArguments[1]) {
        'inspect' { 'container inspection' }
        'start' { 'container start' }
        'restart' { 'container restart' }
        default { 'engine inspection' }
    }
    $recovery = 'Check the active Docker context and inspect the target container state before retrying.'
    try { $output = & docker @DockerArguments 2>&1 }
    catch { throw (New-BcExpectedFailure -Stage $stage -Message "Could not invoke Docker for $step. $recovery") }
    if ($LASTEXITCODE -ne 0) {
        $exitCode = $LASTEXITCODE
        $missing = $step -eq 'container inspection' -and @($output | Where-Object {
            [string]$_ -match '^\s*(?:Error response from daemon: )?No such (?:container|object)(?::.*)?\s*$'
        }).Count -gt 0
        $reason = if ($missing) { ' Docker reported that the configured container is missing.' } else { '' }
        $failure = New-BcExpectedFailure -Stage $stage -Message "Docker $step failed (exit code $exitCode).$reason $recovery"
        $failure.Data['DockerContainerMissing'] = $missing
        throw $failure
    }
    return ($output -join "`n")
}

function Get-ConfiguredContainerState {
    param([string] $ContainerName)

    $json = Invoke-ConfiguredContainerDocker -DockerArguments @('container', 'inspect', '--format', '{"Name":{{json .Name}},"State":{{json .State}}}', '--', $ContainerName)
    $container = $json | ConvertFrom-Json -ErrorAction Stop
    if ($container.Name -cne "/$ContainerName") {
        throw (New-BcExpectedFailure -Stage 'Docker container readiness' -Message (
            "Docker did not resolve the exact configured container name '$ContainerName'. Check the container name and active Docker context before retrying. No start or restart was requested using the mismatched identity."))
    }
    if ([string]::IsNullOrWhiteSpace($container.State.Status)) {
        throw (New-BcExpectedFailure -Stage 'Docker container readiness' -Message (
            "Docker did not report the state of '$ContainerName'. Check the active Docker context and inspect the container before retrying."))
    }
    return $container.State
}

function Ensure-ConfiguredContainers {
    param(
        $SettingsJSON,
        [ValidateRange(0, 600)] [int] $TimeoutSeconds = 120,
        [switch] $SkipMissing,
        [switch] $SkipBcDataProvisioning,
        [switch] $RequireRunningOnly,
        [switch] $SkipUnavailable,
        [ref] $ReadyContainerNames
    )

    if ($null -ne $ReadyContainerNames) { $ReadyContainerNames.Value = @() }
    # Validate every target before issuing Docker commands. Reject option-like values.
    $names = @($SettingsJSON.configurations | Where-Object { $_.serverType -eq 'Container' } |
        ForEach-Object {
            $name = ([string]$_.container).Trim()
            if ($name -ne '') {
                if ($name -notmatch '^[a-zA-Z0-9][a-zA-Z0-9_.-]*$') {
                    throw (New-BcExpectedFailure -Stage 'Docker container readiness' -Message (
                        "Container configuration '$($_.name)' requires a valid, non-empty container name. Correct its container setting before retrying. No containers were started or restarted."))
                }
                $name
            }
        } | Select-Object -Unique)
    if ($names.Count -eq 0) {
        Write-Host 'No configured container names found. Nothing to start.'
        return
    }

    $dockerOS = Invoke-ConfiguredContainerDocker -DockerArguments @('info', '--format', '{{.OSType}}')
    if ($dockerOS.Trim() -ne 'windows') {
        throw (New-BcExpectedFailure -Stage 'Docker container readiness' -Message (
            'The active Docker engine did not report Windows container mode. Start Docker in Windows container mode and check the active context. No containers were started or restarted.'))
    }

    $failed = @()
    $failureDetails = @()
    $ready = @()
    foreach ($name in $names) {
        Write-Host "Checking container '$name'..."
        $action = 'None'
        try {
            try {
                $state = Get-ConfiguredContainerState -ContainerName $name
            } catch {
                if ($SkipMissing -and ($_.Exception.Data['DockerContainerMissing'] -or
                    $_.Exception.Message -in @('No such container', 'No such object'))) {
                    Write-Host "Container '$name': missing; skipped."
                    continue
                }
                throw
            }
            $before = "$($state.Status)/$($state.Health.Status)"
            if ($state.Status -in @('created', 'exited')) {
                $action = 'Start'
                $null = Invoke-ConfiguredContainerDocker -DockerArguments @('container', 'start', '--', $name)
            } elseif (-not $RequireRunningOnly -and $state.Status -eq 'running' -and $state.Health.Status -eq 'unhealthy') {
                $action = 'Restart'
                $null = Invoke-ConfiguredContainerDocker -DockerArguments @('container', 'restart', '--', $name)
            } elseif ($state.Status -notin @('running', 'restarting')) {
                $stateDetail = if ($state.Status -in @('paused', 'removing', 'dead')) { "Container state '$($state.Status)'" } else { 'The Docker container state' }
                throw (New-BcExpectedFailure -Stage 'Docker container readiness' -Message (
                    "$stateDetail requires manual recovery. Inspect the target in Docker before retrying."))
            }

            $timer = [System.Diagnostics.Stopwatch]::StartNew()
            do {
                $state = Get-ConfiguredContainerState -ContainerName $name
                $health = [string]$state.Health.Status
                if ($state.Status -eq 'running' -and ($RequireRunningOnly -or $health -eq '' -or $health -eq 'healthy')) {
                    Write-Host "Container '$name': before=$before; action=$action; after=$($state.Status)/$health; ready."
                    if ($RequireRunningOnly) {
                        # SQL restore may be repairing an absent database/stopped BC service.
                        # This confirms container availability only, never BC/application readiness.
                        Write-Host "Container '$name': running for database recovery; BC health and app provisioning deferred."
                        break
                    }
                    foreach ($configuration in @($SettingsJSON.configurations | Where-Object { $_.serverType -eq 'Container' -and $_.container -eq $name })) {
                        if (-not $SkipBcDataProvisioning -and $null -ne $configuration.bcData) {
                            . (Join-Path $PSScriptRoot 'BcDataMgt.ps1')
                            Sync-ConfiguredBcData -ToolsetRoot (Split-Path -Parent $PSScriptRoot) -Configuration $configuration
                        }
                    }
                    break
                }
                if ($timer.Elapsed.TotalSeconds -ge $TimeoutSeconds) {
                    $knownStatus = if ($state.Status -in @('created', 'running', 'paused', 'restarting', 'removing', 'exited', 'dead')) { $state.Status } else { 'unknown' }
                    $knownHealth = if ($health -in @('starting', 'healthy', 'unhealthy', 'none', '')) { $health } else { 'unknown' }
                    throw (New-BcExpectedFailure -Stage 'Docker container readiness' -Message (
                        "Readiness timed out after $TimeoutSeconds seconds (state=$knownStatus/$knownHealth). Check the container health and startup logs before retrying."))
                }
                Start-Sleep -Seconds 2
            } while ($true)
            $ready += $name
        } catch {
            $failed += $name
            $detail = if ($_.Exception.Data['BcDevToolsetExpectedFailure']) { $_.Exception.Message } else {
                'Container readiness could not be verified. Inspect the active Docker context and target state before retrying.'
            }
            $failureDetails += "$($name): $detail"
            Write-Host "Container '$name': action=$action; failed: $detail"
        }
    }
    if ($null -ne $ReadyContainerNames) { $ReadyContainerNames.Value = @($ready) }
    if ($failed.Count -gt 0 -and -not $SkipUnavailable) {
        throw (New-BcExpectedFailure -Stage 'Docker container readiness' -Message (
            "Configured containers not ready: $($failed -join ', '). $($failureDetails -join ' ') Create missing containers separately and inspect any attempted starts or restarts before retrying."))
    }
    if ($failed.Count -gt 0) {
        Write-Host "Unavailable containers excluded: $($failed -join ', '). Recover them and rerun the operation to include them." -ForegroundColor Yellow
    }
}
