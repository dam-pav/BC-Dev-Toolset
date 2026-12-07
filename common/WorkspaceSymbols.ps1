function Test-SymbolPathWithinRoot {
    param([string] $Root, [string] $Path)

    $relative = [IO.Path]::GetRelativePath($Root, $Path)
    return -not ([IO.Path]::IsPathRooted($relative) -or $relative -eq '..' -or
        $relative.StartsWith('..' + [IO.Path]::DirectorySeparatorChar))
}

function Assert-SymbolPathWithoutLinks {
    param([string] $ValidatedPath)

    # Windows normalizes some reserved names into device paths. In addition, existing
    # links could redirect reads or allow two distinct cache paths to alias.
    $volumeRoot = [IO.Path]::GetPathRoot($ValidatedPath)
    $devicePrefix = $ValidatedPath -match '^[\\/]{2}[?.][\\/]'
    $reservedComponent = $volumeRoot -and $ValidatedPath.Substring($volumeRoot.Length) -match (
        '[:]|[ .](?:[\\/]|$)|(?:^|[\\/])(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:[\\/.]|$)')
    if ($IsWindows -and ($devicePrefix -or $reservedComponent)) {
        $failure = New-BcExpectedFailure -Stage 'symbol download paths' -Message 'The symbol operation requires ordinary directories and files. Windows device paths and alternate data streams are unsupported.'
        $failure.Data['UnsafeSymbolPath'] = $true
        throw $failure
    }
    for ($path = $ValidatedPath; $path; $path = [IO.Path]::GetDirectoryName($path)) {
        try { $item = Get-Item -LiteralPath $path -Force -ErrorAction Stop }
        catch [Management.Automation.ItemNotFoundException] { continue }
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            $failure = New-BcExpectedFailure -Stage 'symbol download paths' -Message (
                "Symbol download cannot use '$ValidatedPath' because '$path' is a link or junction. Configure a physical app or package cache path and retry.")
            $failure.Data['UnsafeSymbolPath'] = $true
            throw $failure
        }
    }
}

function Read-SymbolFolderSettings {
    param([string] $ValidatedFolder)

    $file = [IO.Path]::GetFullPath([IO.Path]::Combine($ValidatedFolder, '.vscode', 'settings.json'))
    if (-not (Test-SymbolPathWithinRoot -Root $ValidatedFolder -Path $file)) { throw 'Folder settings escaped the app root.' }
    Assert-SymbolPathWithoutLinks -ValidatedPath $file
    if (Test-Path -LiteralPath $file -PathType Leaf -ErrorAction Stop) {
        Get-Content -LiteralPath $file -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
    }
}

function Get-WorkspaceSymbolTarget {
    param($Manifest, $Settings)

    $targetType = if (Test-AppHasTestDependencies -appJSON $Manifest) { 'Test' } else { 'Dev' }
    $release = if ($Manifest.application) { [string]$Manifest.application } else { [string]$Manifest.platform }
    $baseline = if ($release) { ConvertTo-BcReleaseVersion -Value $release -SettingName 'app.json application or platform' }
    $targets = @($Settings.configurations | Where-Object {
        $_.serverType -eq 'Container' -and $_.targetType -eq $targetType -and
        -not [string]::IsNullOrWhiteSpace($_.container)
    } | ForEach-Object {
        $platform = if ($_.platform) { ConvertTo-BcReleaseVersion -Value ([string]$_.platform) -SettingName 'Container platform' } else { $baseline }
        [pscustomobject]@{ Configuration = $_; Platform = $platform }
    })
    $candidates = @($targets | Where-Object { -not $baseline -or $_.Platform -eq $baseline })
    if (-not $candidates.Count -and $targetType -eq 'Dev' -and $baseline) {
        # A newer target can be the primary Dev container. Newer Test targets are compatibility targets.
        $candidates = @($targets | Where-Object { $_.Platform -gt $baseline })
    }
    if ($candidates.Count -ne 1) {
        $selectionDetail = if ($candidates.Count) { 'The mapping is ambiguous.' } else { 'No matching target was found.' }
        $platformGuidance = if ($targetType -eq 'Test') { 'Keep one Test target at the app baseline.' } else { 'Keep one Dev target at the app baseline or a single newer Dev target.' }
        throw (New-BcExpectedFailure -Stage 'symbol target selection' -Message (
            "App '$($Manifest.name)' needs one matching $targetType Container configuration. $selectionDetail " +
            "Check the targetType, container name and platform in BC Dev Toolset settings. $platformGuidance Symbol downloads and package cache writes were not started."))
    }
    $configuration = $candidates[0].Configuration
    if ($configuration.container -notmatch '^[a-zA-Z0-9][a-zA-Z0-9_.-]*$') {
        throw (New-BcExpectedFailure -Stage 'symbol target selection' -Message (
            "App '$($Manifest.name)' has an invalid $targetType container name. Correct the container name in BC Dev Toolset settings and retry. Symbol downloads and package cache writes were not started."))
    }
    return $configuration
}

function Get-WorkspaceSymbolDownloads {
    param([string] $ScriptRoot, [string] $WorkspaceRoot, $Workspace, $Settings, [switch] $FolderMode)

    $workspaceSettings = $Workspace.settings
    $roots = @($Workspace.folders | ForEach-Object {
        Resolve-WorkspaceFolderPath -scriptPath $ScriptRoot -folderPath ([string]$_.path)
    } | Where-Object { $_ } | Select-Object -Unique)
    if ($FolderMode) {
        $workspaceSettings = Read-SymbolFolderSettings -ValidatedFolder $WorkspaceRoot
        $rootManifest = [IO.Path]::Combine($WorkspaceRoot, 'app.json')
        Assert-SymbolPathWithoutLinks -ValidatedPath $rootManifest
        if (-not (Test-Path -LiteralPath $rootManifest -PathType Leaf)) {
            # Match the build operation's folder-mode discovery when no AL root is open.
            $roots = @(Get-ChildItem -LiteralPath $WorkspaceRoot -Filter 'app.json' -File -Recurse -ErrorAction Stop |
                ForEach-Object DirectoryName | Where-Object { Test-SymbolPathWithinRoot -Root $WorkspaceRoot -Path $_ })
        }
    }

    $sourcesByCache = @{}
    $workspaceAppsById = @{}
    $downloads = [Collections.Generic.List[object]]::new()
    foreach ($root in $roots) {
        $manifestPath = [IO.Path]::GetFullPath([IO.Path]::Combine($root, 'app.json'))
        if (-not (Test-SymbolPathWithinRoot -Root $root -Path $manifestPath)) { throw 'App manifest escaped its project root.' }
        Assert-SymbolPathWithoutLinks -ValidatedPath $manifestPath
        if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf -ErrorAction Stop)) { continue }

        $manifest = Get-Content -LiteralPath $manifestPath -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
        $target = Get-WorkspaceSymbolTarget -Manifest $manifest -Settings $Settings
        $tenant = if ([string]::IsNullOrWhiteSpace($target.tenant)) { 'default' } else { [string]$target.tenant }
        $folderSettings = Read-SymbolFolderSettings -ValidatedFolder $root
        $configuredCachePaths = if ($folderSettings.PSObject.Properties['al.packageCachePath']) {
            $folderSettings.'al.packageCachePath'
        } else { $workspaceSettings.'al.packageCachePath' }
        # AL uses the first path for downloads and consults all configured paths to resolve symbols.
        $configuredCachePaths = @($configuredCachePaths)
        if (-not $configuredCachePaths.Count -or [string]::IsNullOrWhiteSpace([string]$configuredCachePaths[0])) {
            $configuredCachePaths = @('.alpackages')
        }
        $cachePaths = @(foreach ($path in $configuredCachePaths) {
            if ($path -isnot [string] -or $path -match '^[\\/]{2}[?.][\\/]') {
                throw (New-BcExpectedFailure -Stage 'symbol download paths' -Message (
                    "Invalid al.packageCachePath for app '$($manifest.name)'. Use a filesystem directory. Symbol downloads and package cache writes were not started."))
            }
            if ([string]::IsNullOrWhiteSpace($path)) { continue }
            $validatedCache = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($path, $root))
            # Fully qualified cache settings explicitly authorize that directory. Relative settings
            # are valid within the AL project or workspace, including a sibling cache in the workspace.
            if (-not [IO.Path]::IsPathFullyQualified($path) -and
                -not (Test-SymbolPathWithinRoot -Root $root -Path $validatedCache) -and
                -not (Test-SymbolPathWithinRoot -Root $WorkspaceRoot -Path $validatedCache)) {
                throw (New-BcExpectedFailure -Stage 'symbol download paths' -Message (
                    "Relative al.packageCachePath for app '$($manifest.name)' escapes its workspace and project roots. Set a path inside either root or specify the intended absolute cache directory. Symbol downloads and package cache writes were not started."))
            }
            Assert-SymbolPathWithoutLinks -ValidatedPath $validatedCache
            if (Test-Path -LiteralPath $validatedCache -PathType Leaf -ErrorAction Stop) {
                throw (New-BcExpectedFailure -Stage 'symbol download paths' -Message (
                    "The al.packageCachePath for app '$($manifest.name)' points to a file. Configure a directory and retry. Symbol downloads and package cache writes were not started."))
            }
            $validatedCache
        })
        foreach ($cache in $cachePaths) {
            $other = $sourcesByCache[$cache]
            if ($other -and ($other.Container -ne $target.container -or $other.Tenant -cne $tenant)) {
                throw (New-BcExpectedFailure -Stage 'symbol download paths' -Message (
                    "The symbol cache '$cache' is shared by apps using different containers or tenants. " +
                    "App '$($other.App)' uses '$($other.Container)' and app '$($manifest.name)' uses '$($target.container)'. " +
                    'Configure separate al.packageCachePath directories and retry. Symbol downloads and package cache writes were not started.'))
            }
            $sourcesByCache[$cache] = @{ App = $manifest.name; Container = $target.container; Tenant = $tenant }
        }
        $downloads.Add([pscustomobject]@{
            Manifest = $manifest
            Target = $target
            Tenant = $tenant
            Cache = $cachePaths[0]
            RequiredPackages = @()
        })
        $appId = [guid]::Empty
        if ([guid]::TryParse([string]$manifest.Id, [ref]$appId) -and $appId -ne [guid]::Empty) {
            # The workspace build rejects duplicate IDs, so they cannot supply a local dependency.
            if ($workspaceAppsById.ContainsKey($appId)) {
                $workspaceAppsById[$appId] = $null
            } else {
                $workspaceAppsById[$appId] = $manifest
            }
        }
    }
    if (-not $sourcesByCache.Count) {
        throw (New-BcExpectedFailure -Stage 'symbol download planning' -Message (
            'No AL apps with an app.json file were found. Open an AL workspace and retry. Symbol downloads and package cache writes were not started.'))
    }

    foreach ($download in $downloads) {
        $download.RequiredPackages = @(Get-WorkspaceRequiredSymbolPackages -Manifest $download.Manifest -WorkspaceAppsById $workspaceAppsById)
        $download
    }
}

function Get-WorkspaceRequiredSymbolPackages {
    param($Manifest, [hashtable] $WorkspaceAppsById)

    # Each project needs the external symbols of its local dependencies in its own target cache.
    $pendingApps = [Collections.Generic.Queue[object]]::new()
    $visitedAppIds = [Collections.Generic.HashSet[guid]]::new()
    $appId = [guid]::Empty
    if ([guid]::TryParse([string]$Manifest.Id, [ref]$appId) -and $appId -ne [guid]::Empty) {
        [void]$visitedAppIds.Add($appId)
    }
    $pendingApps.Enqueue($Manifest)
    while ($pendingApps.Count) {
        $app = $pendingApps.Dequeue()
        Get-RequiredSymbolPackages -Manifest $app -ExcludeDependencies
        foreach ($dependency in $app.dependencies) {
            if ($null -eq $dependency) { continue }
            $localApp = Find-CompatibleWorkspaceSymbolApp -Dependency $dependency -DeclaringApp $app -WorkspaceAppsById $WorkspaceAppsById
            if ($localApp) {
                if ($visitedAppIds.Add([guid]$localApp.Id)) { $pendingApps.Enqueue($localApp) }
                continue
            }
            $dependency
        }
    }
}

function Find-CompatibleWorkspaceSymbolApp {
    param($Dependency, $DeclaringApp, [hashtable] $WorkspaceAppsById)

    $dependencyId = if ($Dependency.Id) { $Dependency.Id } else { $Dependency.AppId }
    $appId = [guid]::Empty
    if (-not $Dependency.Publisher -or -not $Dependency.Name -or
        -not [guid]::TryParse([string]$dependencyId, [ref]$appId)) { return }

    $localApp = $WorkspaceAppsById[$appId]
    $localVersion = $null
    $minimumVersion = $null
    if ($localApp -and -not [object]::ReferenceEquals($localApp, $DeclaringApp) -and
        $localApp.Publisher -eq $Dependency.Publisher -and $localApp.Name -eq $Dependency.Name -and
        [version]::TryParse([string]$localApp.Version, [ref]$localVersion) -and
        [version]::TryParse([string]$Dependency.Version, [ref]$minimumVersion) -and $localVersion -ge $minimumVersion) {
        $localApp
    }
}

function Get-RequiredSymbolPackages {
    param($Manifest, [switch] $ExcludeDependencies)

    if ($Manifest.platform) {
        [pscustomobject]@{ Id = '8874ed3a-0643-4247-9ced-7a7002f7135d'; Publisher = 'Microsoft'; Name = 'System'; Version = $Manifest.platform }
    }
    if ($Manifest.application) {
        [pscustomobject]@{ Id = 'c1335042-3002-4257-bf8a-75c898ccb1b8'; Publisher = 'Microsoft'; Name = 'Application'; Version = $Manifest.application }
    }
    if ($Manifest.test) {
        [pscustomobject]@{ Publisher = 'Microsoft'; Name = 'Test'; Version = $Manifest.test }
    }
    if (-not $ExcludeDependencies) {
        $Manifest.dependencies | Where-Object { $null -ne $_ }
    }
}

function Get-DownloadedSymbolManifest {
    param([string] $ValidatedAlToolPath, [string] $PackagePath)

    $PSNativeCommandUseErrorActionPreference = $false
    $LASTEXITCODE = 0
    # Inspect the package with Microsoft's tool. Native output may contain backend data.
    $output = @(& $ValidatedAlToolPath GetPackageManifest $PackagePath 2>&1)
    if ($LASTEXITCODE -ne 0) {
        $errorDetails = [InvalidOperationException]::new('ALTool could not read the package manifest.')
        $errorDetails.Data['AlToolExitCode'] = $LASTEXITCODE
        throw $errorDetails
    }
    return ($output -join "`n") | ConvertFrom-Json -ErrorAction Stop
}

function Get-SymbolFailureDetail {
    param([Exception] $Exception)

    for ($cause = $Exception; $cause; $cause = $cause.InnerException) {
        if ($null -ne $cause.Data['AlToolExitCode']) { return "Microsoft ALTool exited with code $($cause.Data['AlToolExitCode'])." }
        if ($cause -is [UnauthorizedAccessException]) { return 'Access to a local path was denied.' }
        foreach ($candidate in @($cause.Response.StatusCode, $cause.StatusCode)) {
            $status = 0
            if ($candidate -is [Net.HttpStatusCode]) { $status = [int]$candidate }
            elseif (-not [int]::TryParse([string]$candidate, [ref]$status)) { continue }
            if ($status -ge 400 -and $status -le 599) { return "The developer endpoint returned HTTP $status." }
        }
    }
    return "The underlying cause could not be determined (error code $($Exception.HResult))."
}

function Save-WorkspaceAppSymbols {
    param($Download, [string] $ValidatedAlToolPath, [int] $CompletedApps)

    $appName = $Download.Manifest.name
    $container = $Download.Target.container
    $cache = $Download.Cache
    $stage = 'credential resolution'
    $published = 0
    $cacheMayHaveBeenCreated = $false
    $ownsStage = $false
    $failed = $false
    $requestDescription = ''
    try {
        $requests = [Collections.Generic.Queue[object]]::new()
        foreach ($request in $Download.RequiredPackages) {
            $requests.Enqueue(@{ Reference = $request; Declared = $true })
        }
        Write-Host "Downloading symbols for '$appName' from container '$container'." -ForegroundColor Blue
        if (-not $requests.Count) { return }
        $parameters = @{ containerName = $container; tenant = [Uri]::EscapeDataString($Download.Tenant) }
        if ($Download.Target.authentication -ne 'Windows') {
            $parameters.credential = Get-BcConfigurationCredential -configuration $Download.Target
        }
        $stage = 'cache staging'
        Assert-SymbolPathWithoutLinks -ValidatedPath $cache
        $stageName = '.bc-dev-toolset-symbols-' + [guid]::NewGuid().ToString('N')
        $stagingPath = [IO.Path]::GetFullPath([IO.Path]::Combine($cache, $stageName))
        if ([IO.Path]::GetRelativePath($cache, $stagingPath) -cne $stageName) { throw 'Staging path escaped the symbol cache.' }
        $cacheMayHaveBeenCreated = -not (Test-Path -LiteralPath $cache -PathType Container -ErrorAction Stop)
        [IO.Directory]::CreateDirectory($stagingPath) | Out-Null
        $ownsStage = $true

        $packages = @{}
        $destinations = @{}
        while ($requests.Count) {
            $required = $requests.Dequeue()
            $request = $required.Reference
            $stage = 'symbol dependency validation'
            $requestedVersion = [version]$request.Version
            $requestedId = if ($request.Id) { ([guid]$request.Id).ToString() } elseif ($request.appId) { ([guid]$request.appId).ToString() }
            $identity = if ($requestedId) { $requestedId } else { "$($request.Publisher)/$($request.Name)" }
            if (-not $requestedVersion -or -not $request.Publisher -or -not $request.Name) { throw 'Missing symbol dependency metadata.' }
            if ($packages.ContainsKey($identity) -and $packages[$identity].Version -ge $requestedVersion) { continue }

            $packageLabel = if ($required.Declared) { "'$($request.Name)' from '$($request.Publisher)'" }
                elseif ($requestedId) { "app ID '$requestedId'" }
                else { 'a transitive app' }
            $requestDescription = "Required symbol: $packageLabel, minimum version $requestedVersion. "
            $stage = 'symbol package download'
            $downloadPath = [IO.Path]::Combine($stagingPath, "$([guid]::NewGuid().ToString('N')).app")
            # Keep each lookup on one terminal line, including names from downloaded dependency manifests.
            $unsafeDisplayCharacters = '[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]'
            $displayName = [string]$request.Name -replace $unsafeDisplayCharacters, '?'
            $displayPublisher = [string]$request.Publisher -replace $unsafeDisplayCharacters, '?'
            Write-Host "Looking up '$displayName' from '$displayPublisher' (minimum version $requestedVersion)." -ForegroundColor Gray
            # The helper can write backend exception text to the host before throwing. Only report reviewed diagnostics.
            Get-BcContainerApp @parameters -publisher $request.Publisher -appName $request.Name `
                -appVersion $requestedVersion.ToString() -appFile $downloadPath -ErrorAction Stop 3>$null 4>$null 5>$null 6>$null | Out-Null
            Assert-SymbolPathWithoutLinks -ValidatedPath $downloadPath
            if (-not (Test-Path -LiteralPath $downloadPath -PathType Leaf -ErrorAction Stop) -or
                (Get-Item -LiteralPath $downloadPath -ErrorAction Stop).Length -eq 0) {
                throw (New-BcExpectedFailure -Stage $stage -Message 'The container did not return a symbol package.')
            }
            $stage = 'downloaded symbol validation'
            $package = Get-DownloadedSymbolManifest -ValidatedAlToolPath $ValidatedAlToolPath -PackagePath $downloadPath
            $version = [version]$package.Version
            $packageId = ([guid]($package.Id ?? $package.AppId)).ToString()
            if (-not $version -or $version -lt $requestedVersion -or
                ($requestedId -and $packageId -ne $requestedId) -or
                $package.Publisher -ne $request.Publisher -or $package.Name -ne $request.Name) {
                throw (New-BcExpectedFailure -Stage $stage -Message 'The container returned a package with a different identity or a lower version than requested.')
            }
            $packages[$identity] = [pscustomobject]@{ File = $downloadPath; Version = $version; Package = $package; Id = $packageId }
            foreach ($dependency in @(Get-RequiredSymbolPackages -Manifest $package)) {
                $requests.Enqueue(@{ Reference = $dependency; Declared = $false })
            }
        }

        $stage = 'cache destination validation'
        foreach ($entry in $packages.Values) {
            $package = $entry.Package
            $fileName = "$($package.Publisher)_$($package.Name)_$($entry.Version).app".Split([IO.Path]::GetInvalidFileNameChars()) -join ''
            $destination = [IO.Path]::GetFullPath([IO.Path]::Combine($cache, $fileName))
            if ([IO.Path]::GetRelativePath($cache, $destination) -cne $fileName) {
                throw 'The downloaded package name is unsafe.'
            }
            if ($destinations.ContainsKey($destination)) {
                if ($destinations[$destination].Package.Id -eq $entry.Id) { continue }
                throw (New-BcExpectedFailure -Stage $stage -Message 'Two downloaded symbol packages would have the same cache filename with different app IDs.')
            }
            Assert-SymbolPathWithoutLinks -ValidatedPath $destination
            if (Test-Path -LiteralPath $destination -PathType Container -ErrorAction Stop) {
                throw (New-BcExpectedFailure -Stage $stage -Message 'A directory has the same name as a downloaded package. Move the conflicting directory before retrying.')
            }
            $replace = Test-Path -LiteralPath $destination -PathType Leaf -ErrorAction Stop
            if ($replace) {
                $existing = Get-DownloadedSymbolManifest -ValidatedAlToolPath $ValidatedAlToolPath -PackagePath $destination
                if (([guid]($existing.Id ?? $existing.AppId)).ToString() -ne $entry.Id) {
                    throw (New-BcExpectedFailure -Stage $stage -Message 'An existing package with a different app ID would be overwritten. Move the conflicting package before retrying.')
                }
            }
            $destinations[$destination] = @{ Package = $entry; Replace = $replace }
        }
        $stage = 'cache update'
        foreach ($destination in ($destinations.Keys | Sort-Object)) {
            $entry = $destinations[$destination]
            Assert-SymbolPathWithoutLinks -ValidatedPath $destination
            # A package created by another process during staging must not be overwritten.
            [IO.File]::Move($entry.Package.File, $destination, $entry.Replace)
            $published++
        }
    } catch {
        $failed = $true
        $detail = if ($_.Exception.Data['BcDevToolsetExpectedFailure']) { $_.Exception.Message } else { Get-SymbolFailureDetail -Exception $_.Exception }
        $recovery = if ($stage -eq 'credential resolution') {
            'Check the container authentication and run Configure stored credentials if needed.'
        } elseif ($stage -like 'cache*') {
            'Check al.packageCachePath, available disk space and write permissions. Inspect the cache before retrying.'
        } else {
            'Check that the container is running and its developer services, tenant and credentials are valid. Verify the dependency publisher, name and required version against the apps available in that container.'
        }
        $cacheState = if ($cacheMayHaveBeenCreated) { ' A new cache directory may remain.' } else { '' }
        if ($stage -eq 'cache update') { $cacheState += ' The outcome of the last cache write could not be verified.' }
        $packageContext = if ($stage -in 'symbol package download', 'downloaded symbol validation') { $requestDescription } else { '' }
        throw (New-BcExpectedFailure -Stage $stage -Message (
            "Could not download symbols for app '$appName' from container '$container'. $packageContext$detail $recovery " +
            "Completed apps: $CompletedApps. Packages written for this app: $published.$cacheState Check the package cache before retrying. Remaining apps were not processed."))
    } finally {
        if ($ownsStage) {
            try {
                Assert-SymbolPathWithoutLinks -ValidatedPath $stagingPath
                Remove-Item -LiteralPath $stagingPath -Recurse -Force -ErrorAction Stop
            } catch {
                $cleanup = "Could not remove temporary symbols at '$stagingPath'. Verify or remove this staging directory before retrying. Packages written for '$appName': $published."
                if (-not $failed) { throw (New-BcExpectedFailure -Stage 'symbol staging cleanup' -Message $cleanup) }
                Write-Warning $cleanup
            }
        }
    }
    Write-Host "Downloaded $published symbol package(s) for '$appName'." -ForegroundColor Green
}
