#Requires -Version 5.1
<#
Behavior tests for scripts/Sync-Capabilities.ps1 (task-6b coverage-gap
priority 3): this script has NO test at all today and performs
Remove-Item -Recurse -Force on deployment destinations. Covers the
refuse-to-replace-unowned-skill path, the refuse-to-replace-user-modified
path, prune refusing a modified managed skill (plus a positive companion:
prune DOES remove an unmodified stale managed skill), and idempotency.
These guards already exist in scripts/Sync-Capabilities.ps1; nothing
verified them before this file.

Not a Pester suite: this repo carries no Pester dependency (see
tests/Test-RegistryContentHash.ps1 and siblings for the prior art this file
follows). Same self-checking idiom: each Test-* function returns a result,
the runner prints one PASS/FAIL line per behavior, accumulates failures,
and exits 1 if any behavior did not hold, 0 otherwise.

SAFETY NOTE: scripts/Sync-Capabilities.ps1 originally declared a
-UserProfile parameter but never referenced it -- its runtime state file
(managed-skills.json, which -Apply reads AND writes, and whose guard logic
this file exists to test) was always resolved from $env:LOCALAPPDATA, so a
caller passing -UserProfile <synthetic> expecting isolation would still
read and write the REAL, LIVE state. That is now fixed: the script rebases
both its runtime root and every registry-baked skillsDir under an
overridden -UserProfile. Invoke-SyncCapabilities below nonetheless ALSO
overrides the child process's LOCALAPPDATA for the duration of the call
(restored immediately after) -- belt and braces, so a future regression in
that rebasing cannot reach the real machine through this test file.

Every -Apply invocation below targets a synthetic -RepositoryRoot with a
synthetic-agent skillsDir AND a synthetic-LOCALAPPDATA runtime-state
directory, both under $env:AGENTHUB_TEST_SCRATCH. None ever targets the
real repository, the real user profile, or the real %LOCALAPPDATA%.

Run: pwsh -NoProfile -File tests/Test-SyncCapabilities.ps1
     powershell.exe -NoProfile -File tests/Test-SyncCapabilities.ps1
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\TestPlatform.ps1')
$repoRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$syncScript = Join-Path $repoRoot 'scripts\Sync-Capabilities.ps1'
$hostExe = (Get-Process -Id $PID).Path

$failures = [Collections.Generic.List[string]]::new()
# Derived, not hardcoded: a count typed by hand drifts the moment a behavior
# is added, and the runner parses these totals.
$reported = 0
function Report([string]$Name, [bool]$Passed, [string]$Detail) {
    $script:reported++
    if ($Passed) {
        Write-Host "PASS: $Name" -ForegroundColor Green
    } else {
        Write-Host "FAIL: $Name -- $Detail" -ForegroundColor Red
        $script:failures.Add($Name)
    }
}

if ([string]::IsNullOrWhiteSpace($env:AGENTHUB_TEST_SCRATCH)) {
    $env:AGENTHUB_TEST_SCRATCH = [IO.Path]::GetTempPath()
}

function Invoke-SyncCapabilities {
    param([string[]]$ExtraArgs = @(), [Parameter(Mandatory)][string]$LocalAppData)
    $allArgs = @('-NoProfile', '-File', $syncScript) + $ExtraArgs
    $previousEap = $ErrorActionPreference
    $previousLad = $env:LOCALAPPDATA
    $previousOverlay = $env:AGENTHUB_OVERLAY
    $ErrorActionPreference = 'Continue'
    try {
        $env:LOCALAPPDATA = $LocalAppData
        # The fixture root is synthetic; an owner overlay must not add capability rows to it.
        $env:AGENTHUB_OVERLAY = ''
        $output = & $hostExe @allArgs 2>&1 | Out-String
    } finally {
        $ErrorActionPreference = $previousEap
        $env:LOCALAPPDATA = $previousLad
        $env:AGENTHUB_OVERLAY = $previousOverlay
    }
    return @{ ExitCode = $LASTEXITCODE; Output = $output }
}

# One capability, one host, one skill -- the minimal fixture shape
# Sync-Capabilities.ps1 needs: registry/agents.json with an active agent
# whose nativePaths.skillsDir is a synthetic scratch destination (fully
# controlled here, never a real host path), and registry/capabilities.json
# with one capability whose canonicalSource resolves to a real skills/
# directory under the fixture root.
# Mirrors the -UserProfile rebasing in scripts/Sync-Capabilities.ps1. The
# fixture's synthetic skillsDir lives under $env:TEMP, which on Windows is
# itself under the real profile, so the script legitimately rebases it. The
# fixture has to resolve destinations the same way or it asserts against a
# path nothing was ever written to.
function Get-EffectiveDestination {
    param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)][string]$UserProfile)
    $full = [IO.Path]::GetFullPath($Path)
    $realProfile = [IO.Path]::GetFullPath($HOME).TrimEnd('\', '/')
    $effective = [IO.Path]::GetFullPath($UserProfile).TrimEnd('\', '/')
    if ($effective -eq $realProfile) { return $full }
    if ($full.StartsWith($realProfile + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
        return Join-Path $effective $full.Substring($realProfile.Length + 1)
    }
    return $full
}

function New-SyncCapabilitiesFixture {
    param(
        [Parameter(Mandatory)][string]$CapabilityId,
        [Parameter(Mandatory)][string]$HostId,
        [Parameter(Mandatory)][string]$SkillName,
        [Parameter(Mandatory)][string]$SkillContent
    )
    $root = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-synccaps-repo-" + [guid]::NewGuid())
    $registryDir = Join-Path $root 'registry'
    New-Item -ItemType Directory -Path $registryDir -Force | Out-Null
    $skillsDir = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-synccaps-dest-" + [guid]::NewGuid())
    $userProfile = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-synccaps-profile-" + [guid]::NewGuid())

    $agents = @{
        activeAgents = @(
            @{ id = $HostId; name = 'Fixture Host'; status = 'active'; nativePaths = @{ skillsDir = $skillsDir } }
        )
        inactiveAgents = @()
    }
    ($agents | ConvertTo-Json -Depth 10) | Set-Content -LiteralPath (Join-Path $registryDir 'agents.json') -Encoding UTF8 -NoNewline

    Set-SyncCapabilitiesFixtureCapabilities -RegistryDir $registryDir -CapabilityId $CapabilityId -HostId $HostId

    $skillRoot = Join-Path $root "packages\$CapabilityId\skills\$SkillName"
    New-Item -ItemType Directory -Path $skillRoot -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $skillRoot 'SKILL.md') -Value $SkillContent -Encoding UTF8 -NoNewline

    return [pscustomobject]@{
        Root         = $root
        SkillsDir    = Get-EffectiveDestination -Path $skillsDir -UserProfile $userProfile
        Destination  = Get-EffectiveDestination -Path (Join-Path $skillsDir $SkillName) -UserProfile $userProfile
        LocalAppData = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-synccaps-lad-" + [guid]::NewGuid())
        UserProfile  = $userProfile
        RegistryDir  = $registryDir
    }
}

function Set-SyncCapabilitiesFixtureCapabilities {
    param([string]$RegistryDir, [string]$CapabilityId, [string]$HostId, [switch]$DropHostMapping, [switch]$DeployCatalog)
    $hostMappings = if ($DropHostMapping) { @() } else { @(@{ hostId = $HostId; deploymentStatus = 'managed' }) }
    $capability = @{
        id = $CapabilityId
        owner = 'test'
        capabilityType = 'skill-pack'
        canonicalSource = "packages/$CapabilityId"
        hostMappings = $hostMappings
    }
    if ($DeployCatalog) {
        $capability.deployedCatalog = @{
            syncOwner = 'scripts/Sync-Capabilities.ps1'
            runtimeRelativeRoot = "capabilities/$CapabilityId"
            entrypoint = 'mobile.ps1'
            arguments = @('catalog')
            authoritySource = 'registry'
            authorityRuntimeRelativeRoot = 'registry'
        }
    }
    $capabilities = @{
        schemaVersion = 2
        capabilities = @($capability)
    }
    ($capabilities | ConvertTo-Json -Depth 10) | Set-Content -LiteralPath (Join-Path $RegistryDir 'capabilities.json') -Encoding UTF8 -NoNewline
}

function Remove-SyncCapabilitiesFixture {
    param($Fixture)
    Remove-Item -LiteralPath $Fixture.Root -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $Fixture.SkillsDir -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $Fixture.LocalAppData -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $Fixture.UserProfile -Recurse -Force -ErrorAction SilentlyContinue
}

# --- Behavior 1: a destination that already exists, and is NOT recorded as
# managed in the (fresh, empty) runtime state, is refused -- never
# overwritten -- and the run exits non-zero. ---
function Test-RefusesToReplaceUnownedSkill {
    $fixture = New-SyncCapabilitiesFixture -CapabilityId 'zz-unowned-cap' -HostId 'zz-unowned-host' -SkillName 'sample-skill' -SkillContent 'canonical content v1'
    try {
        New-Item -ItemType Directory -Path $fixture.Destination -Force | Out-Null
        $unrelatedFile = Join-Path $fixture.Destination 'unrelated.txt'
        Set-Content -LiteralPath $unrelatedFile -Value 'pre-existing content, not deployed by AgentHub' -Encoding UTF8 -NoNewline

        $result = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($result.ExitCode -eq 0) {
            return @{ Passed = $false; Detail = "exit code was 0 (reported success) with an unowned pre-existing destination present. Output: $($result.Output)" }
        }
        if ($result.Output -notmatch [regex]::Escape('refusing to replace unowned skill')) {
            return @{ Passed = $false; Detail = "expected 'refusing to replace unowned skill' in the output. Output: $($result.Output)" }
        }
        if (-not (Test-Path -LiteralPath $unrelatedFile)) {
            return @{ Passed = $false; Detail = "the unowned destination was replaced -- this is the exact defect the guard exists to prevent." }
        }
        $stillThere = [IO.File]::ReadAllText($unrelatedFile)
        if ($stillThere -ne 'pre-existing content, not deployed by AgentHub') {
            return @{ Passed = $false; Detail = "the unowned destination's content changed. Content: $stillThere" }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-SyncCapabilitiesFixture -Fixture $fixture
    }
}

# --- Behavior 2: a destination that WAS deployed by this script (recorded
# in managed-skills.json), then hand-modified afterward, is refused on the
# next -Apply -- never silently overwritten -- and the run exits non-zero. ---
function Test-RefusesToReplaceUserModifiedManagedSkill {
    $fixture = New-SyncCapabilitiesFixture -CapabilityId 'zz-usermod-cap' -HostId 'zz-usermod-host' -SkillName 'sample-skill' -SkillContent 'canonical content v1'
    try {
        $first = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($first.ExitCode -ne 0) {
            return @{ Passed = $false; Detail = "first -Apply exit code was $($first.ExitCode) -- test setup invalid. Output: $($first.Output)" }
        }
        $skillFile = Join-Path $fixture.Destination 'SKILL.md'
        if (-not (Test-Path -LiteralPath $skillFile)) {
            return @{ Passed = $false; Detail = "first -Apply did not deploy the fixture skill -- test setup invalid. Output: $($first.Output)" }
        }

        [IO.File]::WriteAllText($skillFile, 'hand-edited by the user after deployment', [Text.UTF8Encoding]::new($false))

        $second = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($second.ExitCode -eq 0) {
            return @{ Passed = $false; Detail = "second -Apply exit code was 0 (reported success) with a hand-modified managed skill present. Output: $($second.Output)" }
        }
        if ($second.Output -notmatch [regex]::Escape('refusing to replace user-modified managed skill')) {
            return @{ Passed = $false; Detail = "expected 'refusing to replace user-modified managed skill' in the output. Output: $($second.Output)" }
        }
        $stillThere = [IO.File]::ReadAllText($skillFile)
        if ($stillThere -ne 'hand-edited by the user after deployment') {
            return @{ Passed = $false; Detail = "the hand-edited managed destination was overwritten -- this is the exact defect the guard exists to prevent. Content: $stillThere" }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-SyncCapabilitiesFixture -Fixture $fixture
    }
}

# --- Behavior 3: -Prune refuses to remove a managed destination that was
# hand-modified after deployment, even though the capability/hostMapping
# that used to own it has since been withdrawn (making it a prune
# candidate). Never silently deletes user-modified content. ---
function Test-PruneRefusesModifiedManagedSkill {
    $fixture = New-SyncCapabilitiesFixture -CapabilityId 'zz-prunemod-cap' -HostId 'zz-prunemod-host' -SkillName 'sample-skill' -SkillContent 'canonical content v1'
    try {
        $first = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($first.ExitCode -ne 0) {
            return @{ Passed = $false; Detail = "first -Apply exit code was $($first.ExitCode) -- test setup invalid. Output: $($first.Output)" }
        }
        $skillFile = Join-Path $fixture.Destination 'SKILL.md'
        if (-not (Test-Path -LiteralPath $skillFile)) {
            return @{ Passed = $false; Detail = "first -Apply did not deploy the fixture skill -- test setup invalid. Output: $($first.Output)" }
        }

        [IO.File]::WriteAllText($skillFile, 'hand-edited before the mapping was withdrawn', [Text.UTF8Encoding]::new($false))
        Set-SyncCapabilitiesFixtureCapabilities -RegistryDir $fixture.RegistryDir -CapabilityId 'zz-prunemod-cap' -HostId 'zz-prunemod-host' -DropHostMapping

        $second = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-Prune', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($second.ExitCode -eq 0) {
            return @{ Passed = $false; Detail = "exit code was 0 (reported success) while pruning a hand-modified managed skill. Output: $($second.Output)" }
        }
        if ($second.Output -notmatch [regex]::Escape('refusing to prune modified managed skill')) {
            return @{ Passed = $false; Detail = "expected 'refusing to prune modified managed skill' in the output. Output: $($second.Output)" }
        }
        if (-not (Test-Path -LiteralPath $skillFile)) {
            return @{ Passed = $false; Detail = "the hand-modified managed destination was pruned anyway -- this is the exact defect the guard exists to prevent." }
        }
        $stillThere = [IO.File]::ReadAllText($skillFile)
        if ($stillThere -ne 'hand-edited before the mapping was withdrawn') {
            return @{ Passed = $false; Detail = "destination content changed unexpectedly. Content: $stillThere" }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-SyncCapabilitiesFixture -Fixture $fixture
    }
}

# --- Behavior 4 (regression guard companion to Behavior 3): -Prune DOES
# remove an UNMODIFIED stale managed skill once its owning capability/
# hostMapping is withdrawn -- proves the guard in Behavior 3 is a targeted
# hash check, not a blanket refusal to ever prune anything. ---
function Test-PruneRemovesUnmodifiedStaleManagedSkill {
    $fixture = New-SyncCapabilitiesFixture -CapabilityId 'zz-prunestale-cap' -HostId 'zz-prunestale-host' -SkillName 'sample-skill' -SkillContent 'canonical content v1'
    try {
        $first = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($first.ExitCode -ne 0) {
            return @{ Passed = $false; Detail = "first -Apply exit code was $($first.ExitCode) -- test setup invalid. Output: $($first.Output)" }
        }
        if (-not (Test-Path -LiteralPath $fixture.Destination)) {
            return @{ Passed = $false; Detail = "first -Apply did not deploy the fixture skill -- test setup invalid. Output: $($first.Output)" }
        }

        Set-SyncCapabilitiesFixtureCapabilities -RegistryDir $fixture.RegistryDir -CapabilityId 'zz-prunestale-cap' -HostId 'zz-prunestale-host' -DropHostMapping

        $second = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-Prune', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($second.ExitCode -ne 0) {
            return @{ Passed = $false; Detail = "-Apply -Prune exit code was $($second.ExitCode) pruning an unmodified stale managed skill. Output: $($second.Output)" }
        }
        if (Test-Path -LiteralPath $fixture.Destination) {
            return @{ Passed = $false; Detail = "the unmodified stale managed skill was NOT pruned. Output: $($second.Output)" }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-SyncCapabilitiesFixture -Fixture $fixture
    }
}

# --- Behavior 5: idempotency. Two consecutive -Apply runs against the same
# fresh fixture; the second makes no further changes to the deployed file
# (byte-identical) and the summary reports the skill as 'current', not
# 'missing' or 'drift'. ---
function Test-SecondApplyIsIdempotent {
    $fixture = New-SyncCapabilitiesFixture -CapabilityId 'zz-idempotent-cap' -HostId 'zz-idempotent-host' -SkillName 'sample-skill' -SkillContent 'canonical content v1'
    try {
        $first = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($first.ExitCode -ne 0) {
            return @{ Passed = $false; Detail = "first -Apply exit code was $($first.ExitCode) -- test setup invalid. Output: $($first.Output)" }
        }
        $skillFile = Join-Path $fixture.Destination 'SKILL.md'
        if (-not (Test-Path -LiteralPath $skillFile)) {
            return @{ Passed = $false; Detail = "first -Apply did not deploy the fixture skill -- test setup invalid. Output: $($first.Output)" }
        }
        $bytesAfterFirst = [IO.File]::ReadAllBytes($skillFile)

        $second = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($second.ExitCode -ne 0) {
            return @{ Passed = $false; Detail = "second -Apply exit code was $($second.ExitCode). Output: $($second.Output)" }
        }
        $bytesAfterSecond = [IO.File]::ReadAllBytes($skillFile)
        if (-not [Linq.Enumerable]::SequenceEqual([byte[]]$bytesAfterFirst, [byte[]]$bytesAfterSecond)) {
            return @{ Passed = $false; Detail = 'the deployed skill file changed bytes on a second, no-op -Apply run.' }
        }
        if ($second.Output -notmatch 'current=1') {
            return @{ Passed = $false; Detail = "expected the second -Apply's summary to report current=1. Output: $($second.Output)" }
        }
        if ($second.Output -match 'missing=|drift=') {
            return @{ Passed = $false; Detail = "second -Apply's summary unexpectedly reports missing/drift entries. Output: $($second.Output)" }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-SyncCapabilitiesFixture -Fixture $fixture
    }
}

# --- Behavior 5b: a capability may declare one checkout-independent runtime
# package. The same guarded managed-tree path that owns loose skills must copy
# the complete canonical package, update it when source changes, and converge
# to current without relying on a repository checkout at invocation time. ---
function Test-ManagedRuntimeCatalogPackageConverges {
    $fixture = New-SyncCapabilitiesFixture -CapabilityId 'zz-catalog-cap' -HostId 'zz-catalog-host' -SkillName 'sample-skill' -SkillContent 'canonical skill v1'
    try {
        Set-SyncCapabilitiesFixtureCapabilities -RegistryDir $fixture.RegistryDir -CapabilityId 'zz-catalog-cap' -HostId 'zz-catalog-host' -DeployCatalog
        $sourceEntrypoint = Join-Path $fixture.Root 'packages\zz-catalog-cap\mobile.ps1'
        [IO.File]::WriteAllText($sourceEntrypoint, 'catalog entrypoint v1', [Text.UTF8Encoding]::new($false))
        $destinationRoot = Join-Path (Get-TestProfileLocalData $fixture.UserProfile) 'AgentHub\capabilities\zz-catalog-cap'
        $destinationEntrypoint = Join-Path $destinationRoot 'mobile.ps1'

        $first = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($first.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $destinationEntrypoint)) {
            return @{ Passed = $false; Detail = "first runtime-package deploy failed. Output: $($first.Output)" }
        }
        [IO.File]::WriteAllText($sourceEntrypoint, 'catalog entrypoint v2', [Text.UTF8Encoding]::new($false))
        $second = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($second.ExitCode -ne 0 -or [IO.File]::ReadAllText($destinationEntrypoint) -ne 'catalog entrypoint v2') {
            return @{ Passed = $false; Detail = "managed runtime package did not update with canonical source. Output: $($second.Output)" }
        }
        $third = Invoke-SyncCapabilities -ExtraArgs @('-Audit', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($third.ExitCode -ne 0 -or $third.Output -notmatch 'current=3' -or $third.Output -match 'missing=|drift=') {
            return @{ Passed = $false; Detail = "runtime package, authority, and loose skill did not converge to three current managed trees. Output: $($third.Output)" }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-SyncCapabilitiesFixture -Fixture $fixture
    }
}

# --- Behavior 5a: a PARTIAL -Apply -- one skill deployed, one refused --
# must still record the deployed one in managed-skills.json.
#
# The script used to `exit 1` on any failure BEFORE writing the ledger, while
# the copies had already happened inside the loop. So a run that deployed 99
# skills and refused 4 recorded none of the 99, and every one of them became
# "unowned" on the next run -- which then refused to update it, permanently.
# Measured on the live fleet 2026-08-08: the ledger was last written
# 2026-08-05, stranding every skill deployed after the refusals appeared on
# 2026-08-06. Nothing failed loudly; the deployment state was just silently
# unrepairable.
#
# The companion assertion matters as much as the main one: the REFUSED
# destination must NOT be recorded. Writing the ledger unconditionally would
# have fixed the stranding by claiming ownership of a directory the run had
# just declined to touch, which hands the next run permission to overwrite it.
function Test-PartialApplyStillRecordsWhatItDeployed {
    $fixture = New-SyncCapabilitiesFixture -CapabilityId 'zz-partial-cap' -HostId 'zz-partial-host' -SkillName 'deployed-skill' -SkillContent 'canonical content v1'
    try {
        # A second skill in the same capability, with a pre-existing unowned
        # destination, so this one run both deploys and refuses.
        $blockedSource = Join-Path $fixture.Root 'packages\zz-partial-cap\skills\blocked-skill'
        New-Item -ItemType Directory -Path $blockedSource -Force | Out-Null
        Set-Content -LiteralPath (Join-Path $blockedSource 'SKILL.md') -Value 'canonical blocked v1' -Encoding UTF8 -NoNewline

        $blockedDestination = Join-Path $fixture.SkillsDir 'blocked-skill'
        New-Item -ItemType Directory -Path $blockedDestination -Force | Out-Null
        Set-Content -LiteralPath (Join-Path $blockedDestination 'unrelated.txt') -Value 'not deployed by AgentHub' -Encoding UTF8 -NoNewline

        $result = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($result.ExitCode -eq 0) {
            return @{ Passed = $false; Detail = "expected a non-zero exit from the refused skill -- test setup invalid. Output: $($result.Output)" }
        }
        if (-not (Test-Path -LiteralPath (Join-Path $fixture.Destination 'SKILL.md'))) {
            return @{ Passed = $false; Detail = "the deployable skill was not copied -- test setup invalid. Output: $($result.Output)" }
        }

        # -UserProfile rebases the runtime root too (Behavior 7), so the state
        # file lands under the synthetic profile, not the overridden LOCALAPPDATA.
        $statePath = Join-Path (Get-TestProfileLocalData $fixture.UserProfile) 'AgentHub\sync\managed-skills.json'
        if (-not (Test-Path -LiteralPath $statePath)) {
            return @{ Passed = $false; Detail = "managed-skills.json was never written. The run copied a skill to disk and recorded nothing, so the next -Apply will see that skill as unowned and refuse to update it forever. Expected at: $statePath" }
        }
        $state = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
        $recorded = @($state.managed.PSObject.Properties | ForEach-Object { $_.Name })
        if ($fixture.Destination -notin $recorded) {
            return @{ Passed = $false; Detail = "the deployed destination is absent from the ledger. Recorded: $($recorded -join '; ')" }
        }
        if ($blockedDestination -in $recorded) {
            return @{ Passed = $false; Detail = "the REFUSED destination was recorded as managed. That hands the next run permission to overwrite a directory this run deliberately declined to touch." }
        }

        # And the fix must actually restore updatability: change the source,
        # re-apply, and the previously deployed skill must now update rather
        # than be refused as unowned.
        Set-Content -LiteralPath (Join-Path $fixture.Root 'packages\zz-partial-cap\skills\deployed-skill\SKILL.md') -Value 'canonical content v2' -Encoding UTF8 -NoNewline
        $second = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($second.Output -match [regex]::Escape("refusing to replace unowned skill: $($fixture.Destination)")) {
            return @{ Passed = $false; Detail = "the skill this script itself deployed was refused as unowned on the next run. Output: $($second.Output)" }
        }
        $deployedText = [IO.File]::ReadAllText((Join-Path $fixture.Destination 'SKILL.md'))
        if ($deployedText -ne 'canonical content v2') {
            return @{ Passed = $false; Detail = "the deployed skill did not update after a partial first run; content is '$deployedText'. Output: $($second.Output)" }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-SyncCapabilitiesFixture -Fixture $fixture
    }
}

# --- Behavior 6: a registry with zero capabilities and zero agents ("empty
# work set") must fail loudly, per this project's defining constraint. This
# assertion was written RED -- the script printed
# "PASS: capability parity 0 host mappings checked..." and exited 0 -- and
# the guard was added afterwards to make it pass. ---
function Test-EmptyWorkSetFailsLoudly {
    $root = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-synccaps-empty-root-" + [guid]::NewGuid())
    $registryDir = Join-Path $root 'registry'
    New-Item -ItemType Directory -Path $registryDir -Force | Out-Null
    (@{ activeAgents = @(); inactiveAgents = @() } | ConvertTo-Json -Depth 5) |
        Set-Content -LiteralPath (Join-Path $registryDir 'agents.json') -Encoding UTF8 -NoNewline
    (@{ schemaVersion = 2; capabilities = @() } | ConvertTo-Json -Depth 5) |
        Set-Content -LiteralPath (Join-Path $registryDir 'capabilities.json') -Encoding UTF8 -NoNewline
    $localAppData = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-synccaps-empty-lad-" + [guid]::NewGuid())
    $userProfile = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-synccaps-empty-profile-" + [guid]::NewGuid())
    try {
        $result = Invoke-SyncCapabilities -ExtraArgs @('-Audit', '-RepositoryRoot', $root, '-UserProfile', $userProfile) -LocalAppData $localAppData
        if ($result.ExitCode -eq 0) {
            return @{ Passed = $false; Detail = "exit code was 0 (reported success) against a registry with zero capabilities and zero agents. Output: $($result.Output)" }
        }
        if ($result.Output -match 'PASS: capability parity') {
            return @{ Passed = $false; Detail = "script printed its PASS success line against an empty work set. Output: $($result.Output)" }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $localAppData -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $userProfile -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- Behavior 7: -UserProfile must actually move where the script writes.
# The parameter existed but was never referenced, so a caller passing a
# synthetic profile for isolation still wrote to the real registry-declared
# skillsDir and the real %LOCALAPPDATA% state. That is the exact shape of
# the live-fleet write incident recorded earlier in this effort. ---
function Test-UserProfileRebasesDestinations {
    $fixture = New-SyncCapabilitiesFixture -CapabilityId 'zz-rebase-cap' -HostId 'zz-rebase-host' -SkillName 'sample-skill' -SkillContent 'canonical content v1'
    # The path the registry literally declares, before any rebasing.
    $declared = ([string]((Get-Content -LiteralPath (Join-Path $fixture.RegistryDir 'agents.json') -Raw -Encoding UTF8 | ConvertFrom-Json).activeAgents[0].nativePaths.skillsDir))
    try {
        $result = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($result.ExitCode -ne 0) {
            return @{ Passed = $false; Detail = "-Apply exit code was $($result.ExitCode). Output: $($result.Output)" }
        }
        if (-not (Test-Path -LiteralPath $fixture.Destination)) {
            return @{ Passed = $false; Detail = "skill was not deployed to the rebased destination $($fixture.Destination). Output: $($result.Output)" }
        }
        if ($declared -ne $fixture.SkillsDir -and (Test-Path -LiteralPath $declared)) {
            return @{ Passed = $false; Detail = "-UserProfile did not rebase: the script wrote to the registry-declared path $declared instead of under the supplied profile." }
        }
        $rebasedState = Join-Path (Get-TestProfileLocalData $fixture.UserProfile) 'AgentHub\sync\managed-skills.json'
        if (-not (Test-Path -LiteralPath $rebasedState)) {
            return @{ Passed = $false; Detail = "runtime state was not written under the supplied -UserProfile (expected $rebasedState)." }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-SyncCapabilitiesFixture -Fixture $fixture
        Remove-Item -LiteralPath $declared -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# ---------------------------------------------------------------------------
# Behaviors 8 and 9 cover the managed-skills.json schemaVersion 1 -> 2
# migration. Get-TreeHash used to hash raw file bytes; it now normalizes text
# files to LF first (see tests/Test-RenderLineEndingIndependence.ps1 for why).
# Every managed-skills.json already on disk holds hashes in the OLD format.
# Those stored hashes are read by exactly two guards -- the user-modified guard
# and the prune guard -- and comparing an old-format stored hash against a
# new-format live hash makes both fire on destinations nobody touched.
# ---------------------------------------------------------------------------

# The schemaVersion 1 tree-hash format, frozen here deliberately. This is not a
# stand-in that could drift from the implementation: it is the format already
# written into every managed-skills.json in existence, so it cannot change.
# scripts/Sync-Capabilities.ps1 keeps its own copy in order to READ those
# files; this one exists so a fixture can WRITE one.
function Get-LegacyTreeHash([string]$Path) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $lines = Get-ChildItem -LiteralPath $Path -Recurse -File -Force |
            Where-Object { $_.FullName -notmatch '[\\/](node_modules|\.git|dist|coverage)[\\/]' } |
            Sort-Object FullName |
            ForEach-Object {
                $relative = $_.FullName.Substring($Path.TrimEnd('\', '/').Length + 1).Replace('\','/')
                "${relative}:$((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash)"
            }
        $bytes = [Text.Encoding]::UTF8.GetBytes(($lines -join "`n"))
        ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-','')
    } finally { $sha.Dispose() }
}

$legacyStateSkillV1 = "---`r`nname: sample-skill`r`n---`r`n`r`nFirst line.`r`nSecond line.`r`n"
$legacyStateSkillV2 = "---`r`nname: sample-skill`r`n---`r`n`r`nFirst line.`r`nSecond line, revised in the repository.`r`n"

# Deploys $legacyStateSkillV1, then rewrites the runtime state into the
# schemaVersion 1 shape a real machine already carries: same destination, same
# capability/skill, but the hash recorded in the OLD raw format. Returns the
# fixture plus the deployed skill file path.
function Initialize-LegacyStateFixture {
    param([Parameter(Mandatory)][string]$CapabilityId, [Parameter(Mandatory)][string]$HostId)
    $fixture = New-SyncCapabilitiesFixture -CapabilityId $CapabilityId -HostId $HostId -SkillName 'sample-skill' -SkillContent 'placeholder'
    $sourceFile = Join-Path $fixture.Root "packages\$CapabilityId\skills\sample-skill\SKILL.md"
    [IO.File]::WriteAllText($sourceFile, $legacyStateSkillV1, [Text.UTF8Encoding]::new($false))

    $apply = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
    $skillFile = Join-Path $fixture.Destination 'SKILL.md'
    $statePath = Join-Path (Get-TestProfileLocalData $fixture.UserProfile) 'AgentHub\sync\managed-skills.json'
    $setupError = if ($apply.ExitCode -ne 0) {
        "seed -Apply exit code was $($apply.ExitCode). Output: $($apply.Output)"
    } elseif (-not (Test-Path -LiteralPath $skillFile)) {
        "seed -Apply did not deploy the fixture skill. Output: $($apply.Output)"
    } elseif ([IO.File]::ReadAllText($skillFile) -notmatch "`r`n") {
        # Anti-vacuous guard: the legacy raw hash and the normalized hash only
        # differ when the deployed bytes actually contain CRLF. Without that,
        # both behaviors below would hold no matter what the script does.
        'the deployed fixture does not contain CRLF, so the legacy and normalized hashes would coincide and these assertions would prove nothing.'
    } elseif (-not (Test-Path -LiteralPath $statePath)) {
        "seed -Apply did not write runtime state to $statePath."
    } else { $null }

    if (-not $setupError) {
        $legacyState = @{
            schemaVersion = 1
            updatedAt     = '2026-01-01T00:00:00.0000000Z'
            managed       = @{
                $fixture.Destination = @{
                    capability = $CapabilityId
                    skill      = 'sample-skill'
                    hash       = Get-LegacyTreeHash $fixture.Destination
                }
            }
        }
        ($legacyState | ConvertTo-Json -Depth 6) | Set-Content -LiteralPath $statePath -Encoding UTF8
    }
    return [pscustomobject]@{ Fixture = $fixture; SourceFile = $sourceFile; SkillFile = $skillFile; SetupError = $setupError }
}

# --- Behavior 8: a destination recorded in a schemaVersion 1 state, never
# touched by anyone, whose SOURCE has since changed in the repository, must be
# updated normally. It must NOT be mistaken for a user modification just
# because its stored hash predates the hash-format change. Roughly half the
# files in a real deployment contain CRLF, so without this the first -Apply
# after the change refuses on about half the fleet. ---
function Test-LegacyStateDoesNotFalselyRefuseUntouchedDestination {
    $seed = Initialize-LegacyStateFixture -CapabilityId 'zz-legacyok-cap' -HostId 'zz-legacyok-host'
    try {
        if ($seed.SetupError) { return @{ Passed = $false; Detail = $seed.SetupError } }
        [IO.File]::WriteAllText($seed.SourceFile, $legacyStateSkillV2, [Text.UTF8Encoding]::new($false))

        $result = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-RepositoryRoot', $seed.Fixture.Root, '-UserProfile', $seed.Fixture.UserProfile) -LocalAppData $seed.Fixture.LocalAppData
        if ($result.Output -match [regex]::Escape('refusing to replace user-modified managed skill')) {
            return @{ Passed = $false; Detail = "refused an untouched destination as user-modified because its stored hash was in the schemaVersion 1 format. Output: $($result.Output)" }
        }
        if ($result.ExitCode -ne 0) {
            return @{ Passed = $false; Detail = "-Apply exit code was $($result.ExitCode). Output: $($result.Output)" }
        }
        $deployed = [IO.File]::ReadAllText($seed.SkillFile)
        if ($deployed -ne $legacyStateSkillV2) {
            return @{ Passed = $false; Detail = "the updated source was not deployed. Deployed content: [$deployed]" }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-SyncCapabilitiesFixture -Fixture $seed.Fixture
    }
}

# --- Behavior 9 (regression guard companion to Behavior 8): a destination
# recorded in a schemaVersion 1 state that WAS hand-modified after deployment
# must still be refused. This proves Behavior 8 was satisfied by comparing the
# stored hash in its own format -- not by the cheaper fix of skipping the guard
# whenever the state is old, which would silently disarm the one check standing
# between a user's edits and Remove-Item -Recurse -Force. ---
function Test-LegacyStateStillRefusesModifiedDestination {
    $seed = Initialize-LegacyStateFixture -CapabilityId 'zz-legacymod-cap' -HostId 'zz-legacymod-host'
    try {
        if ($seed.SetupError) { return @{ Passed = $false; Detail = $seed.SetupError } }
        $handEdited = "hand-edited by the user after deployment`r`n"
        [IO.File]::WriteAllText($seed.SkillFile, $handEdited, [Text.UTF8Encoding]::new($false))
        [IO.File]::WriteAllText($seed.SourceFile, $legacyStateSkillV2, [Text.UTF8Encoding]::new($false))

        $result = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-RepositoryRoot', $seed.Fixture.Root, '-UserProfile', $seed.Fixture.UserProfile) -LocalAppData $seed.Fixture.LocalAppData
        if ($result.ExitCode -eq 0) {
            return @{ Passed = $false; Detail = "exit code was 0 (reported success) with a hand-modified destination recorded in a schemaVersion 1 state. Output: $($result.Output)" }
        }
        if ($result.Output -notmatch [regex]::Escape('refusing to replace user-modified managed skill')) {
            return @{ Passed = $false; Detail = "expected 'refusing to replace user-modified managed skill' in the output. Output: $($result.Output)" }
        }
        $stillThere = [IO.File]::ReadAllText($seed.SkillFile)
        if ($stillThere -ne $handEdited) {
            return @{ Passed = $false; Detail = "the hand-edited destination was overwritten. Content: [$stillThere]" }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-SyncCapabilitiesFixture -Fixture $seed.Fixture
    }
}

# --- Behavior 10: the prune guard reads the same stored hashes and so needs
# the same format rule. An unmodified stale destination recorded in a
# schemaVersion 1 state must still be pruned; comparing its raw stored digest
# against a normalized live one would refuse instead, leaving stale skills on
# the host forever. Companion to Behavior 4, which proves the same thing for a
# current-format state. ---
function Test-LegacyStatePrunesUnmodifiedStaleDestination {
    $seed = Initialize-LegacyStateFixture -CapabilityId 'zz-legacyprune-cap' -HostId 'zz-legacyprune-host'
    try {
        if ($seed.SetupError) { return @{ Passed = $false; Detail = $seed.SetupError } }
        Set-SyncCapabilitiesFixtureCapabilities -RegistryDir $seed.Fixture.RegistryDir -CapabilityId 'zz-legacyprune-cap' -HostId 'zz-legacyprune-host' -DropHostMapping

        $result = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-Prune', '-RepositoryRoot', $seed.Fixture.Root, '-UserProfile', $seed.Fixture.UserProfile) -LocalAppData $seed.Fixture.LocalAppData
        if ($result.Output -match [regex]::Escape('refusing to prune modified managed skill')) {
            return @{ Passed = $false; Detail = "refused to prune an untouched destination because its stored hash was in the schemaVersion 1 format. Output: $($result.Output)" }
        }
        if ($result.ExitCode -ne 0) {
            return @{ Passed = $false; Detail = "-Apply -Prune exit code was $($result.ExitCode). Output: $($result.Output)" }
        }
        if (Test-Path -LiteralPath $seed.Fixture.Destination) {
            return @{ Passed = $false; Detail = "the unmodified stale managed skill was NOT pruned. Output: $($result.Output)" }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-SyncCapabilitiesFixture -Fixture $seed.Fixture
    }
}

function Test-ScopedSyncPreservesUnselectedCapability {
    $fixture = New-SyncCapabilitiesFixture -CapabilityId 'zz-selected' -HostId 'zz-host' -SkillName 'zz-selected-skill' -SkillContent "---`nname: zz-selected-skill`ndescription: fixture`n---`nVersion one"
    try {
        $registryPath = Join-Path $fixture.RegistryDir 'capabilities.json'
        $document = Get-Content -LiteralPath $registryPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $other = @{ id='zz-other'; owner='test'; capabilityType='skill-pack'; canonicalSource='packages/zz-other'; hostMappings=@(@{hostId='zz-host'; deploymentStatus='managed'}) }
        $document.capabilities = @($document.capabilities) + @($other)
        $document | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $registryPath -Encoding UTF8
        $otherRoot = Join-Path $fixture.Root 'packages\zz-other\skills\zz-other-skill'
        New-Item -ItemType Directory -Path $otherRoot -Force | Out-Null
        $otherSource = Join-Path $otherRoot 'SKILL.md'
        Set-Content -LiteralPath $otherSource -Value "---`nname: zz-other-skill`ndescription: fixture`n---`nOriginal" -Encoding UTF8
        $args = @('-Apply','-RepositoryRoot',$fixture.Root,'-UserProfile',$fixture.UserProfile)
        $first = Invoke-SyncCapabilities -ExtraArgs $args -LocalAppData $fixture.LocalAppData
        if ($first.ExitCode -ne 0) { return @{Passed=$false; Detail=$first.Output} }
        $otherDestination = Join-Path $fixture.SkillsDir 'zz-other-skill'
        $otherFile = Join-Path $otherDestination 'SKILL.md'
        $original = [IO.File]::ReadAllText($otherFile)
        $statePath = Join-Path (Get-TestProfileLocalData $fixture.UserProfile) 'AgentHub\sync\managed-skills.json'
        $before = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
        $priorOther = $before.managed.PSObject.Properties[$otherDestination].Value | ConvertTo-Json -Compress
        Set-Content -LiteralPath $otherSource -Value 'Unselected source changed' -Encoding UTF8
        Set-Content -LiteralPath (Join-Path $fixture.Root 'packages\zz-selected\skills\zz-selected-skill\SKILL.md') -Value "---`nname: zz-selected-skill`ndescription: fixture`n---`nVersion two" -Encoding UTF8
        $result = Invoke-SyncCapabilities -ExtraArgs ($args + @('-CapabilityId','zz-selected')) -LocalAppData $fixture.LocalAppData
        $after = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
        $afterOther = $after.managed.PSObject.Properties[$otherDestination].Value | ConvertTo-Json -Compress
        $passed = $result.ExitCode -eq 0 -and [IO.File]::ReadAllText($otherFile) -eq $original -and $priorOther -eq $afterOther -and [IO.File]::ReadAllText((Join-Path $fixture.Destination 'SKILL.md')) -match 'Version two'
        return @{Passed=$passed; Detail="exit=$($result.ExitCode); unselected ledger retained=$($priorOther -eq $afterOther); $($result.Output)"}
    } finally { Remove-SyncCapabilitiesFixture -Fixture $fixture }
}

function Test-ScopedSyncRejectsUnsafeRequests {
    $fixture = New-SyncCapabilitiesFixture -CapabilityId 'zz-scope' -HostId 'zz-host' -SkillName 'zz-scope-skill' -SkillContent "---`nname: zz-scope-skill`ndescription: fixture`n---`nOriginal"
    try {
        $args = @('-Apply','-RepositoryRoot',$fixture.Root,'-UserProfile',$fixture.UserProfile)
        $first = Invoke-SyncCapabilities -ExtraArgs $args -LocalAppData $fixture.LocalAppData
        if ($first.ExitCode -ne 0) { return @{Passed=$false; Detail=$first.Output} }
        $statePath = Join-Path (Get-TestProfileLocalData $fixture.UserProfile) 'AgentHub\sync\managed-skills.json'
        $before = [IO.File]::ReadAllText($statePath)
        foreach ($request in @(@('-CapabilityId','zz-unknown'), @('-CapabilityId','zz-scope','-Prune'))) {
            $result = Invoke-SyncCapabilities -ExtraArgs ($args + $request) -LocalAppData $fixture.LocalAppData
            if ($result.ExitCode -eq 0 -or [IO.File]::ReadAllText($statePath) -ne $before) { return @{Passed=$false; Detail="unsafe scoped request mutated state: $($request -join ' ')"} }
        }
        $legacy = Get-Content -LiteralPath $statePath -Raw -Encoding UTF8 | ConvertFrom-Json
        $legacy.schemaVersion = 1
        $legacy | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $statePath -Encoding UTF8
        $before = [IO.File]::ReadAllText($statePath)
        $result = Invoke-SyncCapabilities -ExtraArgs ($args + @('-CapabilityId','zz-scope')) -LocalAppData $fixture.LocalAppData
        return @{Passed=($result.ExitCode -ne 0 -and [IO.File]::ReadAllText($statePath) -eq $before); Detail=$result.Output}
    } finally { Remove-SyncCapabilitiesFixture -Fixture $fixture }
}

# --- cliSkillsDir ownership. A host's cliSkillsDir is loaded by its CLI on top
# of the shared library, so Sync deploys nothing there; it prunes retired names
# and shadow copies of shipped skills (with -Apply -Prune), reports them as drift
# otherwise, reports third-party entries as unmanaged, and never removes a
# reparse point. Everything lives under a synthetic -UserProfile. ---
function New-CliSkillsDirFixture {
    $fixture = New-SyncCapabilitiesFixture -CapabilityId 'zz-cli-cap' -HostId 'zz-cli-host' -SkillName 'zz-shipped-skill' -SkillContent "---`nname: zz-shipped-skill`ndescription: fixture`n---`nbody"
    $agents = @{
        activeAgents = @(@{
            id = 'zz-cli-host'; name = 'Fixture CLI Host'; status = 'active'
            nativePaths = @{
                sharedSkillsDir = '{userHome}/.agents/skills'
                skillsDir       = '{userHome}/.zz-host/skills'
                cliSkillsDir    = '{userHome}/.zz-host/cli-skills'
            }
        })
        inactiveAgents = @()
    }
    ($agents | ConvertTo-Json -Depth 10) | Set-Content -LiteralPath (Join-Path $fixture.RegistryDir 'agents.json') -Encoding UTF8 -NoNewline
    $capsPath = Join-Path $fixture.RegistryDir 'capabilities.json'
    $caps = Get-Content -LiteralPath $capsPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $caps | Add-Member -NotePropertyName retiredFleetSkills -NotePropertyValue @(@{ name = 'zz-retired-skill'; reason = 'fixture' })
    ($caps | ConvertTo-Json -Depth 10) | Set-Content -LiteralPath $capsPath -Encoding UTF8 -NoNewline

    $cliDir = Join-Path $fixture.UserProfile '.zz-host\cli-skills'
    $seed = @{
        'zz-retired-skill' = 'retired fleet skill'
        'zz-shipped-skill' = 'stale shadow copy of a shipped skill'
        'zz-third-party'   = 'owner-installed third-party skill'
    }
    foreach ($name in $seed.Keys) {
        New-Item -ItemType Directory -Path (Join-Path $cliDir $name) -Force | Out-Null
        Set-Content -LiteralPath (Join-Path $cliDir "$name\SKILL.md") -Value $seed[$name] -Encoding UTF8 -NoNewline
    }
    # A reparse point under a non-retired, non-shipped name, and its target.
    $linkTarget = Join-Path $fixture.UserProfile 'zz-link-target'
    New-Item -ItemType Directory -Path $linkTarget -Force | Out-Null
    Set-Content -LiteralPath (Join-Path $linkTarget 'keep.txt') -Value 'link target content' -Encoding UTF8 -NoNewline
    $linkPath = Join-Path $cliDir 'zz-linked-skill'
    $linkType = if ($env:OS -eq 'Windows_NT') { 'Junction' } else { 'SymbolicLink' }
    New-Item -ItemType $linkType -Path $linkPath -Target $linkTarget | Out-Null
    $fixture | Add-Member -NotePropertyName CliDir -NotePropertyValue $cliDir
    $fixture | Add-Member -NotePropertyName LinkPath -NotePropertyValue $linkPath
    $fixture | Add-Member -NotePropertyName LinkTarget -NotePropertyValue $linkTarget
    $fixture | Add-Member -NotePropertyName SharedDir -NotePropertyValue (Join-Path $fixture.UserProfile '.agents\skills')
    return $fixture
}

function Test-CliSkillsDirAuditReportsAndKeeps {
    $fixture = New-CliSkillsDirFixture
    try {
        $result = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($result.ExitCode -ne 0) { return @{ Passed = $false; Detail = "-Apply (no -Prune) exit code was $($result.ExitCode). Output: $($result.Output)" } }
        foreach ($name in @('zz-retired-skill', 'zz-shipped-skill', 'zz-third-party', 'zz-linked-skill')) {
            if (-not (Test-Path -LiteralPath (Join-Path $fixture.CliDir $name))) {
                return @{ Passed = $false; Detail = "'$name' was removed without -Prune. Output: $($result.Output)" }
            }
        }
        foreach ($needle in @('retired skill still present', 'shadow copy of a shipped skill', 'unmanaged entry not shipped by AgentHub', 'reparse point left in place')) {
            if ($result.Output -notmatch [regex]::Escape($needle)) { return @{ Passed = $false; Detail = "missing report line '$needle'. Output: $($result.Output)" } }
        }
        foreach ($status in @('shadow-copy=1', 'unmanaged=1', 'retired-present=1', 'reparse-skipped=1', 'cli-shadow-pruned=0')) {
            if ($result.Output -notmatch [regex]::Escape($status)) { return @{ Passed = $false; Detail = "summary is missing '$status'. Output: $($result.Output)" } }
        }
        # Nothing is deployed into the CLI directory: the managed copy lands in the shared library.
        if (-not (Test-Path -LiteralPath (Join-Path $fixture.SharedDir 'zz-shipped-skill\SKILL.md'))) {
            return @{ Passed = $false; Detail = "the shipped skill was not deployed to the shared library. Output: $($result.Output)" }
        }
        if (([IO.File]::ReadAllText((Join-Path $fixture.CliDir 'zz-shipped-skill\SKILL.md'))) -ne 'stale shadow copy of a shipped skill') {
            return @{ Passed = $false; Detail = 'the shadow copy was overwritten with a deployed copy; Sync must not deploy into cliSkillsDir.' }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-SyncCapabilitiesFixture -Fixture $fixture
    }
}

function Test-CliSkillsDirPrunesRetiredAndShadowOnly {
    $fixture = New-CliSkillsDirFixture
    try {
        $result = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-Prune', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($result.ExitCode -ne 0) { return @{ Passed = $false; Detail = "-Apply -Prune exit code was $($result.ExitCode). Output: $($result.Output)" } }
        foreach ($name in @('zz-retired-skill', 'zz-shipped-skill')) {
            if (Test-Path -LiteralPath (Join-Path $fixture.CliDir $name)) { return @{ Passed = $false; Detail = "'$name' survived -Apply -Prune. Output: $($result.Output)" } }
        }
        if (-not (Test-Path -LiteralPath (Join-Path $fixture.CliDir 'zz-third-party\SKILL.md'))) {
            return @{ Passed = $false; Detail = "the unmanaged third-party skill was deleted. Output: $($result.Output)" }
        }
        if (-not (Test-Path -LiteralPath $fixture.LinkPath)) { return @{ Passed = $false; Detail = 'the reparse point entry was removed.' } }
        if (-not (Test-Path -LiteralPath (Join-Path $fixture.LinkTarget 'keep.txt'))) { return @{ Passed = $false; Detail = "the reparse point's target content was destroyed." } }
        if ($result.Output -notmatch 'cli-shadow-pruned=1') { return @{ Passed = $false; Detail = "expected cli-shadow-pruned=1. Output: $($result.Output)" } }
        if ($result.Output -notmatch 'retired-pruned=1;') { return @{ Passed = $false; Detail = "expected retired-pruned=1. Output: $($result.Output)" } }
        if (-not (Test-Path -LiteralPath (Join-Path $fixture.SharedDir 'zz-shipped-skill\SKILL.md'))) {
            return @{ Passed = $false; Detail = "pruning the shadow copy removed or skipped the managed shared-library copy. Output: $($result.Output)" }
        }
        $again = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-Prune', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($again.ExitCode -ne 0 -or $again.Output -notmatch 'cli-shadow-pruned=0') {
            return @{ Passed = $false; Detail = "second -Apply -Prune was not clean. Output: $($again.Output)" }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-SyncCapabilitiesFixture -Fixture $fixture
    }
}

function Test-CliSkillsDirReparsePointWithRetiredNameSurvives {
    $fixture = New-CliSkillsDirFixture
    try {
        # Replace the retired directory with a reparse point carrying the retired name.
        Remove-Item -LiteralPath (Join-Path $fixture.CliDir 'zz-retired-skill') -Recurse -Force
        $linkType = if ($env:OS -eq 'Windows_NT') { 'Junction' } else { 'SymbolicLink' }
        $retiredLink = Join-Path $fixture.CliDir 'zz-retired-skill'
        New-Item -ItemType $linkType -Path $retiredLink -Target $fixture.LinkTarget | Out-Null
        $result = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-Prune', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($result.ExitCode -ne 0) { return @{ Passed = $false; Detail = "exit code was $($result.ExitCode). Output: $($result.Output)" } }
        if (-not (Test-Path -LiteralPath $retiredLink)) { return @{ Passed = $false; Detail = "a reparse point carrying a retired name was removed. Output: $($result.Output)" } }
        if (-not (Test-Path -LiteralPath (Join-Path $fixture.LinkTarget 'keep.txt'))) { return @{ Passed = $false; Detail = "the reparse point's target content was destroyed." } }
        if ($result.Output -notmatch [regex]::Escape('reparse point left in place')) { return @{ Passed = $false; Detail = "reparse point was not reported. Output: $($result.Output)" } }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-SyncCapabilitiesFixture -Fixture $fixture
    }
}

function Test-JunctionRuntimeWritesKeepLogicalLedger {
    $fixture = New-SyncCapabilitiesFixture -CapabilityId 'zz-junction-cap' -HostId 'zz-junction-host' -SkillName 'sample-skill' -SkillContent 'v1'
    $physical = Join-Path $fixture.Root 'physical-runtime'
    $link = Join-Path (Get-TestProfileLocalData $fixture.UserProfile) 'AgentHub'
    try {
        New-Item -ItemType Directory -Path $physical -Force | Out-Null
        New-Item -ItemType Directory -Path (Split-Path -Parent $link) -Force | Out-Null
        $linkType = if ($env:OS -eq 'Windows_NT') { 'Junction' } else { 'SymbolicLink' }
        New-Item -ItemType $linkType -Path $link -Target $physical | Out-Null
        Set-SyncCapabilitiesFixtureCapabilities -RegistryDir $fixture.RegistryDir -CapabilityId 'zz-junction-cap' -HostId 'zz-junction-host' -DeployCatalog
        $arguments = @('-Apply', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile)
        $first = Invoke-SyncCapabilities -ExtraArgs $arguments -LocalAppData $fixture.LocalAppData
        if ($first.ExitCode -ne 0) { return @{ Passed=$false; Detail=$first.Output } }
        $logicalDestination = Join-Path $link 'capabilities\zz-junction-cap'
        $physicalDestination = Join-Path $physical 'capabilities\zz-junction-cap'
        if (-not (Test-Path -LiteralPath $physicalDestination -PathType Container)) { return @{Passed=$false;Detail='Runtime package is not a directory'} }
        $stateFile = Join-Path $physical 'sync\managed-skills.json'
        $state = Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json
        $keys = @($state.managed.PSObject.Properties.Name)
        if ($logicalDestination -notin $keys -or $physicalDestination -in $keys) { return @{Passed=$false;Detail='Ledger lost canonical logical ownership key'} }
        $sourceSkill = Join-Path $fixture.Root 'packages\zz-junction-cap\skills\sample-skill\SKILL.md'
        Set-Content -LiteralPath $sourceSkill -Value 'v2' -NoNewline
        $second = Invoke-SyncCapabilities -ExtraArgs $arguments -LocalAppData $fixture.LocalAppData
        if ($second.ExitCode -ne 0) { return @{ Passed=$false; Detail=$second.Output } }
        if ((Get-Content -LiteralPath (Join-Path $physicalDestination 'skills\sample-skill\SKILL.md') -Raw -Encoding UTF8) -ne 'v2') { return @{Passed=$false;Detail='Owned update through junction failed'} }
        $third = Invoke-SyncCapabilities -ExtraArgs $arguments -LocalAppData $fixture.LocalAppData
        return @{Passed=($third.ExitCode -eq 0 -and $third.Output -match 'current=3');Detail=$third.Output}
    } finally {
        # Remove the fixture link itself before normal recursive fixture cleanup.
        if (Test-Path -LiteralPath $link) { (Get-Item -LiteralPath $link -Force).Delete() }
        Remove-SyncCapabilitiesFixture $fixture
    }
}

function Test-OperationalCopyFailurePreservesPartialLedger {
    $fixture = New-SyncCapabilitiesFixture -CapabilityId 'zz-blocked-cap' -HostId 'zz-blocked-host' -SkillName 'sample-skill' -SkillContent 'v1'
    try {
        Set-SyncCapabilitiesFixtureCapabilities -RegistryDir $fixture.RegistryDir -CapabilityId 'zz-blocked-cap' -HostId 'zz-blocked-host' -DeployCatalog
        $runtime = Join-Path (Get-TestProfileLocalData $fixture.UserProfile) 'AgentHub'
        New-Item -ItemType Directory -Path $runtime -Force | Out-Null
        [IO.File]::WriteAllText((Join-Path $runtime 'capabilities'), 'blocked parent must survive')
        $result = Invoke-SyncCapabilities -ExtraArgs @('-Apply','-RepositoryRoot',$fixture.Root,'-UserProfile',$fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($result.ExitCode -eq 0 -or $result.Output -notmatch 'failed to deploy runtime package') { return @{Passed=$false;Detail=$result.Output} }
        $state = Get-Content -LiteralPath (Join-Path $runtime 'sync\managed-skills.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        $keys = @($state.managed.PSObject.Properties.Name)
        $blocked = Join-Path $runtime 'capabilities\zz-blocked-cap'
        if ($blocked -in $keys -or $fixture.Destination -notin $keys -or (Join-Path $runtime 'registry') -notin $keys) {
            return @{Passed=$false;Detail='Failed copy acquired ownership or successful siblings lost ownership'}
        }
        if ([IO.File]::ReadAllText((Join-Path $runtime 'capabilities')) -ne 'blocked parent must survive') { return @{Passed=$false;Detail='Blocked parent changed'} }
        return @{Passed=$true;Detail=$null}
    } finally { Remove-SyncCapabilitiesFixture $fixture }
}

function Test-CopyVerificationRejectsBadCopies {
    # Extract only functions; no sync top-level code or real deployment runs.
    $ast = [Management.Automation.Language.Parser]::ParseFile($syncScript, [ref]$null, [ref]$null)
    & {
        foreach ($name in @('Get-TreeHash','Get-TreeHashLegacy','Test-LegacyManagedHash','Resolve-PhysicalWritePath','Register-ManagedTree')) {
            $definition = $ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name}, $true)
            . ([scriptblock]::Create($definition.Extent.Text))
        }
        . (Join-Path $repoRoot 'scripts\RegistryContentHash.ps1')
        $fixture = New-SyncCapabilitiesFixture -CapabilityId 'zz-copy-cap' -HostId 'zz-copy-host' -SkillName 'sample-skill' -SkillContent 'v1'
        try {
            $Source = Join-Path $fixture.Root 'packages\zz-copy-cap\skills\sample-skill'
            $Destination = $fixture.Destination
            New-Item -ItemType Directory -Path $Destination -Force | Out-Null
            [IO.File]::WriteAllText((Join-Path $Destination 'keep.txt'), 'old managed bytes')
            $originalHash = Get-TreeHash $Destination
            $Apply=$true; $AdoptExisting=$false; $priorHashesAreLegacy=$false
            $prior=@{managed=@{$Destination=@{hash=$originalHash}}}
            foreach ($badType in @('file','hash')) {
                $desired=@{}; $refused=@{}; $failures=[Collections.Generic.List[string]]::new(); $rows=[Collections.Generic.List[object]]::new()
                function Copy-Item {
                    param($LiteralPath,$Destination,[switch]$Recurse)
                    if ($badType -eq 'file') { [IO.File]::WriteAllText($Destination, 'bad file') }
                    else { New-Item -ItemType Directory -Path $Destination | Out-Null; [IO.File]::WriteAllText((Join-Path $Destination 'wrong.txt'), 'wrong content') }
                }
                Register-ManagedTree -Source $Source -Destination $Destination -CapabilityId 'zz-copy-cap' -ItemName 'sample-skill' -Mode 'managed' -Kind 'skill'
                if ($failures.Count -ne 1 -or -not $refused.ContainsKey($Destination) -or (Get-TreeHash $Destination) -ne $originalHash) {
                    return @{Passed=$false;Detail="Bad $badType copy was accepted or destroyed prior deployment"}
                }
            }
            return @{Passed=$true;Detail=$null}
        } finally { Remove-SyncCapabilitiesFixture $fixture }
    }
}

function Test-PluginsOnlyPrunesUnregisteredLooseSkills {
    $fixture = New-SyncCapabilitiesFixture -CapabilityId 'zz-plugins-only-cap' -HostId 'zz-plugins-only-host' -SkillName 'sample-skill' -SkillContent 'canonical content v1'
    $pluginFile = $null
    try {
        $first = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($first.ExitCode -ne 0) {
            return @{ Passed = $false; Detail = "first -Apply exit code was $($first.ExitCode). Output: $($first.Output)" }
        }
        $unmanaged = Join-Path $fixture.SkillsDir 'unmanaged-skill'
        New-Item -ItemType Directory -Path $unmanaged -Force | Out-Null
        [IO.File]::WriteAllText((Join-Path $unmanaged 'SKILL.md'), 'third-party skill', [Text.UTF8Encoding]::new($false))
        $agentDirectory = Join-Path $fixture.UserProfile '.agents'
        $sharedSkills = Join-Path $agentDirectory 'skills'
        $agentsPath = Join-Path $fixture.RegistryDir 'agents.json'
        $agents = Get-Content -LiteralPath $agentsPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $agents.activeAgents[0].nativePaths | Add-Member -NotePropertyName sharedSkillsDir -NotePropertyValue '{userHome}/.agents/skills'
        $agents | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $agentsPath -Encoding UTF8

        $registered = 'parallel-web-search'
        $unverified = 'parallel-web-fetch'
        foreach ($skill in @($registered, $unverified)) {
            $skillDir = Join-Path $sharedSkills $skill
            New-Item -ItemType Directory -Path $skillDir -Force | Out-Null
            Set-Content -LiteralPath (Join-Path $skillDir 'SKILL.md') -Value "Fixture for $skill" -Encoding UTF8
        }
        @{ thirdPartyExtensions = @{ extensions = @(@{
            upstream = 'https://github.com/parallel-web/parallel-agent-skills'
            sharedSkillNames = @($registered, $unverified)
        }) } } | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath (Join-Path $fixture.RegistryDir 'native-connectors.json') -Encoding UTF8
        @{ skills = @{
            $registered = @{ source = 'parallel-web/parallel-agent-skills'; sourceType = 'github'; skillPath = "skills/$registered/SKILL.md" }
            $unverified = @{ source = 'unverified/other'; sourceType = 'github'; skillPath = "skills/$unverified/SKILL.md" }
        } } | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath (Join-Path $agentDirectory '.skill-lock.json') -Encoding UTF8

        $pluginDir = Join-Path (Split-Path -Parent $fixture.SkillsDir) 'plugins\sample-plugin'
        New-Item -ItemType Directory -Path $pluginDir -Force | Out-Null
        $pluginFile = Join-Path $pluginDir 'plugin.json'
        [IO.File]::WriteAllText($pluginFile, '{"name":"sample-plugin"}', [Text.UTF8Encoding]::new($false))

        $capsPath = Join-Path $fixture.RegistryDir 'capabilities.json'
        $doc = Get-Content -LiteralPath $capsPath -Raw -Encoding UTF8 | ConvertFrom-Json
        $doc | Add-Member -NotePropertyName deployLooseSkills -NotePropertyValue $false -Force
        [IO.File]::WriteAllText($capsPath, (($doc | ConvertTo-Json -Depth 10) + "`r`n"), [Text.UTF8Encoding]::new($false))

        $second = Invoke-SyncCapabilities -ExtraArgs @('-Apply', '-Prune', '-RepositoryRoot', $fixture.Root, '-UserProfile', $fixture.UserProfile) -LocalAppData $fixture.LocalAppData
        if ($second.ExitCode -ne 0) {
            return @{ Passed = $false; Detail = "plugins-only -Apply -Prune exit code was $($second.ExitCode). Output: $($second.Output)" }
        }
        if (Test-Path -LiteralPath $fixture.Destination) {
            return @{ Passed = $false; Detail = 'managed loose skill was still present' }
        }
        if (Test-Path -LiteralPath $unmanaged) {
            return @{ Passed = $false; Detail = 'unmanaged loose skill was still present' }
        }
        if (-not (Test-Path -LiteralPath (Join-Path $sharedSkills "$registered/SKILL.md") -PathType Leaf)) {
            return @{ Passed = $false; Detail = 'installer-verified Parallel skill was removed' }
        }
        if (Test-Path -LiteralPath (Join-Path $sharedSkills $unverified)) {
            return @{ Passed = $false; Detail = 'unverified copy of a Parallel skill was still present' }
        }
        if (-not (Test-Path -LiteralPath $pluginFile)) {
            return @{ Passed = $false; Detail = 'plugin file next to the skill library was removed' }
        }
        if ($second.Output -notmatch 'plugins-only-removed=') {
            return @{ Passed = $false; Detail = "expected plugins-only-removed in the summary. Output: $($second.Output)" }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-SyncCapabilitiesFixture -Fixture $fixture
        if ($pluginFile) { Remove-Item -LiteralPath (Split-Path -Parent (Split-Path -Parent $pluginFile)) -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

$rPluginsOnly = Test-PluginsOnlyPrunesUnregisteredLooseSkills
Report 'plugins-only prune preserves receipt-verified skills and removes other loose skills' $rPluginsOnly.Passed $rPluginsOnly.Detail

function Test-XdgSharedSkillReceipt {
    . (Join-Path $repoRoot 'scripts/lib/SharedSkillOwnership.ps1')
    $fixture = New-SyncCapabilitiesFixture -CapabilityId 'zz-xdg-cap' -HostId 'zz-xdg-host' -SkillName 'sample-skill' -SkillContent 'canonical content v1'
    $previousStateHome = $env:XDG_STATE_HOME
    try {
        function Get-AgentHubDefaultHome { $fixture.UserProfile }
        $env:XDG_STATE_HOME = Join-Path $fixture.Root 'installer-state'
        $receipt = Join-Path $env:XDG_STATE_HOME 'skills/.skill-lock.json'
        $skill = 'parallel-web-search'
        $relativeSkill = ".agents/skills/$skill/SKILL.md"
        $otherProfile = Join-Path $fixture.Root 'alternate-profile'
        $expected = Join-Path $fixture.UserProfile $relativeSkill
        foreach ($path in @($expected, (Join-Path $otherProfile $relativeSkill), $receipt)) {
            [void][IO.Directory]::CreateDirectory((Split-Path -Parent $path))
            [IO.File]::WriteAllText($path, 'fixture')
        }
        @{ skills = @{
            $skill = @{ source = 'parallel-web/parallel-agent-skills'; sourceType = 'github'; skillPath = "skills/$skill/SKILL.md" }
        } } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $receipt -Encoding UTF8
        $registry = @{ thirdPartyExtensions = @{ extensions = @(@{
            upstream = 'https://github.com/parallel-web/parallel-agent-skills'; sharedSkillNames = @($skill)
        }) } }
        $found = @(Get-RegisteredSharedSkillPaths -UserProfile $fixture.UserProfile -NativeConnectors $registry)
        $other = @(Get-RegisteredSharedSkillPaths -UserProfile $otherProfile -NativeConnectors $registry)
        return ($found.Count -eq 1 -and $found[0] -eq (Split-Path -Parent $expected) -and $other.Count -eq 0)
    } finally {
        $env:XDG_STATE_HOME = $previousStateHome
        Remove-SyncCapabilitiesFixture -Fixture $fixture
    }
}

Report 'XDG installer receipt protects the invoking profile only' (Test-XdgSharedSkillReceipt) 'expected the receipt to recognize one skill in its own profile only'

function Test-AutoClawSharedSkillProvenance {
    . (Join-Path $repoRoot 'scripts/lib/SharedSkillOwnership.ps1')
    $fixture = New-SyncCapabilitiesFixture -CapabilityId 'zz-autoclaw' -HostId 'zz-host' -SkillName 'sample-skill' -SkillContent 'fixture'
    try {
        $source = Join-Path $fixture.Root 'account-skill'
        $shared = Join-Path $fixture.Root 'shared-skill'
        foreach ($directory in $source, $shared) {
            [void][IO.Directory]::CreateDirectory((Join-Path $directory 'dist'))
            [IO.File]::WriteAllText((Join-Path $directory 'SKILL.md'), 'fixture')
            [IO.File]::WriteAllText((Join-Path $directory 'dist/autoglm-browser-service.exe'), 'fixture executable')
        }
        $signatureStatus = 'Valid'
        function Get-AuthenticodeSignature([string]$LiteralPath) {
            [pscustomobject]@{
                Status = $signatureStatus
                SignerCertificate = @{ Subject = 'CN=AutoClaw, O=JINGSHENG HENGXING TECHNOLOGY PTE. LTD., C=SG' }
            }
        }
        if (-not (Test-AutoClawBrowserSkillMirror -Source $source -Shared $shared)) { return $false }
        $signatureStatus = 'NotSigned'
        if (Test-AutoClawBrowserSkillMirror -Source $source -Shared $shared) { return $false }
        $signatureStatus = 'Valid'
        [IO.File]::WriteAllText((Join-Path $shared 'extra.js'), 'unexpected')
        if (Test-AutoClawBrowserSkillMirror -Source $source -Shared $shared) { return $false }
        Remove-Item -LiteralPath (Join-Path $shared 'extra.js')
        [IO.File]::WriteAllText((Join-Path $shared 'SKILL.md'), 'changed')
        return (-not (Test-AutoClawBrowserSkillMirror -Source $source -Shared $shared))
    } finally {
        Remove-SyncCapabilitiesFixture -Fixture $fixture
    }
}

Report 'AutoClaw mirror requires the vendor signature and matching shared files' (Test-AutoClawSharedSkillProvenance) 'expected only the matching signed mirror to pass'

function Test-BrowserSkillBundledReceiptProvenance {
    . (Join-Path $repoRoot 'scripts/lib/SharedSkillOwnership.ps1')
    $fixture = New-SyncCapabilitiesFixture -CapabilityId 'zz-bsk-receipt' -HostId 'zz-host' -SkillName 'sample-skill' -SkillContent 'fixture'
    try {
        $shared = Join-Path $fixture.Root 'browser-skill-fixture'
        [void][IO.Directory]::CreateDirectory((Join-Path $shared 'references'))
        [IO.File]::WriteAllText((Join-Path $shared 'SKILL.md'), 'browser skill fixture')
        [IO.File]::WriteAllText((Join-Path $shared 'references/one.md'), 'reference fixture')
        $files = [ordered]@{}
        foreach ($relativePath in @('SKILL.md', 'references/one.md')) {
            $fullPath = Join-Path $shared $relativePath
            $files[$relativePath] = (Get-FileHash -LiteralPath $fullPath -Algorithm SHA256).Hash.ToLowerInvariant()
        }
        $receipt = [ordered]@{ version = 2; source = 'bundled'; files = $files }
        [IO.File]::WriteAllText((Join-Path $shared '.bsk-source'), ($receipt | ConvertTo-Json -Depth 5))
        [IO.File]::WriteAllText((Join-Path $shared '.bsk.lock'), '')
        if (-not (Test-BrowserSkillBundledReceipt -Shared $shared)) { return $false }
        [IO.File]::WriteAllText((Join-Path $shared 'extra.md'), 'unexpected')
        if (Test-BrowserSkillBundledReceipt -Shared $shared) { return $false }
        Remove-Item -LiteralPath (Join-Path $shared 'extra.md') -Force
        [IO.File]::WriteAllText((Join-Path $shared 'references/one.md'), 'changed')
        return (-not (Test-BrowserSkillBundledReceipt -Shared $shared))
    } finally {
        Remove-SyncCapabilitiesFixture -Fixture $fixture
    }
}

Report 'BrowserSkill requires a bundled receipt with matching hashes and no unexpected files' (Test-BrowserSkillBundledReceiptProvenance) 'expected only the exact receipt-verified BrowserSkill directory to pass'

function Test-MaintainerSharedSkillRegistration {
    . (Join-Path $repoRoot 'scripts/lib/SharedSkillOwnership.ps1')
    $fixture = New-SyncCapabilitiesFixture -CapabilityId 'zz-maintainer-skills' -HostId 'zz-host' -SkillName 'sample-skill' -SkillContent 'fixture'
    try {
        $profile = Join-Path $fixture.Root 'profile'
        $sharedRoot = Join-Path $profile '.agents/skills'
        $mirrorSource = Join-Path $fixture.Root 'canonical-fleet-browser'
        $mirrorShared = Join-Path $sharedRoot 'fleet-browser'
        foreach ($directory in @($mirrorSource, $mirrorShared)) {
            [void][IO.Directory]::CreateDirectory($directory)
            [IO.File]::WriteAllText((Join-Path $directory 'SKILL.md'), 'canonical browser skill')
            [IO.File]::WriteAllText((Join-Path $directory 'routing.json'), '{"fixture":true}')
        }
        $homeCanonical = Join-Path $sharedRoot 'fleet-desktop'
        [void][IO.Directory]::CreateDirectory($homeCanonical)
        [IO.File]::WriteAllText((Join-Path $homeCanonical 'SKILL.md'), 'canonical desktop skill')
        $registry = [pscustomobject]@{
            maintainerSharedSkills = [pscustomobject]@{
                skills = @(
                    [pscustomobject]@{ name = 'fleet-browser'; kind = 'mirror'; sourcePath = $mirrorSource; files = @('SKILL.md', 'routing.json') },
                    [pscustomobject]@{ name = 'fleet-desktop'; kind = 'home-canonical' }
                )
            }
        }
        $found = @(Get-RegisteredSharedSkillPaths -UserProfile $profile -NativeConnectors $registry)
        if ($found -notcontains $mirrorShared -or $found -notcontains $homeCanonical) { return $false }
        [IO.File]::WriteAllText((Join-Path $mirrorShared 'routing.json'), '{"fixture":false}')
        $afterDrift = @(Get-RegisteredSharedSkillPaths -UserProfile $profile -NativeConnectors $registry)
        return ($afterDrift -notcontains $mirrorShared -and $afterDrift -contains $homeCanonical)
    } finally {
        Remove-SyncCapabilitiesFixture -Fixture $fixture
    }
}

Report 'maintainer shared skills register exact mirrors and home-canonical rows' (Test-MaintainerSharedSkillRegistration) 'expected a mirror to register only while it matches its canonical source'

$rJunction = Test-JunctionRuntimeWritesKeepLogicalLedger
Report 'junction runtime writes preserve canonical ledger keys and converge' $rJunction.Passed $rJunction.Detail
$rBadCopy = Test-CopyVerificationRejectsBadCopies
Report 'file and hash-corrupt staged copies are refused while prior managed bytes survive' $rBadCopy.Passed $rBadCopy.Detail
$rCopyFailure = Test-OperationalCopyFailurePreservesPartialLedger
Report 'operational copy failure excludes failed ownership and persists successful siblings' $rCopyFailure.Passed $rCopyFailure.Detail

$rScoped = Test-ScopedSyncPreservesUnselectedCapability
Report 'scoped sync updates selected files and preserves unselected files and ledger ownership' $rScoped.Passed $rScoped.Detail
$rUnsafe = Test-ScopedSyncRejectsUnsafeRequests
Report 'scoped sync rejects unknown capabilities, pruning and legacy ledgers before mutation' $rUnsafe.Passed $rUnsafe.Detail

$r1 = Test-RefusesToReplaceUnownedSkill
Report 'refuses to replace an unowned pre-existing skill destination and exits non-zero' $r1.Passed $r1.Detail

$r2 = Test-RefusesToReplaceUserModifiedManagedSkill
Report 'refuses to replace a managed skill that was hand-modified after deployment and exits non-zero' $r2.Passed $r2.Detail

$r3 = Test-PruneRefusesModifiedManagedSkill
Report '-Prune refuses to remove a hand-modified managed skill and exits non-zero' $r3.Passed $r3.Detail

$r4 = Test-PruneRemovesUnmodifiedStaleManagedSkill
Report '-Prune removes an unmodified stale managed skill once its mapping is withdrawn' $r4.Passed $r4.Detail

$r5 = Test-SecondApplyIsIdempotent
Report 'second consecutive -Apply against the same fixture makes no further byte changes and reports current' $r5.Passed $r5.Detail

$r5a = Test-PartialApplyStillRecordsWhatItDeployed
Report 'a partial -Apply records the skill it deployed, and does not record the one it refused' $r5a.Passed $r5a.Detail

$r5b = Test-ManagedRuntimeCatalogPackageConverges
Report 'a managed runtime catalog package mirrors complete source and converges independently of a checkout' $r5b.Passed $r5b.Detail

$r6 = Test-EmptyWorkSetFailsLoudly
Report 'zero capabilities and zero agents fails loudly instead of reporting success' $r6.Passed $r6.Detail

$r7 = Test-UserProfileRebasesDestinations
Report '-UserProfile rebases both the skill destinations and the runtime state directory' $r7.Passed $r7.Detail

$r8 = Test-LegacyStateDoesNotFalselyRefuseUntouchedDestination
Report 'a schemaVersion 1 state does not falsely refuse an untouched destination as user-modified' $r8.Passed $r8.Detail

$r9 = Test-LegacyStateStillRefusesModifiedDestination
Report 'a schemaVersion 1 state still refuses a genuinely hand-modified destination' $r9.Passed $r9.Detail

$r10 = Test-LegacyStatePrunesUnmodifiedStaleDestination
Report 'a schemaVersion 1 state still prunes an unmodified stale destination' $r10.Passed $r10.Detail

$rCli1 = Test-CliSkillsDirAuditReportsAndKeeps
Report 'cliSkillsDir without -Prune keeps retired and shadow entries, reports them, deploys nothing there' $rCli1.Passed $rCli1.Detail

$rCli2 = Test-CliSkillsDirPrunesRetiredAndShadowOnly
Report 'cliSkillsDir -Apply -Prune removes retired and shadow entries, keeps third-party entries and reparse points' $rCli2.Passed $rCli2.Detail

$rCli3 = Test-CliSkillsDirReparsePointWithRetiredNameSurvives
Report 'cliSkillsDir never removes a reparse point, even one carrying a retired skill name' $rCli3.Passed $rCli3.Detail

if ($failures.Count -gt 0) {
    Write-Host "RESULT: $($failures.Count) failed, $($reported - $failures.Count) passed" -ForegroundColor Red
    exit 1
}
Write-Host "RESULT: $reported passed, 0 failed" -ForegroundColor Green
exit 0
