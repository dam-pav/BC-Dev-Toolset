function New-BcPageScriptSettingsFailure {
    param([string] $Reason, [string] $Correction)

    return New-BcExpectedFailure -Stage 'page script settings validation' -Message (
        "$Reason $Correction Build, container preparation, and replay did not start.")
}

function Test-BcPageScriptPathWithinRoot {
    param([string] $Root, [string] $Path)

    $relative = [IO.Path]::GetRelativePath($Root, $Path)
    return -not ([IO.Path]::IsPathRooted($relative) -or $relative -eq '..' -or
        $relative.StartsWith('..' + [IO.Path]::DirectorySeparatorChar))
}

function New-BcPageScriptPathException {
    param([string] $Reason)

    $failure = [IO.IOException]::new($Reason)
    $failure.Data['BcPageScriptPathReason'] = $Reason
    return $failure
}

function Get-BcPageScriptPathFailureReason {
    param([Management.Automation.ErrorRecord] $Failure)

    $cause = $Failure.Exception
    while ($null -ne $cause) {
        if ($cause.Data['BcPageScriptPathReason']) { return [string]$cause.Data['BcPageScriptPathReason'] }
        if ($cause -is [UnauthorizedAccessException]) { return 'Access to the path was denied.' }
        if ($cause -is [ArgumentException]) { return 'The path syntax is invalid.' }
        $cause = $cause.InnerException
    }
    if ($Failure.CategoryInfo.Category -eq 'PermissionDenied') { return 'Access to the path was denied.' }
    if ($Failure.CategoryInfo.Category -eq 'InvalidArgument') { return 'The path syntax is invalid.' }
    return 'The Toolset could not read or resolve the path.'
}

function Get-BcPageScriptPathItem {
    param([string] $ValidatedPath)

    try { $item = Get-Item -LiteralPath $ValidatedPath -Force -ErrorAction Stop }
    catch [Management.Automation.ItemNotFoundException] { return }
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw (New-BcPageScriptPathException 'The path contains a symbolic link or junction.')
    }
    return $item
}

function Resolve-BcPageScriptAuthorizedDirectory {
    param([string] $ValidatedPath, [int] $LinkDepth = 0)

    # An explicitly configured directory may itself be a link. Resolve it
    # to the physical root before checking paths derived from that root.
    $volume = [IO.Path]::GetPathRoot($ValidatedPath)
    $current = $volume
    foreach ($segment in ($ValidatedPath.Substring($volume.Length) -split '[\\/]' | Where-Object { $_ })) {
        $current = [IO.Path]::Combine($current, $segment)
        try { $item = Get-Item -LiteralPath $current -Force -ErrorAction Stop }
        catch [Management.Automation.ItemNotFoundException] { return }
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) {
            if ($LinkDepth -ge 40) { throw (New-BcPageScriptPathException 'The directory contains an unresolved or circular link.') }
            $target = $item.ResolveLinkTarget($false)
            if ($null -eq $target) { throw (New-BcPageScriptPathException 'The directory link does not have a supported target.') }
            $targetPath = ConvertTo-BcPageScriptPath -Value $target.FullName -BasePath $current
            $resolvedTarget = Resolve-BcPageScriptAuthorizedDirectory -ValidatedPath $targetPath -LinkDepth ($LinkDepth + 1)
            if (-not $resolvedTarget) { return }
            $current = $resolvedTarget
        } elseif (-not $item.PSIsContainer) {
            return
        }
    }
    if ([IO.Directory]::Exists($current)) { return $current }
}

function Assert-BcPageScriptPhysicalPath {
    param([string] $ValidatedPath)

    # Check ancestors top down so a link is detected before looking inside it.
    $ancestors = [System.Collections.Generic.Stack[string]]::new()
    for ($path = $ValidatedPath; $path; $path = [IO.Path]::GetDirectoryName($path)) {
        $ancestors.Push($path)
    }
    foreach ($path in $ancestors) {
        $null = Get-BcPageScriptPathItem -ValidatedPath $path
    }
}

function ConvertTo-BcPageScriptPath {
    param([string] $Value, [string] $BasePath)

    if ($IsWindows -and ($Value -match '^[\\/]{2}[?.][\\/]' -or
        ([IO.Path]::IsPathRooted($Value) -and -not [IO.Path]::IsPathFullyQualified($Value)))) {
        throw (New-BcPageScriptPathException 'The path must be relative or fully qualified.')
    }
    $path = [IO.Path]::GetFullPath($Value, $BasePath)
    $volume = [IO.Path]::GetPathRoot($path)
    if ($IsWindows -and $path.Substring($volume.Length) -match (
        '[:]|[ .](?:[\\/]|$)|(?:^|[\\/])(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])(?:[\\/.]|$)')) {
        throw (New-BcPageScriptPathException 'The path contains a Windows reserved filename or stream.')
    }
    return $path
}

function Get-BcPageScriptGitValue {
    param([string] $ValidatedDirectory, [string[]] $Arguments)

    $git = Get-Command git -CommandType Application -ErrorAction Ignore | Select-Object -First 1
    if (-not $git) { return }
    $PSNativeCommandUseErrorActionPreference = $false
    $result = & $git.Source -C $ValidatedDirectory @Arguments 2>$null
    if ($LASTEXITCODE -eq 0 -and @($result).Count -eq 1) { return [string]$result }
}

function Get-BcPageScriptAlGoProject {
    param([string] $ScriptPath, [string] $WorkspaceRoot, [PSObject] $WorkspaceJSON)

    $projects = [ordered]@{}
    foreach ($folder in @($WorkspaceJSON.folders)) {
        if ([string]::IsNullOrWhiteSpace($folder.path)) { continue }
        try {
            # VS Code workspace folders are explicitly authorized, including external folders.
            $appRoot = Resolve-WorkspaceFolderPath -scriptPath $ScriptPath -folderPath $folder.path
            $appRoot = ConvertTo-BcPageScriptPath -Value $appRoot -BasePath $WorkspaceRoot
            $appRoot = Resolve-BcPageScriptAuthorizedDirectory -ValidatedPath $appRoot
            if (-not $appRoot) { continue }
            $manifest = Get-BcPageScriptPathItem -ValidatedPath ([IO.Path]::Combine($appRoot, 'app.json'))
            if ($null -eq $manifest -or $manifest.PSIsContainer) { continue }

            $repoRoot = Get-BcPageScriptGitValue -ValidatedDirectory $appRoot -Arguments @('rev-parse', '--show-toplevel')
            if ($repoRoot) {
                $repoRoot = ConvertTo-BcPageScriptPath -Value $repoRoot -BasePath $appRoot
                if (-not (Test-BcPageScriptPathWithinRoot -Root $repoRoot -Path $appRoot)) {
                    throw (New-BcPageScriptPathException 'The Git repository root does not contain the workspace app.')
                }
            } elseif (Test-BcPageScriptPathWithinRoot -Root $WorkspaceRoot -Path $appRoot) {
                $repoRoot = $WorkspaceRoot
            } else {
                $repoRoot = $appRoot
            }

            for ($root = $appRoot; $root; $root = [IO.Path]::GetDirectoryName($root)) {
                $projectSettings = [IO.Path]::Combine($root, '.AL-Go', 'settings.json')
                Assert-BcPageScriptPhysicalPath -ValidatedPath $projectSettings
                $marker = Get-BcPageScriptPathItem -ValidatedPath $projectSettings
                if ($null -ne $marker -and -not $marker.PSIsContainer) {
                    $projects[$root] = [pscustomobject]@{ Root = $root; Repository = $repoRoot }
                    break
                }
                if ([IO.Path]::GetRelativePath($repoRoot, $root) -eq '.') { break }
            }
        } catch {
            $reason = Get-BcPageScriptPathFailureReason $_
            throw (New-BcPageScriptSettingsFailure (
                "Could not discover the owning AL-Go project for a VS Code workspace folder. $reason") (
                'Check the workspace folders and the AL-Go .AL-Go/settings.json markers. Use readable physical directories and files.'))
        }
    }
    return $projects.Values
}

function Test-BcPageScriptAlGoCondition {
    param([PSObject] $Condition, [hashtable] $Context)

    foreach ($key in $Context.Keys) {
        if ($null -eq $Condition.PSObject.Properties[$key]) { continue }
        $value = $Context[$key]
        $patterns = @($Condition.$key)
        if ($key -eq 'workflows') {
            $patterns = @($patterns | ForEach-Object { ([string]$_).Trim().Split([IO.Path]::GetInvalidFileNameChars()) -join '' })
        }
        if (-not $value -or -not ($patterns | Where-Object { $value -like $_ })) { return $false }
    }
    return $true
}

function Get-BcPageScriptAlGoSpecifications {
    param([PSObject] $Project)

    $repo = $Project.Repository
    $root = $Project.Root
    $user = if ($env:GITHUB_ACTOR) { $env:GITHUB_ACTOR } else { [Environment]::UserName }
    $workflow = if ($env:GITHUB_WORKFLOW) { $env:GITHUB_WORKFLOW } else { 'localDevEnv' }
    $workflow = $workflow.Trim().Split([IO.Path]::GetInvalidFileNameChars()) -join ''
    $branch = if ($env:GITHUB_EVENT_NAME -eq 'pull_request' -and $env:GITHUB_BASE_REF) {
        $env:GITHUB_BASE_REF
    } elseif ($env:GITHUB_REF_NAME) {
        $env:GITHUB_REF_NAME
    } else {
        Get-BcPageScriptGitValue -ValidatedDirectory $repo -Arguments @('symbolic-ref', '--quiet', '--short', 'HEAD')
    }
    $repository = $env:GITHUB_REPOSITORY
    if (-not $repository) {
        $origin = Get-BcPageScriptGitValue -ValidatedDirectory $repo -Arguments @('remote', 'get-url', 'origin')
        # Infer common GitHub clone URLs locally without displaying the remote URL.
        if ($origin -match '^(?:https://(?:[^/@]+@)?github\.com/|(?:ssh://)?git@github\.com[:/])([\w.-]+/[\w.-]+?)(?:\.git)?/?$') {
            $repository = $Matches[1]
        }
    }
    $context = @{
        buildModes = 'Default'
        branches = $branch
        # AL-Go compares conditional settings to the repository name without its owner.
        repositories = ($repository -split '/')[-1]
        projects = [IO.Path]::GetRelativePath($repo, $root).Replace('\', '/')
        workflows = $workflow
        users = $user
        triggers = $env:GITHUB_EVENT_NAME
    }

    $sources = @(
        @{ Name = 'ALGoOrgSettings'; Json = $env:ALGoOrgSettings }
        @{ Path = [IO.Path]::Combine($repo, '.github', 'AL-Go-TemplateRepoSettings.doNotEdit.json') }
        @{ Path = [IO.Path]::Combine($repo, '.github', 'AL-Go-Settings.json') }
        @{ Name = 'ALGoRepoSettings'; Json = $env:ALGoRepoSettings }
        @{ Path = [IO.Path]::Combine($repo, '.github', 'AL-Go-TemplateProjectSettings.doNotEdit.json') }
        @{ Path = [IO.Path]::Combine($root, '.AL-Go', 'settings.json') }
    )
    if ($workflow) {
        $sources += @{ Path = [IO.Path]::Combine($repo, '.github', "$workflow.settings.json") }
        $sources += @{ Path = [IO.Path]::Combine($root, '.AL-Go', "$workflow.settings.json") }
    }
    if (-not [string]::IsNullOrWhiteSpace($user) -and
        $user -notmatch '[\\/]' -and $user.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -eq -1) {
        $sources += @{ Path = [IO.Path]::Combine($root, '.AL-Go', "$user.settings.json") }
    }
    $sources += @{ Name = 'ALGoEnvSettings'; Json = $env:ALGoEnvSettings }

    $specifications = [System.Collections.Generic.List[object]]::new()
    $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $protected = $false
    foreach ($source in $sources) {
        $label = if ($source.Path) { $source.Path } else { $source.Name }
        try {
            if ($source.Path) {
                try {
                    $path = ConvertTo-BcPageScriptPath -Value $source.Path -BasePath $root
                    Assert-BcPageScriptPhysicalPath -ValidatedPath $path
                    $item = Get-BcPageScriptPathItem -ValidatedPath $path
                    if ($null -eq $item) { continue }
                    $json = Get-Content -LiteralPath $path -Raw -ErrorAction Stop
                } catch {
                    $reason = Get-BcPageScriptPathFailureReason $_
                    throw (New-BcPageScriptPathException $reason)
                }
            } else {
                $json = $source.Json
                if (-not $json) { continue }
            }
            $settings = ConvertFrom-Json -InputObject $json -NoEnumerate -ErrorAction Stop
            if ($settings -isnot [pscustomobject]) { throw [FormatException]::new('Expected a JSON object.') }
        } catch {
            $reason = if ($_.Exception.Data['BcPageScriptPathReason']) {
                $_.Exception.Data['BcPageScriptPathReason']
            } else {
                'The settings source does not contain a valid JSON object.'
            }
            throw (New-BcPageScriptSettingsFailure (
                "Could not read AL-Go settings source '$label' for project '$root'. $reason") (
                'Use a readable JSON object in an ordinary file or correct the supplied settings variable.'))
        }

        $layers = @($settings)
        foreach ($conditional in $settings.conditionalSettings) {
            if ($null -ne $conditional -and (Test-BcPageScriptAlGoCondition -Condition $conditional -Context $context)) {
                $layers += $conditional.settings
            }
        }
        foreach ($layer in $layers) {
            if ($null -eq $layer -or $null -eq $layer.PSObject.Properties['pageScriptingTests']) { continue }
            $protectInLayer = $layer.protectedSettings -contains 'pageScriptingTests'
            if ($protected -and -not $protectInLayer) { continue }
            if ($layer.overwriteSettings -contains 'pageScriptingTests') {
                $specifications.Clear()
                $seen.Clear()
            }
            $values = $layer.pageScriptingTests
            if ($values -isnot [array]) {
                throw (New-BcPageScriptSettingsFailure (
                    "AL-Go pageScriptingTests in '$label' for project '$root' must be an array.") (
                    'Use an array of project-relative YAML files, directories, or wildcard specifications.'))
            }
            for ($index = 0; $index -lt $values.Count; $index++) {
                $specification = $values[$index]
                if ($specification -isnot [string] -or [string]::IsNullOrWhiteSpace($specification)) {
                    throw (New-BcPageScriptSettingsFailure (
                        "AL-Go pageScriptingTests entry $($index + 1) in '$label' for project '$root' must be a non-empty string.") (
                        'Use a project-relative YAML file, directory, or wildcard specification.'))
                }
                if ($seen.Add($specification)) {
                    $specifications.Add([pscustomobject]@{ Value = $specification; Source = $label; Index = $index + 1 })
                }
            }
            if ($protectInLayer) { $protected = $true }
        }
    }
    return $specifications
}

function Find-BcPageScriptRecording {
    param([string] $ProjectRoot, [string] $Specification)

    # Expand one component at a time so wildcard-matched directories cannot
    # redirect a read outside the owning project via a junction or symlink.
    if ([IO.Path]::IsPathRooted($Specification)) { throw (New-BcPageScriptPathException 'The specification must be project-relative.') }
    $pattern = ConvertTo-BcPageScriptPath -Value ($Specification.Replace('\', '/')) -BasePath $ProjectRoot
    if (-not (Test-BcPageScriptPathWithinRoot -Root $ProjectRoot -Path $pattern)) {
        throw (New-BcPageScriptPathException 'The recording selection escapes the owning project.')
    }
    $matchedItems = @(Get-BcPageScriptPathItem -ValidatedPath $ProjectRoot)
    foreach ($segment in ([IO.Path]::GetRelativePath($ProjectRoot, $pattern) -split '[\\/]')) {
        if ($segment -eq '.') { continue }
        $matchedItems = @(foreach ($directory in $matchedItems) {
            if (-not $directory.PSIsContainer) { continue }
            if ([Management.Automation.WildcardPattern]::ContainsWildcardCharacters($segment)) {
                foreach ($item in (Get-ChildItem -LiteralPath $directory.FullName -Force -ErrorAction Stop)) {
                    if ($item.Name -like $segment) {
                        Get-BcPageScriptPathItem -ValidatedPath $item.FullName
                    }
                }
            } else {
                $literal = $segment -replace '`([\[\]*?`])', '$1'
                $resolved = ConvertTo-BcPageScriptPath -Value $literal -BasePath $directory.FullName
                if (-not (Test-BcPageScriptPathWithinRoot -Root $ProjectRoot -Path $resolved) -or
                    [IO.Path]::GetRelativePath($directory.FullName, $resolved) -cne $literal) {
                    throw (New-BcPageScriptPathException 'The recording selection contains an invalid path component.')
                }
                Get-BcPageScriptPathItem -ValidatedPath $resolved
            }
        })
    }
    foreach ($item in $matchedItems) {
        if ($item.PSIsContainer) {
            foreach ($file in (Get-ChildItem -LiteralPath $item.FullName -File -Filter '*.yml' -Force -ErrorAction Stop)) {
                (Get-BcPageScriptPathItem -ValidatedPath $file.FullName).FullName
            }
        } elseif ($item.Extension -in @('.yml', '.yaml')) {
            $item.FullName
        }
    }
}

function Resolve-BcPageScriptDirectory {
    param(
        [string] $Key,
        [string] $WorkspaceRoot,
        [PSObject] $SharedSettings,
        [PSObject] $LegacySettings
    )

    $value = $SharedSettings.$Key
    $usesShared = $null -ne $value -and ($value -isnot [string] -or -not [string]::IsNullOrWhiteSpace($value))
    $label = "settings.bcDevToolset.$Key in the shared workspace"
    $base = $WorkspaceRoot
    if (-not $usesShared) {
        $value = $LegacySettings.$Key
        $label = "$Key in the legacy local settings"
        $base = (Get-Location -PSProvider FileSystem).ProviderPath
    }
    $correction = "Set settings.bcDevToolset.$Key in the shared workspace to an existing physical directory."
    if ($value -isnot [string] -or [string]::IsNullOrWhiteSpace($value)) {
        throw (New-BcPageScriptSettingsFailure "No directory is configured for $label." $correction)
    }
    try {
        $path = ConvertTo-BcPageScriptPath -Value $value -BasePath $base
        if ($usesShared -and -not [IO.Path]::IsPathRooted($value) -and
            -not (Test-BcPageScriptPathWithinRoot -Root $base -Path $path)) {
            throw (New-BcPageScriptPathException 'The relative directory escapes the shared workspace.')
        }
        if ($usesShared -and -not [IO.Path]::IsPathRooted($value)) {
            Assert-BcPageScriptPhysicalPath -ValidatedPath $path
            $directory = Get-BcPageScriptPathItem -ValidatedPath $path
            if ($directory.PSIsContainer) { return $directory.FullName }
        } else {
            $directory = Resolve-BcPageScriptAuthorizedDirectory -ValidatedPath $path
            if ($directory) { return $directory }
        }
    } catch {
        $reason = Get-BcPageScriptPathFailureReason $_
        throw (New-BcPageScriptSettingsFailure "The directory configured by $label is invalid or unreadable. $reason" $correction)
    }
    throw (New-BcPageScriptSettingsFailure "The directory configured by $label does not exist." $correction)
}

function Resolve-BcPageScriptReplaySettings {
    param([string] $ScriptPath, [PSObject] $WorkspaceJSON, [PSObject] $SettingsJSON)

    $workspaceRoot = (Get-WorkspaceRootPath -scriptPath $ScriptPath).FullName
    try {
        $workspaceRoot = Resolve-BcPageScriptAuthorizedDirectory -ValidatedPath $workspaceRoot
        if (-not $workspaceRoot) { throw (New-BcPageScriptPathException 'The workspace directory does not exist.') }
    } catch {
        $reason = Get-BcPageScriptPathFailureReason $_
        throw (New-BcPageScriptSettingsFailure "Could not resolve the shared workspace directory. $reason" (
            'Reopen the workspace from an accessible directory and retry.'))
    }
    $shared = $WorkspaceJSON.settings.bcDevToolset
    if ($null -eq $shared) { $shared = $WorkspaceJSON.settings.'dam-pav.bcdevtoolset' }
    $comparison = if ($IsWindows) { [StringComparer]::OrdinalIgnoreCase } else { [StringComparer]::Ordinal }
    $recordings = [System.Collections.Generic.HashSet[string]]::new($comparison)
    foreach ($project in (Get-BcPageScriptAlGoProject -ScriptPath $ScriptPath -WorkspaceRoot $workspaceRoot -WorkspaceJSON $WorkspaceJSON)) {
        foreach ($specification in (Get-BcPageScriptAlGoSpecifications -Project $project)) {
            $label = "AL-Go pageScriptingTests entry $($specification.Index) in '$($specification.Source)' for project '$($project.Root)'"
            $correction = 'Point the entry to an existing .yml or .yaml file, a directory containing .yml files, or a matching wildcard within the project. Use physical files and directories.'
            try {
                $files = @(Find-BcPageScriptRecording -ProjectRoot $project.Root -Specification $specification.Value)
            } catch {
                $reason = Get-BcPageScriptPathFailureReason $_
                throw (New-BcPageScriptSettingsFailure "$label could not be resolved safely. $reason" $correction)
            }
            if ($files.Count -eq 0) {
                throw (New-BcPageScriptSettingsFailure "$label matched no .yml files." $correction)
            }
            foreach ($file in $files) { $null = $recordings.Add($file) }
        }
    }
    if ($recordings.Count -eq 0) {
        $directory = Resolve-BcPageScriptDirectory -Key 'recordingsPath' -WorkspaceRoot $workspaceRoot -SharedSettings $shared -LegacySettings $SettingsJSON
        try {
            foreach ($file in (Get-ChildItem -LiteralPath $directory -File -Filter '*.yml' -Force -ErrorAction Stop)) {
                $null = Get-BcPageScriptPathItem -ValidatedPath $file.FullName
                $null = $recordings.Add($file.FullName)
            }
        } catch {
            $reason = Get-BcPageScriptPathFailureReason $_
            throw (New-BcPageScriptSettingsFailure "Could not read recordingsPath directory '$directory'. $reason" (
                'Check directory permissions and use physical .yml recording files.'))
        }
        if ($recordings.Count -eq 0) {
            throw (New-BcPageScriptSettingsFailure "The recordingsPath directory '$directory' matched no .yml files." (
                'Add recordings or set settings.bcDevToolset.recordingsPath to a directory containing .yml recordings.'))
        }
    }
    $results = Resolve-BcPageScriptDirectory -Key 'pageScriptTestResultsPath' -WorkspaceRoot $workspaceRoot -SharedSettings $shared -LegacySettings $SettingsJSON
    return [pscustomobject]@{
        ReplayPatterns = @(ConvertTo-BcPageScriptReplayPattern -Recordings @($recordings | Sort-Object -CaseSensitive))
        ResultsPath = $results
    }
}

function ConvertTo-BcPageScriptReplayPattern {
    param([string[]] $Recordings)

    # Replay accepts one Node glob string. Use exact paths so overlapping
    # AL-Go specifications cannot run a recording twice. Keep combined
    # patterns below the environment size limit used by the replay script.
    $group = [System.Collections.Generic.List[string]]::new()
    $groupLength = 2
    foreach ($recording in $Recordings) {
        $pattern = [regex]::Replace($recording.Replace('\', '/'), '[\[\]{}()*?]', {
            param($match)
            return '[' + $match.Value + ']'
        })
        if ($pattern -match '\{[^}]*,[^{]*\}') {
            # Node parses commas between braces as alternatives, even inside a
            # character class. A narrow character range avoids that syntax.
            # Use it only when it selects exactly the validated physical file.
            $parent = [IO.Path]::GetDirectoryName($recording)
            $file = [IO.Path]::GetFileName($recording)
            $candidate = $pattern.Replace(',', '[+--]')
            $leafPattern = '^' + [regex]::Escape($file).Replace(',', '[+,\-]') + '$'
            try {
                $alternates = @(Get-ChildItem -LiteralPath $parent -Force -ErrorAction Stop | Where-Object {
                    if ($IsWindows) {
                        $_.Name -ine $file -and $_.Name -imatch $leafPattern
                    } else {
                        $_.Name -cne $file -and $_.Name -cmatch $leafPattern
                    }
                })
            } catch {
                $reason = Get-BcPageScriptPathFailureReason $_
                throw (New-BcPageScriptSettingsFailure "Could not verify an exact replay filename in '$parent'. $reason" (
                    'Check the directory permissions and retry.'))
            }
            if ($parent.Contains(',') -or $alternates.Count -gt 0) {
                throw (New-BcPageScriptSettingsFailure (
                    "Replay cannot identify one exact recording for a path containing commas between braces in '$parent'.") (
                    'Rename the affected folder or recording and update the selection before retrying.'))
            }
            $candidate
            continue
        }
        if ($pattern -match '[{},]' -or $pattern.StartsWith('//', [StringComparison]::Ordinal)) {
            # Keep literal delimiters out of a brace-expanded group.
            # Windows path normalization also drops nested UNC prefixes.
            $pattern
            continue
        }
        if ($groupLength + $pattern.Length + 1 -gt 16000 -and $group.Count -gt 0) {
            if ($group.Count -eq 1) { $group[0] } else { '{' + ($group -join ',') + '}' }
            $group.Clear()
            $groupLength = 2
        }
        $group.Add($pattern)
        $groupLength += $pattern.Length + 1
    }
    if ($group.Count -eq 1) { $group[0] }
    if ($group.Count -gt 1) { '{' + ($group -join ',') + '}' }
}

function New-BcPageScriptResultsSubdirectory {
    param([string] $ValidatedRoot, [string] $Name)

    try {
        $path = ConvertTo-BcPageScriptPath -Value $Name -BasePath $ValidatedRoot
        if ([IO.Path]::GetRelativePath($ValidatedRoot, $path) -cne $Name -or $Name -notmatch '^(BC-[0-9.]+|batch-[1-9][0-9]*)$') {
            throw (New-BcPageScriptPathException 'The result directory is outside the configured results root.')
        }
        Assert-BcPageScriptPhysicalPath -ValidatedPath $path
        return [IO.Directory]::CreateDirectory($path).FullName
    } catch {
        $reason = Get-BcPageScriptPathFailureReason $_
        throw (New-BcExpectedFailure -Stage 'page script result directory preparation' -Message (
            "Could not create or use '$Name' under the configured page script results directory '$ValidatedRoot'. $reason Check permissions and confirm the target is a physical directory. Replay for this result directory did not start."))
    }
}
