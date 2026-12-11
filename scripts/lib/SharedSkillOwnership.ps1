# Shared by deployment, pruning and the live policy test.
. (Join-Path $PSScriptRoot 'PathBinding.ps1')

function Get-AgentHubObjectPropertyValue {
    param([AllowNull()]$Object, [Parameter(Mandatory)][string]$Name)
    if ($null -eq $Object) { return $null }
    if ($Object -is [Collections.IDictionary]) {
        if ($Object.Contains($Name)) { return $Object[$Name] }
        return $null
    }
    $property = $Object.PSObject.Properties[$Name]
    if ($property) { return $property.Value }
    return $null
}

function Normalize-SharedSkillRelativePath {
    param([AllowNull()][string]$RelativePath)
    if ([string]::IsNullOrWhiteSpace($RelativePath)) { return $null }
    $normalized = $RelativePath.Replace([char]92, '/')
    if ($normalized.StartsWith('/') -or $normalized.Contains(':')) { return $null }
    $parts = @($normalized -split '/')
    if ($parts -contains '' -or $parts -contains '.' -or $parts -contains '..') { return $null }
    return ($parts -join '/')
}

function Resolve-SharedSkillRelativePath {
    param(
        [Parameter(Mandatory)][string]$BasePath,
        [Parameter(Mandatory)][string]$RelativePath
    )
    $normalized = Normalize-SharedSkillRelativePath $RelativePath
    if (-not $normalized) { return $null }
    return [IO.Path]::GetFullPath((Join-Path $BasePath $normalized))
}

function Test-SharedSkillExactFileSet {
    param(
        [Parameter(Mandatory)][string]$BasePath,
        [Parameter(Mandatory)][string[]]$ExpectedRelativePaths,
        [string[]]$AdditionalAllowedRelativePaths = @()
    )
    if (-not (Test-Path -LiteralPath $BasePath -PathType Container)) { return $false }
    $required = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    $allowed = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($relativePath in $ExpectedRelativePaths) {
        $normalized = Normalize-SharedSkillRelativePath $relativePath
        if (-not $normalized) { return $false }
        [void]$required.Add($normalized)
        [void]$allowed.Add($normalized)
    }
    foreach ($relativePath in $AdditionalAllowedRelativePaths) {
        $normalized = Normalize-SharedSkillRelativePath $relativePath
        if (-not $normalized) { return $false }
        [void]$allowed.Add($normalized)
    }
    if ($required.Count -eq 0) { return $false }

    $baseFullPath = [IO.Path]::GetFullPath($BasePath).TrimEnd('\', '/')
    $files = @(Get-ChildItem -LiteralPath $BasePath -Recurse -File -Force)
    foreach ($file in $files) {
        $relative = $file.FullName.Substring($baseFullPath.Length).TrimStart('\', '/').Replace([char]92, '/')
        if (-not $allowed.Contains($relative)) { return $false }
        [void]$required.Remove($relative)
    }
    return ($required.Count -eq 0)
}

function Test-AutoClawBrowserSkillMirror {
    param([string]$Source, [string]$Shared)

    $files = @('SKILL.md', 'dist/autoglm-browser-service.exe')
    foreach ($relativePath in $files) {
        $sourceFile = Join-Path $Source $relativePath
        $sharedFile = Join-Path $Shared $relativePath
        if (-not (Test-Path -LiteralPath $sourceFile -PathType Leaf) -or
            -not (Test-Path -LiteralPath $sharedFile -PathType Leaf) -or
            (Get-FileHash -LiteralPath $sourceFile).Hash -ne (Get-FileHash -LiteralPath $sharedFile).Hash) {
            return $false
        }
    }
    # The exported skill contains the document and executable. Additional files
    # can change what another host discovers, so flag the directory in that case.
    $sharedFiles = @(Get-ChildItem -LiteralPath $Shared -Recurse -File -Force)
    if ($sharedFiles.Count -ne $files.Count) { return $false }
    $signature = Get-AuthenticodeSignature -LiteralPath (Join-Path $Shared $files[1])
    return ($signature.Status -eq 'Valid' -and
        $signature.SignerCertificate.Subject -match '(?:^|, )O=JINGSHENG HENGXING TECHNOLOGY PTE\. LTD\.(?:,|$)')
}

function Test-MaintainerSharedSkillMirror {
    param(
        [Parameter(Mandatory)][string]$Source,
        [Parameter(Mandatory)][string]$Shared,
        [Parameter(Mandatory)][string[]]$Files
    )
    if (-not (Test-Path -LiteralPath $Source -PathType Container) -or
        -not (Test-Path -LiteralPath $Shared -PathType Container) -or
        $Files.Count -eq 0) {
        return $false
    }
    foreach ($relativePath in $Files) {
        $sourceFile = Resolve-SharedSkillRelativePath -BasePath $Source -RelativePath $relativePath
        $sharedFile = Resolve-SharedSkillRelativePath -BasePath $Shared -RelativePath $relativePath
        if (-not $sourceFile -or -not $sharedFile -or
            -not (Test-Path -LiteralPath $sourceFile -PathType Leaf) -or
            -not (Test-Path -LiteralPath $sharedFile -PathType Leaf) -or
            (Get-FileHash -LiteralPath $sourceFile).Hash -ne (Get-FileHash -LiteralPath $sharedFile).Hash) {
            return $false
        }
    }
    return (Test-SharedSkillExactFileSet -BasePath $Shared -ExpectedRelativePaths $Files)
}

function Test-BrowserSkillBundledReceipt {
    param([Parameter(Mandatory)][string]$Shared)

    $receiptPath = Join-Path $Shared '.bsk-source'
    if (-not (Test-Path -LiteralPath $receiptPath -PathType Leaf)) { return $false }
    try { $receipt = Get-Content -LiteralPath $receiptPath -Raw -Encoding UTF8 | ConvertFrom-Json }
    catch { return $false }
    if ([int](Get-AgentHubObjectPropertyValue $receipt 'version') -ne 2 -or
        [string](Get-AgentHubObjectPropertyValue $receipt 'source') -cne 'bundled') {
        return $false
    }
    $filesNode = Get-AgentHubObjectPropertyValue $receipt 'files'
    if ($null -eq $filesNode) { return $false }

    $relativePaths = [Collections.Generic.List[string]]::new()
    foreach ($property in @($filesNode.PSObject.Properties)) {
        $relativePath = Normalize-SharedSkillRelativePath $property.Name
        $expectedHash = [string]$property.Value
        if (-not $relativePath -or $expectedHash -notmatch '^[0-9a-fA-F]{64}$') { return $false }
        $filePath = Resolve-SharedSkillRelativePath -BasePath $Shared -RelativePath $relativePath
        if (-not $filePath -or -not (Test-Path -LiteralPath $filePath -PathType Leaf)) { return $false }
        $actualHash = (Get-FileHash -LiteralPath $filePath -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualHash -ne $expectedHash.ToLowerInvariant()) { return $false }
        [void]$relativePaths.Add($relativePath)
    }
    if ($relativePaths.Count -eq 0) { return $false }
    return (Test-SharedSkillExactFileSet -BasePath $Shared -ExpectedRelativePaths $relativePaths -AdditionalAllowedRelativePaths @('.bsk-source', '.bsk.lock'))
}

function Get-RegisteredSharedSkillPaths {
    param(
        [Parameter(Mandatory)][string]$UserProfile,
        [AllowNull()][object]$NativeConnectors
    )

    $agentDirectory = Join-Path $UserProfile '.agents'
    $skillsDirectory = Join-Path $agentDirectory 'skills'
    # AutoClaw deploys this mirror from its account-native skill store. Unlike
    # shared installs from GitHub, it does not produce a skills CLI receipt.
    if ((Get-AgentHubHostPlatformId) -eq 'windows') {
        $shared = Join-Path $skillsDirectory 'autoglm-browser-agent'
        if (Test-Path -LiteralPath $shared -PathType Container) {
            $context = New-AgentHubPathBindingContext -TargetUserProfile $UserProfile
            $accounts = Join-Path $context.EffectiveRoamingConfig 'AutoClaw-oversea-official/accounts'
            foreach ($account in @(Get-ChildItem -LiteralPath $accounts -Directory -ErrorAction SilentlyContinue)) {
                $source = Join-Path $account.FullName 'runtime/zwork-agent/skills/autoglm-browser-agent'
                try {
                    if (Test-AutoClawBrowserSkillMirror -Source $source -Shared $shared) {
                        [IO.Path]::GetFullPath($shared)
                        break
                    }
                } catch {
                    Write-Verbose 'Could not verify the AutoClaw browser skill mirror.'
                }
            }
        }
    }

    $browserSkill = Join-Path $skillsDirectory 'browser-skill'
    if ((Test-Path -LiteralPath $browserSkill -PathType Container) -and
        (Test-BrowserSkillBundledReceipt -Shared $browserSkill)) {
        [IO.Path]::GetFullPath($browserSkill)
    }

    $lockPath = Join-Path $agentDirectory '.skill-lock.json'
    # The installer uses XDG state for the invoking account only. A profile
    # override must not use that account's receipt to authorize another tree.
    $invokingProfile = Get-AgentHubDefaultHome
    $pathComparison = if ((Get-AgentHubHostPlatformId) -eq 'windows') { [StringComparison]::OrdinalIgnoreCase } else { [StringComparison]::Ordinal }
    if ($env:XDG_STATE_HOME -and $invokingProfile -and
        [string]::Equals([IO.Path]::GetFullPath($UserProfile).TrimEnd('\', '/'),
            [IO.Path]::GetFullPath($invokingProfile).TrimEnd('\', '/'), $pathComparison)) {
        $lockPath = Join-Path $env:XDG_STATE_HOME 'skills/.skill-lock.json'
    }
    $lock = $null
    if (Test-Path -LiteralPath $lockPath -PathType Leaf) {
        try { $lock = Get-Content -LiteralPath $lockPath -Raw -Encoding UTF8 | ConvertFrom-Json }
        catch { Write-Verbose "Cannot read the shared skill installer receipt: $_" }
    }

    if ($lock -and $lock.skills) {
        foreach ($extension in @(Get-AgentHubObjectPropertyValue (Get-AgentHubObjectPropertyValue $NativeConnectors 'thirdPartyExtensions') 'extensions')) {
            $source = [string](Get-AgentHubObjectPropertyValue $extension 'upstream') -replace '^https://github\.com/', ''
            foreach ($name in @(Get-AgentHubObjectPropertyValue $extension 'sharedSkillNames')) {
                if ([string]::IsNullOrWhiteSpace([string]$name)) { continue }
                $receiptProperty = $lock.skills.PSObject.Properties[$name]
                if (-not $receiptProperty) { continue }
                $entry = $receiptProperty.Value
                if ($entry.source -eq $source -and $entry.sourceType -eq 'github' -and
                    $entry.skillPath -ceq "skills/$name/SKILL.md") {
                    $skillPath = Join-Path $skillsDirectory $name
                    if (Test-Path -LiteralPath (Join-Path $skillPath 'SKILL.md') -PathType Leaf) {
                        [IO.Path]::GetFullPath($skillPath)
                    }
                }
            }
        }
    }

    $maintainerSkills = @(Get-AgentHubObjectPropertyValue (Get-AgentHubObjectPropertyValue $NativeConnectors 'maintainerSharedSkills') 'skills')
    foreach ($row in $maintainerSkills) {
        $name = [string](Get-AgentHubObjectPropertyValue $row 'name')
        if ($name -notmatch '^[A-Za-z0-9][A-Za-z0-9._-]*$') { continue }
        $skillPath = Join-Path $skillsDirectory $name
        if (-not (Test-Path -LiteralPath (Join-Path $skillPath 'SKILL.md') -PathType Leaf)) { continue }
        $kind = [string](Get-AgentHubObjectPropertyValue $row 'kind')
        if ($kind -eq 'home-canonical') {
            [IO.Path]::GetFullPath($skillPath)
        } elseif ($kind -eq 'mirror') {
            $sourcePath = [string](Get-AgentHubObjectPropertyValue $row 'sourcePath')
            $files = @(Get-AgentHubObjectPropertyValue $row 'files' | ForEach-Object { [string]$_ })
            if (-not [string]::IsNullOrWhiteSpace($sourcePath) -and $files.Count -gt 0 -and
                (Test-MaintainerSharedSkillMirror -Source $sourcePath -Shared $skillPath -Files $files)) {
                [IO.Path]::GetFullPath($skillPath)
            }
        }
    }
}

function Get-UnmanagedSharedSkills {
    param(
        [Parameter(Mandatory)][string]$UserProfile,
        [AllowNull()][object]$NativeConnectors
    )

    $registeredPaths = @(Get-RegisteredSharedSkillPaths -UserProfile $UserProfile -NativeConnectors $NativeConnectors)
    Get-ChildItem -LiteralPath (Join-Path $UserProfile '.agents/skills') -Force -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -ne 'synced' -and $_.FullName -notin $registeredPaths }
}
