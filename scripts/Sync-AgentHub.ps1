#Requires -Version 5.1
<#
.SYNOPSIS
    Central synchronization engine for the AgentHub registry. Self-derives its
    registry root from this script's own on-disk location unless -RegistryRoot
    is passed explicitly.

.DESCRIPTION
    Reads the central registry and deploys real files / native configuration
    entries into each installed coding agent's documented user-level folders
    on Windows, macOS, or Linux. Idempotent.

.PARAMETER Audit
    Report drift without making changes.

.PARAMETER Apply
    Deploy managed files and merge native configuration.

.PARAMETER Prune
    With -Apply, remove stale managed files and duplicates.

.PARAMETER Validate
    Validate JSON/JSONC/YAML/TOML/markdown frontmatter and MCP schemas.
    Read-only on its own; combine with -Apply to validate and deploy.
#>
[CmdletBinding()]
param(
    [switch]$Audit,
    [switch]$Apply,
    [switch]$Prune,
    [switch]$Validate,
    [ValidateSet('global-default','project','on-demand-desktop','all')]
    [string]$ScopeProfile = 'global-default',
    [switch]$IncludeDeprecated,
    [switch]$IncludeInactiveAgents,
    [switch]$QuietOverlayResolution,
    [string]$RegistryRoot,
    [string]$UserProfile
)

$ErrorActionPreference = 'Stop'

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------
# Self-derive from this script's own on-disk location -- same idiom as
# Validate-AgentHub.ps1 and Sync-Capabilities.ps1. Without this, running from
# a worktree (the normal development path per repository policy) with no
# explicit -RegistryRoot would silently read whatever tree the hardcoded
# default pointed at instead of the tree this invocation actually belongs to.
if ([string]::IsNullOrWhiteSpace($RegistryRoot)) {
    $RegistryRoot = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
}
$RegistryRoot = [System.IO.Path]::GetFullPath($RegistryRoot).TrimEnd('\', '/')
$RegistryDir       = Join-Path $RegistryRoot 'registry'
. (Join-Path $PSScriptRoot 'lib\HostCatalog.ps1')
. (Join-Path $PSScriptRoot 'lib\CapabilityGraph.ps1')
. (Join-Path $PSScriptRoot 'lib\RegistryOverlay.ps1')
. (Join-Path $PSScriptRoot 'lib\McpConfigShape.ps1')
if ([string]::IsNullOrWhiteSpace($UserProfile)) {
    $UserProfile = Get-AgentHubDefaultHome
}
if ([string]::IsNullOrWhiteSpace($UserProfile)) {
    throw "Could not resolve a user profile directory. Pass -UserProfile explicitly."
}
$invokingUserProfile = Get-AgentHubNormalizedDirectory (Get-AgentHubDefaultHome)
$targetUserProfile = Get-AgentHubNormalizedDirectory $UserProfile
# A synthetic or alternate profile must not contaminate the invoking user's
# live AgentHub state merely because LOCALAPPDATA was inherited.
$requestedPlatform = Get-AgentHubRequestedPlatform -RepositoryRoot $RegistryRoot
$effectiveLocalAppData = Get-AgentHubIsolatedLocalData -TargetUserProfile $targetUserProfile -InvokingUserProfile $invokingUserProfile -LocalAppData (Get-AgentHubDefaultLocalData) -Platform $requestedPlatform
$RuntimeDir        = Join-AgentHubPlatformPath -Platform (Get-AgentHubPlatformId $requestedPlatform) -Base $effectiveLocalAppData -Child 'AgentHub'
$StateDir          = Join-Path $RuntimeDir 'sync'
$DriftPath         = Join-Path $StateDir 'latest-drift.json'
$StateFile         = Join-Path $StateDir 'sync-state.json'

$AgentsFile        = Join-Path $RegistryDir 'agents.json'
$McpsFile          = Join-Path $RegistryDir 'mcps.json'
$CapabilitiesFile  = Join-Path $RegistryDir 'capabilities.json'
$ConnectorsFile    = Join-Path $RegistryDir 'native-connectors.json'
$GatewaysFile      = Join-Path $RegistryDir 'gateway-profiles.json'
$HooksFile         = Join-Path $RegistryDir 'hooks.json'

$resolvedTarget = Resolve-AgentHubTargetUserProfile -RepositoryRoot $RegistryRoot -RequestedUserProfile $UserProfile -InvokingUserProfile $invokingUserProfile
if ($resolvedTarget -and -not $resolvedTarget.Equals($targetUserProfile, [StringComparison]::OrdinalIgnoreCase)) {
    $targetUserProfile = $resolvedTarget
    $UserProfile = $resolvedTarget
    if ($invokingUserProfile -and -not $targetUserProfile.Equals($invokingUserProfile, [StringComparison]::OrdinalIgnoreCase)) {
        $effectiveLocalAppData = Get-AgentHubIsolatedLocalData -TargetUserProfile $targetUserProfile -InvokingUserProfile $invokingUserProfile -LocalAppData (Get-AgentHubDefaultLocalData) -Platform $requestedPlatform
        $RuntimeDir = Join-AgentHubPlatformPath -Platform (Get-AgentHubPlatformId $requestedPlatform) -Base $effectiveLocalAppData -Child 'AgentHub'
        $StateDir = Join-Path $RuntimeDir 'sync'
        $DriftPath = Join-Path $StateDir 'latest-drift.json'
        $StateFile = Join-Path $StateDir 'sync-state.json'
    }
}

# registry/capabilities.json now stores canonicalSource/hashBasis as
# repo-relative paths (e.g. "packages/clerk"), not paths hardcoded to one
# checkout. This resolves such a value against the repository root this
# process is actually running from. It used to also rewrite paths hardcoded
# to the historical C:\Repos\shmindmaster\agenthub checkout onto whatever
# root was actually running -- that rewrite is now dead for registry data,
# since Validate-AgentHub.ps1 rejects an absolute canonicalSource/hashBasis
# outright. If one somehow still arrives absolute here, that means the
# validator guard was bypassed; fail loudly instead of silently rewriting it.
function Resolve-RegistryOwnedPath([string]$Path) {
    if ([string]::IsNullOrWhiteSpace($Path)) { return $Path }
    if ([System.IO.Path]::IsPathRooted($Path)) {
        throw "Resolve-RegistryOwnedPath received an absolute/UNC path ('$Path'). Registry-owned paths (canonicalSource/hashBasis) must be repository-relative; fix registry/capabilities.json instead of resolving around it."
    }
    return [System.IO.Path]::GetFullPath((Join-Path $RegistryRoot $Path))
}

# ---------------------------------------------------------------------------
# Load registry
# ---------------------------------------------------------------------------
function Read-JsonFile {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    return Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
}

# The audit path and the apply path must derive their verdict from the SAME
# comparison. They used to disagree on the same no-op: audit compared content
# and correctly said 'unchanged', while apply skipped the comparison entirely
# and returned 'updated' whenever it wrote the file. Measured on the live fleet,
# that meant a run which changed nothing announced 22 updated hosts -- and since
# latest-drift.json and the console summary are the fleet's evidence surface, a
# genuine single-host change was indistinguishable from routine noise.
#
# Sync-Instructions.ps1 and Sync-Subagents.ps1 already reported this correctly
# (updated=0 alongside current=N on a no-op); these two helpers give the MCP
# path one place where "did it change" becomes a word. Each writer computes
# $changed once, above the -WhatIf branch, and both paths name it through here.
# Reusing the comparison rather than adding a second one is the point: two
# comparisons are what allowed the verdicts to drift apart.
function Resolve-McpAuditStatus { param([bool]$Changed) if ($Changed) { 'drift' } else { 'unchanged' } }
function Resolve-McpWriteStatus { param([bool]$Changed) if ($Changed) { 'updated' } else { 'unchanged' } }

function Write-Utf8NoBom {
    param(
        [string]$Path,
        [string]$Content
    )
    # Write standard UTF-8 without a BOM for strict JSON and host parsers.
    $parent = Split-Path -Parent $Path
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    [System.IO.File]::WriteAllText($Path, $Content, [System.Text.UTF8Encoding]::new($false))
}

# registry/agents.json stores every nativePaths value as an absolute path baked
# against the invoking user's profile. Without this, passing -UserProfile moved
# only the runtime/state directory (above) while every host destination still
# pointed at the real, live fleet -- so a "safely isolated" -Apply wrote to real
# host config. That has now happened twice in this repo's history under two
# different scripts, so the rewrite happens once here, at load, rather than at
# each of the ~20 nativePaths read sites where one omission reintroduces it.
$agentsReg = Read-JsonFile $AgentsFile
if ($agentsReg) {
    $pathBinding = New-AgentHubPathBindingContext -TargetUserProfile $targetUserProfile -InvokingUserProfile $invokingUserProfile -RegistryUserProfile (Get-AgentHubRecordedUserProfile $agentsReg) -LocalAppData $effectiveLocalAppData -Platform $requestedPlatform
    Import-AgentHubBoundHostCatalog -AgentsDocument $agentsReg -Context $pathBinding | Out-Null
}
$mcpsReg   = Read-JsonFile $McpsFile
$capReg    = Read-JsonFile $CapabilitiesFile
$connectorReg = Read-JsonFile $ConnectorsFile
# Maintainer-specific rows (private MCP endpoints, local marketplace source paths) come from the overlay's privacy/ files.
$mcpsReg      = Merge-AgentHubRegistryOverlay -Document $mcpsReg -Name 'mcps.json' -RepositoryRoot $RegistryRoot
$connectorReg = Merge-AgentHubRegistryOverlay -Document $connectorReg -Name 'native-connectors.json' -RepositoryRoot $RegistryRoot
$gatewayReg   = Read-JsonFile $GatewaysFile
$hooksReg     = Read-JsonFile $HooksFile

if (-not $agentsReg) { throw "Missing $AgentsFile" }
if (-not $mcpsReg)   { throw "Missing $McpsFile" }
if (-not $capReg)    { throw "Missing $CapabilitiesFile" }

Assert-AgentHubSchemaVersion -Document $agentsReg -DocumentName $AgentsFile -SupportedVersions @(1, 2) -AllowMissing
Assert-AgentHubSchemaVersion -Document $mcpsReg -DocumentName $McpsFile -SupportedVersions @(1, 2, 3, 4, 5, 6) -AllowMissing
Assert-AgentHubSchemaVersion -Document $capReg -DocumentName $CapabilitiesFile -SupportedVersions @(1, 2) -AllowMissing
if ($connectorReg) { Assert-AgentHubSchemaVersion -Document $connectorReg -DocumentName $ConnectorsFile -SupportedVersions @(1) -AllowMissing }
if ($gatewayReg) { Assert-AgentHubSchemaVersion -Document $gatewayReg -DocumentName $GatewaysFile -SupportedVersions @(1) -AllowMissing }
if ($hooksReg) { Assert-AgentHubSchemaVersion -Document $hooksReg -DocumentName $HooksFile -SupportedVersions @(1) }

# Retired providers cannot be restored under a different ID or npm version.
# Check before any host writes, including apply without -Validate.
$retiredMcpKeys = @($mcpsReg.retiredMcpIds | Where-Object { $_ })
$retiredMcpPackages = @($mcpsReg.retiredMcpPackages | Where-Object { $_ })
$fleetSuppressedMcpKeys = @($mcpsReg.fleetSuppressedMcpIds | Where-Object { $_ })
foreach ($server in @($mcpsReg.mcpServers)) {
    if ($server.id -in $retiredMcpKeys) { throw "Retired MCP id cannot be registered: $($server.id)" }
    $launch = @([string]$server.command) + @($server.args)
    foreach ($package in $retiredMcpPackages) {
        if (($launch -join ' ') -match ('(?i)(?<![\w-])' + [regex]::Escape($package) + '(?![\w-])')) {
            throw "Retired MCP package cannot be registered: $package"
        }
    }
}
foreach ($alias in @($mcpsReg.migrationAliases.PSObject.Properties)) {
    if ($alias.Name -in $retiredMcpKeys -or $alias.Value -in $retiredMcpKeys) {
        throw "Retired MCP id cannot be aliased: $($alias.Name)"
    }
}

# An empty or wrong -RegistryRoot must never be reported as a successful,
# zero-drift run. A directory can pass the file-existence checks above (an
# agents.json/capabilities.json can exist but be empty, or -RegistryRoot can
# point at some other tree entirely) and still not be this registry. Refuse
# to proceed rather than silently completing against an empty work set.
$activeAgentCount = @($agentsReg.activeAgents).Count
if ($activeAgentCount -eq 0) {
    throw "Registry root '$RegistryRoot' resolved to zero active agents in $AgentsFile. Refusing to report success against what looks like an empty or wrong registry tree; pass -RegistryRoot explicitly if this is intentional."
}
$capabilityCount = @($capReg.capabilities).Count
if ($capabilityCount -eq 0) {
    throw "Registry root '$RegistryRoot' resolved to zero capabilities in $CapabilitiesFile. Refusing to report success against what looks like an empty or wrong registry tree; pass -RegistryRoot explicitly if this is intentional."
}
$overlayRoot = Get-AgentHubOverlayRoot -RepositoryRoot $RegistryRoot -ReportPrimaryCheckout:(-not $QuietOverlayResolution)
if ($overlayRoot) { $null = Get-AgentHubOverlayManifest -OverlayRoot $overlayRoot }
$capReg.capabilities = @(Get-AgentHubEffectiveCapabilities -CapabilitiesDocument $capReg -OverlayRoot $overlayRoot)
$capReg.capabilities = @($capReg.capabilities | Where-Object { $_.id -notin @($capReg.fleetSuppressedCapabilities) })
if (@($capReg.capabilities).Count -eq 0) {
    throw "Registry root '$RegistryRoot' resolved to zero effective capabilities after overlay filtering. Refusing to report success against an empty work set."
}
New-Item -ItemType Directory -Path $StateDir -Force | Out-Null

$script:mcpMigrationAliases = @{
    'github-shmindmaster' = 'github'
}
# Aliases that name private accounts live in the private overlay, in the same shape as
# registry/mcps.json migrationAliases.
$overlayAliasFile = if ($overlayRoot) { Join-Path $overlayRoot 'privacy\mcp-migration-aliases.json' } else { $null }
if ($overlayAliasFile -and (Test-Path -LiteralPath $overlayAliasFile -PathType Leaf)) {
    foreach ($alias in (Read-JsonFile $overlayAliasFile).PSObject.Properties) {
        if ([string]$alias.Value -in $retiredMcpKeys -or $alias.Name -in $retiredMcpKeys) { throw "Retired MCP id cannot be aliased: $($alias.Name)" }
        $script:mcpMigrationAliases[[string]$alias.Name] = [string]$alias.Value
    }
}
# Retired hosted MCP URLs (canonical id -> URL list) also live in the private overlay; the public default is empty.
$script:mcpLegacyUrls = @{}
$overlayLegacyUrlFile = if ($overlayRoot) { Join-Path $overlayRoot 'privacy\mcp-legacy-urls.json' } else { $null }
if ($overlayLegacyUrlFile -and (Test-Path -LiteralPath $overlayLegacyUrlFile -PathType Leaf)) {
    foreach ($entry in (Read-JsonFile $overlayLegacyUrlFile).PSObject.Properties) {
        $script:mcpLegacyUrls[[string]$entry.Name] = @($entry.Value | ForEach-Object { [string]$_ })
    }
}
function Test-LegacyMcpUrl {
    param([string]$CanonicalKey, [string]$Url)
    if ([string]::IsNullOrWhiteSpace($Url) -or -not $script:mcpLegacyUrls.ContainsKey($CanonicalKey)) { return $false }
    return ($script:mcpLegacyUrls[$CanonicalKey] -contains $Url.Trim())
}
if ($mcpsReg.PSObject.Properties['migrationAliases'] -and $mcpsReg.migrationAliases) {
    foreach ($alias in $mcpsReg.migrationAliases.PSObject.Properties) {
        if (-not [string]::IsNullOrWhiteSpace([string]$alias.Name) -and
            -not [string]::IsNullOrWhiteSpace([string]$alias.Value)) {
            $script:mcpMigrationAliases[[string]$alias.Name] = [string]$alias.Value
        }
    }
}

# ---------------------------------------------------------------------------
# State helpers
# ---------------------------------------------------------------------------
$state = @{ managedFiles = @{}; lastRun = (Get-Date -Format "o") }
if (Test-Path -LiteralPath $StateFile) {
    $loaded = Read-JsonFile $StateFile
    if ($loaded) {
        if ($loaded.managedFiles -is [hashtable]) {
            $state.managedFiles = $loaded.managedFiles
        } else {
            $mf = @{}
            if ($loaded.managedFiles) {
                foreach ($prop in $loaded.managedFiles.PSObject.Properties) {
                    $mf[$prop.Name] = @{}
                    if ($prop.Value) {
                        foreach ($sub in $prop.Value.PSObject.Properties) {
                            $mf[$prop.Name][$sub.Name] = $sub.Value
                        }
                    }
                }
            }
            $state.managedFiles = $mf
        }
    }
}
if ($Apply) {
    # An apply produces a fresh inventory. Retaining untouched entries turns
    # old destinations and surviving test fixtures into false current owners.
    $state.managedFiles = @{}
}

function Save-State {
    # State is an inventory of current managed files, not an append-only
    # history. Retired destinations and deleted test fixtures must not inflate
    # secret scans or appear to remain managed indefinitely.
    foreach ($managedPath in @($state.managedFiles.Keys)) {
        if (-not (Test-Path -LiteralPath $managedPath)) {
            $state.managedFiles.Remove($managedPath)
        }
    }
    $state.lastRun = (Get-Date -Format "o")
    Write-Utf8NoBom -Path $StateFile -Content ($state | ConvertTo-Json -Depth 6)
}

function Get-FileHash256 {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}

# ---------------------------------------------------------------------------
# Validation helpers
# ---------------------------------------------------------------------------
$validationErrors = @()

function Test-JsonParse {
    param([string]$Path)
    try {
        $null = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
        return $true
    } catch {
        $script:validationErrors += "$Path : JSON parse failed : $($_.Exception.Message)"
        return $false
    }
}

function Resolve-PythonExe {
    # Bare `python` can silently resolve to the Windows Store alias stub (a
    # placeholder that prints an install prompt rather than running code) --
    # this repo already learned the same lesson with a bare `tar.exe`
    # resolving to Git's GNU tar. Prefer the `py` launcher, which is
    # Python's own dispatcher and never aliases to the Store stub; fall back
    # to `python` on PATH only when it does not point at the Store alias.
    # Fail loudly (throw) rather than letting the caller silently skip TOML
    # validation when no real interpreter is present.
    # macOS and Linux ship python3 and often no bare `python` at all.
    # One name can still resolve to multiple ApplicationInfo matches. Select
    # one before returning Source; an array is not an executable command path.
    $py = Get-Command py -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($py) { return $py.Source }
    foreach ($name in @('python3', 'python')) {
        $python = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue |
            Where-Object { $_.Source -notmatch '(?i)\\WindowsApps\\python(3)?\.exe$' } |
            Select-Object -First 1
        if ($python) { return $python.Source }
    }
    throw "No usable Python interpreter found (checked the 'py' launcher, 'python3' and 'python' on PATH, excluding the Windows Store alias stub). Install Python 3.11+ or add it to PATH to validate TOML output."
}

function Test-TomlParse {
    param([string]$Path)
    try {
        $pythonExe = Resolve-PythonExe
        # The path is passed as a Python argument (sys.argv), never
        # string-interpolated into the generated source: a Windows path
        # containing a single quote, an odd trailing backslash, or a
        # newline would otherwise break out of the r'...' raw-string
        # literal and corrupt the generated script.
        $py = @'
import tomllib, sys
with open(sys.argv[1], 'rb') as f:
    tomllib.load(f)
print('OK')
'@
        $result = & $pythonExe -c $py $Path 2>&1
        if ($LASTEXITCODE -ne 0) { throw $result }
        return $true
    } catch {
        $script:validationErrors += "$Path : TOML parse failed : $($_.Exception.Message)"
        return $false
    }
}

function ConvertTo-TomlString {
    # A TOML basic string treats backslash as an escape introducer, so emitting a
    # Windows path such as C:\Users\... makes \U an invalid unicode escape and the
    # whole file stops parsing. A literal string has no escapes at all, which is
    # exactly what a path wants, and it matches the [projects.'c:\repos\x'] keys
    # these files already carry. Fall back to an escaped basic string only when the
    # value contains a single quote, which a literal string cannot represent.
    param([string]$Value)
    # A literal string cannot hold a control character and a single-line basic
    # string cannot hold a raw newline, so a value carrying either must take the
    # escaping branch. The first version emitted it raw, producing an
    # unterminated string that broke the whole file -- the same failure this
    # function exists to prevent, in a case it did not originally cover.
    $hasControl = $Value -match '[\x00-\x1F\x7F]'
    if (-not $hasControl -and $Value -notmatch "'") { return "'" + $Value + "'" }
    $escaped = $Value.Replace('\', '\\').Replace('"', '\"')
    foreach ($pair in @(@("`b", '\b'), @("`t", '\t'), @("`n", '\n'), @("`f", '\f'), @("`r", '\r'))) {
        $escaped = $escaped.Replace($pair[0], $pair[1])
    }
    # Control characters with no short TOML escape still need encoding.
    $escaped = [regex]::Replace($escaped, '[\x00-\x1F\x7F]', {
        param($m) '\u{0:X4}' -f [int][char]$m.Value
    })
    return '"' + $escaped + '"'
}

function Test-MarkdownFrontmatter {
    param([string]$Path)
    try {
        $content = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
        # The prior form ($content -split '^---\r?\n', 3) anchored '^' with
        # no Multiline option, so it only ever matched the string's absolute
        # start -- the closing '---' delimiter was never split on, $parts
        # never reached Count 3, and ConvertFrom-Yaml was never reached at
        # all, for any input. A single regex match of the whole
        # opening-delimiter/body/closing-delimiter block, with the body
        # captured non-greedily, is what actually extracts the YAML text.
        $fm = [regex]::Match($content, '(?s)\A---\r?\n(?<yaml>.*?)\r?\n---\r?\n')
        if ($fm.Success) {
            # -ErrorAction SilentlyContinue on ConvertFrom-Yaml suppresses its
            # own non-terminating parse errors before the surrounding catch
            # ever sees them, so malformed frontmatter always reported as
            # valid. -ErrorAction Stop lets a real parse failure reach the
            # catch below, which is the only place this function reports
            # invalid frontmatter.
            $null = $fm.Groups['yaml'].Value | ConvertFrom-Yaml -ErrorAction Stop
        }
        return $true
    } catch {
        $script:validationErrors += "$Path : frontmatter failed : $($_.Exception.Message)"
        return $false
    }
}

function Remove-ManagedJunction {
    <#
    PowerShell 5.1 can throw an internal NullReferenceException when
    Remove-Item targets a directory junction. Validate the exact object first,
    then use the .NET directory API, which removes the junction entry without
    traversing or deleting its target.
    #>
    param([Parameter(Mandatory = $true)][string]$Path)

    $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
    if (-not ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        -not ($item.Attributes -band [IO.FileAttributes]::Directory)) {
        throw "Refusing to remove non-junction managed path: $Path"
    }
    [IO.Directory]::Delete([IO.Path]::GetFullPath($Path), $false)
}

# ---------------------------------------------------------------------------
# JSON -> Hashtable conversion (ConvertFrom-Json returns PSCustomObject)
# ---------------------------------------------------------------------------
function ConvertTo-Hashtable {
    param([object]$InputObject)
    if ($InputObject -is [System.Management.Automation.PSCustomObject]) {
        $hash = @{}
        foreach ($prop in $InputObject.PSObject.Properties) {
            $hash[$prop.Name] = ConvertTo-Hashtable $prop.Value
        }
        return $hash
    }
    if ($InputObject -is [System.Collections.IDictionary]) {
        $hash = @{}
        foreach ($key in $InputObject.Keys) {
            $hash[$key] = ConvertTo-Hashtable $InputObject[$key]
        }
        return $hash
    }
    if ($InputObject -is [System.Collections.IEnumerable] -and -not ($InputObject -is [string])) {
        $collection = @()
        foreach ($item in $InputObject) { $collection += (ConvertTo-Hashtable $item) }
        return ,$collection
    }
    return $InputObject
}

function ConvertTo-StableJsonObject {
    param([object]$InputObject)

    if ($null -eq $InputObject) { return $null }
    if ($InputObject -is [string] -or $InputObject -is [ValueType]) { return $InputObject }

    if ($InputObject -is [System.Management.Automation.PSCustomObject]) {
        $InputObject = ConvertTo-Hashtable $InputObject
    }

    if ($InputObject -is [System.Collections.IDictionary]) {
        $ordered = [ordered]@{}
        foreach ($key in ($InputObject.Keys | Sort-Object)) {
            $ordered[$key] = ConvertTo-StableJsonObject $InputObject[$key]
        }
        return $ordered
    }

    if ($InputObject -is [System.Collections.IEnumerable] -and -not ($InputObject -is [string])) {
        $arr = @()
        foreach ($item in $InputObject) {
            $arr += (ConvertTo-StableJsonObject $item)
        }
        return ,$arr
    }

    return $InputObject
}

function Get-StableJsonString {
    param([object]$InputObject)
    return (ConvertTo-StableJsonObject $InputObject | ConvertTo-Json -Depth 12 -Compress)
}

# ---------------------------------------------------------------------------
# MCP merge helpers
# ---------------------------------------------------------------------------
function Contains-UnresolvedPlaceholder {
    param([string]$Value)
    if (-not $Value) { return $false }
    return $Value -match '\$\{env:[^}]+\}|\$\{[A-Z_][A-Z0-9_]*\}|\{env:[A-Z_][A-Z0-9_]*\}|\$[A-Z_][A-Z0-9_]*'
}

function Resolve-McpAliasKey {
    param([string]$Key)
    if ($script:mcpMigrationAliases.ContainsKey($Key)) {
        return [string]$script:mcpMigrationAliases[$Key]
    }
    return $Key
}

function Get-McpAliasesForCanonicalKey {
    param([string]$Key)
    return @($script:mcpMigrationAliases.Keys | Where-Object {
        [string]$script:mcpMigrationAliases[$_] -eq $Key
    })
}

function Normalize-McpTargetKeys {
    param([hashtable]$Target)

    $aliases = @()
    foreach ($k in @($Target.Keys)) {
        $resolved = Resolve-McpAliasKey $k
        if ($resolved -ne $k) {
            $aliases += [pscustomobject]@{ from=$k; to=$resolved }
        }
    }

    foreach ($a in $aliases) {
        $source = $Target[$a.from]
        if ($Target.ContainsKey($a.to)) {
            $dest = $Target[$a.to]
            if (-not ($dest -is [hashtable])) {
                $dest = ConvertTo-Hashtable $dest
                $Target[$a.to] = $dest
            }
            if (-not ($source -is [hashtable])) {
                $source = ConvertTo-Hashtable $source
            }
            foreach ($f in @('env','headers','enabled','environment')) {
                if ($source.ContainsKey($f) -and -not $dest.ContainsKey($f)) {
                    $dest[$f] = $source[$f]
                }
            }
            $Target.Remove($a.from)
            continue
        }
        $Target[$a.to] = $source
        $Target.Remove($a.from)
    }

    return $Target
}

# A disabled entry runs nothing, and on Devin and Antigravity it is how a plugin's
# server is switched off. Removing one would start that server again.
function Test-McpEntryDisabled {
    param([object]$Entry)
    return ($Entry -is [hashtable]) -and ($Entry['disabled'] -eq $true)
}

function Remove-McpTargetKeys {
    param(
        [hashtable]$Target,
        [string[]]$Keys = @()
    )

    foreach ($key in @($Keys)) {
        $resolved = Resolve-McpAliasKey $key
        foreach ($candidate in @($resolved) + @(Get-McpAliasesForCanonicalKey $resolved)) {
            if ($Target.ContainsKey($candidate) -and -not (Test-McpEntryDisabled $Target[$candidate])) { $Target.Remove($candidate) }
        }
    }
    return $Target
}

function Merge-McpServers {
    param(
        [hashtable]$Target,
        [hashtable]$Additions,
        [string[]]$PreserveKeys = @('env','headers'),
        [switch]$PruneUnknown
    )
    $Target = Normalize-McpTargetKeys -Target $Target

    $canonicalKeys = @{}
    foreach ($k in $Additions.Keys) {
        $canonicalKeys[(Resolve-McpAliasKey $k)] = $true
    }

    foreach ($key in $Additions.Keys) {
        $targetKey = Resolve-McpAliasKey $key
        $canonical = $Additions[$key]
        if (-not ($canonical -is [hashtable])) {
            $canonical = ConvertTo-Hashtable $canonical
        }
        if (-not $Target.ContainsKey($targetKey)) {
            $Target[$targetKey] = $canonical
        } else {
            $existing = $Target[$targetKey]
            if (-not ($existing -is [hashtable])) {
                $existing = ConvertTo-Hashtable $existing
                $Target[$targetKey] = $existing
            }
            # Remove stale transport-specific fields before applying canonical structure.
            if ($canonical.ContainsKey('type')) {
                if ($canonical.type -eq 'http') {
                    foreach ($legacyField in @('command','args','cwd')) {
                        if ($existing.ContainsKey($legacyField)) {
                            $existing.Remove($legacyField)
                        }
                    }
                } elseif ($canonical.type -eq 'stdio') {
                    if ($existing.ContainsKey('url')) {
                        $existing.Remove('url')
                    }
                    if ($existing.ContainsKey('headers')) {
                        $existing.Remove('headers')
                    }
                }
            }
            # Update canonical structural fields; skip canonical values that contain
            # unresolved env placeholders when an existing real value is present.
            foreach ($field in @('type','command','args','url','cwd')) {
                if ($canonical.ContainsKey($field)) {
                    $candidate = $canonical[$field]
                    if ($existing.ContainsKey($field) -and (Contains-UnresolvedPlaceholder $candidate)) {
                        continue
                    }
                    $existing[$field] = $candidate
                }
            }
            # Preserve existing secret-bearing fields unless canonical explicitly supplies real values.
            foreach ($field in $PreserveKeys) {
                if ($canonical.ContainsKey($field)) {
                    $candidate = $canonical[$field]
                    if (-not $existing.ContainsKey($field)) {
                        $existing[$field] = $candidate
                    } elseif (-not (Contains-UnresolvedPlaceholder ($candidate | ConvertTo-Json -Depth 3 -Compress))) {
                        $existing[$field] = $candidate
                    }
                }
            }
            if ($PruneUnknown) {
                foreach ($field in $PreserveKeys) {
                    if (-not $canonical.ContainsKey($field) -and $existing.ContainsKey($field)) {
                        $existing.Remove($field)
                    }
                }
            }
        }
    }

    if ($PruneUnknown) {
        foreach ($k in @($script:hostOwnedMcpKeys)) {
            if ($k) { $canonicalKeys[$k] = $true }
        }
        foreach ($k in @($Target.Keys)) {
            if (-not $canonicalKeys.ContainsKey((Resolve-McpAliasKey $k)) -and -not (Test-McpEntryDisabled $Target[$k])) {
                $Target.Remove($k)
            }
        }
    }

    return $Target
}

function Resolve-WindowsNodeExecutable {
    # Node may be managed by mise or another version manager instead of the MSI.
    # Resolve an actual executable now so GUI hosts do not depend on their PATH.
    $standard = Join-Path $env:ProgramFiles 'nodejs\node.exe'
    if (Test-Path -LiteralPath $standard -PathType Leaf) { return $standard }
    foreach ($command in @(Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue)) {
        $candidate = [string]$command.Source
        if ([IO.Path]::IsPathRooted($candidate) -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            return $candidate
        }
    }
    return $null
}

function Resolve-WindowsHiddenStdioEntry {
    param([hashtable]$Entry)
    if ($env:OS -ne 'Windows_NT') { return $Entry }
    if (-not $Entry -or -not $Entry.ContainsKey('command')) { return $Entry }
    $hide = Join-Path $RuntimeDir 'bin\Hide-Stdio.exe'
    if (-not (Test-Path -LiteralPath $hide)) { return $Entry }

    $cmd = [string]$Entry.command
    $leaf = [IO.Path]::GetFileNameWithoutExtension($cmd)
    if ([string]::IsNullOrWhiteSpace($leaf)) { $leaf = $cmd }
    $leaf = $leaf.ToLowerInvariant()
    $args = @($Entry.args)
    $joined = ($args -join ' ')

    if ($leaf -eq 'railway') {
        $exe = Join-Path $env:APPDATA 'npm\node_modules\@railway\cli\bin\railway.exe'
        if (Test-Path -LiteralPath $exe) {
            $Entry.command = $hide
            $Entry.args = @($exe) + $args
        }
        return $Entry
    }

    if ($leaf -eq 'npx' -and $joined -match 'appium-mcp') {
        $node = Resolve-WindowsNodeExecutable
        $js = Join-Path $env:APPDATA 'npm\node_modules\appium-mcp\dist\index.js'
        if ($node -and (Test-Path -LiteralPath $js)) {
            $Entry.command = $hide
            $Entry.args = @($node, $js)
        }
        return $Entry
    }

    # @playwright/mcp is installed globally, so npx never fetches it -- what npx
    # still costs is npm's own CLI bootstrap. Measured 2026-08-20, same package,
    # same machine: 2.12s to MCP initialize through npx-cli.js against 0.48s
    # launching cli.js directly, with an identical handshake both ways
    # (protocolVersion 2025-11-25, serverInfo Playwright 1.63.0-alpha-2026-08-05).
    # That 1.64s is paid once per host session on each of the eight hosts that
    # declare playwright. Same treatment as appium-mcp above, with one
    # difference: appium takes no runtime flags and playwright does, so every
    # token after the package spec has to survive the rewrite.
    if ($leaf -eq 'npx' -and $joined -match '@playwright/mcp') {
        $node = Resolve-WindowsNodeExecutable
        $js = Join-Path $env:APPDATA 'npm\node_modules\@playwright\mcp\cli.js'
        if ($node -and (Test-Path -LiteralPath $js)) {
            $flags = @()
            $seenSpec = $false
            foreach ($a in $args) {
                if ($seenSpec) { $flags += $a; continue }
                if ([string]$a -match '^@playwright/mcp(@|$)') { $seenSpec = $true }
            }
            $Entry.command = $hide
            $Entry.args = @($node, $js) + $flags
            return $Entry
        }
        # Deliberately no early return when the global copy is missing: fall
        # through to the generic npx rewrite below. Returning here would leave
        # command = 'npx', reintroducing the bare-command PATH hazard that
        # rewrite exists to remove, and npx would then correctly fetch the
        # package -- which is the right behaviour when it really is absent.
    }

    if ($leaf -eq 'npx') {
        $node = Resolve-WindowsNodeExecutable
        $npxCli = if ($node) { Join-Path (Split-Path -Parent $node) 'node_modules\npm\bin\npx-cli.js' } else { $null }
        if ($npxCli -and (Test-Path -LiteralPath $npxCli)) {
            $Entry.command = $hide
            $Entry.args = @($node, $npxCli) + $args
        }
    }
    return $Entry
}

# A stdio server bundled in this repository (packages/<cap>/...) names its
# script with a {registryRoot} token; one bundled in the private overlay uses
# {overlayRoot}. The registry stays portable, and every
# host receives an absolute path it can spawn. A bare package-relative arg is
# not an option: hosts start stdio servers from the session's own working
# directory (OpenCode's `local` shape has no cwd at all), which is never this
# checkout -- the live opencode.json carried `node mcp/slack-mcp.mjs` for that
# reason until 2026-09-13.
function Expand-RegistryRootToken {
    param($Value)
    if (-not ($Value -is [string]) -or $Value -notmatch '\{(registryRoot|overlayRoot)\}') { return $Value }
    # {overlayRoot} names a package that ships in the private overlay. Without an
    # overlay the token cannot resolve; the row that carries it exists only when
    # the overlay does, so reaching this branch without one is a registry error.
    if ($Value -match '\{overlayRoot\}') {
        if (-not $overlayRoot) { throw "Registry value '$Value' uses {overlayRoot}, but no private overlay is resolved." }
        $Value = $Value.Replace('{overlayRoot}', $overlayRoot)
    }
    return [System.IO.Path]::GetFullPath($Value.Replace('{registryRoot}', $RegistryRoot))
}

function Get-CanonicalMcpEntry {
    param([pscustomobject]$Mcp)
    $entry = @{}
    switch ($Mcp.transport) {
        'stdio' {
            $entry.type = 'stdio'
            $entry.command = Expand-RegistryRootToken $Mcp.command
            $entry.args = @(@($Mcp.args) | ForEach-Object { Expand-RegistryRootToken $_ })
            if ($Mcp.env) { $entry.env = ConvertTo-Hashtable $Mcp.env }
            if ($null -ne $Mcp.startupEnabled) { $entry.enabled = [bool]$Mcp.startupEnabled }
            $entry = Resolve-WindowsHiddenStdioEntry $entry
        }
        'http' {
            $entry.type = 'http'
            $entry.url = $Mcp.url
            if ($Mcp.headers) { $entry.headers = ConvertTo-Hashtable $Mcp.headers }
            if ($Mcp.credentialPolicy -eq 'oauth') { $entry.auth = 'oauth' }
        }
    }
    return $entry
}

function Get-McpCandidatesForScope {
    param(
        [object[]]$Servers,
        [string]$Scope,
        [switch]$AllowDeprecated
    )

    if ($Scope -eq 'all') {
        if ($AllowDeprecated) { return @($Servers) }
        return @($Servers | Where-Object { $_.scope -ne 'deprecated' })
    }

    $filtered = @($Servers | Where-Object {
        if (-not $_.scope) { return $Scope -eq 'global-default' }
        return $_.scope -eq $Scope
    })

    if ($AllowDeprecated) {
        $filtered += @($Servers | Where-Object { $_.scope -eq 'deprecated' })
    }

    return $filtered
}

function Get-PluginOnlyAllowedMcpKeys {
    # Returns $null when the host is not plugin-only, otherwise the direct
    # entries activationPolicy.pluginOnly allows there (possibly none). The
    # default for a plugin-only host is no direct entry, so a new registry
    # server cannot reach it without a recorded reason.
    param(
        [object]$McpRegistry,
        [string]$HostId
    )

    $policy = $McpRegistry.activationPolicy
    if (-not $policy -or -not $policy.PSObject.Properties['pluginOnly']) { return $null }
    $hostEntry = $policy.pluginOnly.hosts.PSObject.Properties[$HostId]
    if (-not $hostEntry) { return $null }
    return ,[string[]]@($hostEntry.Value.PSObject.Properties.Name | ForEach-Object { Resolve-McpAliasKey ([string]$_) })
}

function Get-PluginProvidedMcpKeysByHost {
    param(
        [object]$CapabilitiesRegistry,
        [object]$McpRegistry,
        [object]$ConnectorRegistry
    )

    $result = @{}

    # Some native plugins are not represented by a capability package in this
    # repository (for example Claude's official Notion plugin).  The MCP
    # registry can still record the host-local plugin owner so the global MCP
    # writer does not create a second active registration.
    if ($McpRegistry -and $McpRegistry.mcpServers) {
        foreach ($mcp in $McpRegistry.mcpServers) {
            $ownersProperty = $mcp.PSObject.Properties['pluginOwnersByHost']
            if (-not $ownersProperty -or $null -eq $ownersProperty.Value) { continue }
            foreach ($owner in $ownersProperty.Value.PSObject.Properties) {
                $hostId = [string]$owner.Name
                if (-not $hostId -or [string]::IsNullOrWhiteSpace([string]$owner.Value)) { continue }
                if (-not $result.ContainsKey($hostId)) { $result[$hostId] = @{} }
                $result[$hostId][(Resolve-McpAliasKey $mcp.id)] = $true
            }
        }
    }

    if ($CapabilitiesRegistry -and $CapabilitiesRegistry.capabilities) {
        foreach ($cap in $CapabilitiesRegistry.capabilities) {
            if (-not $cap.hostMappings) { continue }

            $sourceRoot = Resolve-RegistryOwnedPath ([string]$cap.canonicalSource)
            if (-not $sourceRoot) { continue }

            # mcp.json is the Agent Plugins 1.0.0 location; .mcp.json is the
            # older host-shaped copy. Read the spec name first and fall back.
            $mcpManifest = Join-Path $sourceRoot 'mcp.json'
            if (-not (Test-Path -LiteralPath $mcpManifest)) { $mcpManifest = Join-Path $sourceRoot '.mcp.json' }
            if (-not (Test-Path -LiteralPath $mcpManifest)) { continue }

            try {
                $manifestJson = Get-Content -LiteralPath $mcpManifest -Raw -Encoding UTF8 | ConvertFrom-Json
            } catch {
                continue
            }

            if (-not $manifestJson.mcpServers) { continue }
            $serverKeys = @($manifestJson.mcpServers.PSObject.Properties.Name | ForEach-Object { Resolve-McpAliasKey $_ })

            foreach ($mapping in $cap.hostMappings) {
                $deploymentStatus = [string]$mapping.deploymentStatus
                if ($deploymentStatus -notin @(
                    'plugin-owned',
                    'native-plugin-installed',
                    'native-local-plugin',
                    'native-extension-junction'
                )) {
                    continue
                }
                # Some hosts load the capability through a native plugin
                # adapter while intentionally keeping MCP ownership in the
                # shared registry. Copilot's Product Demo Studio adapter is
                # one example: its generated plugin tree strips .mcp.json so
                # the shared Descript registration remains the only owner.
                if ([string]$mapping.mcpOwnership -eq 'shared-registry') {
                    continue
                }
                $hostId = [string]$mapping.hostId
                if (-not $hostId) { continue }
                if (-not $result.ContainsKey($hostId)) { $result[$hostId] = @{} }
                foreach ($k in $serverKeys) {
                    $result[$hostId][$k] = $true
                }
            }
        }
    }

    if ($ConnectorRegistry -and $ConnectorRegistry.hosts) {
        foreach ($connectorHost in @($ConnectorRegistry.hosts)) {
            try {
                $effective = Get-ConnectorHostRow -HostId ([string]$connectorHost.hostId) -ConnectorRegistry $ConnectorRegistry
                if (-not $effective -or
                    [bool]$effective.providerHeld -or
                    -not $effective.exposures) {
                    continue
                }
                $classified = @()
                $validExposureRow = $true
                foreach ($mode in @('plugin-owned', 'native-connector', 'shared-gateway', 'local-only')) {
                    $property = $effective.exposures.PSObject.Properties[$mode]
                    if (-not $property) {
                        $validExposureRow = $false
                        break
                    }
                    $classified += @($property.Value | ForEach-Object {
                        Resolve-McpAliasKey ([string]$_)
                    })
                }
                if (-not $validExposureRow -or
                    @($classified | Where-Object { $_ -notmatch '^[a-z0-9][a-z0-9._-]*$' }).Count -gt 0 -or
                    @($classified | Sort-Object -Unique).Count -ne $classified.Count) {
                    continue
                }
            } catch {
                # A malformed connector registry must never suppress direct MCPs.
                continue
            }
            $hostId = [string]$connectorHost.hostId
            if (-not $result.ContainsKey($hostId)) { $result[$hostId] = @{} }
            foreach ($mode in @('plugin-owned', 'native-connector')) {
                $property = $effective.exposures.PSObject.Properties[$mode]
                if (-not $property) { continue }
                foreach ($mcpId in @($property.Value)) {
                    $result[$hostId][(Resolve-McpAliasKey ([string]$mcpId))] = $true
                }
            }
        }
    }

    return $result
}

function Get-ConnectorHostRow {
    param(
        [string]$HostId,
        [object]$ConnectorRegistry,
        [string[]]$Visited = @()
    )

    if (-not $ConnectorRegistry -or -not $ConnectorRegistry.hosts) { return $null }
    if ($HostId -in $Visited) { throw "Connector host inheritance cycle at '$HostId'." }
    $row = @($ConnectorRegistry.hosts | Where-Object hostId -eq $HostId)
    if ($row.Count -ne 1) { return $null }
    if ($row[0].PSObject.Properties['inheritsHostId'] -and $row[0].inheritsHostId) {
        return Get-ConnectorHostRow -HostId ([string]$row[0].inheritsHostId) -ConnectorRegistry $ConnectorRegistry -Visited (@($Visited) + $HostId)
    }
    return $row[0]
}

function Get-GatewayPlanForHost {
    param(
        [string]$HostId,
        [object]$GatewayRegistry,
        [object]$ConnectorRegistry
    )

    try {
        if (-not $GatewayRegistry -or
            [string]::IsNullOrWhiteSpace([string]$GatewayRegistry.selectedCandidateId)) {
            return $null
        }

        $candidate = @($GatewayRegistry.candidates | Where-Object {
            [string]$_.id -ceq [string]$GatewayRegistry.selectedCandidateId
        })
        if ($candidate.Count -ne 1 -or
            [string]$candidate[0].activationState -cne 'validated' -or
            -not [bool]$candidate[0].generationEnabled) {
            return $null
        }

        $selectedProfileId = [string]$candidate[0].selectedProfileId
        if ($selectedProfileId -notmatch '^[a-z0-9][a-z0-9._-]*$') { return $null }
        $profiles = @($candidate[0].profiles | Where-Object {
            [string]$_.id -ceq $selectedProfileId
        })
        if ($profiles.Count -ne 1 -or
            [string]$profiles[0].activationState -cne 'validated') {
            return $null
        }
        $profile = $profiles[0]

        $endpoint = $candidate[0].endpoint
        if (-not $endpoint -or
            [string]$endpoint.boundProfileId -cne $selectedProfileId -or
            [string]$endpoint.transport -cne 'streaming' -or
            [string]$endpoint.authScheme -cne 'bearer' -or
            [string]$endpoint.id -notmatch '^[a-z0-9][a-z0-9._-]*$' -or
            [string]$endpoint.authTokenEnvironment -notmatch '^[A-Z_][A-Z0-9_]*$') {
            return $null
        }
        $endpointUri = [Uri]::new([string]$endpoint.url, [UriKind]::Absolute)
        $declaredBindAddress = [string]$endpoint.bindAddress
        $declaredPort = [int]$endpoint.port
        $declaredPath = [string]$endpoint.path
        $normalizedUriHost = $endpointUri.Host.Trim('[', ']')
        $normalizedBindAddress = $declaredBindAddress.Trim('[', ']')
        if ($endpointUri.Scheme -notin @('http', 'https') -or
            -not $endpointUri.IsLoopback -or
            -not [string]::IsNullOrEmpty($endpointUri.UserInfo) -or
            [string]::IsNullOrWhiteSpace($declaredBindAddress) -or
            -not $normalizedUriHost.Equals(
                $normalizedBindAddress,
                [System.StringComparison]::OrdinalIgnoreCase
            ) -or
            $declaredPort -lt 1 -or
            $declaredPort -gt 65535 -or
            $endpointUri.Port -ne $declaredPort -or
            $declaredPath -notmatch '^/[^?#]*$' -or
            $endpointUri.AbsolutePath -cne $declaredPath -or
            -not [string]::IsNullOrEmpty($endpointUri.Query) -or
            -not [string]::IsNullOrEmpty($endpointUri.Fragment)) {
            return $null
        }

        $connectorRow = Get-ConnectorHostRow -HostId $HostId -ConnectorRegistry $ConnectorRegistry
        if (-not $connectorRow -or
            [bool]$connectorRow.providerHeld -or
            -not $connectorRow.exposures) {
            return $null
        }
        $shared = @($connectorRow.exposures.'shared-gateway' | ForEach-Object {
            Resolve-McpAliasKey ([string]$_)
        })
        $pluginOwned = @($connectorRow.exposures.'plugin-owned' | ForEach-Object {
            Resolve-McpAliasKey ([string]$_)
        })
        $nativeOwned = @($connectorRow.exposures.'native-connector' | ForEach-Object {
            Resolve-McpAliasKey ([string]$_)
        })

        $mapping = @($profile.hostMappings | Where-Object {
            [string]$_.hostId -ceq $HostId -and [string]$_.state -ceq 'enabled'
        })
        if ($mapping.Count -ne 1) { return $null }

        $managedKeys = @($profile.mcpServerIds | ForEach-Object {
            Resolve-McpAliasKey ([string]$_)
        })
        if ($managedKeys.Count -eq 0 -or
            @($managedKeys | Where-Object { $_ -notmatch '^[a-z0-9][a-z0-9._-]*$' }).Count -gt 0 -or
            @($managedKeys | Sort-Object -Unique).Count -ne $managedKeys.Count -or
            @($managedKeys | Where-Object { $_ -notin $shared }).Count -gt 0 -or
            @($managedKeys | Where-Object { $_ -in $pluginOwned -or $_ -in $nativeOwned }).Count -gt 0) {
            return $null
        }

        return @{
            entryKey = [string]$endpoint.id
            entry = @{
                type = 'http'
                url = $endpointUri.AbsoluteUri
                headers = @{
                    Authorization = 'Bearer ${env:' + [string]$endpoint.authTokenEnvironment + '}'
                }
            }
            managedKeys = @($managedKeys)
            profileId = $selectedProfileId
        }
    } catch {
        # Registry drift must never suppress a direct MCP registration.
        return $null
    }
}

function Get-HostMcpEntries {
    param(
        [string]$HostId,
        [hashtable]$BaseEntries,
        [hashtable]$HostAllowlist,
        [hashtable]$HostConfigOverrides,
        [hashtable]$PluginProvidedByHost,
        [object]$GatewayPlan,
        # Direct entries allowed on a plugin-only host; $null for any other host.
        [string[]]$PluginOnlyAllowed = $null
    )

    $filtered = @{}
    foreach ($key in $BaseEntries.Keys) {
        $resolved = Resolve-McpAliasKey $key
        if ($null -ne $PluginOnlyAllowed -and $resolved -notin $PluginOnlyAllowed) { continue }
        if ($HostAllowlist.ContainsKey($resolved) -and $HostId -notin $HostAllowlist[$resolved]) { continue }
        if ($PluginProvidedByHost.ContainsKey($HostId) -and $PluginProvidedByHost[$HostId].ContainsKey($resolved)) { continue }
        if ($GatewayPlan -and $resolved -in @($GatewayPlan.managedKeys)) { continue }
        $entry = ConvertTo-Hashtable $BaseEntries[$key]
        if ($HostConfigOverrides.ContainsKey($HostId) -and
            $HostConfigOverrides[$HostId].ContainsKey($resolved)) {
            foreach ($override in $HostConfigOverrides[$HostId][$resolved].GetEnumerator()) {
                $entry[$override.Key] = ConvertTo-Hashtable $override.Value
            }
        }
        $filtered[$key] = $entry
    }
    if ($GatewayPlan) {
        $filtered[[string]$GatewayPlan.entryKey] = ConvertTo-Hashtable $GatewayPlan.entry
    }
    return $filtered
}

# ---------------------------------------------------------------------------
# Host adapters
# ---------------------------------------------------------------------------
$driftReport = @{
    generatedAt  = (Get-Date -Format "o")
    auditMode    = $Audit.IsPresent
    hosts        = @()
    hookWarnings = @()
}

function Sync-HostMcp-Claude {
    param(
        [pscustomobject]$Agent,
        [hashtable]$McpEntries,
        [string[]]$PluginOwnedKeys = @(),
        [switch]$WhatIf,
        [switch]$Prune
    )
    $path = $Agent.nativePaths.mcpUser
    if (-not $path) { return @{ status='unsupported' } }

    $json = @{}
    if (Test-Path -LiteralPath $path) {
        $existing = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
        $json = ConvertTo-Hashtable $existing
    }
    if (-not $json.ContainsKey('mcpServers')) { $json.mcpServers = @{} }
    elseif (-not ($json.mcpServers -is [hashtable])) { $json.mcpServers = ConvertTo-Hashtable $json.mcpServers }

    # Plugin-owned and lifecycle-suppressed MCPs must be removed even when
    # broad pruning is disabled. Remove canonical keys and declared migration
    # aliases narrowly; unrelated user registrations remain intact.
    $json.mcpServers = Remove-McpTargetKeys `
        -Target $json.mcpServers `
        -Keys $PluginOwnedKeys

    $claudeEntries = @{}
    foreach ($key in @($McpEntries.Keys | Sort-Object)) {
        $entry = ConvertTo-Hashtable $McpEntries[$key]
        if ($entry.headers) {
            $headers = @{}
            foreach ($header in (ConvertTo-Hashtable $entry.headers).GetEnumerator()) {
                # Claude resolves ${NAME}; the registry intentionally uses the
                # host-neutral ${env:NAME} spelling.
                $headers[$header.Key] = [regex]::Replace(
                    [string]$header.Value,
                    '\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}',
                    { param($match) '$' + '{' + $match.Groups[1].Value + '}' }
                )
            }
            $entry.headers = $headers
        }
        $claudeEntries[$key] = $entry
    }

    $json.mcpServers = Merge-McpServers -Target $json.mcpServers -Additions $claudeEntries -PruneUnknown:$Prune
    # Merge-McpServers deliberately preserves secret-bearing headers. These
    # values are environment references rather than secrets, so normalize the
    # host syntax to prevent a stale cross-host placeholder from lingering.
    foreach ($key in $claudeEntries.Keys) {
        if ($claudeEntries[$key].headers -and $json.mcpServers.ContainsKey($key)) {
            $json.mcpServers[$key].headers = $claudeEntries[$key].headers
        }
    }

    $stableNewJson = Get-StableJsonString $json
    $stableExistingJson = if (Test-Path $path) {
        Get-StableJsonString (Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json)
    } else {
        Get-StableJsonString @{ mcpServers = @{} }
    }
    $changed = $stableExistingJson -ne $stableNewJson
    if ($WhatIf) { return @{ status=(Resolve-McpAuditStatus $changed); path=$path; section='mcpServers' } }

    if ($changed -or -not (Test-Path -LiteralPath $path)) {
        Write-Utf8NoBom -Path $path -Content $stableNewJson
    }
    $script:state.managedFiles[$path] = @{ capability='mcp-registry'; hash=(Get-FileHash256 $path) }
    return @{ status=(Resolve-McpWriteStatus $changed); path=$path; section='mcpServers' }
}

function Get-CodexMcpSectionPattern {
    param([string]$Key)
    $escapedKey = [regex]::Escape($Key)
    # Include nested sections owned by this MCP server (for example `.env`),
    # but stop at every unrelated TOML section. This prevents the final MCP
    # entry from consuming plugin/marketplace settings appended after it.
    return '(?ms)^\[mcp_servers\.' + $escapedKey + '\]\r?\n.*?(?=^\[(?!mcp_servers\.' + $escapedKey + '\.)[^\]]+\]\r?$|\z)'
}

function Set-CodexManagedMarketplaceSources {
    param(
        [string]$Toml,
        [object]$ConnectorRegistry
    )

    if (-not $ConnectorRegistry -or
        -not $ConnectorRegistry.PSObject.Properties['managedMarketplaces']) {
        return $Toml
    }

    $agentHubRows = @($ConnectorRegistry.managedMarketplaces | Where-Object {
        $_.hostId -eq 'codex' -and
        [string]$_.name -eq 'agenthub' -and
        -not [string]::IsNullOrWhiteSpace([string]$_.sourcePath)
    })
    if ($agentHubRows.Count -eq 0) { return $Toml }
    if ($agentHubRows.Count -ne 1) {
        throw "Expected one managed Codex AgentHub marketplace; found $($agentHubRows.Count)."
    }

    $sourceRoot = ([string]$agentHubRows[0].sourcePath).Replace('/', '\')
    if (-not [IO.Path]::IsPathRooted($sourceRoot)) { $sourceRoot = Join-Path $RegistryRoot $sourceRoot }
    $expectedSource = '\\?\' + [IO.Path]::GetFullPath($sourceRoot).TrimEnd('\', '/')
    $sourceLine = "source = '$expectedSource'"
    $sectionPattern = '(?ms)^\[marketplaces\.agenthub\]\s*$.*?(?=^\[|\z)'
    if ($Toml -match $sectionPattern) {
        $section = $Matches[0]
        if ($section -match '(?m)^source\s*=') {
            $newSection = $section -replace '(?m)^source\s*=[^\r\n]*(?=\r?$)', $sourceLine
        } else {
            $newSection = $section.TrimEnd() + [Environment]::NewLine +
                $sourceLine + [Environment]::NewLine
        }
        $Toml = [regex]::Replace(
            $Toml,
            $sectionPattern,
            [System.Text.RegularExpressions.MatchEvaluator]{
                param($match)
                return $newSection
            },
            1
        )
        foreach ($legacyName in @('handoff', 'portfolio')) {
            $legacyPattern = '(?ms)^\[marketplaces\.' +
                [regex]::Escape($legacyName) + '\]\s*$.*?(?=^\[|\z)'
            $Toml = [regex]::Replace($Toml, $legacyPattern, '')
        }
        return $Toml
    }

    throw 'Codex AgentHub marketplace is missing while the connector registry records an installed AgentHub plugin. Restore it through Codex plugin management before synchronizing.'
}

function ConvertTo-GitHubHttpsUrl {
    param([string]$Url)
    $value = ([string]$Url).Trim()
    # An SSH host alias such as git@github-shmindmaster: (an ~/.ssh/config Host entry) is still GitHub.
    if ($value -match '^git@github(?:\.com|-[A-Za-z0-9._-]+):(?<repo>.+?)(?:\.git)?/?$') { return "https://github.com/$($Matches.repo)" }
    if ($value -match '^(?:https?|ssh)://(?:[^@/]+@)?github\.com/(?<repo>.+?)(?:\.git)?/?$') { return "https://github.com/$($Matches.repo)" }
    return ($value.TrimEnd('/') -replace '\.git$', '')
}

# Cursor's native plugin route (Cursor no longer
# imports Claude's plugins). A Cursor marketplace is an account-side record that
# indexes a GitHub repository's .cursor-plugin/marketplace.json, so the public
# row comes from managedMarketplaces and the private overlay contributes its own
# manifest and origin when it is present. Nothing private is named in the
# public registry.
function Get-CursorManagedMarketplaces {
    param(
        [object]$ConnectorRegistry,
        [string]$OverlayRoot
    )
    $rows = @()
    if ($ConnectorRegistry -and $ConnectorRegistry.PSObject.Properties['managedMarketplaces']) {
        foreach ($row in @($ConnectorRegistry.managedMarketplaces | Where-Object {
            [string]$_.hostId -eq 'cursor' -and -not [string]::IsNullOrWhiteSpace([string]$_.gitUrl)
        })) {
            $rows += [pscustomobject]@{ name = [string]$row.name; gitUrl = ConvertTo-GitHubHttpsUrl ([string]$row.gitUrl) }
        }
    }
    if ($OverlayRoot) {
        $manifestPath = Join-Path $OverlayRoot '.cursor-plugin/marketplace.json'
        if (Test-Path -LiteralPath $manifestPath -PathType Leaf) {
            $manifest = Get-Content -LiteralPath $manifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
            $origin = @(& git -C $OverlayRoot remote get-url origin 2>$null) | Select-Object -First 1
            if ($LASTEXITCODE -eq 0 -and $origin -and $manifest.name) {
                $rows += [pscustomobject]@{ name = [string]$manifest.name; gitUrl = ConvertTo-GitHubHttpsUrl ([string]$origin) }
            }
        }
    }
    return @($rows)
}

# Cursor CLI and git remote calls go through these three seams so the pin
# logic can be exercised without a signed-in cursor-agent or the network.
function Get-CursorAgentCli {
    return Get-Command cursor-agent -ErrorAction SilentlyContinue | Select-Object -First 1
}

function Invoke-CursorAgentCli {
    param($Cli, [string[]]$Arguments)
    $output = @(& $Cli @Arguments 2>&1)
    return [pscustomobject]@{ exitCode = $LASTEXITCODE; output = ($output -join "`n") }
}

# The remote HEAD a Cursor marketplace should be pinned to, or '' when the
# remote cannot be read (offline, no credentials). Never prompts: a credential
# dialog would take the screen from a windowless sync.
function Get-GitRemoteHead {
    param([string]$Url)
    $saved = @{ GIT_TERMINAL_PROMPT = $env:GIT_TERMINAL_PROMPT; GCM_INTERACTIVE = $env:GCM_INTERACTIVE }
    try {
        $env:GIT_TERMINAL_PROMPT = '0'
        $env:GCM_INTERACTIVE = 'never'
        $line = @(& git ls-remote $Url HEAD 2>$null) | Select-Object -First 1
        if ($LASTEXITCODE -ne 0 -or -not $line) { return '' }
        $sha = (([string]$line) -split '\s+')[0]
        if ($sha -match '^[0-9a-f]{40}$') { return $sha }
        return ''
    } catch {
        return ''
    } finally {
        foreach ($name in @($saved.Keys)) {
            if ($null -eq $saved[$name]) { Remove-Item -Path "env:$name" -ErrorAction SilentlyContinue }
            else { Set-Item -Path "env:$name" -Value $saved[$name] }
        }
    }
}

# Cursor pins a marketplace to the commit it resolved when it was added, and
# `cursor-agent plugin marketplace update` only re-indexes that pin. A pin that
# lags the remote HEAD therefore serves stale plugins while looking registered,
# so it is drift, never 'unchanged': audit reports it and apply re-registers the
# marketplace (remove, then add). Installed plugins and their caches survive the
# remove (verified 2026-12-02). Same rule as Sync-Plugins.ps1 Update-CursorMarketplaceRow.
function Sync-CursorMarketplaces {
    param(
        [object[]]$Marketplaces,
        [switch]$WhatIf,
        [switch]$AlternateProfile
    )
    $results = @()
    if (-not $Marketplaces -or $Marketplaces.Count -eq 0) { return $results }
    $new = { param($m, $status, $detail) [pscustomobject]@{ target = "cursor-marketplace:$($m.name)"; gitUrl = $m.gitUrl; status = $status; detail = $detail } }
    if ($AlternateProfile) {
        foreach ($m in $Marketplaces) { $results += & $new $m 'skipped' 'Cursor marketplaces are account-side. Register them from the invoking profile.' }
        return $results
    }
    $cli = Get-CursorAgentCli
    if (-not $cli) {
        foreach ($m in $Marketplaces) { $results += & $new $m 'blocked' 'cursor-agent CLI unavailable.' }
        return $results
    }
    $readListed = {
        $call = Invoke-CursorAgentCli -Cli $cli -Arguments @('plugin', 'marketplace', 'list', '--format', 'json')
        if ($call.exitCode -ne 0 -or [string]::IsNullOrWhiteSpace($call.output)) { return $null }
        return ,@($call.output | ConvertFrom-Json)
    }
    $findByUrl = { param($list, $url) @($list | Where-Object { $_.gitUrl -and (ConvertTo-GitHubHttpsUrl ([string]$_.gitUrl)) -ieq $url }) }
    $listed = & $readListed
    if ($null -eq $listed) {
        foreach ($m in $Marketplaces) { $results += & $new $m 'blocked' 'cursor-agent plugin marketplace list failed. Run cursor-agent login in the owner terminal.' }
        return $results
    }
    foreach ($m in $Marketplaces) {
        $registered = & $findByUrl $listed $m.gitUrl
        if ($registered.Count) {
            $name = [string]$registered[0].name
            $pin = [string]$registered[0].gitRef
            $head = Get-GitRemoteHead -Url $m.gitUrl
            if (-not $head) {
                $results += & $new $m 'unchanged' "Registered as '$name' at $pin. The remote HEAD could not be read, so pin freshness was not checked."
                continue
            }
            if ($pin -eq $head) {
                $results += & $new $m 'unchanged' "Registered as '$name' at $pin, the remote HEAD."
                continue
            }
            if ($WhatIf) {
                $results += & $new $m 'drift' "Registered as '$name' but pinned at $pin while the remote HEAD is $head, so Cursor serves stale plugins. Sync-AgentHub -Apply re-registers it."
                continue
            }
            $removed = Invoke-CursorAgentCli -Cli $cli -Arguments @('plugin', 'marketplace', 'remove', $name)
            $added = Invoke-CursorAgentCli -Cli $cli -Arguments @('plugin', 'marketplace', 'add', $m.gitUrl)
            $after = & $readListed
            $now = if ($after) { & $findByUrl $after $m.gitUrl } else { @() }
            if ($removed.exitCode -eq 0 -and $added.exitCode -eq 0 -and $now.Count -and [string]$now[0].gitRef -eq $head) {
                $results += & $new $m 'updated' "Re-registered at the remote HEAD $head (was $pin); installed plugins are kept."
            } else {
                $observed = if ($now.Count) { "pinned at $($now[0].gitRef)" } else { 'not registered' }
                $results += & $new $m 'failed' "Re-registering to move the pin from $pin to $head failed (remove exit $($removed.exitCode), add exit $($added.exitCode)); the marketplace now reads back $observed. Run cursor-agent plugin marketplace add $($m.gitUrl) in the owner terminal."
            }
            continue
        }
        $clash = @($listed | Where-Object { [string]$_.name -eq $m.name })
        if ($clash.Count) {
            $results += & $new $m 'unmanaged' "A Cursor marketplace named '$($m.name)' points at $($clash[0].gitUrl). Remove it with cursor-agent plugin marketplace remove before AgentHub registers its own."
            continue
        }
        if ($WhatIf) {
            $results += & $new $m 'drift' 'Not registered. Sync-AgentHub -Apply runs cursor-agent plugin marketplace add.'
            continue
        }
        $added = Invoke-CursorAgentCli -Cli $cli -Arguments @('plugin', 'marketplace', 'add', $m.gitUrl)
        $after = & $readListed
        $verified = $added.exitCode -eq 0 -and $after -and (& $findByUrl $after $m.gitUrl).Count
        if ($verified) {
            $results += & $new $m 'updated' 'Registered. Install each ah-* plugin once from Cursor Plugins at user scope; cursor-agent has no plugin install command.'
        } else {
            $results += & $new $m 'failed' "cursor-agent plugin marketplace add exited $($added.exitCode) and the marketplace did not read back."
        }
    }
    return $results
}

function ConvertTo-HostEnvironmentReference {
    param(
        [string]$Value,
        [string]$TargetHost
    )

    if ($TargetHost -eq 'grok') {
        return [regex]::Replace($Value, '\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}', {
            param($match)
            return '${' + $match.Groups[1].Value + '}'
        })
    }
    return $Value
}

function Sync-HostMcp-Codex {
    param(
        [pscustomobject]$Agent,
        [hashtable]$McpEntries,
        [string[]]$PluginOwnedKeys = @(),
        [switch]$WhatIf,
        [switch]$Prune
    )
    $path = $Agent.nativePaths.config
    if (-not (Test-Path -LiteralPath $path)) { return @{ status='config-missing' } }

    $toml = Get-Content -LiteralPath $path -Raw -Encoding UTF8
    if ($null -eq $toml) { $toml = '' }
    # Codex writes config.toml with LF line endings and rewrites the whole file on
    # its own saves. Emitting managed sections with [Environment]::NewLine (CRLF on
    # Windows) produced a mixed-ending file that Codex normalised back to LF, so
    # every audit after a Codex save reported drift that no content change caused
    # (observed 2026-10-22). Follow the file's own ending; LF for a new file.
    $codexNewLine = if ($toml -and $toml.Contains("`r`n")) { "`r`n" } else { "`n" }
    $newToml = $toml

    # Remove only entries with an explicit native-plugin owner or lifecycle
    # suppression, including their declared migration aliases. Keep all other
    # unregistered TOML sections intact unless broad prune is requested.
    foreach ($key in $PluginOwnedKeys) {
        $resolved = Resolve-McpAliasKey $key
        foreach ($candidate in @($resolved) + @(Get-McpAliasesForCanonicalKey $resolved)) {
            $newToml = [regex]::Replace(
                $newToml,
                (Get-CodexMcpSectionPattern $candidate),
                ''
            )
        }
    }

    foreach ($key in $McpEntries.Keys) {
        $entry = $McpEntries[$key]
        foreach ($alias in @(Get-McpAliasesForCanonicalKey $key)) {
            $newToml = [regex]::Replace($newToml, (Get-CodexMcpSectionPattern $alias), '')
        }
        $sectionLines = @("[mcp_servers.$key]")
        if ($entry.type -eq 'http' -and $entry.url) {
            $sectionLines += "url = $(ConvertTo-TomlString ([string]$entry.url))"

            # Convert canonical environment references into Codex's native
            # remote-MCP auth fields without ever resolving their secrets.
            if ($entry.headers -and $entry.headers.Authorization -match '^Bearer \$\{env:([A-Za-z_][A-Za-z0-9_]*)\}$') {
                $sectionLines += "bearer_token_env_var = $(ConvertTo-TomlString ([string]$Matches[1]))"
            }
            if ($entry.headers) {
                $envHeaderPairs = @(
                    foreach ($header in @($entry.headers.GetEnumerator() | Sort-Object Key)) {
                        if ([string]$header.Value -notmatch '^\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}$') { continue }
                        $headerName = ConvertTo-TomlString ([string]$header.Key)
                        $environmentName = ConvertTo-TomlString ([string]$Matches[1])
                        "$headerName = $environmentName"
                    }
                )
                if ($envHeaderPairs.Count -gt 0) {
                    $sectionLines += "env_http_headers = { $($envHeaderPairs -join ', ') }"
                }
            }
        } elseif ($entry.command) {
            $sectionLines += "command = $(ConvertTo-TomlString ([string]$entry.command))"
            $argsStr = ($entry.args | ForEach-Object { ConvertTo-TomlString ([string]$_) }) -join ', '
            $sectionLines += "args = [$argsStr]"
            if ($entry.ContainsKey('startup_timeout_ms')) {
                $sectionLines += "startup_timeout_ms = $([int]$entry.startup_timeout_ms)"
            }
            if ($entry.env -and $entry.env.Count -gt 0) {
                $sectionLines += "[mcp_servers.$key.env]"
                foreach ($e in @($entry.env.GetEnumerator() | Sort-Object Key)) {
                    $escapedValue = ([string]$e.Value).Replace('\', '\\').Replace('"', '\"')
                    $sectionLines += "$($e.Key) = `"$escapedValue`""
                }
            }
        }

        $sectionText = ($sectionLines -join $codexNewLine) + $codexNewLine
        $sectionPattern = Get-CodexMcpSectionPattern $key
        if ($newToml -match $sectionPattern) {
            $newToml = [regex]::Replace($newToml, $sectionPattern, $sectionText)
        } else {
            if ($newToml.Length -gt 0 -and -not $newToml.EndsWith("`n")) { $newToml += $codexNewLine }
            $newToml += $codexNewLine + $sectionText
        }
    }

    if ($Prune) {
        $keep = @{}
        foreach ($k in $McpEntries.Keys) {
            $keep[(Resolve-McpAliasKey $k)] = $true
        }
        foreach ($k in @($script:hostOwnedMcpKeys)) {
            if ($k) { $keep[$k] = $true }
        }

        # Remove non-canonical top-level mcp_servers sections.
        $topLevelMatches = [regex]::Matches($newToml, '(?m)^\[mcp_servers\.([^\].]+)\]\r?$')
        $topLevelKeys = @()
        foreach ($m in $topLevelMatches) { $topLevelKeys += $m.Groups[1].Value }
        $topLevelKeys = $topLevelKeys | Sort-Object -Unique
        foreach ($k in $topLevelKeys) {
            $resolved = Resolve-McpAliasKey $k
            if ($resolved -ne $k) {
                $sectionPattern = Get-CodexMcpSectionPattern $k
                $newToml = [regex]::Replace($newToml, $sectionPattern, '')
                continue
            }
            if ($keep.ContainsKey($resolved)) { continue }
            $sectionPattern = Get-CodexMcpSectionPattern $k
            $newToml = [regex]::Replace($newToml, $sectionPattern, '')
        }
    }

    $newToml = Set-CodexManagedMarketplaceSources `
        -Toml $newToml `
        -ConnectorRegistry $connectorReg

    $changed = $toml -ne $newToml
    if ($WhatIf) { return @{ status=(Resolve-McpAuditStatus $changed); path=$path; section='[mcp_servers.*]' } }

    if ($changed) {
        [System.IO.File]::WriteAllText($path, $newToml, [System.Text.UTF8Encoding]::new($false))
    }
    $script:state.managedFiles[$path] = @{ capability='mcp-registry'; hash=(Get-FileHash256 $path) }
    return @{ status=(Resolve-McpWriteStatus $changed); path=$path; section='[mcp_servers.*]' }
}

function Sync-HostMcp-Grok {
    param(
        [Parameter(Mandatory)]$Agent,
        [Parameter(Mandatory)][hashtable]$Mcps,
        [string[]]$SuppressedKeys = @(),
        [switch]$WhatIf,
        [switch]$Prune
    )

    # Grok CLI uses TOML sections compatible with Codex's mcp_servers shape,
    # but environment interpolation is ${NAME}, not ${env:NAME}.
    $path = $Agent.nativePaths.config
    $existing = if (Test-Path -LiteralPath $path) { Get-Content -LiteralPath $path -Raw -Encoding UTF8 } else { '' }
    if ($null -eq $existing) { $existing = '' }
    $original = $existing
    $blocks = [System.Collections.Generic.List[string]]::new()

    foreach ($name in @($SuppressedKeys)) {
        $existing = [regex]::Replace($existing, (Get-CodexMcpSectionPattern -Key $name), '', [System.Text.RegularExpressions.RegexOptions]::Multiline)
        foreach ($alias in @(Get-McpAliasesForCanonicalKey $name)) {
            $existing = [regex]::Replace($existing, (Get-CodexMcpSectionPattern -Key $alias), '', [System.Text.RegularExpressions.RegexOptions]::Multiline)
        }
    }

    foreach ($name in @($Mcps.Keys | Sort-Object)) {
        $mcp = $Mcps[$name]
        $sectionPattern = Get-CodexMcpSectionPattern -Key $name
        $canonicalSectionExists = [regex]::IsMatch($existing, $sectionPattern)
        $wasDisabled = $false
        $oldNames = @($name) + @(Get-McpAliasesForCanonicalKey $name)
        # Migrate only the known retired hosted URL, leaving an unrelated local
        # server named docwise alone. This writer touches the user profile only.
        if ($name -eq 'docwise-remote') {
            $legacyPattern = Get-CodexMcpSectionPattern -Key 'docwise'
            $legacy = [regex]::Match($existing, $legacyPattern)
            $legacyUrlMatch = if ($legacy.Success) { [regex]::Match($legacy.Value, '(?m)^\s*url\s*=\s*["'']([^"'']+)["'']\s*(?:#.*)?$') } else { $null }
            if ($legacyUrlMatch -and $legacyUrlMatch.Success -and (Test-LegacyMcpUrl -CanonicalKey 'docwise-remote' -Url $legacyUrlMatch.Groups[1].Value)) {
                $oldNames += 'docwise'
            }
            foreach ($oldName in $oldNames) {
                $oldSection = [regex]::Match($existing, (Get-CodexMcpSectionPattern -Key $oldName))
                if ($oldSection.Success -and $oldSection.Value -match '(?m)^\s*enabled\s*=\s*false\s*(?:#.*)?$') { $wasDisabled = $true }
            }
        }
        foreach ($alias in @($oldNames | Where-Object { $_ -ne $name })) {
            $existing = [regex]::Replace($existing, (Get-CodexMcpSectionPattern -Key $alias), '', [System.Text.RegularExpressions.RegexOptions]::Multiline)
        }
        $lines = [System.Collections.Generic.List[string]]::new()
        $null = $lines.Add("[mcp_servers.$name]")
        if ($wasDisabled) {
            $null = $lines.Add('enabled = false')
        } elseif ($mcp.ContainsKey('enabled')) {
            $enabled = if ([bool]$mcp.enabled) { 'true' } else { 'false' }
            $null = $lines.Add("enabled = $enabled")
        }
        if ($mcp.type -eq 'http') {
            $url = ConvertTo-HostEnvironmentReference -Value $mcp.url -TargetHost 'grok'
            $null = $lines.Add("url = $(ConvertTo-TomlString ([string]$url))")
            if ($mcp.headers) {
                $pairs = @($mcp.headers.GetEnumerator() | Sort-Object Key | ForEach-Object {
                    $headerValue = ConvertTo-HostEnvironmentReference -Value ([string]$_.Value) -TargetHost 'grok'
                    "$(ConvertTo-TomlString ([string]$_.Key)) = $(ConvertTo-TomlString ([string]$headerValue))"
                })
                if ($pairs.Count -gt 0) { $null = $lines.Add("headers = { $($pairs -join ', ') }") }
            }
        }
        else {
            $null = $lines.Add("command = $(ConvertTo-TomlString ([string]$mcp.command))")
            if ($mcp.args) {
                $args = @($mcp.args | ForEach-Object { ConvertTo-TomlString ([string]$_) })
                $null = $lines.Add("args = [$($args -join ', ')]")
            }
            if ($mcp.env) {
                # The header belongs outside the loop. Emitting it per key redefines
                # the same table once per environment variable, which TOML rejects.
                $null = $lines.Add("[mcp_servers.$name.env]")
                foreach ($property in @($mcp.env.GetEnumerator() | Sort-Object Key)) {
                    $value = ConvertTo-HostEnvironmentReference -Value ([string]$property.Value) -TargetHost 'grok'
                    $null = $lines.Add("$($property.Key) = $(ConvertTo-TomlString ([string]$value))")
                }
            }
        }
        $block = $lines -join "`n"
        if ($canonicalSectionExists) {
            # A partial scope must not move an existing section to the end of
            # the file. Reordering made two individually idempotent scopes
            # report drift against each other even when their values agreed.
            $existing = [regex]::Replace($existing, $sectionPattern, ($block + "`n`n"))
        }
        else {
            $null = $blocks.Add($block)
        }
    }

    if ($Prune) {
        # Prune what the registry does not name, never a fixed denylist. The old
        # list ran AFTER the canonical sections above were rewritten in place, so
        # it deleted the very entries this function had just written: a -Prune run
        # on 2026-08-19 took grok from seven servers to two, keeping only the ones
        # that happened to be absent from the list. Keying off $Mcps cannot do that,
        # because a canonical server is by definition in the keep set.
        $keep = @{}
        foreach ($k in $Mcps.Keys) { $keep[(Resolve-McpAliasKey $k)] = $true }
        foreach ($k in @($script:hostOwnedMcpKeys)) { if ($k) { $keep[$k] = $true } }

        $existingKeys = @([regex]::Matches($existing, '(?m)^\[mcp_servers\.([^\].]+)\]\r?$') |
            ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique)
        foreach ($k in $existingKeys) {
            if ($keep.ContainsKey((Resolve-McpAliasKey $k))) { continue }
            $existing = [regex]::Replace($existing, (Get-CodexMcpSectionPattern -Key $k), '',
                [System.Text.RegularExpressions.RegexOptions]::Multiline)
        }
    }

    $updated = $existing.TrimEnd()
    if ($blocks.Count -gt 0) {
        if ($updated) { $updated += "`n`n" }
        $updated += ($blocks -join "`n`n")
    }
    $updated += "`n"
    $changed = $original.TrimEnd() -ne $updated.TrimEnd()
    if ($WhatIf) { return @{ status = (Resolve-McpAuditStatus $changed); path = $path; section = '[mcp_servers.*]' } }
    if ($changed -or -not (Test-Path -LiteralPath $path)) {
        Write-Utf8NoBom -Path $path -Content $updated
    }
    $script:state.managedFiles[$path] = @{ capability='mcp-registry'; hash=(Get-FileHash256 $path) }
    return @{ status=(Resolve-McpWriteStatus $changed); path=$path; section='[mcp_servers.*]' }
}











function Sync-HostMcp-JsonFile {
    param(
        [string]$Path,
        [hashtable]$McpEntries,
        [string]$JsonProperty = 'mcpServers',
        [string[]]$SuppressedKeys = @(),
        [switch]$WhatIf,
        [switch]$Prune
    )
    $json = @{}
    if ($JsonProperty -eq 'mcpServers') { $json.mcpServers = @{} }
    elseif ($JsonProperty -eq 'servers') { $json.servers = @{} }
    elseif ($JsonProperty -eq 'amp.mcpServers') { $json.'amp.mcpServers' = @{} }

    if (Test-Path -LiteralPath $Path) {
        $existing = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
        $json = @{}
        $existing.PSObject.Properties | ForEach-Object { $json[$_.Name] = (ConvertTo-Hashtable $_.Value) }
        if (-not $json[$JsonProperty]) { $json[$JsonProperty] = @{} }
    }

    $json[$JsonProperty] = Remove-McpTargetKeys -Target $json[$JsonProperty] -Keys $SuppressedKeys
    $json[$JsonProperty] = Merge-McpServers -Target $json[$JsonProperty] -Additions $McpEntries -PruneUnknown:$Prune

    $stableNewJson = Get-StableJsonString $json
    $stableExistingJson = if (Test-Path $Path) {
        Get-StableJsonString (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json)
    } else {
        Get-StableJsonString @{}
    }
    $changed = $stableExistingJson -ne $stableNewJson
    if ($WhatIf) { return @{ status=(Resolve-McpAuditStatus $changed); path=$Path; section=$JsonProperty } }

    if ($changed -or -not (Test-Path -LiteralPath $Path)) {
        $destDir = Split-Path $Path -Parent
        if (-not (Test-Path $destDir)) { New-Item -ItemType Directory -Path $destDir -Force | Out-Null }
        Write-Utf8NoBom -Path $Path -Content $stableNewJson
    }
    $script:state.managedFiles[$Path] = @{ capability='mcp-registry'; hash=(Get-FileHash256 $Path) }
    return @{ status=(Resolve-McpWriteStatus $changed); path=$Path; section=$JsonProperty }
}

function Convert-McpEnvironmentReference {
    param(
        [string]$Value,
        [ValidateSet('braced','dollar')]
        [string]$Style
    )

    if ([string]::IsNullOrWhiteSpace($Value)) { return $Value }
    return [regex]::Replace(
        $Value,
        '\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}',
        {
            param($match)
            if ($Style -eq 'dollar') { return '$' + $match.Groups[1].Value }
            return '$' + '{' + $match.Groups[1].Value + '}'
        }
    )
}

function Convert-McpStringMapEnvironmentReferences {
    param(
        [object]$Map,
        [ValidateSet('braced','dollar')]
        [string]$Style
    )

    $converted = @{}
    foreach ($property in (ConvertTo-Hashtable $Map).GetEnumerator()) {
        $converted[$property.Key] = Convert-McpEnvironmentReference -Value ([string]$property.Value) -Style $Style
    }
    return $converted
}

function ConvertTo-AmpMcpEntry {
    param([hashtable]$Entry)

    # Amp expands ${NAME} and sends ${env:NAME} literally, so a shared-notation
    # header reaches the server as placeholder text (loopback test, 2026-11-04).
    $converted = @{}
    foreach ($key in $Entry.Keys) { $converted[$key] = $Entry[$key] }
    foreach ($map in 'headers', 'env') {
        if ($Entry.ContainsKey($map) -and $Entry[$map]) {
            $converted[$map] = Convert-McpStringMapEnvironmentReferences -Map $Entry[$map] -Style braced
        }
    }
    return $converted
}

function Sync-HostMcp-ConvertedJsonFile {
    param(
        [string]$Path,
        [hashtable]$McpEntries,
        [scriptblock]$Converter,
        [string]$JsonProperty = 'mcpServers',
        [string[]]$SuppressedKeys = @(),
        [switch]$ReplaceExistingEntries,
        [switch]$WhatIf,
        [switch]$Prune
    )

    if (-not $Path) { return @{ status='unsupported-path'; note='MCP path missing' } }

    $root = @{}
    if (Test-Path -LiteralPath $Path) {
        $raw = Get-Content -LiteralPath $Path -Raw -Encoding UTF8
        # An existing but empty host config (Warp creates one) parses to $null; treat it as an empty object.
        if (-not [string]::IsNullOrWhiteSpace($raw)) { $root = ConvertTo-Hashtable ($raw | ConvertFrom-Json) }
        if ($null -eq $root) { $root = @{} }
    }
    if (-not $root.ContainsKey($JsonProperty)) { $root[$JsonProperty] = @{} }
    elseif (-not ($root[$JsonProperty] -is [hashtable])) { $root[$JsonProperty] = ConvertTo-Hashtable $root[$JsonProperty] }

    $servers = $root[$JsonProperty]
    # Retired hosted DocWise used this key in Cursor's user-level config.
    # Do not alias an unrelated local stdio server with the same name.
    if ($ReplaceExistingEntries -and $McpEntries.ContainsKey('docwise-remote') -and $servers.ContainsKey('docwise')) {
        $legacy = ConvertTo-Hashtable $servers['docwise']
        if ($legacy -is [hashtable] -and (Test-LegacyMcpUrl -CanonicalKey 'docwise-remote' -Url ([string]$legacy.url))) {
            if (-not $servers.ContainsKey('docwise-remote')) { $servers['docwise-remote'] = $legacy }
            else {
                $current = ConvertTo-Hashtable $servers['docwise-remote']
                if ($current -isnot [hashtable]) { $current = @{} }
                if ($legacy.disabled -eq $true) { $current.disabled = $true }
                if ($legacy.ContainsKey('enabled') -and $legacy.enabled -eq $false) { $current.disabled = $true }
                $servers['docwise-remote'] = $current
            }
            $servers.Remove('docwise')
        }
    }
    $servers = Normalize-McpTargetKeys -Target $servers
    $servers = Remove-McpTargetKeys -Target $servers -Keys $SuppressedKeys
    $canonicalKeys = @{}
    foreach ($key in $McpEntries.Keys) {
        $targetKey = Resolve-McpAliasKey $key
        $canonicalKeys[$targetKey] = $true
        $canonical = $McpEntries[$key]
        if (-not ($canonical -is [hashtable])) { $canonical = ConvertTo-Hashtable $canonical }
        $target = & $Converter $canonical
        if (-not $servers.ContainsKey($targetKey)) {
            $servers[$targetKey] = $target
            continue
        }
        if ($ReplaceExistingEntries) {
            # Some host parsers reject an otherwise-valid configuration when
            # a managed entry retains an unknown historical field. For these
            # strict schemas, canonical ownership means replacing the whole
            # managed entry rather than preserving vendor-invalid residue.
            # Preserve a user's explicit DocWise disable choice when refreshing
            # the strict Cursor entry; do not reactivate it during fleet sync.
            if ($targetKey -eq 'docwise-remote') {
                $existing = ConvertTo-Hashtable $servers[$targetKey]
                if ($existing -is [hashtable]) {
                    if ($existing.ContainsKey('disabled')) { $target.disabled = $existing.disabled }
                    if ($existing.ContainsKey('enabled') -and $existing.enabled -eq $false) { $target.disabled = $true }
                }
            }
            $servers[$targetKey] = $target
            continue
        }

        $existing = $servers[$targetKey]
        if (-not ($existing -is [hashtable])) { $existing = ConvertTo-Hashtable $existing }
        foreach ($field in @('type','url','httpUrl','serverUrl','command','args','cwd','working_directory','env','environment','headers','auth')) {
            if ($existing.ContainsKey($field)) { $existing.Remove($field) }
        }
        foreach ($field in $target.Keys) { $existing[$field] = $target[$field] }
        $servers[$targetKey] = $existing
    }

    if ($Prune) {
        foreach ($key in @($script:hostOwnedMcpKeys)) {
            if ($key) { $canonicalKeys[$key] = $true }
        }
        foreach ($key in @($servers.Keys)) {
            if (-not $canonicalKeys.ContainsKey((Resolve-McpAliasKey $key)) -and -not (Test-McpEntryDisabled $servers[$key])) { $servers.Remove($key) }
        }
    }

    $root[$JsonProperty] = $servers
    $stableNewJson = Get-StableJsonString $root
    $stableExistingJson = if (Test-Path -LiteralPath $Path) {
        Get-StableJsonString (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json)
    } else {
        Get-StableJsonString @{}
    }
    $changed = $stableExistingJson -ne $stableNewJson
    if ($WhatIf) { return @{ status = (Resolve-McpAuditStatus $changed); path = $Path; section = $JsonProperty } }

    if ($changed -or -not (Test-Path -LiteralPath $Path)) {
        $destDir = Split-Path $Path -Parent
        if (-not (Test-Path -LiteralPath $destDir)) { New-Item -ItemType Directory -Path $destDir -Force | Out-Null }
        Write-Utf8NoBom -Path $Path -Content $stableNewJson
    }
    $script:state.managedFiles[$Path] = @{ capability='mcp-registry'; hash=(Get-FileHash256 $Path) }
    return @{ status=(Resolve-McpWriteStatus $changed); path=$Path; section=$JsonProperty }
}

function ConvertTo-AntigravityMcpEntry {
    param([hashtable]$CanonicalEntry)

    $entry = @{}
    if ($CanonicalEntry.type -eq 'http') {
        $entry.serverUrl = $CanonicalEntry.url
        if ($CanonicalEntry.ContainsKey('headers')) {
            $entry.headers = Convert-McpStringMapEnvironmentReferences -Map $CanonicalEntry.headers -Style dollar
        }
    } elseif ($CanonicalEntry.type -eq 'stdio') {
        $entry.command = $CanonicalEntry.command
        $entry.args = @($CanonicalEntry.args)
        if ($CanonicalEntry.ContainsKey('env')) {
            $entry.env = Convert-McpStringMapEnvironmentReferences -Map $CanonicalEntry.env -Style dollar
        }
    }
    return $entry
}

function ConvertTo-CopilotMcpEntry {
    param([hashtable]$CanonicalEntry)

    $entry = @{}
    if ($CanonicalEntry.type -eq 'http') {
        $entry.type = 'http'
        $entry.url = $CanonicalEntry.url
        if ($CanonicalEntry.ContainsKey('headers')) {
            $entry.headers = Convert-McpStringMapEnvironmentReferences -Map $CanonicalEntry.headers -Style braced
        }
        if ($CanonicalEntry.ContainsKey('tools')) {
            $entry.tools = @($CanonicalEntry.tools)
        }
    } elseif ($CanonicalEntry.type -eq 'stdio') {
        $entry.type = 'stdio'
        $entry.command = $CanonicalEntry.command
        $entry.args = @($CanonicalEntry.args)
        if ($CanonicalEntry.ContainsKey('env')) {
            $entry.env = Convert-McpStringMapEnvironmentReferences -Map $CanonicalEntry.env -Style braced
        }
    }
    return $entry
}

function ConvertTo-WarpMcpEntry {
    param([hashtable]$CanonicalEntry)

    $entry = @{}
    if ($CanonicalEntry.type -eq 'http') {
        $entry.url = $CanonicalEntry.url
        if ($CanonicalEntry.ContainsKey('headers')) {
            $entry.headers = Convert-McpStringMapEnvironmentReferences -Map $CanonicalEntry.headers -Style braced
        }
    } elseif ($CanonicalEntry.type -eq 'stdio') {
        $entry.command = $CanonicalEntry.command
        $entry.args = @($CanonicalEntry.args)
        if ($CanonicalEntry.ContainsKey('env')) {
            $entry.env = Convert-McpStringMapEnvironmentReferences -Map $CanonicalEntry.env -Style braced
        }
    }
    return $entry
}

function ConvertTo-CursorMcpEntry {
    param([hashtable]$CanonicalEntry)

    # Cursor Agent validates every entry in ~/.cursor/mcp.json as one schema.
    # A single unsupported field makes its parser discard the entire file. Its
    # remote transport accepts url and headers (with optional structured OAuth),
    # but not a generic string `auth` field or an `env` map. Keep secrets as
    # unresolved references and emit only Cursor-supported fields.
    $entry = @{}
    if ($CanonicalEntry.type -eq 'http') {
        $entry.url = $CanonicalEntry.url
        if ($CanonicalEntry.ContainsKey('headers')) {
            if ($CanonicalEntry.headerEnvStyle -eq 'native') {
                $entry.headers = ConvertTo-Hashtable $CanonicalEntry.headers
            } else {
                $entry.headers = Convert-McpStringMapEnvironmentReferences -Map $CanonicalEntry.headers -Style braced
            }
        }
    } elseif ($CanonicalEntry.type -eq 'stdio') {
        $entry.command = $CanonicalEntry.command
        $entry.args = @($CanonicalEntry.args)
        if ($CanonicalEntry.ContainsKey('env')) {
            $entry.env = Convert-McpStringMapEnvironmentReferences -Map $CanonicalEntry.env -Style braced
        }
        if ($CanonicalEntry.ContainsKey('cwd')) {
            $entry.cwd = $CanonicalEntry.cwd
        }
    }
    return $entry
}

function ConvertTo-ClineMcpEntry {
    param([hashtable]$CanonicalEntry)

    $entry = @{}
    if ($CanonicalEntry.type -eq 'http') {
        # Cline's current runtime uses the documented Streamable HTTP transport
        # name. Keep the shared registry's environment references untouched so
        # no secret is resolved or serialized by this adapter.
        $entry.type = 'streamableHttp'
        $entry.url = $CanonicalEntry.url
        if ($CanonicalEntry.ContainsKey('headers')) {
            $entry.headers = ConvertTo-Hashtable $CanonicalEntry.headers
        }
    } elseif ($CanonicalEntry.type -eq 'stdio') {
        $entry.type = 'stdio'
        $entry.command = $CanonicalEntry.command
        $entry.args = @($CanonicalEntry.args)
        if ($CanonicalEntry.ContainsKey('cwd')) { $entry.cwd = $CanonicalEntry.cwd }
        if ($CanonicalEntry.ContainsKey('env')) {
            $entry.env = ConvertTo-Hashtable $CanonicalEntry.env
        }
    }
    # Cline's default is enabled with no per-server auto-approval. YOLO is a
    # launch/profile concern and must not be persisted into MCP registrations.
    $entry.disabled = $false
    $entry.autoApprove = @()
    return $entry
}

function Sync-HostMcp-Cline {
    param(
        [string]$Path,
        [hashtable]$McpEntries,
        [string[]]$SuppressedKeys = @(),
        [switch]$AddMissingRemotesOnly,
        [switch]$WhatIf,
        [switch]$Prune
    )

    if (-not $path) { return @{ status='unsupported-path'; note='Cline MCP path missing' } }

    $root = @{ mcpServers = @{} }
    $original = if (Test-Path -LiteralPath $path -PathType Leaf) {
        Get-Content -LiteralPath $path -Raw -Encoding UTF8
    }
    $stableExistingJson = Get-StableJsonString @{}
    if ($null -ne $original) {
        $existing = $original | ConvertFrom-Json
        $stableExistingJson = Get-StableJsonString $existing
        $root = ConvertTo-Hashtable $existing
        if (-not $root.ContainsKey('mcpServers')) { $root.mcpServers = @{} }
    }

    $servers = ConvertTo-Hashtable $root.mcpServers
    if (-not $AddMissingRemotesOnly) {
        $servers = Normalize-McpTargetKeys -Target $servers
        $servers = Remove-McpTargetKeys -Target $servers -Keys $SuppressedKeys
    }
    $canonicalKeys = @{}
    foreach ($key in $McpEntries.Keys) {
        $targetKey = Resolve-McpAliasKey $key
        $canonicalKeys[$targetKey] = $true
        $canonical = ConvertTo-Hashtable $McpEntries[$key]
        if ($AddMissingRemotesOnly -and ($servers.ContainsKey($targetKey) -or
            $canonical.type -ne 'http' -or $canonical.url -notlike 'https://*' -or $canonical.ContainsKey('headers'))) { continue }
        $target = ConvertTo-ClineMcpEntry $canonical
        if ($AddMissingRemotesOnly -and $canonical.auth -eq 'oauth') { $target.disabled = $true }

        if (-not $servers.ContainsKey($targetKey)) {
            $servers[$targetKey] = $target
            continue
        }

        $existingServer = ConvertTo-Hashtable $servers[$targetKey]
        $servers[$targetKey] = $existingServer
        # Activation and approvals are host/user choices. A transport refresh
        # must not re-enable an intentionally deferred server or reset consent.
        foreach ($field in @('type','command','args','cwd','url')) {
            if ($target.ContainsKey($field)) { $existingServer[$field] = $target[$field] }
        }
        foreach ($field in @('disabled','autoApprove')) {
            if (-not $existingServer.ContainsKey($field)) { $existingServer[$field] = $target[$field] }
        }
        if ($target.ContainsKey('url')) {
            foreach ($field in @('command','args','cwd','env')) {
                if ($existingServer.ContainsKey($field)) { $existingServer.Remove($field) }
            }
        } else {
            if ($existingServer.ContainsKey('url')) { $existingServer.Remove('url') }
            if ($existingServer.ContainsKey('headers')) { $existingServer.Remove('headers') }
        }

        # Keep existing OAuth/secret-bearing fields unless the registry contains
        # a resolved value. Registry placeholders never overwrite user state.
        foreach ($field in @('headers','env')) {
            if (-not $target.ContainsKey($field)) { continue }
            if (-not $existingServer.ContainsKey($field)) {
                $existingServer[$field] = $target[$field]
            } elseif (-not (Contains-UnresolvedPlaceholder ($target[$field] | ConvertTo-Json -Depth 5 -Compress))) {
                $existingServer[$field] = $target[$field]
            }
        }
    }

    if ($Prune -and -not $AddMissingRemotesOnly) {
        foreach ($key in @($script:hostOwnedMcpKeys)) { if ($key) { $canonicalKeys[$key] = $true } }
        foreach ($key in @($servers.Keys)) {
            if (-not $canonicalKeys.ContainsKey((Resolve-McpAliasKey $key))) {
                $servers.Remove($key)
            }
        }
    }

    $root.mcpServers = $servers
    $stableNewJson = Get-StableJsonString $root
    $changed = $stableExistingJson -ne $stableNewJson
    if ($WhatIf) { return @{ status = (Resolve-McpAuditStatus $changed); path = $path; section = 'mcpServers' } }

    if ($AddMissingRemotesOnly -and
        ((-not (Test-Path -LiteralPath $path -PathType Leaf)) -or
         ($original -cne (Get-Content -LiteralPath $path -Raw -Encoding UTF8)))) {
        return @{ status='conflict'; path=$path; section='mcpServers'; note='Cline extension settings changed during sync' }
    }
    $destDir = Split-Path $path -Parent
    if (-not (Test-Path -LiteralPath $destDir)) { New-Item -ItemType Directory -Path $destDir -Force | Out-Null }
    if ($changed) { Write-Utf8NoBom -Path $path -Content $stableNewJson }
    $script:state.managedFiles[$path] = @{ capability='mcp-registry'; hash=(Get-FileHash256 $path) }
    return @{ status=(Resolve-McpWriteStatus $changed); path=$path; section='mcpServers' }
}

# OpenCode expands {env:NAME}, not the shared ${env:NAME} notation, and it does
# so anywhere in opencode.json -- remote `headers` and local `environment`
# alike. Translate the reference; never resolve it. The environment path
# skipped this until 2026-09-13, so every opt-in stdio entry carried the
# registry spelling literally.
function ConvertTo-OpenCodeEnvReferences {
    param([hashtable]$Values)
    $translated = @{}
    foreach ($pair in $Values.GetEnumerator()) {
        $translated[$pair.Key] = [regex]::Replace(
            [string]$pair.Value,
            '\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}',
            { param($match) '{env:' + $match.Groups[1].Value + '}' }
        )
    }
    return $translated
}

function ConvertTo-OpenCodeMcpEntry {
    param([hashtable]$CanonicalEntry)

    $entry = @{}
    if ($CanonicalEntry.type -eq 'http') {
        $entry.type = 'remote'
        $entry.url = $CanonicalEntry.url
        if ($CanonicalEntry.ContainsKey('headers')) {
            $headers = ConvertTo-OpenCodeEnvReferences (ConvertTo-Hashtable $CanonicalEntry.headers)
            $entry.headers = $headers
            if ($headers.ContainsKey('Authorization')) { $entry.oauth = $false }
        }
    } else {
        $entry.type = 'local'
        $cmd = @()
        if ($CanonicalEntry.command) { $cmd += $CanonicalEntry.command }
        if ($CanonicalEntry.args) { $cmd += @($CanonicalEntry.args) }
        $entry.command = $cmd
        if ($CanonicalEntry.ContainsKey('env')) {
            $entry.environment = ConvertTo-OpenCodeEnvReferences (ConvertTo-Hashtable $CanonicalEntry.env)
        }
        if ($CanonicalEntry.ContainsKey('enabled')) { $entry.enabled = [bool]$CanonicalEntry.enabled }
        else { $entry.enabled = $true }
    }
    if ($CanonicalEntry.ContainsKey('enabled')) { $entry.enabled = [bool]$CanonicalEntry.enabled }
    return $entry
}

function Sync-HostMcp-OpenCode {
    param(
        [pscustomobject]$Agent,
        [hashtable]$McpEntries,
        [string[]]$SuppressedKeys = @(),
        [hashtable]$ManagedDefaults = @{},
        [switch]$WhatIf,
        [switch]$Prune
    )

    $basePath = $Agent.nativePaths.config
    if (-not $basePath) { return @{ status='unsupported-path'; note='OpenCode config path missing' } }

    $path = if ($basePath -like '*.json') { $basePath } else { Join-Path $basePath 'opencode.json' }
    if (-not (Test-Path -LiteralPath $path)) { return @{ status='config-missing'; path=$path } }

    $json = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
    $root = ConvertTo-Hashtable $json
    if (-not $root.ContainsKey('mcp')) { $root.mcp = @{} }

    # Normalize known aliases before merge.
    foreach ($k in @($root.mcp.Keys)) {
        $resolved = Resolve-McpAliasKey $k
        if ($resolved -eq $k) { continue }
        if ($root.mcp.ContainsKey($resolved)) {
            $root.mcp.Remove($k)
            continue
        }
        $root.mcp[$resolved] = $root.mcp[$k]
        $root.mcp.Remove($k)
    }
    $root.mcp = Remove-McpTargetKeys -Target $root.mcp -Keys $SuppressedKeys
    # OpenCode 2.3 writes native entries inside mcp.servers; older configs can
    # still contain flat entries alongside that container.
    $hasNativeMcpCatalog = Test-OpenCodeNativeMcpCatalog $root.mcp.servers
    if ($hasNativeMcpCatalog) {
        $root.mcp.servers = Normalize-McpTargetKeys -Target $root.mcp.servers
        $root.mcp.servers = Remove-McpTargetKeys -Target $root.mcp.servers -Keys $SuppressedKeys
    }

    foreach ($key in $McpEntries.Keys) {
        $canonical = $McpEntries[$key]
        $target = ConvertTo-OpenCodeMcpEntry $canonical

        $entries = $root.mcp
        $useNativeEntry = $hasNativeMcpCatalog -and -not $entries.ContainsKey($key)
        if ($useNativeEntry) {
            $entries = $root.mcp.servers
            if ($target.ContainsKey('enabled')) {
                if (-not $target.enabled) { $target.disabled = $true }
                $target.Remove('enabled')
            }
        }

        if (-not $entries.ContainsKey($key)) {
            $entries[$key] = $target
            if (-not $useNativeEntry -and -not $target.ContainsKey('enabled')) { $target.enabled = $true }
            continue
        }

        $existing = $entries[$key]
        if (-not ($existing -is [hashtable])) { $existing = ConvertTo-Hashtable $existing; $entries[$key] = $existing }

        if ($target.type -eq 'local') {
            foreach ($staleField in @('url','headers','args','env','oauth')) {
                if ($existing.ContainsKey($staleField)) { $existing.Remove($staleField) }
            }
        } elseif ($target.type -eq 'remote') {
            foreach ($staleField in @('command','args','env','environment')) {
                if ($existing.ContainsKey($staleField)) { $existing.Remove($staleField) }
            }
        }

        foreach ($field in @('type','url','command','oauth')) {
            if ($target.ContainsKey($field)) {
                $candidate = $target[$field]
                if ($field -eq 'url' -and $existing.ContainsKey('url') -and (Contains-UnresolvedPlaceholder $candidate)) { continue }
                $existing[$field] = $candidate
            }
        }

        # headers and environment are registry-owned, like type/url/command
        # above. They used to be written only when absent, which left an
        # entry emitted in the wrong dialect stuck that way on every later
        # -Apply (the live slack entry, 2026-09-13).
        foreach ($managedMap in @('headers', 'environment')) {
            if ($target.ContainsKey($managedMap)) { $existing[$managedMap] = $target[$managedMap] }
        }
        if (-not $useNativeEntry -and -not $existing.ContainsKey('enabled')) { $existing.enabled = $true }
    }

    if ($Prune) {
        $keep = @{}
        foreach ($k in $McpEntries.Keys) { $keep[(Resolve-McpAliasKey $k)] = $true }
        foreach ($k in @($script:hostOwnedMcpKeys)) { if ($k) { $keep[$k] = $true } }
        if ($hasNativeMcpCatalog) {
            foreach ($k in @($root.mcp.servers.Keys)) {
                if (-not $keep.ContainsKey((Resolve-McpAliasKey $k))) { $root.mcp.servers.Remove($k) }
            }
            $keep['servers'] = $true
        }
        foreach ($k in @($root.mcp.Keys)) {
            if (-not $keep.ContainsKey((Resolve-McpAliasKey $k))) {
                $root.mcp.Remove($k)
            }
        }
    }

    # Registry-owned host-level defaults: preserve any existing
    # non-empty user-configured value; populate the canonical default only when
    # the key is absent or blank.
    foreach ($defaultKey in $ManagedDefaults.Keys) {
        if (-not $root.ContainsKey($defaultKey) -or [string]::IsNullOrWhiteSpace([string]$root[$defaultKey])) {
            $root[$defaultKey] = $ManagedDefaults[$defaultKey]
        }
    }

    $stableNewJson = Get-StableJsonString $root
    $stableExistingJson = Get-StableJsonString (Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json)
    $changed = $stableExistingJson -ne $stableNewJson
    if ($WhatIf) { return @{ status=(Resolve-McpAuditStatus $changed); path=$path; section='mcp' } }

    if ($changed -or -not (Test-Path -LiteralPath $path)) {
        Write-Utf8NoBom -Path $path -Content $stableNewJson
    }
    $script:state.managedFiles[$path] = @{ capability='mcp-registry'; hash=(Get-FileHash256 $path) }
    return @{ status=(Resolve-McpWriteStatus $changed); path=$path; section='mcp' }
}

# ---------------------------------------------------------------------------
# Windsurf / Devin desktop adapter
#
# Windsurf (Cognition's Devin desktop app) reads ~/.codeium/windsurf/mcp_config.json
# with a STRICT schema that differs from the Cursor/VSCode generic writer:
#   - remote servers use `serverUrl` (NOT `url`); `type` and `disabled` are invalid keys
#   - placeholders must be `${env:VAR}` (Windsurf does not expand bare `${VAR}`)
# Emitting the generic schema makes Cascade throw
# "Invalid argument: an internal error occurred" on every request. This adapter
# translates canonical entries into Windsurf's schema. `ProtectKeys` may name
# host-owned servers to preserve under prune; it is empty by default (the `devin`
# MCP server is intentionally NOT protected — it is removed from all agents).
# ---------------------------------------------------------------------------
function Convert-ToWindsurfPlaceholders {
    param([object]$Value)
    if ($null -eq $Value) { return $Value }
    if ($Value -is [string]) {
        # ${VAR} -> ${env:VAR}, but leave ${env:...} and ${file:...} untouched.
        return [regex]::Replace($Value, '\$\{(?!env:|file:)([A-Za-z_][A-Za-z0-9_]*)\}', '${env:$1}')
    }
    if ($Value -is [hashtable]) {
        $out = @{}
        foreach ($k in $Value.Keys) { $out[$k] = Convert-ToWindsurfPlaceholders $Value[$k] }
        return $out
    }
    return $Value
}

function ConvertTo-WindsurfMcpEntry {
    param([hashtable]$CanonicalEntry)
    $entry = @{}
    if ($CanonicalEntry.type -eq 'http') {
        $entry.serverUrl = $CanonicalEntry.url
        if ($CanonicalEntry.ContainsKey('headers')) {
            $entry.headers = Convert-ToWindsurfPlaceholders (ConvertTo-Hashtable $CanonicalEntry.headers)
        }
    } else {
        if ($CanonicalEntry.command) { $entry.command = $CanonicalEntry.command }
        if ($CanonicalEntry.args)    { $entry.args = @($CanonicalEntry.args) }
        if ($CanonicalEntry.ContainsKey('env')) {
            $entry.env = Convert-ToWindsurfPlaceholders (ConvertTo-Hashtable $CanonicalEntry.env)
        }
    }
    return $entry
}

function Sync-HostMcp-Windsurf {
    param(
        [pscustomobject]$Agent,
        [hashtable]$McpEntries,
        [string[]]$SuppressedKeys = @(),
        [switch]$WhatIf,
        [switch]$Prune,
        [string[]]$ProtectKeys = @()
    )
    $path = $Agent.nativePaths.mcp
    if (-not $path) { return @{ status='unsupported-path'; note='Windsurf mcp path missing' } }

    $root = @{ mcpServers = @{} }
    if (Test-Path -LiteralPath $path) {
        $existing = Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json
        $root = ConvertTo-Hashtable $existing
        if (-not $root.ContainsKey('mcpServers')) { $root.mcpServers = @{} }
    }
    $servers = Normalize-McpTargetKeys -Target $root.mcpServers
    $servers = Remove-McpTargetKeys -Target $servers -Keys $SuppressedKeys

    # Normalize any existing entries into valid Windsurf schema.
    foreach ($k in @($servers.Keys)) {
        $e = $servers[$k]
        if (-not ($e -is [hashtable])) { $e = ConvertTo-Hashtable $e; $servers[$k] = $e }
        if ($e.ContainsKey('disabled')) {
            $wasDisabled = [bool]$e['disabled']
            $e.Remove('disabled')
            if ($wasDisabled) { $servers.Remove($k); continue }   # omit = disabled in Windsurf
        }
        if ($e.ContainsKey('type')) { $e.Remove('type') }
        if ($e.ContainsKey('url')) {
            if (-not $e.ContainsKey('serverUrl')) { $e['serverUrl'] = $e['url'] }
            $e.Remove('url')
        }
        if ($e.ContainsKey('headers')) { $e['headers'] = Convert-ToWindsurfPlaceholders $e['headers'] }
        if ($e.ContainsKey('env'))     { $e['env']     = Convert-ToWindsurfPlaceholders $e['env'] }
    }

    # Windsurf previously carried a host-prefixed Context7 alias alongside the
    # canonical entry. Remove it only when the canonical entry is present;
    # otherwise preserve the user-owned server instead of guessing ownership.
    if ($servers.ContainsKey('devin/context7') -and $servers.ContainsKey('context7')) {
        $servers.Remove('devin/context7')
    }

    # Merge canonical registry entries in Windsurf schema.
    $canonKeys = @{}
    foreach ($key in $McpEntries.Keys) {
        $targetKey = Resolve-McpAliasKey $key
        $canonKeys[$targetKey] = $true
        $target = ConvertTo-WindsurfMcpEntry $McpEntries[$key]

        if (-not $servers.ContainsKey($targetKey)) { $servers[$targetKey] = $target; continue }

        $existingE = $servers[$targetKey]
        if (-not ($existingE -is [hashtable])) { $existingE = ConvertTo-Hashtable $existingE; $servers[$targetKey] = $existingE }

        foreach ($field in @('serverUrl','command','args')) {
            if ($target.ContainsKey($field)) { $existingE[$field] = $target[$field] }
        }
        # Clean up fields from the other transport.
        if ($target.ContainsKey('serverUrl')) {
            foreach ($lf in @('command','args','env')) { if ($existingE.ContainsKey($lf)) { $existingE.Remove($lf) } }
        } elseif ($target.ContainsKey('command')) {
            if ($existingE.ContainsKey('serverUrl')) { $existingE.Remove('serverUrl') }
        }
        # Preserve existing secret-bearing headers/env unless canonical supplies resolved values.
        foreach ($field in @('headers','env')) {
            if ($target.ContainsKey($field)) {
                if (-not $existingE.ContainsKey($field)) { $existingE[$field] = $target[$field] }
                elseif (-not (Contains-UnresolvedPlaceholder ($target[$field] | ConvertTo-Json -Depth 5 -Compress))) { $existingE[$field] = $target[$field] }
            }
        }
    }

    if ($Prune) {
        foreach ($key in @($script:hostOwnedMcpKeys)) { if ($key) { $canonKeys[$key] = $true } }
        foreach ($k in @($servers.Keys)) {
            $rk = Resolve-McpAliasKey $k
            if ($ProtectKeys -contains $k) { continue }          # never drop host-owned servers (devin)
            if (-not $canonKeys.ContainsKey($rk)) { $servers.Remove($k) }
        }
    }

    $root.mcpServers = $servers
    $stableNewJson = Get-StableJsonString $root
    $stableExistingJson = if (Test-Path $path) {
        Get-StableJsonString (Get-Content -LiteralPath $path -Raw -Encoding UTF8 | ConvertFrom-Json)
    } else { Get-StableJsonString @{} }
    $changed = $stableExistingJson -ne $stableNewJson
    if ($WhatIf) { return @{ status=(Resolve-McpAuditStatus $changed); path=$path; section='mcpServers' } }
    if ($changed -or -not (Test-Path -LiteralPath $path)) {
        $destDir = Split-Path $path -Parent
        if (-not (Test-Path $destDir)) { New-Item -ItemType Directory -Path $destDir -Force | Out-Null }
        Write-Utf8NoBom -Path $path -Content $stableNewJson
    }
    $script:state.managedFiles[$path] = @{ capability='mcp-registry'; hash=(Get-FileHash256 $path) }
    return @{ status=(Resolve-McpWriteStatus $changed); path=$path; section='mcpServers' }
}

# ---------------------------------------------------------------------------
# Main sync loop
# ---------------------------------------------------------------------------
# Only -Apply writes. -Audit is the default and -Validate is orthogonal: it
# checks syntax/schemas and must never imply a deploy. Until 2026-09-13 this
# read `$Audit -or (-not $Apply -and -not $Validate)`, so a bare -Validate run
# merged canonical MCP entries into every live host config on the machine.
$whatIfMode = -not $Apply
$script:marketplaceFailures = @()

$onDemandLocalMcpKeys = @($mcpsReg.mcpServers | Where-Object {
    [string]$_.activationMode -eq 'on-demand-local'
} | ForEach-Object {
    Resolve-McpAliasKey ([string]$_.id)
} | Sort-Object -Unique)
$persistedOnDemandLocalMcpKeys = @($connectorReg.lifecyclePolicy.persistedOnDemandLocalMcpIds | ForEach-Object {
    Resolve-McpAliasKey ([string]$_)
} | Sort-Object -Unique)
$optInDisabledLocalMcpKeys = @($connectorReg.lifecyclePolicy.optInDisabledLocalMcpIds | ForEach-Object {
    Resolve-McpAliasKey ([string]$_)
} | Sort-Object -Unique)
$optInDisabledHosts = @($connectorReg.lifecyclePolicy.optInDisabledHosts | ForEach-Object { [string]$_ })

# Servers the host writes and owns itself. They are not fleet-managed and must
# survive prune: codex regenerates node_repl per session with a content-addressed
# runtime path and a live named pipe in its env, so deleting it as "unknown"
# breaks codex code mode and the entry cannot be reproduced from this registry.
$script:hostOwnedMcpKeys = @($connectorReg.lifecyclePolicy.hostConfiguredLocalMcpIds | ForEach-Object {
    Resolve-McpAliasKey ([string]$_)
} | Sort-Object -Unique)
$hostConfiguredMcpKeys = @($script:hostOwnedMcpKeys)

# Fleet synchronization omits on-demand local launchers. A reviewed persistent
# exception participates in every scope so a default audit cannot remove or
# report drift against a registration applied by the on-demand-desktop scope.
$scopedCandidateServers = @(Get-McpCandidatesForScope `
    -Servers $mcpsReg.mcpServers `
    -Scope $ScopeProfile `
    -AllowDeprecated:$IncludeDeprecated)
$persistentExceptionServers = @($mcpsReg.mcpServers | Where-Object {
    (Resolve-McpAliasKey ([string]$_.id)) -in $persistedOnDemandLocalMcpKeys
})
$candidateServers = @(($scopedCandidateServers + $persistentExceptionServers) |
    Sort-Object -Property id -Unique | Where-Object {
        # The generic writers cannot reproduce native authentication helpers.
        $_.id -notin $fleetSuppressedMcpKeys -and [string]$_.scope -ne 'owner-configured' -and (
            [string]$_.activationMode -ne 'on-demand-local' -or
            (Resolve-McpAliasKey ([string]$_.id)) -in $persistedOnDemandLocalMcpKeys)
    })
$optInExceptionServers = @($mcpsReg.mcpServers | Where-Object {
    (Resolve-McpAliasKey ([string]$_.id)) -in $optInDisabledLocalMcpKeys
})

$allMcpEntries = @{}
$mcpHostAllowlist = @{}
$mcpHostConfigOverrides = @{}
foreach ($mcp in $candidateServers) {
    $allMcpEntries[$mcp.id] = Get-CanonicalMcpEntry $mcp
    if ($mcp.PSObject.Properties.Match('hosts').Count -gt 0 -and $mcp.hosts) { $mcpHostAllowlist[$mcp.id] = @($mcp.hosts) }
    $overridesProperty = $mcp.PSObject.Properties['hostConfigOverrides']
    if ($overridesProperty -and $overridesProperty.Value) {
        foreach ($hostOverride in $overridesProperty.Value.PSObject.Properties) {
            $hostId = [string]$hostOverride.Name
            if (-not $mcpHostConfigOverrides.ContainsKey($hostId)) {
                $mcpHostConfigOverrides[$hostId] = @{}
            }
            $mcpHostConfigOverrides[$hostId][(Resolve-McpAliasKey ([string]$mcp.id))] =
                ConvertTo-Hashtable $hostOverride.Value
        }
    }
}

$pluginProvidedByHost = Get-PluginProvidedMcpKeysByHost -CapabilitiesRegistry $capReg -McpRegistry $mcpsReg -ConnectorRegistry $connectorReg

$agentsToSync = @($agentsReg.activeAgents)
if ($IncludeInactiveAgents) { $agentsToSync += @($agentsReg.inactiveAgents) }

# Registry-owned OpenCode host defaults: hostSettings.opencode.model
# and .smallModel are merged into opencode.json beside the MCP registry, so a
# fleet sync reproduces the zero-thought setup instead of only round-tripping
# the MCP section. Absent records merge nothing.
$openCodeManagedDefaults = @{}
$fleetProfileReg = Read-JsonFile (Join-Path $RegistryDir 'fleet-profile.json')
if ($fleetProfileReg -and $fleetProfileReg.PSObject.Properties['hostSettings'] -and $fleetProfileReg.hostSettings -and
    $fleetProfileReg.hostSettings.PSObject.Properties['opencode'] -and $fleetProfileReg.hostSettings.opencode) {
    $openCodeSettings = $fleetProfileReg.hostSettings.opencode
    if ($openCodeSettings.PSObject.Properties['model'] -and -not [string]::IsNullOrWhiteSpace([string]$openCodeSettings.model)) {
        $openCodeManagedDefaults['model'] = [string]$openCodeSettings.model
    }
    if ($openCodeSettings.PSObject.Properties['smallModel'] -and -not [string]::IsNullOrWhiteSpace([string]$openCodeSettings.smallModel)) {
        $openCodeManagedDefaults['small_model'] = [string]$openCodeSettings.smallModel
    }
}

foreach ($agent in $agentsToSync) {
    if (-not (Test-AgentHubHostSyncEnabled -Agent $agent)) { continue }
    $hostDrift = @{ host=$agent.id; mcp=@(); files=@(); status='ok' }
    $gatewayPlan = Get-GatewayPlanForHost -HostId $agent.id -GatewayRegistry $gatewayReg -ConnectorRegistry $connectorReg
    $pluginOnlyAllowed = Get-PluginOnlyAllowedMcpKeys -McpRegistry $mcpsReg -HostId $agent.id
    # Preserve owner-configured native connections without generating entries
    # or carrying one host's exceptions into the next host's prune keep set.
    $script:hostOwnedMcpKeys = @($hostConfiguredMcpKeys + @($pluginOnlyAllowed) | Where-Object { $_ } | Sort-Object -Unique)
    $hostMcpEntries = Get-HostMcpEntries -HostId $agent.id -BaseEntries $allMcpEntries -HostAllowlist $mcpHostAllowlist -HostConfigOverrides $mcpHostConfigOverrides -PluginProvidedByHost $pluginProvidedByHost -GatewayPlan $gatewayPlan -PluginOnlyAllowed $pluginOnlyAllowed
    if ($agent.id -in $optInDisabledHosts) {
        foreach ($optInServer in $optInExceptionServers) {
            $optId = Resolve-McpAliasKey ([string]$optInServer.id)
            if ($null -ne $pluginOnlyAllowed -and $optId -notin $pluginOnlyAllowed) { continue }
            $hostMcpEntries[$optId] = Get-CanonicalMcpEntry $optInServer
        }
    }
    $pluginOwnedKeys = if ($pluginProvidedByHost.ContainsKey($agent.id)) { @($pluginProvidedByHost[$agent.id].Keys) } else { @() }
    $pluginOwnedKeys = @($pluginOwnedKeys | Where-Object { (Resolve-McpAliasKey $_) -notin @($pluginOnlyAllowed) })
    # Remove stale local registrations narrowly even without -Prune so an
    # older sync or a broad scope cannot recreate process-fanout entries.
    $nonPersistedOnDemandLocalMcpKeys = @($onDemandLocalMcpKeys | Where-Object { $_ -notin $persistedOnDemandLocalMcpKeys })
    if ($agent.id -in $optInDisabledHosts) {
        $nonPersistedOnDemandLocalMcpKeys = @($nonPersistedOnDemandLocalMcpKeys | Where-Object { $_ -notin $optInDisabledLocalMcpKeys })
    }
    $suppressedKeys = @($pluginOwnedKeys) + @($nonPersistedOnDemandLocalMcpKeys) + @($retiredMcpKeys) + @($fleetSuppressedMcpKeys)
    if ($gatewayPlan) { $suppressedKeys += @($gatewayPlan.managedKeys) }
    # A plugin-only host loses every registry entry the policy does not allow,
    # including one written by an older sync.
    if ($null -ne $pluginOnlyAllowed) {
        $suppressedKeys += @($allMcpEntries.Keys | ForEach-Object { Resolve-McpAliasKey $_ } | Where-Object { $_ -notin $pluginOnlyAllowed })
    }
    $suppressedKeys = @($suppressedKeys | Sort-Object -Unique)

    switch ($agent.id) {
        'claude' {
            $r = Sync-HostMcp-Claude -Agent $agent -McpEntries $hostMcpEntries -PluginOwnedKeys $suppressedKeys -WhatIf:$whatIfMode -Prune:$Prune
            $hostDrift.mcp += $r
        }
        'codex' {
            $r = Sync-HostMcp-Codex -Agent $agent -McpEntries $hostMcpEntries -PluginOwnedKeys $suppressedKeys -WhatIf:$whatIfMode -Prune:$Prune
            $hostDrift.mcp += $r
        }
        'grok' {
            $r = Sync-HostMcp-Grok -Agent $agent -Mcps $hostMcpEntries -SuppressedKeys $suppressedKeys -WhatIf:$whatIfMode -Prune:$Prune
            $hostDrift.mcp += $r
        }
        'warp' {
            $r = Sync-HostMcp-ConvertedJsonFile -Path $agent.nativePaths.mcp -McpEntries $hostMcpEntries -Converter ${function:ConvertTo-WarpMcpEntry} -SuppressedKeys $suppressedKeys -WhatIf:$whatIfMode -Prune:$Prune
            $hostDrift.mcp += $r
        }
        'cursor' {
            $r = Sync-HostMcp-ConvertedJsonFile -Path $agent.nativePaths.mcp -McpEntries $hostMcpEntries -Converter ${function:ConvertTo-CursorMcpEntry} -SuppressedKeys $suppressedKeys -ReplaceExistingEntries -WhatIf:$whatIfMode -Prune:$Prune
            $hostDrift.mcp += $r
            $alternateProfile = [bool]($invokingUserProfile -and -not $targetUserProfile.Equals($invokingUserProfile, [StringComparison]::OrdinalIgnoreCase))
            $hostDrift.marketplaces = @(Sync-CursorMarketplaces `
                -Marketplaces (Get-CursorManagedMarketplaces -ConnectorRegistry $connectorReg -OverlayRoot $overlayRoot) `
                -WhatIf:$whatIfMode `
                -AlternateProfile:$alternateProfile)
            $script:marketplaceFailures += @($hostDrift.marketplaces | Where-Object status -EQ 'failed')
        }
        'vscode-insiders' {
            $r = Sync-HostMcp-JsonFile -Path $agent.nativePaths.mcp -McpEntries $hostMcpEntries -JsonProperty 'servers' -SuppressedKeys $suppressedKeys -WhatIf:$whatIfMode -Prune:$Prune
            $hostDrift.mcp += $r
        }
        'factory' {
            $r = Sync-HostMcp-JsonFile -Path $agent.nativePaths.mcp -McpEntries $hostMcpEntries -JsonProperty 'mcpServers' -SuppressedKeys $suppressedKeys -WhatIf:$whatIfMode -Prune:$Prune
            $hostDrift.mcp += $r
        }
        'devin' {
            # Devin CLI v3000.3+ keeps user MCP servers in a dedicated
            # mcp_config.json beside config.json (%APPDATA%\devin on Windows,
            # ~/.config/devin elsewhere) and migrates any config.json
            # mcpServers into it on startup
            # (https://docs.devin.ai/cli/extensibility/mcp/configuration,
            # checked 2026-10-14). Writing config.json therefore deployed into
            # a key the host empties on its next launch. An explicit
            # nativePaths.mcp wins; otherwise the documented sibling file.
            $devinMcpPath = if ($agent.nativePaths.PSObject.Properties['mcp'] -and -not [string]::IsNullOrWhiteSpace([string]$agent.nativePaths.mcp)) {
                [string]$agent.nativePaths.mcp
            } else {
                Join-Path (Split-Path -Parent ([string]$agent.nativePaths.config)) 'mcp_config.json'
            }
            $r = Sync-HostMcp-JsonFile -Path $devinMcpPath -McpEntries $hostMcpEntries -JsonProperty 'mcpServers' -SuppressedKeys $suppressedKeys -WhatIf:$whatIfMode -Prune:$Prune
            $hostDrift.mcp += $r
        }
        'amp' {
            $r = Sync-HostMcp-ConvertedJsonFile -Path $agent.nativePaths.settings -McpEntries $hostMcpEntries -Converter ${function:ConvertTo-AmpMcpEntry} -JsonProperty 'amp.mcpServers' -SuppressedKeys $suppressedKeys -ReplaceExistingEntries -WhatIf:$whatIfMode -Prune:$Prune
            $hostDrift.mcp += $r
        }
        'windsurf' {
            $r = Sync-HostMcp-Windsurf -Agent $agent -McpEntries $hostMcpEntries -SuppressedKeys $suppressedKeys -WhatIf:$whatIfMode -Prune:$Prune
            $hostDrift.mcp += $r
        }
        'opencode' {
            $r = Sync-HostMcp-OpenCode -Agent $agent -McpEntries $hostMcpEntries -SuppressedKeys $suppressedKeys -ManagedDefaults $openCodeManagedDefaults -WhatIf:$whatIfMode -Prune:$Prune
            $hostDrift.mcp += $r
        }
        'antigravity' {
            $r = Sync-HostMcp-ConvertedJsonFile -Path $agent.nativePaths.mcp -McpEntries $hostMcpEntries -Converter ${function:ConvertTo-AntigravityMcpEntry} -SuppressedKeys $suppressedKeys -WhatIf:$whatIfMode -Prune:$Prune
            $hostDrift.mcp += $r
            if ($agent.nativePaths.legacyMcp -and $agent.nativePaths.legacyMcp -ne $agent.nativePaths.mcp) {
                $legacy = Sync-HostMcp-ConvertedJsonFile -Path $agent.nativePaths.legacyMcp -McpEntries $hostMcpEntries -Converter ${function:ConvertTo-AntigravityMcpEntry} -SuppressedKeys $suppressedKeys -WhatIf:$whatIfMode -Prune:$Prune
                $hostDrift.mcp += $legacy
            }
        }
        'copilot' {
            $r = Sync-HostMcp-ConvertedJsonFile -Path $agent.nativePaths.mcp -McpEntries $hostMcpEntries -Converter ${function:ConvertTo-CopilotMcpEntry} -SuppressedKeys $suppressedKeys -WhatIf:$whatIfMode -Prune:$Prune
            $hostDrift.mcp += $r
        }
        'cline' {
            $r = Sync-HostMcp-Cline -Path $agent.nativePaths.mcp -McpEntries $hostMcpEntries -SuppressedKeys $suppressedKeys -WhatIf:$whatIfMode -Prune:$Prune
            $hostDrift.mcp += $r
            $extensionPath = $agent.nativePaths.mcpVSCodeInsiders
            if ($extensionPath -and (Test-Path -LiteralPath $extensionPath -PathType Leaf)) {
                $hostDrift.mcp += Sync-HostMcp-Cline -Path $extensionPath -McpEntries $hostMcpEntries -AddMissingRemotesOnly -WhatIf:$whatIfMode
            }
        }
    }


    $driftReport.hosts += $hostDrift
}

# ---------------------------------------------------------------------------
# Validation pass
# ---------------------------------------------------------------------------
if ($Validate -or $Apply -or $Audit) {
    $configFiles = @(
        '{userHome}/.claude.json',
        '{userHome}/.cursor/mcp.json',
        '{roamingConfig}/Code - Insiders/User/mcp.json',
        '{userHome}/.factory/mcp.json',
        '{roamingConfig}/devin/config.json',
        '{roamingConfig}/devin/mcp_config.json',
        '{userHome}/.config/amp/settings.json',
        '{userHome}/.config/opencode/opencode.json',
        '{userHome}/.gemini/antigravity/mcp_config.json',
        '{userHome}/.gemini/config/mcp_config.json',
        '{userHome}/.copilot/mcp-config.json',
        '{userHome}/.codeium/windsurf/mcp_config.json',
        '{userHome}/.warp/.mcp.json',
        '{userHome}/.cline/data/settings/cline_mcp_settings.json',
        '{roamingConfig}/Code - Insiders/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json'
    ) | ForEach-Object { Expand-AgentHubPathTemplate -Value $_ -Context $pathBinding }
    foreach ($f in $configFiles) {
        # Test-JsonParse returns a bool (used elsewhere via its side effect on
        # $script:validationErrors); left uncaptured it leaks $true/$false
        # onto stdout as a bare "True"/"False" line per file checked.
        if (Test-Path -LiteralPath $f) { $null = Test-JsonParse -Path $f }
    }

    $tomlFiles = @(
        '{userHome}/.codex/config.toml',
        '{userHome}/.grok/config.toml'
    ) | ForEach-Object { Expand-AgentHubPathTemplate -Value $_ -Context $pathBinding }
    foreach ($f in $tomlFiles) {
        # Same as Test-JsonParse above: suppress the returned bool.
        if (Test-Path -LiteralPath $f) { $null = Test-TomlParse -Path $f }
    }

    # Validate versioned hook manifest (registry/hooks.json, CORE-364) and
    # enforce deterministic hook hygiene on Claude/Codex hook configs without
    # modifying unmanaged host files.
    if ($hooksReg) {
        foreach ($hookEntry in @($hooksReg.hooks)) {
            $hid = [string]$hookEntry.id
            foreach ($reqField in @('id', 'triggerEvent', 'canonicalOwner', 'runtime', 'launchPath', 'failureMode')) {
                if ([string]::IsNullOrWhiteSpace([string]$hookEntry.$reqField)) {
                    $script:validationErrors += "registry/hooks.json : hook '$hid' missing required field '$reqField'"
                }
            }
            if ($hookEntry.sessionStartRepoScan -eq $true) {
                $script:validationErrors += "registry/hooks.json : hook '$hid' declares sessionStartRepoScan=true (forbidden by CORE-364)"
            }
            if (-not [string]::IsNullOrWhiteSpace([string]$hookEntry.launchPath) -and (Test-Path -LiteralPath (Join-Path $RegistryRoot 'packages'))) {
                $resolvedHookPath = Resolve-RegistryOwnedPath ([string]$hookEntry.launchPath)
                if (-not (Test-Path -LiteralPath $resolvedHookPath -PathType Leaf)) {
                    $script:validationErrors += "registry/hooks.json : hook '$hid' launchPath not found: $($hookEntry.launchPath)"
                }
            }
        }
    }

    $disallowedSessionStartPatterns = if ($hooksReg -and $hooksReg.policy -and $hooksReg.policy.disallowedSessionStartPatterns) {
        @($hooksReg.policy.disallowedSessionStartPatterns)
    } else {
        @('check-config-payloads', 'repowise', 'openwiki.*--full|openwiki.*rebuild')
    }
    $hookProbeFiles = @(
        '{userHome}/.claude/settings.json',
        '{userHome}/.codex/hooks.json'
    ) | ForEach-Object { Expand-AgentHubPathTemplate -Value $_ -Context $pathBinding }
    foreach ($hookFile in $hookProbeFiles) {
        if (-not (Test-Path -LiteralPath $hookFile -PathType Leaf)) { continue }
        $hookText = [System.IO.File]::ReadAllText($hookFile)
        if ($hookText -match 'opencode-console') {
            $isBlocking = $hookText -match '"onFailure"\s*:\s*"block"'
            $driftReport.hookWarnings += [pscustomobject]@{
                path     = $hookFile
                hook     = 'opencode-console'
                blocking = [bool]$isBlocking
            }
            $script:validationErrors += "$hookFile : forbidden opencode-console hook detected (blocking=$isBlocking); remove via 'opencode-console.exe setup <host> --remove' (CORE-364)"
        }
        try {
            $hookDoc = $hookText | ConvertFrom-Json
            if ($hookDoc -and $hookDoc.PSObject.Properties['hooks'] -and $hookDoc.hooks -and $hookDoc.hooks.PSObject.Properties['SessionStart']) {
                $ssJson = $hookDoc.hooks.SessionStart | ConvertTo-Json -Depth 10 -Compress
                foreach ($pat in $disallowedSessionStartPatterns) {
                    if ($ssJson -match $pat) {
                        $script:validationErrors += "$hookFile : SessionStart hook matches disallowed full-repo-scan pattern '$pat' (CORE-364)"
                    }
                }
            }
        } catch {
            # JSON syntax errors are already reported by Test-JsonParse or non-JSON host files.
        }
    }
}

# ---------------------------------------------------------------------------
# Save state and report
# ---------------------------------------------------------------------------
if ($Apply) { Save-State }

Write-Utf8NoBom -Path $DriftPath -Content ($driftReport | ConvertTo-Json -Depth 6)

Write-Host ""
Write-Host "=== Sync complete ==="
Write-Host "Mode: $(if($Audit){'Audit'}elseif($Apply){'Apply'}elseif($Validate){'Validate'}else{'Audit(default)'})"
Write-Host "Drift report: $DriftPath"
if ($validationErrors.Count -gt 0) {
    Write-Host "Validation errors: $($validationErrors.Count)" -ForegroundColor Red
    $validationErrors | ForEach-Object { Write-Host "  $_" -ForegroundColor Red }
} else {
    Write-Host "Validation: OK" -ForegroundColor Green
}

$driftReport.hosts | ForEach-Object {
    $mcpStatus = ($_.mcp | ForEach-Object { $_.status }) -join ', '
    Write-Host "[$($_.host)] mcp=$mcpStatus"
    if ($whatIfMode) {
        foreach ($mcpItem in @($_.mcp | Where-Object { $_ -and $_.status -eq 'drift' -and $_.path })) {
            $sec = if ($mcpItem.section) { $mcpItem.section } else { 'mcpServers' }
            Write-Host "  preview: $($mcpItem.path) [section=$sec]"
        }
    }
    foreach ($marketplace in @($_.marketplaces | Where-Object { $_ })) {
        Write-Host "[$($_.host)] $($marketplace.target)=$($marketplace.status) $($marketplace.detail)"
    }
}
foreach ($hw in @($driftReport.hookWarnings)) {
    Write-Host "WARN: $($hw.hook) hook detected in $($hw.path) (blocking=$($hw.blocking))" -ForegroundColor Yellow
}

# Run on its own, this script is one step of the deploy, and its "Validation:
# OK" has been read as "deployed" while instruction files stayed stale
# (2026-12-02). The orchestrator passes -QuietOverlayResolution; a direct run
# does not, so only a direct run is told where the rest of the deploy lives.
if (-not $QuietOverlayResolution) {
    Write-Host "Note: this step syncs host MCP config and Cursor marketplaces only. The full legacy deploy is 'scripts/AgentHub.ps1 sync -Apply -LegacyManagedSync' (validate, then instructions, subagents, capabilities and this step), then 'scripts/AgentHub.ps1 plugins -Apply -LegacyManagedSync' for plugins." -ForegroundColor Yellow
}

if ($validationErrors.Count -gt 0 -or $script:marketplaceFailures.Count -gt 0) { exit 1 }
