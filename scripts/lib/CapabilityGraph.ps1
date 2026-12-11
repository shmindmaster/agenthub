#Requires -Version 5.1
<#
.SYNOPSIS
    Resolves the effective capability set from the core registry plus overlay.

Public-first layout:
  - Tracked packages live under packages/<id>.
  - Private packages live under overlays/personal/packages/<id> (gitignored).
  - Private capability rows live in overlays/personal/capabilities.json and
    load only when the personal overlay is present and lists their ids.
  - Public packages stay under packages/ — never disable
    them as part of overlay migration.
#>

function Assert-AgentHubSchemaVersion {
    param(
        [Parameter(Mandatory)]$Document,
        [Parameter(Mandatory)][string]$DocumentName,
        [Parameter(Mandatory)][int[]]$SupportedVersions,
        [switch]$AllowMissing
    )
    if ($null -eq $Document) { return }
    $prop = $Document.PSObject.Properties['schemaVersion']
    if (-not $prop) {
        if ($AllowMissing) { return }
        throw "Missing schemaVersion in $DocumentName (supported: $($SupportedVersions -join ', ')). Refusing to proceed before mutation."
    }
    $raw = $prop.Value
    $parsed = 0
    $isValidInt = ($null -ne $raw) -and -not ($raw -is [bool]) -and [int]::TryParse([string]$raw, [ref]$parsed) -and ([string]$raw -eq [string]$parsed)
    if (-not $isValidInt -or $parsed -notin $SupportedVersions) {
        throw "Unsupported schemaVersion '$raw' in $DocumentName (supported: $($SupportedVersions -join ', ')). Refusing to proceed before mutation."
    }
}

function Get-AgentHubOverlayRoot {
    param(
        [Parameter(Mandatory)][string]$RepositoryRoot,
        [switch]$PassThru,
        [switch]$ReportPrimaryCheckout
    )
    $checked = [Collections.Generic.List[string]]::new()
    $resolution = [pscustomobject]@{ Root = $null; Source = 'absent'; Checked = @() }
    if ($env:AGENTHUB_OVERLAY -eq 'off') {
        $resolution.Source = 'off'
        return $(if ($PassThru) { $resolution } else { $null })
    }
    if (-not [string]::IsNullOrWhiteSpace($env:AGENTHUB_OVERLAY)) {
        $explicit = [System.IO.Path]::GetFullPath($env:AGENTHUB_OVERLAY).TrimEnd('\', '/')
        if (-not (Test-Path -LiteralPath $explicit -PathType Container)) {
            throw "AGENTHUB_OVERLAY is '$explicit' but that directory does not exist. Pass a real overlay or AGENTHUB_OVERLAY=off."
        }
        $resolution.Root = $explicit
        $resolution.Source = 'AGENTHUB_OVERLAY'
        $resolution.Checked = @($explicit)
        return $(if ($PassThru) { $resolution } else { $resolution.Root })
    }
    $default = Join-Path $RepositoryRoot 'overlays\personal'
    $checked.Add($default)
    if (Test-Path -LiteralPath $default) {
        $resolution.Root = $default
        $resolution.Source = 'checkout'
    } else {
        $primary = Get-AgentHubPrimaryCheckoutRoot -RepositoryRoot $RepositoryRoot
        if ($primary) {
            $primaryOverlay = Join-Path $primary 'overlays\personal'
            if (-not $primaryOverlay.Equals($default, [StringComparison]::OrdinalIgnoreCase)) {
                $checked.Add($primaryOverlay)
            }
            if (Test-Path -LiteralPath $primaryOverlay) {
                $resolution.Root = $primaryOverlay
                $resolution.Source = 'primary-checkout'
                if ($ReportPrimaryCheckout) {
                    Write-Host "OVERLAY: $primaryOverlay (primary checkout)"
                }
            }
        }
        # The overlay's own clone beside the checkout (agenthub-private
        # next to ...\agenthub). A linked worktree looks beside its primary checkout.
        if (-not $resolution.Root) {
            $anchors = @($RepositoryRoot)
            if ($primary) { $anchors += $primary }
            foreach ($anchor in $anchors) {
                $sibling = Join-Path (Split-Path -Parent ([IO.Path]::GetFullPath($anchor).TrimEnd('\', '/'))) 'agenthub-private'
                if ($checked -contains $sibling) { continue }
                $checked.Add($sibling)
                if (Test-Path -LiteralPath (Join-Path $sibling 'overlay.json')) {
                    $resolution.Root = $sibling
                    $resolution.Source = 'sibling'
                    break
                }
            }
        }
    }
    $resolution.Checked = @($checked.ToArray())
    if ($PassThru) { return $resolution }
    return $resolution.Root
}

function Get-AgentHubPrimaryCheckoutRoot {
    param([Parameter(Mandatory)][string]$RepositoryRoot)
    try {
        $dotGit = Join-Path $RepositoryRoot '.git'
        if (-not (Test-Path -LiteralPath $dotGit -PathType Leaf)) { return $null }
        $line = [IO.File]::ReadAllText($dotGit).Trim()
        if ($line -notmatch '^gitdir:\s*(.+)$') { return $null }
        $gitDir = $Matches[1].Trim()
        if (-not [IO.Path]::IsPathRooted($gitDir)) { $gitDir = Join-Path $RepositoryRoot $gitDir }
        $gitDir = [IO.Path]::GetFullPath($gitDir)
        $commonFile = Join-Path $gitDir 'commondir'
        if (-not (Test-Path -LiteralPath $commonFile -PathType Leaf)) { return $null }
        $common = [IO.File]::ReadAllText($commonFile).Trim()
        if (-not [IO.Path]::IsPathRooted($common)) { $common = Join-Path $gitDir $common }
        $common = [IO.Path]::GetFullPath($common).TrimEnd('\', '/')
        if ((Split-Path -Leaf $common) -ne '.git') { return $null }
        return Split-Path -Parent $common
    } catch {
        return $null
    }
}

function Get-AgentHubOverlayManifest {
    param([string]$OverlayRoot)
    if (-not $OverlayRoot) { return $null }
    $path = Join-Path $OverlayRoot 'overlay.json'
    if (-not (Test-Path -LiteralPath $path)) {
        throw "Overlay root '$OverlayRoot' has no overlay.json."
    }
    $manifest = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-AgentHubSchemaVersion -Document $manifest -DocumentName $path -SupportedVersions @(1) -AllowMissing
    return $manifest
}

function Get-AgentHubPrivateMarketplaceName {
    # The marketplace that carries the overlay's private plugins. A maintainer names it
    # with privateMarketplaceName in overlay.json; a clone without one gets a neutral name.
    param([string]$OverlayRoot)
    if ($OverlayRoot) {
        $manifest = Get-AgentHubOverlayManifest -OverlayRoot $OverlayRoot
        if ($manifest.PSObject.Properties['privateMarketplaceName'] -and -not [string]::IsNullOrWhiteSpace([string]$manifest.privateMarketplaceName)) {
            return [string]$manifest.privateMarketplaceName
        }
    }
    return 'private-overlay'
}

function Get-AgentHubOverlayCapabilitiesDocument {
    param([string]$OverlayRoot)
    if (-not $OverlayRoot) { return $null }
    $path = Join-Path $OverlayRoot 'capabilities.json'
    if (-not (Test-Path -LiteralPath $path)) { return $null }
    $doc = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-AgentHubSchemaVersion -Document $doc -DocumentName $path -SupportedVersions @(1, 2) -AllowMissing
    return $doc
}

function Test-AgentHubCapabilityPrivate {
    param($Capability)
    if (-not $Capability.PSObject.Properties['visibility']) { return $false }
    return [string]$Capability.visibility -eq 'private'
}

function Get-AgentHubMergedCapabilitiesDocument {
    param(
        [Parameter(Mandatory)]$CapabilitiesDocument,
        [string]$OverlayRoot
    )
    $merged = [System.Collections.Generic.List[object]]::new()
    $seen = @{}
    foreach ($capability in @($CapabilitiesDocument.capabilities)) {
        if (-not $capability) { continue }
        $id = [string]$capability.id
        if ([string]::IsNullOrWhiteSpace($id)) { continue }
        if ($seen.ContainsKey($id)) {
            throw "Duplicate capability id in core registry: $id"
        }
        $seen[$id] = $true
        $merged.Add($capability)
    }
    $overlayDoc = Get-AgentHubOverlayCapabilitiesDocument -OverlayRoot $OverlayRoot
    if ($overlayDoc) {
        foreach ($capability in @($overlayDoc.capabilities)) {
            if (-not $capability) { continue }
            $id = [string]$capability.id
            if ([string]::IsNullOrWhiteSpace($id)) { continue }
            if ($seen.ContainsKey($id)) {
                throw "Overlay capability id '$id' collides with a core registry id."
            }
            if (-not (Test-AgentHubCapabilityPrivate $capability)) {
                throw "Overlay capability '$id' must set visibility: private."
            }
            $seen[$id] = $true
            $merged.Add($capability)
        }
    }
    $clone = [pscustomobject]@{}
    foreach ($prop in $CapabilitiesDocument.PSObject.Properties) {
        if ($prop.Name -eq 'capabilities') { continue }
        $clone | Add-Member -NotePropertyName $prop.Name -NotePropertyValue $prop.Value
    }
    $clone | Add-Member -NotePropertyName 'capabilities' -NotePropertyValue @($merged.ToArray())
    return $clone
}

function Get-AgentHubEffectiveCapabilities {
    param(
        [Parameter(Mandatory)]$CapabilitiesDocument,
        [string]$OverlayRoot
    )
    $mergedDoc = Get-AgentHubMergedCapabilitiesDocument `
        -CapabilitiesDocument $CapabilitiesDocument `
        -OverlayRoot $OverlayRoot
    $enabled = @{}
    if ($OverlayRoot) {
        $manifest = Get-AgentHubOverlayManifest -OverlayRoot $OverlayRoot
        foreach ($id in @($manifest.enabledCapabilityIds)) {
            if (-not [string]::IsNullOrWhiteSpace([string]$id)) {
                $enabled[[string]$id] = $true
            }
        }
    }
    $selected = [System.Collections.Generic.List[object]]::new()
    foreach ($capability in @($mergedDoc.capabilities)) {
        if (-not $capability) { continue }
        if (Test-AgentHubCapabilityPrivate $capability) {
            $id = [string]$capability.id
            if (-not $enabled.ContainsKey($id)) { continue }
        }
        $selected.Add($capability)
    }
    return $selected
}

function Resolve-AgentHubPackageRoot {
    param(
        [Parameter(Mandatory)][string]$RepositoryRoot,
        [Parameter(Mandatory)]$Capability,
        [string]$OverlayRoot
    )
    $id = [string]$Capability.id
    $source = [string]$Capability.canonicalSource
    if ([string]::IsNullOrWhiteSpace($source)) {
        $source = if (Test-AgentHubCapabilityPrivate $Capability) {
            "overlays/personal/packages/$id"
        } else {
            "packages/$id"
        }
    }
    $source = $source -replace '\\', '/'
    $sep = [IO.Path]::DirectorySeparatorChar
    if (Test-AgentHubCapabilityPrivate $Capability) {
        $publicTwin = [IO.Path]::GetFullPath((Join-Path $RepositoryRoot "packages\$id"))
        if (Test-Path -LiteralPath $publicTwin) {
            throw "Private capability '$id' still has a tracked packages/$id tree. Move it to overlays/personal/packages/$id."
        }
        if ($source -notmatch '^overlays/personal/packages/') {
            throw "Private capability '$id' canonicalSource must be under overlays/personal/packages/ (got '$source')."
        }
        if (-not $OverlayRoot) {
            throw "Private capability '$id' requires overlays/personal (or AGENTHUB_OVERLAY)."
        }
        $relativeSource = $source -replace '^overlays/personal/', ''
        $relativePath = $relativeSource.Replace('/', [IO.Path]::DirectorySeparatorChar)
        $resolved = [IO.Path]::GetFullPath((Join-Path $OverlayRoot $relativePath))
        $overlayFull = [IO.Path]::GetFullPath($OverlayRoot).TrimEnd('\', '/')
        $expectedPrefix = [IO.Path]::GetFullPath((Join-Path $overlayFull 'packages')) + $sep
        if (-not $resolved.StartsWith($expectedPrefix, [StringComparison]::OrdinalIgnoreCase)) {
            throw "canonicalSource for '$id' escapes the personal overlay: $source"
        }
    } else {
        $relativePath = $source.Replace('/', [IO.Path]::DirectorySeparatorChar)
        $resolved = [IO.Path]::GetFullPath((Join-Path $RepositoryRoot $relativePath))
        $rootFull = [IO.Path]::GetFullPath($RepositoryRoot).TrimEnd('\', '/')
        $rootPrefix = $rootFull + $sep
        if (-not ($resolved.Equals($rootFull, [StringComparison]::OrdinalIgnoreCase) -or
            $resolved.StartsWith($rootPrefix, [StringComparison]::OrdinalIgnoreCase))) {
            throw "canonicalSource for '$id' escapes the repository root: $source"
        }
        $expectedPrefix = [IO.Path]::GetFullPath((Join-Path $RepositoryRoot 'packages')) + $sep
        $expectedExact = [IO.Path]::GetFullPath((Join-Path $RepositoryRoot 'packages'))
        if (-not ($resolved.Equals($expectedExact, [StringComparison]::OrdinalIgnoreCase) -or
            $resolved.StartsWith($expectedPrefix, [StringComparison]::OrdinalIgnoreCase))) {
            throw "Public capability '$id' canonicalSource must be under packages/ (got '$source')."
        }
    }
    return $resolved
}

function Test-AgentHubOverlayRequired {
    <#
    Fail-closed switch. A machine that deploys owner-specific policy is marked
    as an overlay host in either of two ways:
      - environment AGENTHUB_OVERLAY_REQUIRED=1, or
      - the marker file <LocalAppData>\AgentHub\overlay-required exists.
    On such a machine the public policy must never be deployed in place of the
    overlay policy: a sync that cannot resolve the overlay must stop.
    #>
    param([string]$LocalAppData = [Environment]::GetFolderPath('LocalApplicationData'))
    if ($env:AGENTHUB_OVERLAY_REQUIRED -eq '1') { return $true }
    if (-not [string]::IsNullOrWhiteSpace($LocalAppData)) {
        $marker = Join-Path $LocalAppData 'AgentHub\overlay-required'
        if (Test-Path -LiteralPath $marker -PathType Leaf) { return $true }
    }
    return $false
}

function Resolve-AgentHubPolicyPath {
    <#
    Effective policy resolution:
      1. <overlay>/global-agent-policy.md, when an overlay resolves (including
         from a linked worktree's primary checkout) and carries that file;
      2. otherwise, if this machine is marked as an overlay host
         (Test-AgentHubOverlayRequired), throw: never deploy public policy
         over owner policy;
      3. otherwise the tracked public global-agent-policy.md.
    #>
    param(
        [Parameter(Mandatory)][string]$RepositoryRoot,
        [switch]$ReportPrimaryCheckout,
        [string]$LocalAppData = [Environment]::GetFolderPath('LocalApplicationData')
    )
    $public = Join-Path $RepositoryRoot 'global-agent-policy.md'
    $overlay = Get-AgentHubOverlayRoot -RepositoryRoot $RepositoryRoot -ReportPrimaryCheckout:$ReportPrimaryCheckout
    if ($overlay) {
        if (Test-Path -LiteralPath (Join-Path $overlay 'overlay.json') -PathType Leaf) {
            $null = Get-AgentHubOverlayManifest -OverlayRoot $overlay
        }
        $private = Join-Path $overlay 'global-agent-policy.md'
        if (Test-Path -LiteralPath $private -PathType Leaf) { return $private }
    }
    if (Test-AgentHubOverlayRequired -LocalAppData $LocalAppData) {
        $why = if ($overlay) { "overlay '$overlay' has no global-agent-policy.md" } else { 'no personal overlay resolved' }
        throw "This machine is marked as an overlay host (AGENTHUB_OVERLAY_REQUIRED=1 or an overlay-required marker under AgentHub local data) but $why. Refusing to resolve the public policy, which would strip owner rules from every host. Run from the primary checkout, set AGENTHUB_OVERLAY to the overlay directory, or restore overlays/personal/global-agent-policy.md."
    }
    if (Test-Path -LiteralPath $public) { return $public }
    throw "No policy file under '$RepositoryRoot'. Expected global-agent-policy.md."
}
