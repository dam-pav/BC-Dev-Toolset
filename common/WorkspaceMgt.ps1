. (Join-Path $PSScriptRoot 'BackupMgt.ps1')
. (Join-Path $PSScriptRoot 'TestTargets.ps1')

function Get-HostHelperFolder {
    param(
        [Parameter(Mandatory=$true)]
        [PSObject] $settingsJSON
    )

    $defaultPath = 'C:\ProgramData\BcContainerHelper'
    if (-not [string]::IsNullOrWhiteSpace($env:BCDEVTOOLSET_HOST_HELPER_FOLDER)) {
        return $env:BCDEVTOOLSET_HOST_HELPER_FOLDER
    }

    if ($null -ne $settingsJSON.hostHelperFolder -and -not [string]::IsNullOrWhiteSpace($settingsJSON.hostHelperFolder)) {
        return $settingsJSON.hostHelperFolder
    }

    return $defaultPath
}

function Get-ShortcutMode {
    param(
        [Parameter(Mandatory=$true)]
        [PSObject] $settingsJSON
    )

    $defaultMode = 'None'
    if (-not [string]::IsNullOrWhiteSpace($env:BCDEVTOOLSET_SHORTCUTS)) {
        return $env:BCDEVTOOLSET_SHORTCUTS
    }

    if ($null -ne $settingsJSON.shortcuts -and -not [string]::IsNullOrWhiteSpace($settingsJSON.shortcuts)) {
        return $settingsJSON.shortcuts
    }

    return $defaultMode
}

function Get-BcConfigurationCredential {
    param(
        [Parameter(Mandatory=$true)]
        [PSObject] $configuration
    )

    return (Get-ConfigurationCredential -configuration $configuration -kind bc)
}

function Get-WorkspaceRootPath {
    param(
        [Parameter(Mandatory=$false)]
        [string] $scriptPath = '',
        [Parameter(Mandatory=$false)]
        [string] $WorkspacePath = ''
    )

    if (-not [string]::IsNullOrWhiteSpace($WorkspacePath)) {
        return Get-Item -LiteralPath $WorkspacePath
    }

    if ($Script:bcDevToolsetWorkspaceRootPath) {
        return Get-Item -LiteralPath $Script:bcDevToolsetWorkspaceRootPath
    }

    return Get-Item -LiteralPath (Get-Location).Path
}

function Get-OperationDefinitions {
    param(
        [Parameter(Mandatory=$true)]
        [string] $ScriptPath
    )

    $metadataPath = Join-Path (Join-Path $ScriptPath 'operations') 'operations.json'
    if (-not (Test-Path -LiteralPath $metadataPath)) {
        throw "Operation metadata file not found: $metadataPath"
    }

    $operations = @((Get-Content -LiteralPath $metadataPath -Raw | ConvertFrom-Json) | ForEach-Object { $_ })
    foreach ($operation in $operations) {
        if (-not [string]::IsNullOrWhiteSpace($operation.script)) {
            $operationPath = Join-Path $ScriptPath $operation.script
            if ($operation.PSObject.Properties['ScriptPath']) {
                $operation.ScriptPath = $operationPath
            } else {
                $operation | Add-Member -MemberType NoteProperty -Name ScriptPath -Value $operationPath
            }
        }

        if (-not $operation.PSObject.Properties['Text']) {
            $operation | Add-Member -MemberType NoteProperty -Name Text -Value $operation.title
        }
    }

    return $operations
}

function Resolve-SettingsPath {
    param(
        [Parameter(Mandatory=$true)]
        [string] $workspaceRootPath,
        [Parameter(Mandatory=$true)]
        [AllowEmptyString()]
        [string] $settingsPath
    )

    if ([string]::IsNullOrWhiteSpace($settingsPath)) {
        return ''
    }

    if ([System.IO.Path]::IsPathRooted($settingsPath)) {
        return $settingsPath
    }

    return Join-Path $workspaceRootPath $settingsPath
}

function Merge-Settings {
    param(
        [Parameter(Mandatory=$true)]
        [PSObject] $target,
        [Parameter(Mandatory=$true)]
        [PSObject] $source
    )

    foreach ($property in $source.PSObject.Properties) {
        if ($property.Name -eq 'configurations') {
            if ($null -eq $target.configurations) {
                $target | Add-Member -MemberType NoteProperty -Name configurations -Value @() -Force
            }
            foreach ($configuration in $property.Value) {
                $target.configurations = $target.configurations + $configuration
            }
        } else {
            $target | Add-Member -MemberType NoteProperty -Name $property.Name -Value $property.Value -Force
        }
    }
}

function Merge-SettingsFile {
    param(
        [Parameter(Mandatory=$true)]
        [PSObject] $target,
        [Parameter(Mandatory=$true)]
        [AllowEmptyString()]
        [string] $settingsPath
    )

    if ([string]::IsNullOrWhiteSpace($settingsPath) -or -not (Test-Path -LiteralPath $settingsPath)) {
        return
    }

    $settings = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json
    Merge-Settings -target $target -source $settings
}

function Resolve-WorkspaceFolderPath {
    param(
        [Parameter(Mandatory=$true)]
        [string] $scriptPath,
        [Parameter(Mandatory=$true)]
        [AllowEmptyString()]
        [string] $folderPath
    )

    if ([string]::IsNullOrWhiteSpace($folderPath)) {
        return $folderPath
    }

    $workspaceRootPath = Get-WorkspaceRootPath -scriptPath $scriptPath
    $candidatePath = if ([System.IO.Path]::IsPathRooted($folderPath)) {
        $folderPath
    } else {
        Join-Path $workspaceRootPath.FullName $folderPath
    }

    # Paths declared as workspace folders are explicitly authorized, including supported external folders.
    return [System.IO.Path]::GetFullPath($candidatePath)
}

function Get-WorkspaceOnPremAppPaths {
    param(
        [Parameter(Mandatory=$true)]
        [string] $scriptPath,
        [Parameter(Mandatory=$true)]
        [PSObject] $workspaceJSON
    )

    $onPremAppPaths = @()
    foreach ($workspaceFolderPath in $workspaceJSON.folders.path) {
        $resolvedAppPath = Resolve-WorkspaceFolderPath -scriptPath $scriptPath -folderPath $workspaceFolderPath
        $appFilename = Join-Path $resolvedAppPath 'app.json'
        if (-not (Test-Path -LiteralPath $appFilename -PathType Leaf)) {
            continue
        }

        $currentAppJSON = Get-Content -LiteralPath $appFilename -Raw | ConvertFrom-Json
        if ([string]$currentAppJSON.target -eq 'OnPrem') {
            $onPremAppPaths += $resolvedAppPath
        }
    }

    return $onPremAppPaths
}

function Get-AppArtifactType {
    param(
        [Parameter(Mandatory=$true)]
        [PSObject] $appJSON
    )

    $target = [string]$appJSON.target
    if ([string]::IsNullOrWhiteSpace($target) -or $target -eq 'Cloud') {
        return 'Sandbox'
    }
    if ($target -eq 'OnPrem') {
        return 'OnPrem'
    }
    throw "Unsupported app.json target '$target'. Expected Cloud or OnPrem."
}

function Get-WorkspaceArtifactType {
    param(
        [Parameter(Mandatory=$true)]
        [string] $scriptPath,
        [Parameter(Mandatory=$true)]
        [PSObject] $workspaceJSON,
        [Parameter(Mandatory=$true)]
        [PSObject] $appJSON
    )

    $artifactType = Get-AppArtifactType -appJSON $appJSON
    foreach ($folderPath in $workspaceJSON.folders.path) {
        $resolvedAppPath = Resolve-WorkspaceFolderPath -scriptPath $scriptPath -folderPath $folderPath
        $appFilename = Join-Path $resolvedAppPath 'app.json'
        if (-not (Test-Path -LiteralPath $appFilename -PathType Leaf)) { continue }
        $currentAppJSON = Get-Content -LiteralPath $appFilename -Raw | ConvertFrom-Json
        if ((Get-AppArtifactType -appJSON $currentAppJSON) -eq 'OnPrem') {
            $artifactType = 'OnPrem'
        }
    }
    return $artifactType
}

function Add-DefaultAssemblyProbingPath {
    param(
        [Parameter(Mandatory=$true)]
        [PSObject] $settings
    )

    $defaultPath = './.netpackages'
    $paths = @($settings.'al.assemblyProbingPaths' | Where-Object { $null -ne $_ })
    if ($paths -ccontains $defaultPath) {
        return $false
    }

    $settings | Add-Member -MemberType NoteProperty -Name 'al.assemblyProbingPaths' -Value @($paths + $defaultPath) -Force
    return $true
}

function Resolve-ContainedAssemblyPath {
    param(
        [Parameter(Mandatory=$true)]
        [string] $validatedRoot,
        [Parameter(Mandatory=$true)]
        [string[]] $segments
    )

    $candidatePath = $validatedRoot
    foreach ($segment in $segments) {
        if ([string]::IsNullOrWhiteSpace($segment) -or $segment -in @('.', '..') -or
            $segment.IndexOfAny([System.IO.Path]::GetInvalidFileNameChars()) -ge 0 -or $segment -match '[/\\]') {
            throw "Invalid assembly probing path segment '$segment'."
        }
        $candidatePath = Join-Path $candidatePath $segment
    }

    $resolvedPath = [System.IO.Path]::GetFullPath($candidatePath)
    $relativePath = [System.IO.Path]::GetRelativePath($validatedRoot, $resolvedPath)
    if ([System.IO.Path]::IsPathRooted($relativePath) -or $relativePath -eq '..' -or $relativePath.StartsWith("..$([System.IO.Path]::DirectorySeparatorChar)")) {
        throw "Assembly probing path '$resolvedPath' escapes the configured root."
    }

    return $resolvedPath
}

function Copy-DirectoryFromBcContainer {
    param(
        [Parameter(Mandatory=$true)]
        [string] $containerName,
        [Parameter(Mandatory=$true)]
        [string] $containerPath,
        [Parameter(Mandatory=$true)]
        [string] $localPath
    )

    $archiveName = "bcdevtoolset-$([guid]::NewGuid().ToString('N')).zip"
    $containerArchivePath = Join-Path 'C:\Windows\Temp' $archiveName
    $localArchivePath = Join-Path ([System.IO.Path]::GetTempPath()) $archiveName
    $stagingPath = "$localPath.bcdevtoolset-$([guid]::NewGuid().ToString('N'))"

    try {
        Invoke-ScriptInBcContainer -containerName $containerName -usesession:$false -ScriptBlock {
            param($sourcePath, $archivePath)
            if (-not (Test-Path -LiteralPath $sourcePath -PathType Container)) {
                throw "Container directory '$sourcePath' was not found."
            }

            Add-Type -AssemblyName System.IO.Compression
            $archiveStream = $null
            $archive = $null
            try {
                $archiveStream = [System.IO.FileStream]::new(
                    $archivePath,
                    [System.IO.FileMode]::Create,
                    [System.IO.FileAccess]::Write,
                    [System.IO.FileShare]::None)
                $archive = [System.IO.Compression.ZipArchive]::new(
                    $archiveStream,
                    [System.IO.Compression.ZipArchiveMode]::Create,
                    $false)

                $separator = [System.IO.Path]::DirectorySeparatorChar
                $sourcePathPrefix = $sourcePath.TrimEnd($separator) + $separator
                foreach ($file in Get-ChildItem -LiteralPath $sourcePath -File -Recurse) {
                    $relativePath = $file.FullName.Substring($sourcePathPrefix.Length).Replace($separator, '/')
                    $entry = $archive.CreateEntry($relativePath, [System.IO.Compression.CompressionLevel]::Fastest)
                    $sourceStream = $null
                    $entryStream = $null
                    try {
                        $sourceStream = [System.IO.FileStream]::new(
                            $file.FullName,
                            [System.IO.FileMode]::Open,
                            [System.IO.FileAccess]::Read,
                            ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete))
                        $entryStream = $entry.Open()
                        $sourceStream.CopyTo($entryStream)
                    } finally {
                        if ($null -ne $entryStream) { $entryStream.Dispose() }
                        if ($null -ne $sourceStream) { $sourceStream.Dispose() }
                    }
                }
            } finally {
                if ($null -ne $archive) { $archive.Dispose() }
                if ($null -ne $archiveStream) { $archiveStream.Dispose() }
            }
        } -ArgumentList $containerPath, $containerArchivePath

        Copy-FileFromBcContainer `
            -containerName $containerName `
            -containerPath $containerArchivePath `
            -localPath $localArchivePath
        Expand-Archive -LiteralPath $localArchivePath -DestinationPath $stagingPath -Force
        Sync-ExtractedAssemblyDirectory -sourcePath $stagingPath -destinationPath $localPath
    } finally {
        if (Test-Path -LiteralPath $localArchivePath) {
            Remove-Item -LiteralPath $localArchivePath -Force -ErrorAction SilentlyContinue
        }
        if (Test-Path -LiteralPath $stagingPath) {
            Remove-Item -LiteralPath $stagingPath -Recurse -Force -ErrorAction SilentlyContinue
        }
        try {
            Invoke-ScriptInBcContainer -containerName $containerName -usesession:$false -ScriptBlock {
                param($archivePath)
                Remove-Item -LiteralPath $archivePath -Force -ErrorAction SilentlyContinue
            } -ArgumentList $containerArchivePath
        } catch {
            Write-Host "Could not remove temporary container archive '$containerArchivePath': $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }
}

function Sync-ExtractedAssemblyDirectory {
    param(
        [Parameter(Mandatory=$true)]
        [string] $sourcePath,
        [Parameter(Mandatory=$true)]
        [string] $destinationPath
    )

    if (-not (Test-Path -LiteralPath $destinationPath -PathType Container)) {
        Move-Item -LiteralPath $sourcePath -Destination $destinationPath
        return
    }

    $sourceRelativePaths = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    foreach ($sourceFile in Get-ChildItem -LiteralPath $sourcePath -File -Recurse) {
        $relativePath = [System.IO.Path]::GetRelativePath($sourcePath, $sourceFile.FullName)
        $null = $sourceRelativePaths.Add($relativePath)
        $destinationFile = Join-Path $destinationPath $relativePath
        $destinationFolder = Split-Path -Parent $destinationFile
        if (-not (Test-Path -LiteralPath $destinationFolder -PathType Container)) {
            New-Item -ItemType Directory -Path $destinationFolder -Force | Out-Null
        }

        $copyRequired = -not (Test-Path -LiteralPath $destinationFile -PathType Leaf)
        if (-not $copyRequired) {
            $destinationInfo = Get-Item -LiteralPath $destinationFile
            $copyRequired = $destinationInfo.Length -ne $sourceFile.Length
            if (-not $copyRequired) {
                $copyRequired = (Get-FileHash -LiteralPath $destinationFile -Algorithm SHA256).Hash -ne
                    (Get-FileHash -LiteralPath $sourceFile.FullName -Algorithm SHA256).Hash
            }
        }

        if ($copyRequired) {
            try {
                Copy-Item -LiteralPath $sourceFile.FullName -Destination $destinationFile -Force -ErrorAction Stop
            } catch {
                throw "Assembly '$destinationFile' changed but is locked by another process. Close the AL language service or VS Code window using this probing path, then retry extraction. $($_.Exception.Message)"
            }
        }
    }

    foreach ($destinationFile in Get-ChildItem -LiteralPath $destinationPath -File -Recurse) {
        $relativePath = [System.IO.Path]::GetRelativePath($destinationPath, $destinationFile.FullName)
        if (-not $sourceRelativePaths.Contains($relativePath)) {
            try {
                Remove-Item -LiteralPath $destinationFile.FullName -Force -ErrorAction Stop
            } catch {
                Write-Host "Obsolete assembly '$($destinationFile.FullName)' is locked and could not be removed. It is no longer part of the extracted container contents." -ForegroundColor Yellow
            }
        }
    }

    Get-ChildItem -LiteralPath $destinationPath -Directory -Recurse |
        Sort-Object -Property FullName -Descending |
        ForEach-Object {
            if (@(Get-ChildItem -LiteralPath $_.FullName -Force).Count -eq 0) {
                Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue
            }
        }
}

function Sync-AppNetPackages {
    param(
        [Parameter(Mandatory=$true)]
        [string] $sourcePath,
        [Parameter(Mandatory=$true)]
        [string] $destinationPath
    )

    $manifestPath = Resolve-ContainedAssemblyPath -validatedRoot $destinationPath -segments @('.bcdevtoolset-assemblies.json')
    Assert-UnlinkedAssemblyFile -validatedPath $manifestPath
    $previousNames = @()
    if (Test-Path -LiteralPath $manifestPath -PathType Leaf) {
        $previousNames = @(Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json)
    }
    foreach ($name in $previousNames) {
        if ($name -isnot [string] -or -not $name.EndsWith('.dll', [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "Invalid managed assembly name in '$manifestPath'."
        }
        $null = Resolve-ContainedAssemblyPath -validatedRoot $destinationPath -segments @($name)
        Assert-UnlinkedAssemblyFile -validatedPath (Resolve-ContainedAssemblyPath -validatedRoot $destinationPath -segments @($name))
    }

    $currentNames = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    $assemblies = @(Get-ChildItem -LiteralPath $sourcePath -File -Filter '*.dll')
    foreach ($assembly in $assemblies) {
        $null = $currentNames.Add($assembly.Name)
        $destinationFile = Resolve-ContainedAssemblyPath -validatedRoot $destinationPath -segments @($assembly.Name)
        Assert-UnlinkedAssemblyFile -validatedPath $destinationFile
        if ((Test-Path -LiteralPath $destinationFile -PathType Leaf) -and $assembly.Name -notin $previousNames) {
            throw "Assembly '$destinationFile' already exists and is not managed by BC Dev Toolset. Move it before extraction."
        }
    }
    foreach ($assembly in $assemblies) {
        $destinationFile = Resolve-ContainedAssemblyPath -validatedRoot $destinationPath -segments @($assembly.Name)
        $copyRequired = -not (Test-Path -LiteralPath $destinationFile -PathType Leaf)
        if (-not $copyRequired) {
            $copyRequired = (Get-FileHash -LiteralPath $destinationFile -Algorithm SHA256).Hash -ne
                (Get-FileHash -LiteralPath $assembly.FullName -Algorithm SHA256).Hash
        }
        if ($copyRequired) {
            try {
                Copy-Item -LiteralPath $assembly.FullName -Destination $destinationFile -Force -ErrorAction Stop
            } catch {
                throw "Assembly '$destinationFile' changed but is locked by another process. Close the AL language service or VS Code window using this probing path, then retry extraction. $($_.Exception.Message)"
            }
        }
    }

    $remainingNames = @($currentNames)
    foreach ($name in $previousNames) {
        if ($currentNames.Contains($name)) { continue }
        $obsoleteFile = Resolve-ContainedAssemblyPath -validatedRoot $destinationPath -segments @($name)
        if (-not (Test-Path -LiteralPath $obsoleteFile -PathType Leaf)) { continue }
        try {
            Remove-Item -LiteralPath $obsoleteFile -Force -ErrorAction Stop
        } catch {
            Write-Host "Obsolete assembly '$obsoleteFile' is locked and could not be removed." -ForegroundColor Yellow
            $remainingNames += $name
        }
    }
    ConvertTo-Json -InputObject @($remainingNames) | Set-Content -LiteralPath $manifestPath
}

function Assert-UnlinkedAssemblyFile {
    param(
        [Parameter(Mandatory=$true)]
        [string] $validatedPath
    )

    # The caller has resolved the leaf within the authorized app directory.
    $item = Get-Item -LiteralPath $validatedPath -Force -ErrorAction SilentlyContinue
    if ($null -ne $item -and ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
        throw "Assembly file '$validatedPath' must not be a symbolic link or reparse point."
    }
}

function Export-ContainerAssemblyProbingPaths {
    param(
        [Parameter(Mandatory=$true)]
        [string] $containerName,
        [Parameter(Mandatory=$true)]
        [string[]] $onPremAppPaths
    )

    $stagingRoot = Resolve-ContainedAssemblyPath `
        -validatedRoot ([System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath())) `
        -segments @("bcdevtoolset-assemblies-$([guid]::NewGuid().ToString('N'))")
    $serviceStagingPath = Join-Path $stagingRoot 'Service'
    $dotNetStagingPath = Join-Path $stagingRoot 'DotNet'
    $combinedStagingPath = Join-Path $stagingRoot 'Combined'
    $containerPaths = Invoke-ScriptInBcContainer -containerName $containerName -usesession:$false -ScriptBlock {
        $servicePath = Get-ChildItem -LiteralPath 'C:\Program Files\Microsoft Dynamics NAV' -Directory |
            Sort-Object -Property { if ($_.Name -match '^\d+$') { [int64]$_.Name } else { 0 } } -Descending |
            ForEach-Object { Join-Path $_.FullName 'Service' } |
            Where-Object { Test-Path -LiteralPath $_ -PathType Container } |
            Select-Object -First 1
        if ([string]::IsNullOrWhiteSpace($servicePath)) {
            throw 'A Business Central Service assembly folder was not found in the container.'
        }
        $dotNetReferenceRoot = @(
            (Join-Path $env:ProgramFiles 'dotnet\packs\Microsoft.NETCore.App.Ref')
            (Join-Path ${env:ProgramFiles(x86)} 'dotnet\packs\Microsoft.NETCore.App.Ref')
        ) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) -and (Test-Path -LiteralPath $_ -PathType Container) } |
            Select-Object -First 1
        $dotNetReferencePath = if (-not [string]::IsNullOrWhiteSpace($dotNetReferenceRoot)) {
            Get-ChildItem -LiteralPath $dotNetReferenceRoot -Directory |
                Sort-Object { try { [version]($_.Name -split '-')[0] } catch { [version]'0.0' } } -Descending |
                ForEach-Object {
                    Get-ChildItem -LiteralPath (Join-Path $_.FullName 'ref') -Directory -ErrorAction SilentlyContinue |
                        Select-Object -First 1 -ExpandProperty FullName
                } | Select-Object -First 1
        } else { $null }
        $dotNetRuntimePath = if ([string]::IsNullOrWhiteSpace($dotNetReferencePath)) {
            $runtimeRoot = @(
                (Join-Path $env:ProgramFiles 'dotnet\shared\Microsoft.NETCore.App')
                (Join-Path ${env:ProgramFiles(x86)} 'dotnet\shared\Microsoft.NETCore.App')
            ) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) -and (Test-Path -LiteralPath $_ -PathType Container) } |
                Select-Object -First 1
            if (-not [string]::IsNullOrWhiteSpace($runtimeRoot)) {
                Get-ChildItem -LiteralPath $runtimeRoot -Directory |
                    Sort-Object { try { [version]($_.Name -split '-')[0] } catch { [version]'0.0' } } -Descending |
                    Select-Object -First 1 -ExpandProperty FullName
            } else { $null }
        } else { $null }

        [PSCustomObject]@{
            Service = $servicePath
            DotNet = if (-not [string]::IsNullOrWhiteSpace($dotNetReferencePath)) { $dotNetReferencePath } else { $dotNetRuntimePath }
            DotNetSource = if (-not [string]::IsNullOrWhiteSpace($dotNetReferencePath)) { 'ReferencePack' } elseif (-not [string]::IsNullOrWhiteSpace($dotNetRuntimePath)) { 'RuntimeSharedFramework' } else { 'Missing' }
        }
    }

    try {
        Write-Host "Extracting Service assemblies from '$containerName'." -ForegroundColor Gray
        Copy-DirectoryFromBcContainer `
            -containerName $containerName `
            -containerPath $containerPaths.Service `
            -localPath $serviceStagingPath

        if (-not [string]::IsNullOrWhiteSpace([string]$containerPaths.DotNet)) {
            if ([string]$containerPaths.DotNetSource -eq 'RuntimeSharedFramework') {
                Write-Host "Container '$containerName' does not contain Microsoft.NETCore.App.Ref. Falling back to runtime assemblies from '$($containerPaths.DotNet)'." -ForegroundColor Yellow
            }
            Write-Host "Extracting .NET assemblies from '$containerName'." -ForegroundColor Gray
            Copy-DirectoryFromBcContainer `
                -containerName $containerName `
                -containerPath $containerPaths.DotNet `
                -localPath $dotNetStagingPath
        } else {
            Write-Host "Container '$containerName' contains neither a Microsoft.NETCore.App.Ref targeting pack nor a Microsoft.NETCore.App shared runtime. Only Service assemblies will be extracted." -ForegroundColor Yellow
        }

        $null = [System.IO.Directory]::CreateDirectory($combinedStagingPath)
        # Reference-pack DLLs replace same-named Service DLLs for compilation.
        foreach ($sourcePath in @($serviceStagingPath, $dotNetStagingPath)) {
            if (-not (Test-Path -LiteralPath $sourcePath -PathType Container)) { continue }
            foreach ($assembly in Get-ChildItem -LiteralPath $sourcePath -Filter '*.dll' -File -Recurse | Sort-Object FullName) {
                Copy-Item -LiteralPath $assembly.FullName -Destination (Join-Path $combinedStagingPath $assembly.Name) -Force
            }
        }
        if (@(Get-ChildItem -LiteralPath $combinedStagingPath -File).Count -eq 0) {
            throw "No DLL assemblies were found in container '$containerName'."
        }

        foreach ($onPremAppPath in $onPremAppPaths) {
            $validatedAppPath = [System.IO.Path]::GetFullPath($onPremAppPath)
            $netPackagesPath = Resolve-ContainedAssemblyPath -validatedRoot $validatedAppPath -segments @('.netpackages')
            if (Test-Path -LiteralPath $netPackagesPath) {
                $netPackagesInfo = Get-Item -LiteralPath $netPackagesPath
                if ($netPackagesInfo.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
                    throw "Assembly folder '$netPackagesPath' must be inside the app, not a linked folder."
                }
            }
            $null = [System.IO.Directory]::CreateDirectory($netPackagesPath)
            Sync-AppNetPackages -sourcePath $combinedStagingPath -destinationPath $netPackagesPath
            Write-Host "Extracted assemblies to '$netPackagesPath'." -ForegroundColor Gray
        }
    } finally {
        if (Test-Path -LiteralPath $stagingRoot -PathType Container) {
            Remove-Item -LiteralPath $stagingRoot -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

function Invoke-ContainerAssemblyExtraction {
    param(
        [Parameter(Mandatory=$true)]
        [string] $scriptPath,
        [Parameter(Mandatory=$true)]
        [PSObject] $settingsJSON,
        [Parameter(Mandatory=$true)]
        [PSObject] $workspaceJSON,
        [Parameter(Mandatory=$false)]
        [array] $configurations = @()
    )

    $onPremAppPaths = @(Get-WorkspaceOnPremAppPaths -scriptPath $scriptPath -workspaceJSON $workspaceJSON)
    if ($onPremAppPaths.Count -eq 0) {
        Write-Host 'Assembly extraction skipped because the workspace contains no OnPrem apps.' -ForegroundColor Yellow
        return $false
    }

    if ($configurations.Count -eq 0) {
        $configurations = @(Select-DockerContainerConfigurations `
            -settingsJSON $settingsJSON `
            -operationName 'assembly extraction' `
            -allowAll $false)
    }
    if ($configurations.Count -eq 0) {
        return $false
    }

    $extracted = $false

    foreach ($configuration in $configurations) {
        if (-not (Test-DockerContainerExists -containerName ([string]$configuration.container))) {
            continue
        }

        Export-ContainerAssemblyProbingPaths `
            -containerName ([string]$configuration.container) `
            -onPremAppPaths $onPremAppPaths
        $extracted = $true
    }

    if ($extracted) {
        $workspaceRootPath = (Get-WorkspaceRootPath -scriptPath $scriptPath).FullName
        $workspaceFile = Resolve-BcDevToolsetWorkspaceFile `
            -WorkspaceRootPath $workspaceRootPath `
            -WorkspaceFile $env:BCDEVTOOLSET_WORKSPACE_FILE
        if ($null -ne $workspaceFile) {
            $workspaceFileJSON = Get-Content -LiteralPath $workspaceFile.FullName -Raw | ConvertFrom-Json
            if (-not $workspaceFileJSON.PSObject.Properties['settings'] -or $null -eq $workspaceFileJSON.settings) {
                $workspaceFileJSON | Add-Member -MemberType NoteProperty -Name settings -Value ([PSCustomObject]@{}) -Force
            }
            if (Add-DefaultAssemblyProbingPath -settings $workspaceFileJSON.settings) {
                $workspaceFileJSON | ConvertTo-Json -Depth 100 | Set-Content -LiteralPath $workspaceFile.FullName
                Write-Host "Added './.netpackages' to al.assemblyProbingPaths in '$($workspaceFile.FullName)'." -ForegroundColor Gray
            }
        } else {
            $vscodePath = Resolve-ContainedAssemblyPath -validatedRoot $workspaceRootPath -segments @('.vscode')
            if (Test-Path -LiteralPath $vscodePath) {
                $vscodeInfo = Get-Item -LiteralPath $vscodePath -Force
                if ($vscodeInfo.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
                    throw "VS Code settings folder '$vscodePath' must not be a symbolic link or reparse point."
                }
            }
            $null = [System.IO.Directory]::CreateDirectory($vscodePath)
            $folderSettingsPath = Resolve-ContainedAssemblyPath -validatedRoot $workspaceRootPath -segments @('.vscode', 'settings.json')
            Assert-UnlinkedAssemblyFile -validatedPath $folderSettingsPath
            $folderSettings = if (Test-Path -LiteralPath $folderSettingsPath -PathType Leaf) {
                Get-Content -LiteralPath $folderSettingsPath -Raw | ConvertFrom-Json
            } else { [PSCustomObject]@{} }
            if (Add-DefaultAssemblyProbingPath -settings $folderSettings) {
                $folderSettings | ConvertTo-Json -Depth 100 | Set-Content -LiteralPath $folderSettingsPath
                Write-Host "Added './.netpackages' to al.assemblyProbingPaths in '$folderSettingsPath'." -ForegroundColor Gray
            }
        }
    }

    return $extracted
}

function Test-DockerContainerExists {
    param(
        [Parameter(Mandatory=$true)]
        [AllowEmptyString()]
        [string] $containerName
    )

    if ([string]::IsNullOrWhiteSpace($containerName)) {
        Write-Host "Container name is empty. Skipping this configuration." -ForegroundColor Red
        return $false
    }

    $null = docker container inspect $containerName 2>$null
    if ($LASTEXITCODE -ne 0) {
        Write-Host "Docker container '$containerName' was not found. Skipping this configuration." -ForegroundColor Yellow
        return $false
    }

    return $true
}

function Get-DockerNetworkPresetDriver {
    param(
        [Parameter(Mandatory=$true)]
        [string] $network
    )

    $driversByPreset = @{
        nat = 'nat'
        transparent = 'transparent'
        l2bridge = 'l2bridge'
        l2tunnel = 'l2tunnel'
        overlay = 'overlay'
        none = 'null'
    }

    $networkKey = $network.ToLowerInvariant()
    if ($driversByPreset.ContainsKey($networkKey)) {
        return $driversByPreset[$networkKey]
    }

    return $null
}

function Get-DockerNetworkInfo {
    param(
        [Parameter(Mandatory=$true)]
        [string] $network
    )

    $networkJson = docker network inspect $network 2>$null
    if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace($networkJson)) {
        return $null
    }

    return ($networkJson | ConvertFrom-Json | Select-Object -First 1)
}

function Get-DockerNetworkInfoByPreset {
    param(
        [Parameter(Mandatory=$true)]
        [string] $network
    )

    $networkInfo = Get-DockerNetworkInfo -network $network
    if ($null -ne $networkInfo) {
        return $networkInfo
    }

    $networkKey = $network.ToLowerInvariant()
    $networkList = docker network ls --format '{{.Name}}' 2>$null
    if ($LASTEXITCODE -ne 0) {
        throw "Unable to list Docker networks. Verify that Docker is running and accessible."
    }

    $matchingNetworkName = @($networkList | Where-Object { $_.ToLowerInvariant() -eq $networkKey } | Select-Object -First 1)
    if ($matchingNetworkName.Count -eq 0) {
        return $null
    }

    return Get-DockerNetworkInfo -network $matchingNetworkName[0]
}

function Ensure-DockerNetwork {
    param(
        [Parameter(Mandatory=$true)]
        [AllowEmptyString()]
        [string] $network
    )

    if ([string]::IsNullOrWhiteSpace($network)) {
        return ''
    }

    $expectedDriver = Get-DockerNetworkPresetDriver -network $network
    if ($null -eq $expectedDriver) {
        Write-Host "Docker network '$network' is a custom network. Skipping automatic network verification." -ForegroundColor Gray
        return $network
    }

    $networkInfo = Get-DockerNetworkInfoByPreset -network $network
    if ($null -eq $networkInfo) {
        if ($expectedDriver -eq 'null') {
            throw "Docker network '$network' was requested, but no built-in '$network' network exists on this Docker host."
        }

        Write-Host "Docker network '$network' was not found. Creating it with driver '$expectedDriver'." -ForegroundColor Yellow
        docker network create -d $expectedDriver $network | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to create Docker network '$network' with driver '$expectedDriver'. Create or repair the network manually and retry."
        }

        $networkInfo = Get-DockerNetworkInfo -network $network
    }

    if ($null -eq $networkInfo) {
        throw "Docker network '$network' could not be inspected after verification."
    }

    if ($networkInfo.Driver -ne $expectedDriver) {
        throw "Docker network '$($networkInfo.Name)' uses driver '$($networkInfo.Driver)', but preset '$network' requires driver '$expectedDriver'. Remove or recreate the network before creating the container."
    }

    Write-Host "Docker network '$($networkInfo.Name)' verified with driver '$($networkInfo.Driver)'." -ForegroundColor Gray
    return $networkInfo.Name
}

function Test-AutoUpdateLaunchJson {
    Param (
        [Parameter(Mandatory=$true)]
        [PSObject] $configuration,
        [Parameter(Mandatory=$false)]
        [string] $appTargetType = 'Dev'
    )

    if ($configuration.PSObject.Properties['autoUpdateLaunchJson']) {
        return $configuration.autoUpdateLaunchJson -eq $true
    }

    return $configuration.targetType -eq $appTargetType -or
        ($configuration.serverType -eq 'Container' -and $configuration.includeTestToolkit -eq 'true')
}

function Test-AppHasTestDependencies {
    Param (
        [Parameter(Mandatory=$true)]
        [PSObject] $appJSON
    )

    $testToolkitAppIds = @(
        '5d86850b-0d76-4eca-bd7b-951ad998e997', # Tests-TestLibraries
        'dd0be2ea-f733-4d65-bb34-a28f4624fb14', # Library Assert
        'e7320ebb-08b3-4406-b1ec-b4927d3e280b', # Any
        '40860557-a18d-42ad-aecb-22b7dd80dc80', # Permissions Mock
        '5f892a06-a83a-4efb-95eb-9ab4dfb858bc'  # Test Runner
    )

    return @($appJSON.dependencies | Where-Object {
        [string]$_.id -in $testToolkitAppIds
    }).Count -gt 0
}

function Test-AutoRestoreBackup {
    Param (
        [Parameter(Mandatory=$true)]
        [PSObject] $configuration
    )

    if ($configuration.PSObject.Properties['autoRestoreBackup']) {
        return $configuration.autoRestoreBackup -eq $true
    }

    return $true
}

function Test-AutoRestoreBeforeTest {
    Param (
        [Parameter(Mandatory=$true)]
        [PSObject] $configuration
    )

    if ($configuration.PSObject.Properties['autoRestoreBeforeTest']) {
        return $configuration.autoRestoreBeforeTest -eq $true
    }

    return $true
}

function Test-ShouldExportInitialTestContainerBackup {
    Param (
        [Parameter(Mandatory=$true)]
        [PSObject] $configuration,
        [Parameter(Mandatory=$false)]
        [bool] $creationTriggeredByTestOperation = $false
    )

    if (-not $configuration.PSObject.Properties['sqlBackupPath'] -or
        [string]::IsNullOrWhiteSpace($configuration.sqlBackupPath) -or
        $configuration.includeTestToolkit -ne 'true') {
        return $false
    }

    return $creationTriggeredByTestOperation -or $configuration.targetType -eq 'Test'
}

function Test-ConfigurationMultitenant {
    Param (
        [Parameter(Mandatory=$true)]
        [PSObject] $configuration
    )

    if ($configuration.PSObject.Properties['multitenant']) {
        return $configuration.multitenant -eq $true
    }

    return $null
}

function Resolve-ContainerMultitenantMode {
    Param (
        [Parameter(Mandatory=$true)]
        [PSObject] $configuration,
        [Parameter(Mandatory=$false)]
        [AllowEmptyCollection()]
        [array] $backupEntries = @()
    )

    $configuredMode = Test-ConfigurationMultitenant -configuration $configuration
    $hasExplicitMode = $null -ne $configuration.PSObject.Properties['multitenant']
    $hasApplicationBackup = @($backupEntries | Where-Object { $_.DatabaseRole -eq 'app' }).Count -gt 0
    $hasSingleDatabaseBackup = @($backupEntries | Where-Object { $_.DatabaseRole -eq 'database' }).Count -gt 0

    if ($hasApplicationBackup -and $hasSingleDatabaseBackup) {
        throw "Cannot create container '$($configuration.container)': SQL backup folder contains both multitenant application (*.app.bak) and single-tenant database (*.database.bak) backups. Keep only one compatible backup set."
    }

    if ($hasApplicationBackup) {
        if ($hasExplicitMode -and -not $configuredMode) {
            throw "Cannot create container '$($configuration.container)': configuration '$($configuration.name)' explicitly sets multitenant to false, but sqlBackupPath contains a multitenant application (*.app.bak) backup. Set multitenant to true, remove the setting to infer it from the backup, or use a single-tenant (*.database.bak) backup."
        }
        return $true
    }

    if ($hasSingleDatabaseBackup) {
        if ($hasExplicitMode -and $configuredMode) {
            throw "Cannot create container '$($configuration.container)': configuration '$($configuration.name)' explicitly sets multitenant to true, but sqlBackupPath contains a single-tenant database (*.database.bak) backup. Set multitenant to false, remove the setting to infer it from the backup, or use a multitenant (*.app.bak) backup set."
        }
        return $false
    }

    if ($hasExplicitMode) {
        return $configuredMode
    }

    return $null
}

function Write-LaunchJSON {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $scriptPath,
        [Parameter(Mandatory=$true)]
        [string] $appPath,
        [Parameter(Mandatory=$true)]
        [PSObject] $settingsJSON,
        [Parameter(Mandatory=$false)]
        [PSObject] $workspaceJSON = $null,
        [Parameter(Mandatory=$false)]
        [bool] $replaceJSON = $false
    )
    Write-Host ""    
    if ($replaceJSON -eq $true) {
        Write-Host "Replacing launch.json for '$appPath'." -ForegroundColor Green
    } else {
        Write-Host "Updating launch.json for '$appPath'." -ForegroundColor Green
    }

    # Read launch.json
    $appPath = Resolve-WorkspaceFolderPath -scriptPath $scriptPath -folderPath $appPath

    $appFilename = "$appPath\app.json"
    if (-not (Test-Path $appFilename)) {
        Write-Host "'$appFilename' not found." -ForegroundColor Red
        return
    } else {
        $appJSON = Get-Content -Path $appFilename | ConvertFrom-Json
    }

    $launchFilename = "$appPath\.vscode\launch.json"
    if  (-not $replaceJSON -eq $true) {
        if (Test-Path $launchFilename) {
            $launchJSON = Get-Content -Path $launchFilename | ConvertFrom-Json
            Write-Host "'$launchFilename' loaded." -ForegroundColor Blue
        } else {
            Write-Host "'$launchFilename' not found." -ForegroundColor Blue
            $replaceJSON = $true
        }
    }

    if ($replaceJSON -eq $true) {
        Write-Host "A new '$launchFilename' will be created." -ForegroundColor Blue
        $launchJSON = [PSCustomObject]@{}
        $launchJSON | Add-Member -MemberType NoteProperty -Name version -Value "0.2.0"
        $launchJSON | Add-Member -MemberType NoteProperty -Name configurations -Value @()
    }

    # Test apps connect to Test targets; other apps connect to Dev targets.
    $appTargetType = if (Test-AppHasTestDependencies -appJSON $appJSON) { 'Test' } else { 'Dev' }
    $appArtifactType = Get-AppArtifactType -appJSON $appJSON
    $containerArtifactType = if ($null -ne $workspaceJSON) {
        Get-WorkspaceArtifactType -scriptPath $scriptPath -workspaceJSON $workspaceJSON -appJSON $appJSON
    } else { $appArtifactType }

    # Find & Manage Remote Launcher
    foreach ($remote in $($settingsJSON.configurations | Where-Object {
        $_.targetType -eq $appTargetType -and
        (Test-AutoUpdateLaunchJson -configuration $_ -appTargetType $appTargetType)
    })) {
        $configurationValid = $true
        if ($remote.name -eq "") {
            $configurationValid = $false
            Write-Host "settings.json: please supply the mandatory value for 'configurations' attribute 'name'." -ForegroundColor Red
        }
        if (-not ($remote.serverType -in ("Container","Cloud","OnPrem"))) {
            $configurationValid = $false
            if ($remote.name -ne "sample") {
                Write-Host "settings.json: please supply the mandatory value for 'configurations' attribute 'serverType'. Valid values are: Container, Cloud and OnPrem." -ForegroundColor Red
            }
        }
        if ($configurationValid) {
            $setupFound = $false
            $remoteConfigurationName = "$($remote.name)"
            $launchTargetType = $remote.targetType
            if ($launchTargetType) {
                $remoteConfigurationName += " $launchTargetType"
            }
            $remoteConfigurationName += " $($remote.serverType)"
            if ($remote.serverType -eq 'Cloud' -and $appArtifactType -eq 'OnPrem') {
                $launchJSON.configurations = @($launchJSON.configurations | Where-Object Name -ne $remoteConfigurationName)
                Write-Host "Skipping Cloud launch configuration '$($remote.name)' for '$appPath' because its app.json target is OnPrem." -ForegroundColor Yellow
                continue
            }
			foreach ($configuration in $($launchJSON.configurations | Where-Object Name -eq $remoteConfigurationName)) {
				Write-Host "Existing setup for '$($configuration.name)' found." -ForegroundColor Blue
                if ($configuration.PSObject.Properties['environmentName']) {
                    $configuration.PSObject.Properties.Remove('environmentName')
                }
                if ($configuration.PSObject.Properties['server']) {
                    $configuration.PSObject.Properties.Remove('server')
                }
                if ($configuration.PSObject.Properties['serverInstance']) {
                    $configuration.PSObject.Properties.Remove('serverInstance')
                }
                if ($configuration.PSObject.Properties['port']) {
                    $configuration.PSObject.Properties.Remove('port')
                }
                if ($configuration.PSObject.Properties['authentication']) {
                    $configuration.PSObject.Properties.Remove('authentication')
                }
                if ($configuration.PSObject.Properties['tenant']) {
                    $configuration.PSObject.Properties.Remove('tenant')
                }
                if ($configuration.PSObject.Properties['environmentType']) {
                    $configuration.PSObject.Properties.Remove('environmentType')
                }
				$setupFound = $true
			}
		
			if ($setupFound -eq $false) {
				Write-Host "Setup for '$remoteConfigurationName' NOT found, creating with default values." -ForegroundColor Blue
				$newConfiguration = [PSCustomObject]@{}
				$newConfiguration | Add-Member -MemberType NoteProperty -Name name -Value $remoteConfigurationName
				$newConfiguration | Add-Member -MemberType NoteProperty -Name request -Value "launch"
				$newConfiguration | Add-Member -MemberType NoteProperty -Name type -Value "al"

                $launchJSON.configurations = $launchJSON.configurations + $newConfiguration
			}

            foreach ($configuration in $($launchJSON.configurations | Where-Object Name -eq $remoteConfigurationName)) {
				Write-Host "Replacing values for setup '$($configuration.name)'." -ForegroundColor Blue
                switch ($remote.serverType) {
                    "Container" { 
                        if ($remote.PSObject.Properties['server']) {
                            Write-Host "'server' attribute is ignored for 'serverType'='$($remote.serverType)'." -ForegroundColor Red
                        }
                        if ($remote.PSObject.Properties['serverInstance']) {
                            Write-Host "'serverInstance' attribute is ignored for 'serverType'='$($remote.serverType)'." -ForegroundColor Red
                        }
                        if ($remote.PSObject.Properties['tenant']) {
                            Write-Host "'tenant' attribute is ignored for 'serverType'='$($remote.serverType)'." -ForegroundColor Red
                        }
                        $configuration | Add-Member -MemberType NoteProperty -Name environmentType -Value $containerArtifactType
                        $configuration | Add-Member -MemberType NoteProperty -Name server -Value "http://$($remote.container)"
                        if (($containerArtifactType -eq "OnPrem" -and $appJSON.application -ge [Version]"18.0.0.0") -or ($appJSON.application -ge [Version]"19.0.0.0")) {
                            $configuration | Add-Member -MemberType NoteProperty -Name serverInstance -Value "BC"
                            $configuration | Add-Member -MemberType NoteProperty -Name tenant -Value "default"
                        } else {
                            $configuration | Add-Member -MemberType NoteProperty -Name serverInstance -Value "NAV"
                        }
                        $configuration | Add-Member -MemberType NoteProperty -Name authentication -Value $remote.authentication
                    }
                    "Cloud" { 
                        if ($remote.PSObject.Properties['server']) {
                            Write-Host "'server' attribute is ignored for 'serverType'='$($remote.serverType)'." -ForegroundColor Red
                        }
                        if ($remote.PSObject.Properties['serverInstance']) {
                            Write-Host "'serverInstance' attribute is ignored for 'serverType'='$($remote.serverType)'." -ForegroundColor Red
                        }
                        if ($remote.PSObject.Properties['authentication']) {
                            Write-Host "'authentication' attribute is ignored for 'serverType'='$($remote.serverType)'." -ForegroundColor Red
                        }
                        $configuration | Add-Member -MemberType NoteProperty -Name environmentType -Value $appArtifactType
                        $configuration | Add-Member -MemberType NoteProperty -Name environmentName -Value $remote.environmentName
                        $configuration | Add-Member -MemberType NoteProperty -Name tenant -Value $remote.tenant
                    }
                    "OnPrem" { 
                        if ($configuration.PSObject.Properties['environmentName']) {
                            Write-Host "'environmentName' attribute is ignored for 'serverType'='$($remote.serverType)'." -ForegroundColor Red
                        }
                        $configuration | Add-Member -MemberType NoteProperty -Name server -Value $remote.server
                        $configuration | Add-Member -MemberType NoteProperty -Name serverInstance -Value $remote.serverInstance
                        $configuration | Add-Member -MemberType NoteProperty -Name port -Value $remote.port
                        $configuration | Add-Member -MemberType NoteProperty -Name authentication -Value $remote.authentication
                        if (($remote.tenant -eq "") -or -not ($remote.tenant))  {
                            $remoteTenant = "default"
                        } else {
                            $remoteTenant = $remote.tenant
                        }
                        $configuration | Add-Member -MemberType NoteProperty -Name tenant -Value $remoteTenant
                    }
                    Default {
                        Write-Host "settings.json: valid values for 'remoteConfiguration' attribute 'serverType' are Container, Cloud and OnPrem." -ForegroundColor Red
                    }
                }
            }
			if ($setupFound -eq $false) {
                [Version] $appRuntime = $null
                $breakOnError = "All"
                if ($appJSON.PSObject.Properties['runtime'] -and [Version]::TryParse([string]$appJSON.runtime, [ref]$appRuntime) -and $appRuntime -ge [Version]"10.0") {
                    $breakOnError = "ExcludeTry"
                }
				$configuration | Add-Member -MemberType NoteProperty -Name startupObjectId -Value 22
				$configuration | Add-Member -MemberType NoteProperty -Name startupObjectType -Value "Page"
				$configuration | Add-Member -MemberType NoteProperty -Name breakOnError -Value $breakOnError
				$configuration | Add-Member -MemberType NoteProperty -Name launchBrowser -Value $true
				$configuration | Add-Member -MemberType NoteProperty -Name enableLongRunningSqlStatements -Value $true
				$configuration | Add-Member -MemberType NoteProperty -Name enableSqlInformationDebugger -Value $true
				$configuration | Add-Member -MemberType NoteProperty -Name usePublicURLFromServer -Value $true
				$configuration | Add-Member -MemberType NoteProperty -Name schemaUpdateMode -Value "ForceSync"
				$configuration | Add-Member -MemberType NoteProperty -Name breakOnRecordWrite -Value "None"
				$configuration | Add-Member -MemberType NoteProperty -Name longRunningSqlStatementsThreshold -Value 500
				$configuration | Add-Member -MemberType NoteProperty -Name numberOfSqlStatements -Value 10
			}
        }
	}
    
    
    # Write launch.json
    Write-Host "Writing $launchFilename..." -ForegroundColor Blue
    $launchFolder = Split-Path -Path $launchFilename -Parent
    if (-not (Test-Path -Path $launchFolder)) {
        New-Item -Path $launchFolder -ItemType Directory -Force | Out-Null
    }
    $launchJSON | ConvertTo-Json -Depth 10 | Format-Json | Set-Content -Path $launchFilename -Force
}

function Confirm-Option {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $question,
        [Parameter(Mandatory=$false)]
        [string] $answerYes = 'y',
        [Parameter(Mandatory=$false)]
        [string] $answerNo = 'n',
        [Parameter(Mandatory=$false)]
        [bool] $defaultYes = $false,
        [Parameter(Mandatory=$false)]
        [string] $PromptId = '',
        [Parameter(Mandatory=$false)]
        [string] $Risk = '',
        [Parameter(Mandatory=$false)]
        [bool] $AgentAllowed = $true,
        [Parameter(Mandatory=$false)]
        [bool] $Destructive = $false,
        [Parameter(Mandatory=$false)]
        [bool] $Sensitive = $false
    )

    if ($defaultYes -eq $true) {
        $answerYes = $answerYes.ToUpper()
        $answerNo = $answerNo.ToLower()
    } else {
        $answerYes = $answerYes.ToLower()
        $answerNo = $answerNo.ToUpper()
    }

    $Confirm = $answerNo
    $mcpAnswer = Request-BcDevToolsetMcpConfirm -Question $question -DefaultYes:($defaultYes -eq $true) -PromptId $PromptId -Risk $Risk -AgentAllowed $AgentAllowed -Destructive $Destructive -Sensitive $Sensitive
    if ($null -ne $mcpAnswer) {
        return $mcpAnswer
    }

    Write-Host "$question [$answerYes/$answerNo]: " -NoNewline -ForegroundColor Green
    $Confirm = Read-Host
    if ([string]::IsNullOrWhiteSpace($Confirm)) {
        $Confirm = $answerNo
    }
        
    return($Confirm.ToUpper() -eq $answerYes.ToUpper())
}

function Request-BcDevToolsetMcpConfirm {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $Question,
        [Parameter(Mandatory=$false)]
        [bool] $DefaultYes = $false,
        [Parameter(Mandatory=$false)]
        [string] $PromptId = '',
        [Parameter(Mandatory=$false)]
        [string] $Risk = '',
        [Parameter(Mandatory=$false)]
        [bool] $AgentAllowed = $true,
        [Parameter(Mandatory=$false)]
        [bool] $Destructive = $false,
        [Parameter(Mandatory=$false)]
        [bool] $Sensitive = $false
    )

    $answer = Request-BcDevToolsetMcpPrompt `
        -PromptId $PromptId `
        -Type 'confirm' `
        -Question $Question `
        -DefaultValue $(if ($DefaultYes) { 'yes' } else { 'no' }) `
        -Choices @('yes', 'no') `
        -Risk $Risk `
        -AgentAllowed $AgentAllowed `
        -Destructive $Destructive `
        -Sensitive $Sensitive

    if ($null -eq $answer) {
        return $null
    }

    try {
        $normalizedAnswer = $answer.Trim().ToLowerInvariant()
        if ($normalizedAnswer -in @('true', 'yes', 'y', '1')) {
            Write-Host "Answer received through MCP: Yes" -ForegroundColor Green
            return $true
        }
        if ($normalizedAnswer -in @('false', 'no', 'n', '0')) {
            Write-Host "Answer received through MCP: No" -ForegroundColor Green
            return $false
        }

        throw "Unsupported MCP answer '$answer'. Expected yes or no."
    } catch {
        Write-Host "MCP prompt handling failed: $($_.Exception.Message)" -ForegroundColor Red
        throw
    }
}

function Request-BcDevToolsetMcpPrompt {
    Param (
        [Parameter(Mandatory=$false)]
        [string] $PromptId = '',
        [Parameter(Mandatory=$true)]
        [string] $Type,
        [Parameter(Mandatory=$true)]
        [string] $Question,
        [Parameter(Mandatory=$false)]
        [string] $DefaultValue = '',
        [Parameter(Mandatory=$false)]
        [array] $Choices = @(),
        [Parameter(Mandatory=$false)]
        [string] $Risk = '',
        [Parameter(Mandatory=$false)]
        [bool] $AgentAllowed = $true,
        [Parameter(Mandatory=$false)]
        [bool] $Destructive = $false,
        [Parameter(Mandatory=$false)]
        [bool] $Sensitive = $false
    )

    $promptUrl = $env:BCDEVTOOLSET_MCP_PROMPT_URL
    $promptToken = $env:BCDEVTOOLSET_MCP_PROMPT_TOKEN
    $sessionId = $env:BCDEVTOOLSET_MCP_SESSION_ID
    $promptBinding = $env:BCDEVTOOLSET_MCP_PROMPT_BINDING
    if ([string]::IsNullOrWhiteSpace($promptUrl) -or [string]::IsNullOrWhiteSpace($promptToken) -or [string]::IsNullOrWhiteSpace($sessionId) -or [string]::IsNullOrWhiteSpace($promptBinding)) {
        return $null
    }

    $effectivePromptId = $PromptId
    if ([string]::IsNullOrWhiteSpace($effectivePromptId)) {
        $hashBytes = [System.Security.Cryptography.SHA256]::Create().ComputeHash([System.Text.Encoding]::UTF8.GetBytes($Question))
        $effectivePromptId = -join ($hashBytes[0..5] | ForEach-Object { $_.ToString('x2') })
    }

    $body = @{
        sessionId = $sessionId
        binding = $promptBinding | ConvertFrom-Json
        prompt = @{
            id = $effectivePromptId
            type = $Type
            question = $Question
            default = $DefaultValue
            choices = $Choices
            agentAllowed = $AgentAllowed
            destructive = $Destructive
            sensitive = $Sensitive
            risk = $Risk
        }
    } | ConvertTo-Json -Depth 8

    Write-Host "Waiting for MCP agent/user answer..." -ForegroundColor Yellow

    try {
        $headers = @{ Authorization = "Bearer $promptToken" }
        $response = Invoke-RestMethod -Method Post -Uri $promptUrl -Headers $headers -Body $body -ContentType 'application/json'
        $answer = [string]$response.answer
        if ([string]::IsNullOrWhiteSpace($answer)) {
            $answer = [string]$response.value
        }
        if ([string]::IsNullOrWhiteSpace($answer)) {
            $answer = $DefaultValue
        }

        return $answer
    } catch {
        Write-Host "MCP prompt handling failed, falling back to terminal input: $($_.Exception.Message)" -ForegroundColor Yellow
        return $null
    }
}

# Formats JSON in a nicer format than the built-in ConvertTo-Json does.
function Format-Json([Parameter(Mandatory, ValueFromPipeline)][String] $json) {
    $indent = 0;
    ($json -Split "`n" | ForEach-Object {
        if (($_.TrimEnd().Substring(0, $_.TrimEnd().Length - 1)) -match '[\{\[]') {
            # This line contains but does not end with [ or {, increment the indentation level
            $indent++
        }
        if ($_ -match '[\}\]]\s*,?\s*$') {
            # This line ends with ] or }, decrement the indentation level
            $indent--
        }
        $line = ('  ' * $indent) + $($_.TrimStart() -replace '":  (["{[])', '": $1' -replace ':  ', ': ')
        if ($_ -match '[\{\[]\s*$') {
            # This line ends with [ or {, increment the indentation level
            $indent++
        }
        $line
    }) -Join "`n"
}

function New-DefaultLocalConfiguration {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $containerName,
        [ValidateSet('Dev', 'Test')]
        [string] $targetType = 'Dev'
    )

    return [PSCustomObject][ordered]@{
        name = $(if ($targetType -eq 'Test') { 'Local Test' } else { 'Local' })
        serverType = "Container"
        targetType = $targetType
        container = $containerName
        includeTestToolkit = $(if ($targetType -eq 'Test') { 'true' } else { 'false' })
        authentication = "UserPassword"
        bcUser = "admin"
        bcPassword = "P@ssw0rd"
        sqlBackupPath = ""
        autoRestoreBackup = ($targetType -ne 'Test')
    }
}

function Build-Settings {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $settingsPath,
        [Parameter(Mandatory=$true)]
        [string] $workspaceName,
        [Parameter(Mandatory=$false)]
        [switch] $ReconcileWorkspaceDefaults,
        [Parameter(Mandatory=$false)]
        [object[]] $SharedConfigurations = @()
    )

    $createSettings = -not (Test-Path -LiteralPath $settingsPath)
    if ($createSettings) {
        Write-Host ""
        Write-Host "Creating $settingsPath..." -ForegroundColor Gray

        $settingsFolder = Split-Path -Parent $settingsPath
        if (-not [string]::IsNullOrWhiteSpace($settingsFolder) -and -not (Test-Path -LiteralPath $settingsFolder)) {
            New-Item -ItemType Directory -Path $settingsFolder -Force | Out-Null
        }

        # File doesn't exist, create with default values
        $defaultSettings = [PSCustomObject]@{}
        $defaultSettings | Add-Member -MemberType NoteProperty -Name licenseFile -Value ""
        $defaultSettings | Add-Member -MemberType NoteProperty -Name certificateFile -Value ""
        $defaultSettings | Add-Member -MemberType NoteProperty -Name packageOutputPath -Value ""
        $defaultSettings | Add-Member -MemberType NoteProperty -Name dependenciesPaths -Value @()
        $defaultSettings | Add-Member -MemberType NoteProperty -Name pageScriptTestHeaded -Value "false"
        $defaultSettings | Add-Member -MemberType NoteProperty -Name configurations -Value @()
        $settings = $defaultSettings
    } elseif (-not $ReconcileWorkspaceDefaults) {
        return
    } else {
        $settings = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json
    }

    $configurations = if ($null -eq $settings.configurations) { @() } else { @($settings.configurations) }
    $settingsChanged = $createSettings
    $defaultContainerName = $workspaceName.Replace(' ','-')
    $defaults = @(
        New-DefaultLocalConfiguration -containerName $defaultContainerName
        New-DefaultLocalConfiguration -containerName "$defaultContainerName-test" -targetType Test
    )
    foreach ($defaultConfiguration in $defaults) {
        $combinedConfigurations = @($configurations) + @($SharedConfigurations)
        $existingLocalConfiguration = @($combinedConfigurations | Where-Object { $_.name -eq $defaultConfiguration.name }) | Select-Object -First 1
        if ($null -ne $existingLocalConfiguration) {
            Write-Host "Local or workspace settings already contain $($defaultConfiguration.name); existing values were preserved." -ForegroundColor Gray
            continue
        }
        $localContainerConflict = @($combinedConfigurations | Where-Object {
            $_.serverType -eq "Container" -and $_.container -eq $defaultConfiguration.container
        }) | Select-Object -First 1
        if ($null -ne $localContainerConflict) {
            Write-Host "$($defaultConfiguration.name) was not added because container '$($defaultConfiguration.container)' is already used by configuration '$($localContainerConflict.name)'. Existing values were preserved. Review the container names in local or workspace settings and rename the conflicting container or add the intended configuration, then rerun Initialize Workspace." -ForegroundColor Yellow
        } else {
            $configurations = @($configurations) + @($defaultConfiguration)
            $settingsChanged = $true
            Write-Host "Added $($defaultConfiguration.name) configuration for '$($defaultConfiguration.container)'." -ForegroundColor Green
        }
    }

    if ($settings.PSObject.Properties['executeTestsInContainerName']) {
        $settings.PSObject.Properties.Remove('executeTestsInContainerName')
        $settingsChanged = $true
    }

    if ($settingsChanged) {
        $settings | Add-Member -MemberType NoteProperty -Name configurations -Value @($configurations) -Force
        $settings | ConvertTo-Json -Depth 10 | Format-Json | Out-File -FilePath $settingsPath -Force
    }
    if ($createSettings) {
        Write-Host "$settingsPath created." -ForegroundColor Green
    }
}
function Select-IndexFromList {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $Title,
        [Parameter(Mandatory=$true)]
        [array] $Options,
        [Parameter(Mandatory=$false)]
        [int] $DefaultIndex = 0,
        [Parameter(Mandatory=$false)]
        [bool] $AgentAllowed = $false
    )

    if (-not $Options -or $Options.Count -eq 0) {
        throw "No options provided for selection."
    }

    if ($DefaultIndex -lt 0 -or $DefaultIndex -ge $Options.Count) {
        $DefaultIndex = 0
    }

    Write-Host ""; Write-Host $Title -ForegroundColor Blue
    for ($i = 0; $i -lt $Options.Count; $i++) {
        $marker = if ($i -eq $DefaultIndex) { '*' } else { ' ' }
        Write-Host ("[{0}] {1} {2}" -f ($i+1), $Options[$i], $marker)
    }

    while ($true) {
        $prompt = "Select an option [1..{0}] (Enter={1}): " -f $Options.Count, ($DefaultIndex+1)
        $selection = Request-BcDevToolsetMcpPrompt -PromptId "selectIndex.$($Title -replace '[^A-Za-z0-9]+', '.')" -Type 'choice' -Question $prompt -DefaultValue "$($DefaultIndex + 1)" -Choices @(1..$Options.Count | ForEach-Object { "$_" }) -Risk "Selects one of the displayed options." -AgentAllowed $AgentAllowed
        if ($null -eq $selection) {
            $selection = Read-Host -Prompt $prompt
        } else {
            Write-Host "Answer received through MCP: $selection" -ForegroundColor Green
        }
        if ([string]::IsNullOrWhiteSpace($selection)) { return $DefaultIndex }

        $n = 0
        if ([int]::TryParse($selection, [ref]$n)) {
            if ($n -ge 1 -and $n -le $Options.Count) {
                return ($n - 1)
            }
        }
        Write-Host "Invalid selection. Please enter a number between 1 and $($Options.Count)." -ForegroundColor Red
    }
}
function Add-TestToolkitToConfiguredContainer {
    Param (
        [Parameter(Mandatory=$true)]
        [PSObject] $settingsJSON
    )

    $configurations = @($settingsJSON.configurations | Where-Object {
        $_.serverType -eq "Container"
    })

    if ($configurations.Count -eq 0) {
        Write-Host "No Container configurations found. Add Test Toolkit operation aborted." -ForegroundColor Yellow
        return $false
    }

    $title = "Select the container configuration to add Test Toolkit to:"
    Write-Host ""
    Write-Host $title -ForegroundColor Blue
    for ($i = 0; $i -lt $configurations.Count; $i++) {
        Write-Host ("[{0}] {1}" -f ($i + 1), $configurations[$i].container)
    }

    $prompt = "Select an option [1..{0}]: " -f $configurations.Count
    $selection = Request-BcDevToolsetMcpPrompt `
        -PromptId "selectIndex.Select.the.container.configuration.to.add.Test.Toolkit.to." `
        -Type 'choice' `
        -Question $prompt `
        -Choices @(1..$configurations.Count | ForEach-Object { "$_" }) `
        -Risk "Selects the existing container that will receive the Business Central Test Toolkit." `
        -AgentAllowed $true

    if ($null -eq $selection) {
        $selection = Read-Host -Prompt $prompt
    } else {
        Write-Host "Answer received through MCP: $selection" -ForegroundColor Green
    }

    $selectedNumber = 0
    if ([string]::IsNullOrWhiteSpace($selection) -or
        -not [int]::TryParse($selection, [ref]$selectedNumber) -or
        $selectedNumber -lt 1 -or
        $selectedNumber -gt $configurations.Count) {
        Write-Host "Invalid or empty selection. Add Test Toolkit operation aborted." -ForegroundColor Yellow
        return $false
    }

    $containerName = [string]$configurations[$selectedNumber - 1].container
    if ([string]::IsNullOrWhiteSpace($containerName)) {
        Write-Host "The selected configuration has an empty container value. Add Test Toolkit operation aborted." -ForegroundColor Yellow
        return $false
    }

    Import-TestToolkitToBcContainer -containerName $containerName
    Write-Host "Test Toolkit added to container '$containerName'." -ForegroundColor Green
    return $true
}
function Initialize-Context {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $scriptPath,
        [Parameter(Mandatory=$true)]
        [ref] $settingsJSON,
        [Parameter(Mandatory=$true)]
        [ref] $workspaceJSON,
        [Parameter(Mandatory=$false)]
        [string] $WorkspacePath = $env:BCDEVTOOLSET_WORKSPACE_PATH,
        [Parameter(Mandatory=$false)]
        [string] $WorkspaceFile = $env:BCDEVTOOLSET_WORKSPACE_FILE,
        [Parameter(Mandatory=$false)]
        [string] $ProjectSettingsPath = $env:BCDEVTOOLSET_PROJECT_SETTINGS_PATH,
        [Parameter(Mandatory=$false)]
        [string] $LocalSettingsPath = $env:BCDEVTOOLSET_LOCAL_SETTINGS_PATH,
        [Parameter(Mandatory=$false)]
        [string] $SettingsPath = $env:BCDEVTOOLSET_SETTINGS_PATH
    )

    # Workspace
    $workspaceRootPath = Get-WorkspaceRootPath -scriptPath $scriptPath -WorkspacePath $WorkspacePath
    $Script:bcDevToolsetWorkspaceRootPath = $workspaceRootPath.FullName

    $selectedFile = Resolve-BcDevToolsetWorkspaceFile -WorkspaceRootPath $workspaceRootPath.FullName -WorkspaceFile $WorkspaceFile

    if ($null -ne $selectedFile) {
        # Read selected *.code-workspace
        $workspaceJSON.Value = Get-Content -Path $selectedFile.FullName | ConvertFrom-Json
        $workspaceName = $selectedFile.Name
        $workspaceName = $workspaceName -split '\.' | Select-Object -First 1
        $workspaceRootPath = Get-Item -LiteralPath $selectedFile.DirectoryName
        $Script:bcDevToolsetWorkspaceRootPath = $workspaceRootPath.FullName
    } else {
        # throw "No $filterExtension files found in the folder."
        # there IS no workspace
        $workspaceJSON.value = [PSCustomObject]@{
            folders = @([PSCustomObject]@{
                path = $workspaceRootPath.FullName
            })
        }
        $workspaceName = $workspaceRootPath.Name
    }

    Write-Host "Toolset root is: $scriptPath" -ForegroundColor Gray
    Write-Host "Root folder is: $workspaceRootPath" -ForegroundColor Gray
    Write-Host "Workspace Name is: $workspaceName" -ForegroundColor Gray
    
    # Set the path for settings.json
    $resolvedProjectSettingsPath = ''
    $resolvedLocalSettingsPath = ''
    $localSettingsMergedAsBase = $false
    if ([string]::IsNullOrWhiteSpace($SettingsPath) -and [string]::IsNullOrWhiteSpace($LocalSettingsPath)) {
        $LocalSettingsPath = Join-Path $workspaceRootPath.FullName '.bcdevtoolset' 'settings.json'
    }

    if ([string]::IsNullOrWhiteSpace($SettingsPath) -and -not [string]::IsNullOrWhiteSpace($LocalSettingsPath)) {
        $settingsPath = Resolve-SettingsPath -workspaceRootPath $workspaceRootPath.FullName -settingsPath $LocalSettingsPath
        $localSettingsMergedAsBase = $true
    } elseif ([string]::IsNullOrWhiteSpace($SettingsPath)) {
        $settingsPath = Join-Path $workspaceRootPath.FullName '.bcdevtoolset\settings.json'
        $localSettingsMergedAsBase = $true
    } elseif ([System.IO.Path]::IsPathRooted($SettingsPath)) {
        $settingsPath = $SettingsPath
    } else {
        $settingsPath = Join-Path $workspaceRootPath.FullName $SettingsPath
    }
    $workspaceToolsetSettings = $workspaceJSON.value.settings.bcDevToolset
    if ($null -eq $workspaceToolsetSettings) { $workspaceToolsetSettings = $workspaceJSON.value.settings."dam-pav.bcdevtoolset" }
    Build-Settings $settingsPath $workspaceName -SharedConfigurations @($workspaceToolsetSettings.configurations)

    # Read settings.json
    $settingsJSONvalue = Get-Content -Path $settingsPath | ConvertFrom-Json

    $resolvedProjectSettingsPath = Resolve-SettingsPath -workspaceRootPath $workspaceRootPath.FullName -settingsPath $ProjectSettingsPath
    Merge-SettingsFile -target $settingsJSONvalue -settingsPath $resolvedProjectSettingsPath

    if (-not $localSettingsMergedAsBase) {
        $resolvedLocalSettingsPath = Resolve-SettingsPath -workspaceRootPath $workspaceRootPath.FullName -settingsPath $LocalSettingsPath
        Merge-SettingsFile -target $settingsJSONvalue -settingsPath $resolvedLocalSettingsPath
    }

    # Initialize host helper folder from settings, with default fallback
    Set-Variable -Name hostHelperFolder -Value (Get-HostHelperFolder $settingsJSONvalue) -Scope Script

    # Use the AL extension's workspace region for artifact selection.
    $country = [string]$workspaceJSON.value.settings.'al.symbolsCountryRegion'
    if ([string]::IsNullOrWhiteSpace($country)) { $country = 'w1' }

    $settingsJSONvalue | Add-Member -MemberType NoteProperty -Name country -Value $country -Force

    $workspaceToolsetSettings = $workspaceJSON.value.settings.bcDevToolset
    if ($null -eq $workspaceToolsetSettings) { $workspaceToolsetSettings = $workspaceJSON.value.settings."dam-pav.bcdevtoolset" }
    if ($settingsJSONvalue.PSObject.Properties['executeTestsInContainerName']) {
        $settingsJSONvalue.PSObject.Properties.Remove('executeTestsInContainerName')
    }

    # Add missing defaults
    if ($null -eq $settingsJSONvalue.shortcuts) {
        $settingsJSONvalue | Add-Member -MemberType NoteProperty -Name shortcuts -Value (Get-ShortcutMode $settingsJSONvalue)
    } else {
        $settingsJSONvalue.shortcuts = Get-ShortcutMode $settingsJSONvalue
    }
    # Add configurations from code-workspace
    foreach ($remote in $workspaceToolsetSettings.configurations) {
        $settingsJSONvalue.configurations = $settingsJSONvalue.configurations + $remote
    }

    foreach ($configuration in $settingsJSONvalue.configurations) {
        if ($configuration.serverType -eq "Container") {
            if ($null -eq $configuration.sqlBackupPath) {
                $configuration | Add-Member -MemberType NoteProperty -Name sqlBackupPath -Value ""
            }
        }
    }
    Initialize-CredentialConfigurationContext -projectRoot $workspaceRootPath.FullName -settingsFiles @($settingsPath, $resolvedProjectSettingsPath, $resolvedLocalSettingsPath) -workspaceFile $(if ($selectedFile) { $selectedFile.FullName } else { '' })
    # finally, pass the object
    $settingsJSON.Value = $settingsJSONvalue
}

function Remove-RedundantAppRegionSettings {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $scriptPath,
        [Parameter(Mandatory=$true)]
        [PSObject] $workspaceJSON
    )

    $workspaceRegion = [string]$workspaceJSON.settings.'al.symbolsCountryRegion'
    if ([string]::IsNullOrWhiteSpace($workspaceRegion)) { $workspaceRegion = 'w1' }

    $redundantSettingsPaths = @()
    foreach ($workspaceFolderPath in $workspaceJSON.folders.path) {
        $appPath = Resolve-WorkspaceFolderPath -scriptPath $scriptPath -folderPath $workspaceFolderPath
        if (-not (Test-Path -LiteralPath (Join-Path $appPath 'app.json') -PathType Leaf)) { continue }

        $appSettingsPath = Join-Path $appPath '.vscode' 'settings.json'
        if (-not (Test-Path -LiteralPath $appSettingsPath -PathType Leaf)) { continue }

        $appSettings = Get-Content -LiteralPath $appSettingsPath -Raw | ConvertFrom-Json
        $regionProperty = $appSettings.PSObject.Properties['al.symbolsCountryRegion']
        if ($null -eq $regionProperty) { continue }

        $appRegion = [string]$regionProperty.Value
        if ($appRegion -ne $workspaceRegion) {
            throw "App region '$appRegion' in '$appSettingsPath' does not match workspace region '$workspaceRegion'."
        }

        $redundantSettingsPaths += $appSettingsPath
    }

    foreach ($appSettingsPath in $redundantSettingsPaths) {
        $appSettings = Get-Content -LiteralPath $appSettingsPath -Raw | ConvertFrom-Json
        $appSettings.PSObject.Properties.Remove('al.symbolsCountryRegion')
        $appSettings | ConvertTo-Json -Depth 100 | Set-Content -LiteralPath $appSettingsPath
        Write-Host "Removed redundant AL region setting from '$appSettingsPath'." -ForegroundColor Gray
    }
}

function Resolve-BcDevToolsetWorkspaceFile {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $WorkspaceRootPath,
        [Parameter(Mandatory=$false)]
        [string] $WorkspaceFile
    )

    if (-not [string]::IsNullOrWhiteSpace($WorkspaceFile)) {
        $workspaceFilePath = if ([System.IO.Path]::IsPathRooted($WorkspaceFile)) {
            $WorkspaceFile
        } else {
            Join-Path $WorkspaceRootPath $WorkspaceFile
        }
        $workspaceFilePath = [System.IO.Path]::GetFullPath($workspaceFilePath)

        if (-not (Test-Path -LiteralPath $workspaceFilePath -PathType Leaf)) {
            throw "Workspace file not found: $workspaceFilePath"
        }

        return Get-Item -LiteralPath $workspaceFilePath
    }

    if ($env:BCDEVTOOLSET_ALLOW_WORKSPACE_FILE_DISCOVERY -ne 'true') {
        return $null
    }

    $workspaceFiles = @(Get-ChildItem -Path $WorkspaceRootPath -Filter '*.code-workspace' -File)
    if ($workspaceFiles.Count -eq 0) {
        return $null
    }

    if ($workspaceFiles.Count -eq 1) {
        return $workspaceFiles[0]
    }

    $options = @()
    foreach ($workspaceFileCandidate in $workspaceFiles) {
        $options += $workspaceFileCandidate.Name
    }

    $idx = Select-IndexFromList -Title "Multiple workspace files found. Please select one:" -Options $options -DefaultIndex 0
    return $workspaceFiles[$idx]
}

function Get-AppJSON {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $scriptPath,
        [Parameter(Mandatory=$true)]
        [string] $appPath,
        [Parameter(Mandatory=$true)]
        [ref] $appJSON
    )
    $appPath = Resolve-WorkspaceFolderPath -scriptPath $scriptPath -folderPath $appPath
    $appName = Split-Path -Path $appPath -Leaf
    if ($appName -eq '.bcdevtoolset') {
        # this is not an app folder
        $appJSON.Value = [PSCustomObject]@{}
        return
    }
    
    # Read app.json
    $appFilename = "$appPath\app.json"

    if (Test-Path $appFilename) {
        $appJSON.Value = Get-Content -Path $appFilename | ConvertFrom-Json
        Write-Host "'$appFilename' loaded." -ForegroundColor Blue
    } else {
        $appJSON.Value = [PSCustomObject]@{}
        Write-Host "'$appPath' is not an app folder; app.json was not found." -ForegroundColor Gray
    }
}

function Test-WorkspaceApplicationVersions {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $scriptPath,
        [Parameter(Mandatory=$true)]
        [PSObject] $workspaceJSON,
        [Parameter(Mandatory=$true)]
        [ref] $appJSON
    )

    $workspaceApps = @()
    foreach ($workspaceFolderPath in $workspaceJSON.folders.path) {
        $resolvedAppPath = Resolve-WorkspaceFolderPath -scriptPath $scriptPath -folderPath $workspaceFolderPath
        $appFilename = Join-Path $resolvedAppPath "app.json"
        if (-not (Test-Path -LiteralPath $appFilename -PathType Leaf)) {
            continue
        }

        $currentAppJSON = Get-Content -LiteralPath $appFilename | ConvertFrom-Json
        $applicationVersion = ""
        if ($null -ne $currentAppJSON.application) {
            $applicationVersion = [string]$currentAppJSON.application
        }

        $workspaceApps += [PSCustomObject]@{
            Path = $appFilename
            Application = $applicationVersion
            AppJSON = $currentAppJSON
        }
    }

    if ($workspaceApps.Count -eq 0) {
        $appJSON.Value = [PSCustomObject]@{}
        return $true
    }

    $appJSON.Value = $workspaceApps[0].AppJSON
    $applicationVersions = @($workspaceApps | Group-Object -Property Application)
    if ($applicationVersions.Count -eq 1) {
        return $true
    }

    Write-Host "Create container operation stopped." -ForegroundColor Red
    Write-Host "All apps in the workspace must use the same 'application' value in app.json." -ForegroundColor Red
    Write-Host "Discrepancies found:" -ForegroundColor Red
    foreach ($workspaceApp in $workspaceApps) {
        $displayVersion = $workspaceApp.Application
        if ([string]::IsNullOrWhiteSpace($displayVersion)) {
            $displayVersion = "<missing or empty>"
        }
        Write-Host " - '$($workspaceApp.Path)': '$displayVersion'" -ForegroundColor Red
    }
    Write-Host "Align the 'application' values and run the operation again." -ForegroundColor Yellow
    return $false
}

function Get-PackageParams {
    Param (
        [Parameter(Mandatory=$false)]
        [string] $scriptPath = "",
        [Parameter(Mandatory=$true)]
        [PSObject] $settingsJSON,
        [Parameter(Mandatory=$true)]
        [PSObject] $appJSON,
        [Parameter(Mandatory=$true)]
        [ref] $packageName,
        [Parameter(Mandatory=$true)]
        [ref] $packagePath,
        [Parameter(Mandatory=$false)]
        [bool] $runtime = $false

    )
    $packName = $($appJSON.publisher) + "_" + $($appJSON.name) + "_" + $($appJSON.version)
    if ($runtime) {
        if ("$($settingsJSON.packageOutputPath)" -eq "") {
            throw "For deployment of Runtime packages please specify a valid path in 'packageOutputPath' of settings.json"
        } else {
            $packagePath.Value = Resolve-WorkspaceFolderPath -scriptPath $scriptPath -folderPath $($settingsJSON.packageOutputPath)
        }
        $packageName.Value = $packName + "_runtime.app"
    } else {
        $packagePath.Value = ""
        $packageName.Value = $packName + ".app"
    }
}

function Export-BcContainerRuntimePackage {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $containerName,
        [Parameter(Mandatory=$true)]
        [string] $appName,
        [Parameter(Mandatory=$true)]
        [string] $packageFileName,
        [Parameter(Mandatory=$true)]
        [string] $packageFilePath,
        [string] $certificateFile        
    )

    if (-not (Test-DockerContainerExists -containerName $containerName)) {
        return
    }

    $containerPackageFile = Join-Path $hostHelperFolder "Extensions\$containerName\my\$packageFileName"
    $PackageFile = Join-Path $packageFilePath $packageFileName
    
    # Extract the package
    Invoke-ScriptInBcContainer -containerName $containerName -ScriptBlock { Param($packageFile, $appName)

        Write-Host "Exporting App $appName into Package $packageFile" -ForegroundColor Gray
        Get-NAVAppRuntimePackage -ServerInstance $ServerInstance -Tenant default -AppName $appName -Path $packageFile
    
    }  -ArgumentList (Get-BcContainerPath -ContainerName $containerName -Path $containerPackageFile), $appName

    # Sign the package, maybe
    if ("$certificateFile" -ne "") {
        Write-Host ""
        Write-Host "Please type in the Certificate Password." -ForegroundColor Green
        $certificatepass = Read-Host "Password" -AsSecureString
        Sign-BcContainerApp -containerName $containerName -appFile $containerPackageFile -pfxFile $certificateFile -pfxPassword $certificatepass
    }

    # Export the package
    if ($containerPackageFile -ne $packageFile) {
        Write-Host "Copying package file '$packagefile' from container" -ForegroundColor Gray
        Copy-Item -Path $containerpackageFile -Destination $packageFile -Force
    }
}

function Test-DockerProcess {
    $stage = 'Docker readiness'
    $unchanged = 'This readiness check did not change any containers.'
    if (-not (Get-Command docker -ErrorAction Ignore)) {
        throw (New-BcExpectedFailure -Stage $stage -Message "The Docker CLI was not found. Install Docker or add it to PATH, then start the Windows container engine. $unchanged")
    }

    $PSNativeCommandUseErrorActionPreference = $false
    $recovery = "Check that Docker is running and that the active Docker context can reach the Windows container engine, then retry. $unchanged"
    try {
        $dockerVersion = @(docker version -f "{{.Server.Os}}/{{.Client.Version}}/{{.Server.Version}}" 2>$null)
        $dockerExitCode = $LASTEXITCODE
    } catch {
        throw (New-BcExpectedFailure -Stage $stage -Message "Could not invoke the Docker CLI to check service readiness. $recovery")
    }
    if ($dockerExitCode -ne 0) {
        throw (New-BcExpectedFailure -Stage $stage -Message (
            "Could not query the Docker service (exit code $dockerExitCode). $recovery"))
    }

    $versionParts = @(if ($dockerVersion.Count -eq 1) { ([string]$dockerVersion[0]).Split('/') })
    if ($versionParts.Count -ne 3 -or [string]::IsNullOrWhiteSpace($versionParts[0])) {
        throw (New-BcExpectedFailure -Stage $stage -Message (
            "Docker did not return server version information. Start Docker and verify that 'docker version' shows a Server section, then retry. $unchanged"))
    }
    if ($versionParts[0] -ieq 'linux') {
        throw (New-BcExpectedFailure -Stage $stage -Message "Docker is running Linux containers. Switch Docker to Windows containers and try again. $unchanged")
    }
    if ($versionParts[0] -ine 'windows') {
        throw (New-BcExpectedFailure -Stage $stage -Message "The active Docker engine did not report Windows container mode. Select the Windows container engine and try again. $unchanged")
    }
    Write-Host "Docker Client Version is $($versionParts[1])" -ForegroundColor Gray
    Write-Host "Docker Server Version is $($versionParts[2])" -ForegroundColor Gray
}

function Get-AppDependencies {
    [CmdletBinding()]
    param(            
        $AllAppFiles = @()   
    )    

    $AllApps = @()
    foreach ($App in $AllAppFiles) {
        if ($App.AppId) {
            $AppId = $App.AppId
        } else {
            $AppId = $App.id
        }

        #Write-Host "ExecutionContext.SessionState.LanguageMode = '$($ExecutionContext.SessionState.LanguageMode)'."
        #$ExecutionContext.SessionState.LanguageMode = 'FullLanguage' #because PS7.4 is broken, this would also solve the issue but only locally
        #$AllApps += [PSCustomObject]@{ #broken with PS7.4 #TODO: revisit after PS7.4.1 deployment
        $AllApps += New-Object -TypeName psobject -Property @{
            AppId        = $AppId
            Version      = $App.Version
            Name         = $App.Name
            Publisher    = $App.Publisher
            ProcessOrder = 0                            
            Dependencies = $App.Dependencies
            Path         = $App.path
        }
    }
    
    $FinalResult = @()

    $AllApps | ForEach-Object {    
        $FinalResult = Add-ToDependencyTree `
            -App $_ `
            -DependencyArray $FinalResult `
            -AppCollection $AllApps `
            -Order $AllApps.Count
    }

    $FinalResult
}

function Add-ToDependencyTree() {
    param(
        [PSObject] $App,
        [PSObject[]] $DependencyArray,
        [PSObject[]] $AppCollection,
        [Int] $Order = 1
    )   

    foreach ($Dependency in $App.Dependencies) {
        if ($Dependency.AppId) {
            $DepAppId = $Dependency.AppId
        } else {
            $DepAppId = $Dependency.id
        }
        $DependencyArray = Add-ToDependencyTree `
            -App ($AppCollection | Where-Object AppId -eq $DepAppId) `
            -DependencyArray $DependencyArray `
            -AppCollection $AppCollection `
            -Order ($Order - 1)
    }

    if (-not($DependencyArray | Where-Object AppId -eq $App.AppId)) {
        $DependencyArray += $App
        try {
            ($DependencyArray | Where-Object AppId -eq $App.AppId).ProcessOrder = $Order
        }
        catch { }
    }
    else {
        if (($DependencyArray | Where-Object AppId -eq $App.AppId).ProcessOrder -gt $Order) {
            ($DependencyArray | Where-Object AppId -eq $App.AppId).ProcessOrder = $Order
        } 
    }
    $DependencyArray
}

function Get-SortedApps {
    Param (
        [Parameter(Mandatory=$true)]
        [PSObject] $workspaceJSON
    )

    $appList = @()    
    foreach ($appPath in $workspaceJSON.folders.path) {
        $appJSON = @{}
        Get-AppJSON `
            -scriptPath $scriptPath `
            -appPath $appPath  `
            -appJSON ([ref]$appJSON)
        
        if ($null -ne $appJSON.application) {
            $appJSON | Add-Member -MemberType NoteProperty -Name path -Value $appPath
            $appList = $appList + @($appJSON)
        } 
    }
    (Get-AppDependencies($appList) | Sort-Object ProcessOrder)
}    

function Write-Done() {
    Write-Host ""
    Write-Host "!!!!!!!!!!!!!!!!!!!!!!" -ForegroundColor Green
    Write-Host "!!!!     DONE     !!!!" -ForegroundColor Green
    Write-Host "!!!!!!!!!!!!!!!!!!!!!!" -ForegroundColor Green
    Write-Host ""
}

function Clear-Artifacts {
    Param (
        [Parameter(Mandatory=$true)]
        [string] $scriptPath,
        [Parameter(Mandatory=$true)]
        [PSObject] $workspaceJSON
    )
    $workspaceRootPath = Get-WorkspaceRootPath -scriptPath $scriptPath

    if (Confirm-Option -question "Do you want to clear the translation files?" -PromptId "clearArtifacts.translationFiles" -Risk "Deletes generated translation files from the workspace.") {
        foreach ($appPath in $workspaceJSON.folders.path) {
            # Read app.json
            $appPath = Resolve-WorkspaceFolderPath -scriptPath $scriptPath -folderPath $appPath

            # Confirm it is an app folder
            if (Test-Path $(Join-Path $appPath "app.json")) {
                Get-ChildItem -Path $appPath -Include *.g.xlf -Recurse | Remove-Item
            }
        }
        Write-Host "Translation files cleared." -ForegroundColor Blue
    }
    
    if (Confirm-Option -question "Do you want to clear all APP files? You will need to download symbols for all projects." -PromptId "clearArtifacts.appFiles" -Risk "Deletes APP files and requires downloading symbols again.") {
        foreach ($appPath in $workspaceJSON.folders.path) {
            # Read app.json
            $appPath = Resolve-WorkspaceFolderPath -scriptPath $scriptPath -folderPath $appPath

            # Confirm it is an app folder
            if (Test-Path $(Join-Path $appPath "app.json")) {
                Get-ChildItem -Path $appPath -Include *.app -Recurse | Remove-Item
            }
        }
        Write-Host "APP files cleared." -ForegroundColor Blue
    }
}

function Test-HostsFileWritable {
    $hostsFile = "$env:SystemRoot\System32\drivers\etc\hosts"
    try {
        $file = [System.IO.File]::Open($hostsFile, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::ReadWrite)
        $file.Close()
        return $true
    }
    catch {
        return $false
    }
}

function Repair-HostsFilePermissions {
    if (Test-HostsFileWritable) {
        return $true
    }

    Write-Host "Hosts file is not writable. Running Check-BcContainerHelperPermissions -Fix to enable container hostname updates." -ForegroundColor Yellow
    Check-BcContainerHelperPermissions -Fix

    return (Test-HostsFileWritable)
}

function Get-QualifiedDockerContainerConfigurations {
    Param (
        [Parameter(Mandatory=$true)]
        [PSObject] $settingsJSON
    )

    return @($settingsJSON.configurations | Where-Object {
        $_.serverType -eq "Container" -and -not [string]::IsNullOrWhiteSpace($_.container)
    })
}

function Test-UniqueDockerContainerConfigurationNames {
    Param (
        [Parameter(Mandatory=$true)]
        [array] $configurations
    )

    $duplicates = @($configurations |
        Group-Object -Property { ([string]$_.container).Trim().ToLowerInvariant() } |
        Where-Object { $_.Count -gt 1 })

    if ($duplicates.Count -eq 0) {
        return $true
    }

    Write-Host "Create container operation stopped." -ForegroundColor Red
    Write-Host "Each Container configuration must specify a unique 'container' value." -ForegroundColor Red
    Write-Host "Duplicate container values found:" -ForegroundColor Red

    foreach ($duplicate in $duplicates) {
        $containerName = $duplicate.Group[0].container
        $configurationNames = @($duplicate.Group | ForEach-Object { $_.name }) -join "', '"
        Write-Host " - '$containerName' is used by configurations '$configurationNames'." -ForegroundColor Red
    }

    Write-Host "Update the duplicate configuration entries and run the operation again." -ForegroundColor Yellow
    return $false
}

function Select-DockerContainerConfigurations {
    Param (
        [Parameter(Mandatory=$true)]
        [PSObject] $settingsJSON,
        [Parameter(Mandatory=$true)]
        [string] $operationName,
        [Parameter(Mandatory=$false)]
        [bool] $allowAll = $true
    )

    $qualifiedConfigurations = @(Get-QualifiedDockerContainerConfigurations -settingsJSON $settingsJSON)
    if ($qualifiedConfigurations.Count -eq 0) {
        Write-Host "No Container configurations with a non-empty container value found." -ForegroundColor Red
        return @()
    }

    if (-not (Test-UniqueDockerContainerConfigurationNames -configurations $qualifiedConfigurations)) {
        return @()
    }

    if ($qualifiedConfigurations.Count -eq 1) {
        return @($qualifiedConfigurations[0])
    }

    $options = @()
    foreach ($configuration in $qualifiedConfigurations) {
        $options += "$($configuration.name) ($($configuration.container))"
    }
    if ($allowAll) {
        $options += "All qualified containers"
    }

    $selectedIndex = Select-IndexFromList `
        -Title "Select container configuration for $($operationName):" `
        -Options $options `
        -DefaultIndex 0

    if ($allowAll -and $selectedIndex -eq ($options.Count - 1)) {
        return $qualifiedConfigurations
    }

    return @($qualifiedConfigurations[$selectedIndex])
}

function Get-ConfiguredContainerLicenseFile {
    Param ([PSObject] $settingsJSON)

    $configuredPath = [string]$settingsJSON.licenseFile
    if ([string]::IsNullOrWhiteSpace($configuredPath)) {
        return ""
    }

    if (-not (Test-Path -LiteralPath $configuredPath -PathType Leaf)) {
        Write-Warning "The license file '$configuredPath' could not be found. Verify and install the license as a separate step."
        return ""
    }

    return (Resolve-Path -LiteralPath $configuredPath).Path
}

function New-DockerContainer {
    Param (
        [bool] $testMode = $false,
        [Parameter(Mandatory=$true)]
        [string] $scriptPath,
        [Parameter(Mandatory=$true)]
        [PSObject] $appJSON,
        [Parameter(Mandatory=$true)]
        [PSObject] $settingsJSON,
        [Parameter(Mandatory=$true)]
        [PSObject] $workspaceJSON,
        [Parameter(Mandatory=$true)]
        [string] $selectArtifact,
        [Parameter(Mandatory=$true)]
        [bool] $pullFullArtifact,
        [Parameter(Mandatory=$false)]
        [bool] $honorAutoRestoreBackup = $false,
        [Parameter(Mandatory=$false)]
        [bool] $deferInitialBackupExport = $false
    )
    
    $selectedConfigurations = @(Select-DockerContainerConfigurations `
        -settingsJSON $settingsJSON `
        -operationName "container creation")

    if ($selectedConfigurations.Count -eq 0) {
        $false
        return
    }

    $appArtifactType = Get-WorkspaceArtifactType -scriptPath $scriptPath -workspaceJSON $workspaceJSON -appJSON $appJSON

    foreach ($configuration in $selectedConfigurations) {

        if ($configuration.PSObject.Properties['autoExtractAssemblies'] -and
            $configuration.autoExtractAssemblies -eq $true -and $appArtifactType -ne 'OnPrem') {
            throw "autoExtractAssemblies requires at least one workspace app.json target OnPrem for container '$($configuration.container)'."
        }

        # No mutex for the time being, we do it manually
        $credential = Get-BcConfigurationCredential -configuration $configuration
        $auth = $configuration.authentication

        if ($appJSON.application -eq "") {
            throw "Artifact URL could not be determined based on $appPath\app.json. Processing aborted."
        } else {
            $appJSONapplication = Get-ContainerArtifactApplicationVersion `
                -Configuration $configuration `
                -WorkspaceAppJSON $appJSON
            if ($selectArtifact -eq 'Closest') {
                Write-Host "Retrieving artifact URL for $appArtifactType app version $($appJSON.application)."
            } else {
                $versionParts = $appJSONapplication -split '\.'
                $cleanVersion = @()
                for ($i = $versionParts.Length - 1; $i -ge 0; $i--) {
                    if ($versionParts[$i] -ne "0" -or $cleanVersion.Count -gt 0) {
                        $cleanVersion = ,$versionParts[$i] + $cleanVersion
                    }
                }
                $appJSONapplication = $cleanVersion -join '.'
                Write-Host "Retrieving $selectArtifact artifact URL for version $appJSONapplication."
            }
        }

        if (-not $testmode) {
            $Parameters = @{
                type = $appArtifactType
                country = $settingsJSON.country
                version = $appJSONapplication
                select = $selectArtifact
            }
            $artifactUrl = Get-BcArtifactUrl @Parameters
            if ("$artifactUrl" -eq "") {
                throw "Artifact URL could not be determined for $appArtifactType app version $($appJSON.application). Processing aborted."
            } else {
                Write-Host "Using artifact URL $artifactUrl."
            }
        }

        <# AVAILABLE PARAMETERS
        [switch] $accept_eula,
        [switch] $accept_insiderEula,
        [switch] $accept_outdated = $true,
        [string] $containerName = $bcContainerHelperConfig.defaultContainerName,
        [string] $imageName = "",
        [string] $artifactUrl = "", 
        [Alias('navDvdPath')]
        [string] $dvdPath = "", 
        [Alias('navDvdCountry')]
        [string] $dvdCountry = "",
        [Alias('navDvdVersion')]
        [string] $dvdVersion = "",
        [Alias('navDvdPlatform')]
        [string] $dvdPlatform = "",
        [string] $locale = "",
        [switch] $setServiceTierUserLocale,
        [string] $licenseFile = "",
        [PSCredential] $Credential = $null,
        [string] $authenticationEMail = "",
        [string] $AadTenant = "",
        [string] $AadAppId = "",
        [string] $AadAppIdUri = "",
        [string] $memoryLimit = "",
        [string] $sqlMemoryLimit = "",
        [ValidateSet('','process','hyperv')]
        [string] $isolation = "",
        [string] $databaseServer = "",
        [string] $databaseInstance = "",
        [string] $databasePrefix = "",
        [string] $databaseName = "",
        [switch] $replaceExternalDatabases,
        [string] $bakFile = "",
        [string] $bakFolder = "",
        [PSCredential] $databaseCredential = $null,
        [ValidateSet('None','Desktop','StartMenu','CommonStartMenu','CommonDesktop','DesktopFolder','CommonDesktopFolder')]
        [string] $shortcuts='Desktop',
        [switch] $updateHosts,
        [switch] $useSSL,
        [switch] $installCertificateOnHost,
        [switch] $includeAL,
        [string] $runTxt2AlInContainer = $containerName,
        [switch] $includeCSide,
        [switch] $enableSymbolLoading,
        [switch] $enableTaskScheduler,
        [switch] $doNotExportObjectsToText,
        [switch] $alwaysPull,
        [switch] $forceRebuild,
        [switch] $useBestContainerOS,
        [string] $useGenericImage,
        [switch] $assignPremiumPlan,
        [switch] $multitenant,
        [switch] $filesOnly,
        [string[]] $addFontsFromPath = @(""),
        [hashtable] $featureKeys = $null,
        [switch] $clickonce,
        [switch] $includeTestToolkit,
        [switch] $includeTestLibrariesOnly,
        [switch] $includeTestFrameworkOnly,
        [switch] $includePerformanceToolkit,
        [ValidateSet('no','on-failure','unless-stopped','always')]
        [string] $restart='unless-stopped',
        [ValidateSet('Windows','NavUserPassword','UserPassword','AAD')]
        [string] $auth='Windows',
        [int] $timeout = 1800,
        [int] $sqlTimeout = 300,
        [string[]] $additionalParameters = @(),
        $myScripts = @(),
        [string] $TimeZoneId = $null,
        [int] $WebClientPort,
        [int] $FileSharePort,
        [int] $ManagementServicesPort,
        [int] $ClientServicesPort,
        [int] $SoapServicesPort,
        [int] $ODataServicesPort,
        [int] $DeveloperServicesPort,
        [int[]] $PublishPorts = @(),
        [string] $PublicDnsName,
        [string] $network = "",
        [string] $hostIP = "",
        [string] $macAddress = "",
        [string] $IP = "",
        [string] $dns = "",
        [switch] $useTraefik,
        [switch] $useCleanDatabase,
        [switch] $useNewDatabase,
        [switch] $runSandboxAsOnPrem,
        [switch] $doNotCopyEntitlements,
        [string[]] $copyTables = @(),
        [switch] $dumpEventLog,
        [switch] $doNotCheckHealth,
        [switch] $doNotUseRuntimePackages = $true,
        [string] $vsixFile = "",
        [string] $applicationInsightsKey,
        [scriptblock] $finalizeDatabasesScriptBlock,
        [switch] $useSqlServerModule = $bcContainerHelperConfig.useSqlServerModule
        #>

        $Parameters = @{
            accept_eula = $true
            assignPremiumPlan = $true
            containerName = $configuration.container
            credential = $credential
            auth = $auth
            artifactUrl = $artifactUrl
            shortcuts = $settingsJSON.shortcuts
            }

        $resolvedMultitenantMode = Resolve-ContainerMultitenantMode -configuration $configuration
        if ($null -ne $resolvedMultitenantMode) {
            $Parameters.multitenant = $resolvedMultitenantMode
        }

        $updateHosts = -not ($configuration.PSObject.Properties['updateHosts'] -and ([string]$configuration.updateHosts).Trim().ToLowerInvariant() -eq 'false')
        if ($updateHosts) {
            if (Repair-HostsFilePermissions) {
                $Parameters.updateHosts = $true
            } else {
                throw "Hosts file is not writable after running Check-BcContainerHelperPermissions -Fix. Container hostname resolution is required, so create-container processing cannot continue."
            }
        }

        if ($appArtifactType -eq "OnPrem" -and $appJSON.application -ge [Version]"18.0.0.0") {
                $Parameters.runSandboxAsOnPrem = $true
            }

        if ($pullFullArtifact) {
            $Parameters.alwaysPull = $true
        }

        $licenseFile = Get-ConfiguredContainerLicenseFile -settingsJSON $settingsJSON
        if (-not [string]::IsNullOrWhiteSpace($licenseFile)) {
            $Parameters.licenseFile = $licenseFile
        }

        if ($configuration.includeTestToolkit -eq 'true') {
            $Parameters.includeTestToolkit = $true
        }

        foreach ($parameterName in @('network', 'hostIP', 'macAddress', 'IP', 'dns', 'memoryLimit', 'sqlMemoryLimit')) {
            if ($configuration.PSObject.Properties[$parameterName] -and -not [string]::IsNullOrWhiteSpace($configuration.$parameterName)) {
                if ($parameterName -eq 'network' -and -not $testmode) {
                    $Parameters[$parameterName] = Ensure-DockerNetwork -network ([string]$configuration.$parameterName)
                } else {
                    $Parameters[$parameterName] = [string]$configuration.$parameterName
                }
            }
        }
            
        if (-not $testmode -and $honorAutoRestoreBackup -and (Test-AutoRestoreBackup -configuration $configuration)) {
            $backupRootPath = Get-SqlBackupRootPath `
                -scriptPath $scriptPath `
                -sqlBackupPath $configuration.sqlBackupPath

            if (-not [string]::IsNullOrWhiteSpace($backupRootPath) -and (Test-Path -Path $backupRootPath -PathType Container)) {
                $backupEntries = @(Get-SqlBackupSetEntries -backupRootPath $backupRootPath)
                $appBackupEntries = @($backupEntries | Where-Object { $_.DatabaseRole -eq 'app' })
                $databaseBackupEntries = @($backupEntries | Where-Object { $_.DatabaseRole -eq 'database' })
                $resolvedMultitenantMode = Resolve-ContainerMultitenantMode `
                    -configuration $configuration `
                    -backupEntries $backupEntries
                if ($null -ne $resolvedMultitenantMode) {
                    $Parameters.multitenant = $resolvedMultitenantMode
                } else {
                    $Parameters.Remove('multitenant')
                }
                if ($appBackupEntries.Count -gt 0) {
                    $Parameters.bakFolder = Copy-SqlBackupSetToSharedFolder `
                        -containerName $configuration.container `
                        -backupRootPath $backupRootPath `
                        -sharedFolderName "NewContainer"

                    Write-Host "New container will be initialized from SQL backup set '$backupRootPath'." -ForegroundColor Green
                } elseif ($databaseBackupEntries.Count -gt 0) {
                    $Parameters.bakFolder = Copy-SqlBackupSetToSharedFolder `
                        -containerName $configuration.container `
                        -backupRootPath $backupRootPath `
                        -sharedFolderName "NewContainer"

                    Write-Host "New single-tenant container will be initialized from SQL backup set '$backupRootPath'." -ForegroundColor Green
                } elseif ($backupEntries.Count -gt 0) {
                    Write-Host "SQL backup folder '$backupRootPath' contains tenant backups but no application (*.app.bak) or single-tenant database (*.database.bak) backup. Container will use a fresh database." -ForegroundColor Yellow
                } else {
                    Write-Host "No SQL backup set found. Container will use a fresh database." -ForegroundColor Gray
                }
            } else {
                Write-Host "No SQL backup set found. Container will use a fresh database." -ForegroundColor Gray
            }

            if ($Parameters.ContainsKey('bakFolder') -and -not [string]::IsNullOrWhiteSpace($licenseFile)) {
                $licenseFileName = Split-Path -Path $licenseFile -Leaf
                $containerLicenseFile = "c:\run\my\$licenseFileName"
                $escapedContainerLicenseFile = $containerLicenseFile.Replace("'", "''")
                $Parameters.myScripts = @(
                    $licenseFile
                    @{
                        "SetupNavUsers.ps1" = @"
Write-Host "Importing License $escapedContainerLicenseFile before creating users"
Import-NAVServerLicense -LicenseFile '$escapedContainerLicenseFile' -ServerInstance `$ServerInstance -Database NavDatabase -WarningAction SilentlyContinue
. "c:\run\SetupNavUsers.ps1"
"@
                    }
                )
                Write-Host "SQL backup restore detected. The license will be imported before NAV user setup because BcContainerHelper skips -licenseFile for restored bakFolder databases." -ForegroundColor Yellow
            }
        }

        if (-not $testmode) {
            New-BcContainer @Parameters

            if ($Parameters.ContainsKey('bakFolder')) {
                Write-Host "SQL backup was restored while creating container '$($configuration.container)'. Starting post-restore application version assessment." -ForegroundColor Green
                Invoke-BcContainerSystemApplicationUpgradeAfterRestore -containerName $configuration.container
                $restoredTenants = @($backupEntries |
                    Where-Object DatabaseRole -eq "tenant" | Select-Object -ExpandProperty DatabaseName)
                if ($restoredTenants.Count -eq 0) { $restoredTenants = @("default") }
                Repair-BcContainerAdministratorAfterRestore -configuration $configuration -tenants $restoredTenants
            }

            if (-not $deferInitialBackupExport -and
                (Test-ShouldExportInitialTestContainerBackup -configuration $configuration)) {
                Export-InitialTestContainerSqlBackupSet `
                    -scriptPath $scriptPath `
                    -configuration $configuration
            }

            if ($configuration.PSObject.Properties['autoExtractAssemblies'] -and $configuration.autoExtractAssemblies -eq $true) {
                Invoke-ContainerAssemblyExtraction `
                    -scriptPath $scriptPath `
                    -settingsJSON $settingsJSON `
                    -workspaceJSON $workspaceJSON `
                    -configurations @($configuration) | Out-Null
            }
            if ($null -ne $configuration.bcData) {
                . (Join-Path $scriptPath 'common/BcDataMgt.ps1')
                Sync-ConfiguredBcData -ToolsetRoot $scriptPath -Configuration $configuration
            }
        }

        Write-Host "The docker instance $($configuration.container) should be ready." -ForegroundColor Green
        Write-Host ""
    }

    $true
}

function Update-ContainerServerConfiguration {
    Param (
        [Parameter(Mandatory=$true)]
        [PSObject] $settingsJSON
    )
    
    $configurationFound = $false
    foreach ($configuration in $($settingsJSON.configurations | Where-Object serverType -eq "Container")) {
        $configurationFound = $true
        if (-not (Test-DockerContainerExists -containerName $configuration.container)) {
            continue
        }

        Invoke-ScriptInNavContainer -containername $configuration.container -scriptblock {
            Param($settings)

            if ($settings.serverConfiguration) {
                foreach ($config in $settings.serverConfiguration) {
                    Write-Host "Verifying: the old value for $($config.KeyName) is $(Get-NavServerConfiguration -ServerInstance BC -KeyName $config.KeyName)" -ForegroundColor Gray
                    Write-Host "Setting $($config.KeyName) to $($config.KeyValue)" -ForegroundColor Gray
                    Set-NavServerConfiguration -ServerInstance BC -KeyName $config.KeyName -KeyValue $config.KeyValue -ApplyTo ConfigFile #possible ApplyTo options: ConfigFile,Memory,All
                    Write-Host "Verifying: the new value for $($config.KeyName) is $(Get-NavServerConfiguration -ServerInstance BC -KeyName $config.KeyName)" -ForegroundColor Gray
                }
            }

            Set-NavServerInstance -ServerInstance BC -restart
        } -ArgumentList $configuration

        Write-Host "The docker instance $($configuration.container) should now have the configuration updated." -ForegroundColor Green
        Write-Host ""
    }

    if (-not $configurationFound) {
        Write-Host "No Docker configurations found." -ForegroundColor Red
    }
}

function Update-BcLicense {
    Param (
        [bool] $testMode = $false,
        [Parameter(Mandatory=$true)]
        [string] $scriptPath,
        [Parameter(Mandatory=$true)]
        [PSObject] $settingsJSON
    )
    
    $configurationFound = $false
    foreach ($configuration in $($settingsJSON.configurations | Where-Object serverType -eq "Container")) {
        $configurationFound = $true
        if (-not (Test-DockerContainerExists -containerName $configuration.container)) {
            continue
        }

        if ($settingsJSON.licenseFile -eq "") {
            throw "A license file is not specified in Settings. Processing aborted."
        }
            
        $Parameters = @{
            restart = $true
            containerName = $configuration.container
            licenseFile = $settingsJSON.licenseFile
        }

        if (-not $testmode) {
            Import-BcContainerLicense @Parameters
        }

        Write-Host "The docker instance $($configuration.container) should have the new license installed." -ForegroundColor Green
        Write-Host ""
    }

    if (-not $configurationFound) {
        Write-Host "No Docker configurations found." -ForegroundColor Red
        $false
        return
    }

    $true
}

function Show-ActiveBcContainerLicenses {
    Param (
        [Parameter(Mandatory=$true)]
        [PSObject] $settingsJSON
    )

    $configurationFound = $false
    foreach ($configuration in $($settingsJSON.configurations | Where-Object serverType -eq "Container")) {
        $configurationFound = $true
        if (-not (Test-DockerContainerExists -containerName $configuration.container)) {
            continue
        }

        Write-Host ""
        Write-Host "Active license information for container '$($configuration.container)':" -ForegroundColor Green
        try {
            $licenseInformation = Get-BcContainerLicenseInformation -ContainerName $configuration.container -ErrorAction Stop
            if ($null -eq $licenseInformation) {
                Write-Host "No license information returned." -ForegroundColor Yellow
            } else {
                $licenseInformation | Out-Host
            }
        } catch {
            Write-Host "Failed to get license information for container '$($configuration.container)'." -ForegroundColor Red
            Write-Host $_.Exception.Message -ForegroundColor Red
        }
    }

    if (-not $configurationFound) {
        Write-Host "No Docker configurations found." -ForegroundColor Red
        $false
        return
    }

    $true
}

function Install-FontsToContainer {
    Param (
        [Parameter(Mandatory=$true)]
        [PSObject] $settingsJSON,
        [Parameter(Mandatory=$true)]
        [PSObject] $workspaceJSON,
        [Parameter(Mandatory=$true)]
        [ValidateSet("Dev", "Test", "Production")]
        [string] $targetType
    )

    $fontFolder = ".\src\report\" # TODO: make into setting
    $ex = @()

    foreach ($configuration in $($settingsJSON.configurations | Where-Object  { $_.targetType -eq $targetType })) {
        Write-Host "Deploying apps to '$($configuration.name)'." -ForegroundColor Blue
        switch ($configuration.serverType) {
            'Container' {
                if (-not (Test-DockerContainerExists -containerName $configuration.container)) {
                    continue
                }

                $params = @{
                    containerName = $configuration.container
                    path = $fontFolder
                }
                Write-Host ""
                Write-Host "Running " -ForegroundColor green -NoNewline
                Write-Host "Add-FontsToBcContainer" -ForegroundColor Blue -NoNewline
                Write-Host ":" -ForegroundColor green
                Add-FontsToBcContainer -ErrorAction SilentlyContinue -ErrorVariable ex @params
                if ($ex.length -gt 0) {
                    Write-Host "There was an error." -ForegroundColor Red
                    #Write-Host $ex.Exception -ForegroundColor Red
                }
            }
            Default {
                Write-Host "Cannot install fonts to serverType $serverType." -ForegroundColor Blue
            }
        }
    }
}


