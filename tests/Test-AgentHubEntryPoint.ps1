#Requires -Version 5.1
<#
Behavior tests for scripts/AgentHub.ps1 (task-8: one lifecycle entry point
replacing the deleted scripts/agentctl.ps1 -- see
.superpowers/sdd/control-plane-restore-plan/research/agentctl-spec.md).

Not a Pester suite: same dependency-free accumulate-and-report idiom as
tests/Test-SyncInstructions.ps1 and friends. Each Test-* function returns a
result, the runner prints one PASS/FAIL line per behavior, accumulates
failures, and exits 1 if any behavior did not hold, 0 otherwise.

Every -Apply invocation below targets either a synthetic -UserProfile under
$env:AGENTHUB_TEST_SCRATCH or a synthetic -RepositoryRoot with stub
delegated scripts. None ever targets the real user profile.

Run: pwsh -NoProfile -File tests/Test-AgentHubEntryPoint.ps1
     powershell.exe -NoProfile -File tests/Test-AgentHubEntryPoint.ps1
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'lib\TestPlatform.ps1')
$repoRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$entryScript = Join-Path $repoRoot 'scripts\AgentHub.ps1'
$hostExe = (Get-Process -Id $PID).Path

$failures = [Collections.Generic.List[string]]::new()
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

function Invoke-AgentHub {
    param([string[]]$ExtraArgs = @())
    $allArgs = @('-NoProfile', '-File', $entryScript) + $ExtraArgs
    # Windows PowerShell 5.1 wraps a native child process's stderr lines as
    # ErrorRecords; under $ErrorActionPreference = 'Stop' those become
    # terminating even though the child process itself did not fail. Relax
    # locally so a failing child's stderr is captured as output, not thrown.
    $previousEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $output = & $hostExe @allArgs 2>&1 | Out-String
    } finally {
        $ErrorActionPreference = $previousEap
    }
    return @{ ExitCode = $LASTEXITCODE; Output = $output }
}

if ([string]::IsNullOrWhiteSpace($env:AGENTHUB_TEST_SCRATCH)) {
    $env:AGENTHUB_TEST_SCRATCH = [IO.Path]::GetTempPath()
}

# A stub delegated script that does no real work: it never touches disk on
# its own (unless -MarkerPath is supplied, in which case it writes exactly
# one marker file so a test can prove it WAS invoked) and exits with a
# caller-controlled code. Used to test AgentHub.ps1's own orchestration
# logic (dispatch, aggregation, gating) in isolation from the real Sync-*
# scripts' internal behavior, which already has its own dedicated test
# files.
function New-StubDelegatedScript {
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)][int]$ExitCode,
        [string]$MarkerPath
    )
    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add('[CmdletBinding()]')
    $lines.Add('param([switch]$Audit,[switch]$Apply,[switch]$LegacyManagedSync,[switch]$Prune,[switch]$QuietOverlayResolution,[switch]$Json,[string]$HostId,[string]$PluginId,[string]$AutoClawAccount,[switch]$IncludePrivateOverlay,[string]$RepositoryRoot,[string]$RegistryRoot,[string]$UserProfile)')
    $lines.Add("Write-Host 'STUB EXECUTED: $(Split-Path -Leaf $Path)'")
    if ($MarkerPath) {
        # Only a real deploy (-Apply) is a write worth catching here -- an
        # audit-mode stub invocation must NOT drop the marker, or a test
        # relying on 'no marker means no write' would pass even when the
        # orchestrator wrongly invoked -Apply during an audit-only command.
        $escapedMarker = $MarkerPath.Replace("'", "''")
        $lines.Add('if ($Apply) {')
        $lines.Add("    New-Item -ItemType Directory -Path (Split-Path -Parent '$escapedMarker') -Force | Out-Null")
        $lines.Add("    Set-Content -LiteralPath '$escapedMarker' -Value `"HostId=`$HostId PluginId=`$PluginId AutoClawAccount=`$AutoClawAccount`" -Encoding UTF8")
        $lines.Add('}')
    }
    $lines.Add("exit $ExitCode")
    New-Item -ItemType Directory -Path (Split-Path -Parent $Path) -Force | Out-Null
    Set-Content -LiteralPath $Path -Value ($lines -join "`r`n") -Encoding UTF8
}

# Builds a synthetic repository root with scripts/<name> for each of the
# four sync steps and the plugin writer, each a controllable stub, so
# AgentHub.ps1's dispatch/aggregation can be exercised without depending on
# the real Sync-*/Validate-AgentHub.ps1 scripts' own preconditions (a real
# registry, a real host installed, etc).
function New-StubRepositoryRoot {
    param(
        [hashtable]$ExitCodes = @{},
        [switch]$IncludeValidate,
        [int]$ValidateExitCode = 0,
        [string]$MarkerDir
    )
    $root = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-entrypoint-" + [guid]::NewGuid())
    $scriptsDir = Join-Path $root 'scripts'
    New-Item -ItemType Directory -Path $scriptsDir -Force | Out-Null

    $names = @('Sync-Instructions.ps1', 'Sync-Subagents.ps1', 'Sync-Capabilities.ps1', 'Sync-AgentHub.ps1', 'Sync-Plugins.ps1')
    foreach ($name in $names) {
        $code = if ($ExitCodes.ContainsKey($name)) { [int]$ExitCodes[$name] } else { 0 }
        $marker = if ($MarkerDir) { Join-Path $MarkerDir "$name.invoked" } else { $null }
        New-StubDelegatedScript -Path (Join-Path $scriptsDir $name) -ExitCode $code -MarkerPath $marker
    }
    if ($IncludeValidate) {
        New-StubDelegatedScript -Path (Join-Path $scriptsDir 'Validate-AgentHub.ps1') -ExitCode $ValidateExitCode
    }
    return $root
}

function Get-DirectorySnapshot {
    param([string]$Path, [string]$ExcludePrefix)
    if (-not (Test-Path -LiteralPath $Path)) { return @() }
    $files = @(Get-ChildItem -LiteralPath $Path -Recurse -File -Force)
    if ($ExcludePrefix) {
        $files = @($files | Where-Object { -not $_.FullName.StartsWith($ExcludePrefix, [StringComparison]::OrdinalIgnoreCase) })
    }
    return @($files |
        ForEach-Object { "$($_.FullName.Substring($Path.Length))=$((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash)" } |
        Sort-Object)
}

function Test-DirectorySnapshotDetectsHiddenChanges {
    $profile = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-snapshot-" + [guid]::NewGuid())
    [void][IO.Directory]::CreateDirectory($profile)
    try {
        $empty = @(Get-DirectorySnapshot $profile)
        $file = Join-Path $profile '.native\settings.json'
        [void][IO.Directory]::CreateDirectory((Split-Path -Parent $file))
        [IO.File]::WriteAllText($file, 'before')
        $before = @(Get-DirectorySnapshot $profile)
        [IO.File]::WriteAllText($file, 'after')
        $after = @(Get-DirectorySnapshot $profile)
        if ($empty.Count -ne 0 -or $before.Count -ne 1 -or $after.Count -ne 1 -or
            -not (Compare-Object $empty $before) -or -not (Compare-Object $before $after)) {
            return @{ Passed = $false; Detail = 'snapshot failed to capture an empty profile or detect addition and modification under a hidden directory.' }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-Item -LiteralPath $profile -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- Behavior 1: an unknown subcommand exits non-zero and names the valid
# ones. ---
function Test-UnknownSubcommandExitsNonZeroAndListsValidOnes {
    $result = Invoke-AgentHub -ExtraArgs @('not-a-real-subcommand', '-RepositoryRoot', $repoRoot)
    if ($result.ExitCode -eq 0) {
        return @{ Passed = $false; Detail = "exit code was 0 for an unknown subcommand. Output: $($result.Output)" }
    }
    foreach ($valid in @('init', 'inventory', 'validate', 'sync', 'drift')) {
        if ($result.Output -notmatch [regex]::Escape($valid)) {
            return @{ Passed = $false; Detail = "expected the valid subcommand '$valid' to be named in the output. Output: $($result.Output)" }
        }
    }
    return @{ Passed = $true; Detail = $null }
}

function Test-InitScaffoldsOverlayWithoutOverwrite {
    if ([string]::IsNullOrWhiteSpace($env:AGENTHUB_TEST_SCRATCH)) {
        $env:AGENTHUB_TEST_SCRATCH = [IO.Path]::GetTempPath()
    }
    $scratch = Join-Path $env:AGENTHUB_TEST_SCRATCH ('agenthub-init-' + [guid]::NewGuid())
    New-Item -ItemType Directory -Path $scratch -Force | Out-Null
    try {
        foreach ($name in @('scripts', 'overlays', 'registry')) {
            New-Item -ItemType Directory -Path (Join-Path $scratch $name) -Force | Out-Null
        }
        # Minimal AgentHub.ps1 surface: run the real script against a scratch
        # tree that has the example files init copies.
        Copy-Item -LiteralPath (Join-Path $repoRoot 'overlays\personal.example') `
            -Destination (Join-Path $scratch 'overlays\personal.example') -Recurse -Force
        Copy-Item -LiteralPath (Join-Path $repoRoot 'agenthub.profile.example.json') `
            -Destination (Join-Path $scratch 'agenthub.profile.example.json') -Force
        # Point RepositoryRoot at scratch but execute the real script from the
        # live scripts dir (init only reads examples under RepositoryRoot).
        $result = Invoke-AgentHub -ExtraArgs @('init', '-RepositoryRoot', $scratch)
        if ($result.ExitCode -ne 0) {
            return @{ Passed = $false; Detail = "init exited $($result.ExitCode). Output: $($result.Output)" }
        }
        $overlay = Join-Path $scratch 'overlays\personal\overlay.json'
        $profile = Join-Path $scratch 'agenthub.profile.json'
        if (-not (Test-Path -LiteralPath $overlay)) {
            return @{ Passed = $false; Detail = 'init did not create overlays/personal/overlay.json' }
        }
        if (-not (Test-Path -LiteralPath $profile)) {
            return @{ Passed = $false; Detail = 'init did not create agenthub.profile.json' }
        }
        Set-Content -LiteralPath $overlay -Value '{"schemaVersion":1,"id":"personal","enabledCapabilityIds":["marker"],"privateMarketplacePlugins":[]}' -Encoding UTF8
        $result2 = Invoke-AgentHub -ExtraArgs @('init', '-RepositoryRoot', $scratch)
        if ($result2.ExitCode -ne 0) {
            return @{ Passed = $false; Detail = "second init exited $($result2.ExitCode). Output: $($result2.Output)" }
        }
        $text = Get-Content -LiteralPath $overlay -Raw -Encoding UTF8
        if ($text -notmatch 'marker') {
            return @{ Passed = $false; Detail = 'second init overwrote an existing overlays/personal/overlay.json' }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-Item -LiteralPath $scratch -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- Behavior 2: 'sync' without -Apply (audit, the default) performs no
# writes to any real host destination under -UserProfile. Uses the real
# repository (so all four real delegated scripts run for real, read-only)
# with a synthetic -UserProfile fixture pre-populated with a sentinel file.
#
# Excludes -UserProfile\AppData\Local\AgentHub specifically: that is each
# delegated script's own documented runtime/staging root (Sync-AgentHub.ps1
# and Sync-Instructions.ps1 both stage/persist state there UNCONDITIONALLY,
# in both -Audit and -Apply, per their own headers and Task 2's prior
# verification -- this is pre-existing, already-shipped behavior of scripts
# this task must not change, not something -Command sync introduces).
# Everywhere else under the profile (destinations like .claude\CLAUDE.md,
# .codex\AGENTS.md, etc.) must stay byte-identical. ---
function Test-SyncWithoutApplyPerformsNoWrites {
    $userProfile = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-sync-audit-nowrites-" + [guid]::NewGuid())
    New-Item -ItemType Directory -Path $userProfile -Force | Out-Null
    $sentinel = Join-Path $userProfile 'sentinel.txt'
    Set-Content -LiteralPath $sentinel -Value 'untouched' -Encoding UTF8
    $runtimeExclude = Join-Path (Get-TestProfileLocalData $userProfile) 'AgentHub'
    try {
        $before = @(Get-DirectorySnapshot $userProfile -ExcludePrefix $runtimeExclude)
        $result = Invoke-AgentHub -ExtraArgs @('sync', '-RepositoryRoot', $repoRoot, '-UserProfile', $userProfile)
        $after = @(Get-DirectorySnapshot $userProfile -ExcludePrefix $runtimeExclude)
        if ($result.ExitCode -ne 0) {
            return @{ Passed = $false; Detail = "'sync' (audit) against the real repository exited $($result.ExitCode), expected 0. Output: $($result.Output)" }
        }
        $diff = Compare-Object $before $after
        if ($diff) {
            return @{ Passed = $false; Detail = "the synthetic -UserProfile fixture changed (outside its AppData\Local\AgentHub runtime/staging area) during a 'sync' run with no -Apply. Diff: $($diff | Out-String)" }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-Item -LiteralPath $userProfile -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- Behavior 3: a delegated script failure propagates to a non-zero
# aggregate exit. One of the four stubs exits 1; the other three exit 0.
# The aggregate run must still exit non-zero. ---
function Test-DelegatedFailurePropagatesToNonZeroAggregateExit {
    $stubRoot = New-StubRepositoryRoot -ExitCodes @{ 'Sync-Capabilities.ps1' = 1 }
    $userProfile = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-delegated-failure-profile-" + [guid]::NewGuid())
    try {
        $result = Invoke-AgentHub -ExtraArgs @('sync', '-RepositoryRoot', $stubRoot, '-UserProfile', $userProfile)
        if ($result.ExitCode -eq 0) {
            return @{ Passed = $false; Detail = "exit code was 0 even though one delegated stub script exited 1. Output: $($result.Output)" }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-Item -LiteralPath $stubRoot -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $userProfile -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- Behavior 4: 'inventory' writes nothing at all -- against the real
# repository with a synthetic -UserProfile fixture pre-populated with a
# sentinel file, the fixture must stay byte-identical after the run. ---
function Test-InventoryWritesNothing {
    $userProfile = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-inventory-nowrites-" + [guid]::NewGuid())
    New-Item -ItemType Directory -Path $userProfile -Force | Out-Null
    $sentinel = Join-Path $userProfile 'sentinel.txt'
    Set-Content -LiteralPath $sentinel -Value 'untouched' -Encoding UTF8
    try {
        $before = @(Get-DirectorySnapshot $userProfile)
        $result = Invoke-AgentHub -ExtraArgs @('inventory', '-RepositoryRoot', $repoRoot, '-UserProfile', $userProfile)
        $after = @(Get-DirectorySnapshot $userProfile)
        if ($result.ExitCode -ne 0) {
            return @{ Passed = $false; Detail = "'inventory' against the real repository exited $($result.ExitCode), expected 0. Output: $($result.Output)" }
        }
        $diff = Compare-Object $before $after
        if ($diff) {
            return @{ Passed = $false; Detail = "the synthetic -UserProfile fixture changed during an 'inventory' run. Diff: $($diff | Out-String)" }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-Item -LiteralPath $userProfile -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- Behavior 5: 'drift' writes nothing at all, using controllable stubs so
# the assertion covers AgentHub.ps1's own drift aggregation regardless of
# what the real Sync-* scripts happen to do today. Every stub would write a
# marker file into $markerDir if (and only if) it were invoked with -Apply;
# 'drift' must invoke every stub in audit mode only, so no marker file may
# ever appear. ---
function Test-DriftWritesNothing {
    $markerDir = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-drift-markers-" + [guid]::NewGuid())
    $stubRoot = New-StubRepositoryRoot -MarkerDir $markerDir
    $userProfile = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-drift-profile-" + [guid]::NewGuid())
    try {
        $result = Invoke-AgentHub -ExtraArgs @('drift', '-RepositoryRoot', $stubRoot, '-UserProfile', $userProfile)
        if ($result.ExitCode -ne 0) {
            return @{ Passed = $false; Detail = "'drift' against a fully-passing stub fixture exited $($result.ExitCode), expected 0. Output: $($result.Output)" }
        }
        if (Test-Path -LiteralPath $markerDir) {
            $found = @(Get-ChildItem -LiteralPath $markerDir -File -ErrorAction SilentlyContinue)
            if ($found.Count -gt 0) {
                return @{ Passed = $false; Detail = "'drift' wrote marker file(s) that a stub only writes when invoked, proving a write happened: $($found.Name -join ', ')" }
            }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-Item -LiteralPath $stubRoot -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $markerDir -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $userProfile -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- Behavior 6: zero executed delegated steps fails loudly rather than
# reporting success. A -RepositoryRoot whose scripts/ directory contains
# none of the four known delegated script names. ---
function Test-ZeroExecutedStepsFailsLoudly {
    $emptyRoot = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-zero-steps-" + [guid]::NewGuid())
    New-Item -ItemType Directory -Path (Join-Path $emptyRoot 'scripts') -Force | Out-Null
    $userProfile = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-zero-steps-profile-" + [guid]::NewGuid())
    try {
        $result = Invoke-AgentHub -ExtraArgs @('drift', '-RepositoryRoot', $emptyRoot, '-UserProfile', $userProfile)
        if ($result.ExitCode -eq 0) {
            return @{ Passed = $false; Detail = "exit code was 0 (reported success) with zero delegated scripts present under $emptyRoot\scripts. Output: $($result.Output)" }
        }
        if ($result.Output -notmatch '(?i)zero') {
            return @{ Passed = $false; Detail = "expected the failure output to explicitly call out zero executed steps. Output: $($result.Output)" }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-Item -LiteralPath $emptyRoot -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $userProfile -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# --- Behavior 7: 'sync -Apply' refuses to run any delegated sync script at
# all if 'validate' would fail -- and performs zero writes as a result. A
# stub Validate-AgentHub.ps1 exits 1; every stub Sync-* script would write a
# marker file into $markerDir only if actually invoked. ---
function Test-ApplyRefusedWhenValidateFails {
    $markerDir = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-apply-refused-markers-" + [guid]::NewGuid())
    $stubRoot = New-StubRepositoryRoot -MarkerDir $markerDir -IncludeValidate -ValidateExitCode 1
    $userProfile = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-apply-refused-profile-" + [guid]::NewGuid())
    try {
        $result = Invoke-AgentHub -ExtraArgs @('sync', '-Apply', '-LegacyManagedSync', '-RepositoryRoot', $stubRoot, '-UserProfile', $userProfile)
        if ($result.ExitCode -eq 0) {
            return @{ Passed = $false; Detail = "exit code was 0 for 'sync -Apply -LegacyManagedSync' despite a failing 'validate'. Output: $($result.Output)" }
        }
        if (Test-Path -LiteralPath $markerDir) {
            $found = @(Get-ChildItem -LiteralPath $markerDir -File -ErrorAction SilentlyContinue)
            if ($found.Count -gt 0) {
                return @{ Passed = $false; Detail = "'sync -Apply -LegacyManagedSync' invoked a delegated Sync-* stub despite the validate gate failing: $($found.Name -join ', ')" }
            }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-Item -LiteralPath $stubRoot -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $markerDir -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $userProfile -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Test-ApplyWithoutLegacySelectionPreservesNativeSettings {
    $markerDir = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-default-apply-markers-" + [guid]::NewGuid())
    $stubRoot = New-StubRepositoryRoot -MarkerDir $markerDir -IncludeValidate
    $userProfile = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-default-apply-profile-" + [guid]::NewGuid())
    $nativeFiles = @{
        '.claude\settings.json' = '{"model":"native-claude-model","mcpServers":{"vendor-native":{"command":"vendor-tool"}},"futureNativeKey":{"preserve":true}}'
        '.claude\CLAUDE.md' = "# User-owned instructions`nKeep vendor workflows enabled."
        '.codex\config.toml' = "model = `"native-codex-model`"`n[future_native_key]`npreserve = true`n"
        '.config\opencode\opencode.json' = '{"model":"native-opencode-model","provider":{"id":"native-provider"},"vendorIntegration":{"enabled":true},"unknownKey":{"keep":"value"}}'
    }
    try {
        foreach ($relative in $nativeFiles.Keys) {
            $path = Join-Path $userProfile $relative
            [void][IO.Directory]::CreateDirectory((Split-Path -Parent $path))
            [IO.File]::WriteAllText($path, $nativeFiles[$relative], [Text.UTF8Encoding]::new($false))
        }
        $before = @(Get-DirectorySnapshot $userProfile)
        if ($before.Count -ne $nativeFiles.Count) {
            return @{ Passed = $false; Detail = "snapshot captured $($before.Count) of $($nativeFiles.Count) native fixture files." }
        }

        $sync = Invoke-AgentHub -ExtraArgs @('sync', '-Apply', '-RepositoryRoot', $stubRoot, '-UserProfile', $userProfile)
        if ($sync.ExitCode -ne 2 -or $sync.Output -notmatch 'LegacyManagedSync') {
            return @{ Passed = $false; Detail = "default sync apply did not clearly skip legacy writers. Output: $($sync.Output)" }
        }
        if ($sync.Output -match 'Validate-AgentHub\.ps1|STUB EXECUTED') {
            return @{ Passed = $false; Detail = "default sync apply invoked validation or a writer. Output: $($sync.Output)" }
        }
        $plugins = Invoke-AgentHub -ExtraArgs @('plugins', '-Apply', '-Json', '-RepositoryRoot', $stubRoot, '-UserProfile', $userProfile)
        if ($plugins.ExitCode -ne 2) {
            return @{ Passed = $false; Detail = "default plugin apply exited $($plugins.ExitCode). Output: $($plugins.Output)" }
        }
        $pluginReport = $plugins.Output | ConvertFrom-Json
        if ($pluginReport.mode -ne 'skipped' -or $pluginReport.changes.Count -ne 0) {
            return @{ Passed = $false; Detail = "default plugin apply did not report a no-write skip. Output: $($plugins.Output)" }
        }

        $after = @(Get-DirectorySnapshot $userProfile)
        if (Compare-Object $before $after) {
            return @{ Passed = $false; Detail = "default apply changed native model/integration/instruction fixture files. Diff: $(Compare-Object $before $after | Out-String)" }
        }
        if (Test-Path -LiteralPath $markerDir) {
            $found = @(Get-ChildItem -LiteralPath $markerDir -File -ErrorAction SilentlyContinue)
            if ($found.Count) {
                return @{ Passed = $false; Detail = "default apply invoked $($found.Count) legacy writer(s): $($found.Name -join ', ')" }
            }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-Item -LiteralPath $stubRoot -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $markerDir -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $userProfile -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Test-LegacySelectionInvokesWriters {
    $markerDir = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-legacy-opt-in-markers-" + [guid]::NewGuid())
    $stubRoot = New-StubRepositoryRoot -MarkerDir $markerDir -IncludeValidate
    $userProfile = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-legacy-opt-in-profile-" + [guid]::NewGuid())
    try {
        $sync = Invoke-AgentHub -ExtraArgs @('sync', '-Apply', '-LegacyManagedSync', '-RepositoryRoot', $stubRoot, '-UserProfile', $userProfile)
        if ($sync.ExitCode -ne 0) {
            return @{ Passed = $false; Detail = "explicit legacy sync exited $($sync.ExitCode). Output: $($sync.Output)" }
        }
        $syncWriters = @(Get-ChildItem -LiteralPath $markerDir -Filter 'Sync-*.ps1.invoked' -File -ErrorAction SilentlyContinue)
        if ($syncWriters.Count -ne 4) {
            return @{ Passed = $false; Detail = "explicit legacy sync invoked $($syncWriters.Count) sync writers, expected 4." }
        }
        $plugins = Invoke-AgentHub -ExtraArgs @('plugins', '-Apply', '-LegacyManagedSync', '-RepositoryRoot', $stubRoot, '-UserProfile', $userProfile)
        if ($plugins.ExitCode -ne 0) {
            return @{ Passed = $false; Detail = "explicit legacy plugin apply exited $($plugins.ExitCode). Output: $($plugins.Output)" }
        }
        if (-not (Test-Path -LiteralPath (Join-Path $markerDir 'Sync-Plugins.ps1.invoked'))) {
            return @{ Passed = $false; Detail = 'explicit legacy plugin apply did not invoke the plugin writer.' }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        Remove-Item -LiteralPath $stubRoot -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $markerDir -Recurse -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath $userProfile -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Test-ParallelUpdateCommands {
    $registry = Get-Content -LiteralPath (Join-Path $repoRoot 'registry\native-connectors.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    $parallel = @($registry.thirdPartyExtensions.extensions | Where-Object { $_.extensionId -eq 'parallel-agent-skills' })
    if ($parallel.Count -ne 1) { return @{ Passed = $false; Detail = 'Expected exactly one Parallel extension.' } }
    foreach ($hostName in @('autoclaw', 'zcode')) {
        $channel = @($parallel[0].hostChannels | Where-Object { $_.hostId -eq $hostName })
        if ($channel.Count -ne 1) { return @{ Passed = $false; Detail = "Expected exactly one $hostName channel." } }
        $tokens = @($channel[0].updateCommand -split '\s+')
        if (($tokens -join ' ') -notmatch '^pwsh -NoProfile -File scripts/AgentHub\.ps1 plugins ' -or
            @($tokens | Where-Object { $_ -eq '-LegacyManagedSync' }).Count -ne 1 -or
            @($tokens | Where-Object { $_ -eq '-Apply' }).Count -ne 1) {
            return @{ Passed = $false; Detail = "$hostName update must explicitly select the legacy plugin apply." }
        }
        $markerDir = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-parallel-markers-" + [guid]::NewGuid())
        $stubRoot = New-StubRepositoryRoot -MarkerDir $markerDir
        $profile = Join-Path $env:AGENTHUB_TEST_SCRATCH ("agenthub-parallel-profile-" + [guid]::NewGuid())
        try {
            $argsForEntry = @($tokens | Select-Object -Skip 4 | ForEach-Object {
                if ($_ -eq '<account-email>') { 'fixture@example.invalid' } else { $_ }
            }) + @('-RepositoryRoot', $stubRoot, '-UserProfile', $profile)
            $withoutOptIn = @($argsForEntry | Where-Object { $_ -ne '-LegacyManagedSync' })
            $skipped = Invoke-AgentHub -ExtraArgs $withoutOptIn
            if ($skipped.ExitCode -ne 2 -or (Test-Path -LiteralPath $markerDir)) {
                return @{ Passed = $false; Detail = "$hostName apply without opt-in did not skip all writers." }
            }
            $result = Invoke-AgentHub -ExtraArgs $argsForEntry
            $markers = @(Get-ChildItem -LiteralPath $markerDir -File -ErrorAction SilentlyContinue)
            if ($result.ExitCode -ne 0 -or $markers.Count -ne 1 -or $markers[0].Name -ne 'Sync-Plugins.ps1.invoked') {
                return @{ Passed = $false; Detail = "$hostName command did not invoke only the plugin writer: $($result.Output)" }
            }
            $recorded = Get-Content -LiteralPath $markers[0].FullName -Raw -Encoding UTF8
            $expected = "HostId=$hostName PluginId=parallel@parallel-agent-skills"
            if (-not $recorded.Contains($expected) -or
                ($hostName -eq 'autoclaw' -and -not $recorded.Contains('AutoClawAccount=fixture@example.invalid'))) {
                return @{ Passed = $false; Detail = "$hostName command did not forward the intended plugin, host and account." }
            }
        } finally {
            Remove-Item -LiteralPath $stubRoot -Recurse -Force -ErrorAction SilentlyContinue
            Remove-Item -LiteralPath $markerDir -Recurse -Force -ErrorAction SilentlyContinue
            Remove-Item -LiteralPath $profile -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    return @{ Passed = $true; Detail = $null }
}

$snapshot = Test-DirectorySnapshotDetectsHiddenChanges
Report 'snapshots detect additions and changes beneath hidden directories, including from empty profiles' $snapshot.Passed $snapshot.Detail

$r1 = Test-UnknownSubcommandExitsNonZeroAndListsValidOnes
Report 'an unknown subcommand exits non-zero and names the valid subcommands' $r1.Passed $r1.Detail

$rInit = Test-InitScaffoldsOverlayWithoutOverwrite
Report "'init' scaffolds overlay and profile without overwrite" $rInit.Passed $rInit.Detail

$r2 = Test-SyncWithoutApplyPerformsNoWrites
Report "'sync' without -Apply performs no writes under -UserProfile" $r2.Passed $r2.Detail

$r3 = Test-DelegatedFailurePropagatesToNonZeroAggregateExit
Report 'a delegated script failure propagates to a non-zero aggregate exit' $r3.Passed $r3.Detail

$r4 = Test-InventoryWritesNothing
Report "'inventory' writes nothing at all" $r4.Passed $r4.Detail

$r5 = Test-DriftWritesNothing
Report "'drift' writes nothing at all" $r5.Passed $r5.Detail

$r6 = Test-ZeroExecutedStepsFailsLoudly
Report 'zero executed delegated steps fails loudly rather than reporting success' $r6.Passed $r6.Detail

$r7 = Test-ApplyRefusedWhenValidateFails
Report "'sync -Apply -LegacyManagedSync' refuses to run any delegated script when 'validate' would fail" $r7.Passed $r7.Detail

$r8 = Test-ApplyWithoutLegacySelectionPreservesNativeSettings
Report "default sync/plugins apply preserves native model defaults, integrations, unknown keys, and instructions without invoking writers" $r8.Passed $r8.Detail

$r9 = Test-LegacySelectionInvokesWriters
Report "explicit -LegacyManagedSync invokes the selected legacy writers" $r9.Passed $r9.Detail

$parallelUpdate = Test-ParallelUpdateCommands
Report 'Parallel update commands explicitly opt in and dispatch only the selected host and plugin' $parallelUpdate.Passed $parallelUpdate.Detail

if ($failures.Count -gt 0) {
    Write-Host "RESULT: $($failures.Count) failed, $($reported - $failures.Count) passed" -ForegroundColor Red
    exit 1
}
Write-Host "RESULT: $reported passed, 0 failed" -ForegroundColor Green
exit 0
