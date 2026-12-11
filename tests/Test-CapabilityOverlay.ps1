#Requires -Version 5.1
<#
The personal overlay is opt-in. With overlays/personal present, private
capabilities stay in the effective graph. AGENTHUB_OVERLAY=off drops them.
global-agent-policy.md must not carry owner identity.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repoRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
. (Join-Path $repoRoot 'scripts\lib\CapabilityGraph.ps1')
. (Join-Path $PSScriptRoot 'lib\PrivateOverlay.ps1')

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

$capabilities = Get-Content -LiteralPath (Join-Path $repoRoot 'registry\capabilities.json') -Raw -Encoding UTF8 | ConvertFrom-Json

function Test-OverlayOnIncludesPrivate {
    param([Parameter(Mandatory)][string]$OverlayRoot)
    $previous = $env:AGENTHUB_OVERLAY
    try {
        # In the checkout that owns the overlay the default resolution must find
        # it with no override; from a linked worktree the overlay is reached
        # through the documented AGENTHUB_OVERLAY=<dir> override instead.
        $local = Join-Path $repoRoot 'overlays\personal'
        if ($OverlayRoot -ieq $local) {
            Remove-Item Env:AGENTHUB_OVERLAY -ErrorAction SilentlyContinue
        } else {
            $env:AGENTHUB_OVERLAY = $OverlayRoot
        }
        $root = Get-AgentHubOverlayRoot -RepositoryRoot $repoRoot
        if (-not $root -or -not ([IO.Path]::GetFullPath($root).TrimEnd('\', '/') -ieq [IO.Path]::GetFullPath($OverlayRoot).TrimEnd('\', '/'))) {
            return @{ Passed = $false; Detail = "Get-AgentHubOverlayRoot resolved '$root', expected '$OverlayRoot'" }
        }
        $manifest = Get-AgentHubOverlayManifest -OverlayRoot $root
        $overlayCaps = Get-AgentHubOverlayCapabilitiesDocument -OverlayRoot $root
        $expectedPrivateIds = @($overlayCaps.capabilities | ForEach-Object { [string]$_.id } | Where-Object { $_ -in @($manifest.enabledCapabilityIds) })
        if ($expectedPrivateIds.Count -eq 0) {
            return @{ Passed = $false; Detail = 'overlay declares zero enabled private capabilities to verify' }
        }
        $effective = @(Get-AgentHubEffectiveCapabilities -CapabilitiesDocument $capabilities -OverlayRoot $root)
        $ids = @($effective | ForEach-Object { [string]$_.id })
        foreach ($privateId in $expectedPrivateIds) {
            if ($ids -notcontains $privateId) {
                return @{ Passed = $false; Detail = "overlay on dropped enabled private capability '$privateId'" }
            }
        }
        if ($ids -notcontains 'security') {
            return @{ Passed = $false; Detail = 'overlay on dropped public capability security' }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        if ($null -eq $previous) { Remove-Item Env:AGENTHUB_OVERLAY -ErrorAction SilentlyContinue }
        else { $env:AGENTHUB_OVERLAY = $previous }
    }
}

function Test-OverlayOffDropsPrivate {
    $previous = $env:AGENTHUB_OVERLAY
    try {
        $env:AGENTHUB_OVERLAY = 'off'
        $root = Get-AgentHubOverlayRoot -RepositoryRoot $repoRoot
        if ($root) {
            return @{ Passed = $false; Detail = "AGENTHUB_OVERLAY=off still resolved '$root'" }
        }
        $effective = @(Get-AgentHubEffectiveCapabilities -CapabilitiesDocument $capabilities -OverlayRoot $root)
        $privateCaps = @($effective | Where-Object { Test-AgentHubCapabilityPrivate $_ } | ForEach-Object { [string]$_.id })
        if ($privateCaps.Count -gt 0) {
            return @{ Passed = $false; Detail = "public graph still contains private capabilities: $($privateCaps -join ', ')" }
        }
        $ids = @($effective | ForEach-Object { [string]$_.id })
        if ($ids -notcontains 'security') {
            return @{ Passed = $false; Detail = 'public graph dropped security' }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        if ($null -eq $previous) { Remove-Item Env:AGENTHUB_OVERLAY -ErrorAction SilentlyContinue }
        else { $env:AGENTHUB_OVERLAY = $previous }
    }
}

function Test-PolicyCoreHasNoOwnerIdentity {
    param([Parameter(Mandatory)][string]$OverlayRoot)
    $core = Get-Content -LiteralPath (Join-Path $repoRoot 'global-agent-policy.md') -Raw -Encoding UTF8
    if ($core -match 'OneDrive|[A-Z]:\\Users\\') {
        return @{ Passed = $false; Detail = "global-agent-policy.md contains personal/private marker: $($Matches[0])" }
    }
    $compiledPath = Join-Path $OverlayRoot 'global-agent-policy.md'
    if (-not (Test-Path -LiteralPath $compiledPath -PathType Leaf)) {
        return @{ Passed = $false; Detail = "overlay is missing compiled global-agent-policy.md at $compiledPath" }
    }
    $compiled = Get-Content -LiteralPath $compiledPath -Raw -Encoding UTF8
    if ([string]::IsNullOrWhiteSpace($compiled) -or $compiled -eq $core) {
        return @{ Passed = $false; Detail = 'compiled personal policy is empty or identical to public global-agent-policy.md' }
    }
    return @{ Passed = $true; Detail = $null }
}

function Test-SyntheticOverlaySchemaAndPublicOnlyValidation {
    $scratch = Join-Path ([IO.Path]::GetTempPath()) ("agenthub-synthetic-overlay-" + [guid]::NewGuid().ToString('N'))
    $previous = $env:AGENTHUB_OVERLAY
    try {
        New-Item -ItemType Directory -Path $scratch -Force | Out-Null
        # 1. Valid synthetic overlay v1 loads synthetic private capability.
        $validOverlay = Join-Path $scratch 'valid-overlay'
        New-Item -ItemType Directory -Path (Join-Path $validOverlay 'packages\synthetic-private') -Force | Out-Null
        '{"schemaVersion":1,"id":"synthetic","enabledCapabilityIds":["synthetic-private"]}' | Set-Content -LiteralPath (Join-Path $validOverlay 'overlay.json') -Encoding UTF8 -NoNewline
        '{"schemaVersion":2,"capabilities":[{"id":"synthetic-private","visibility":"private","canonicalSource":"overlays/personal/packages/synthetic-private"}]}' | Set-Content -LiteralPath (Join-Path $validOverlay 'capabilities.json') -Encoding UTF8 -NoNewline

        $env:AGENTHUB_OVERLAY = $validOverlay
        $resolved = Get-AgentHubOverlayRoot -RepositoryRoot $repoRoot
        $effective = @(Get-AgentHubEffectiveCapabilities -CapabilitiesDocument $capabilities -OverlayRoot $resolved)
        $ids = @($effective | ForEach-Object { [string]$_.id })
        if ($ids -notcontains 'synthetic-private' -or $ids -notcontains 'security') {
            return @{ Passed = $false; Detail = "synthetic overlay v1 did not merge synthetic-private alongside security" }
        }

        # 2. Unknown schemaVersion in overlay.json fails loudly before mutation.
        $badOverlay = Join-Path $scratch 'bad-schema-overlay'
        New-Item -ItemType Directory -Path $badOverlay -Force | Out-Null
        '{"schemaVersion":99,"id":"synthetic","enabledCapabilityIds":[]}' | Set-Content -LiteralPath (Join-Path $badOverlay 'overlay.json') -Encoding UTF8 -NoNewline
        $threw = $false
        try {
            $null = Get-AgentHubOverlayManifest -OverlayRoot $badOverlay
        } catch {
            if ($_.Exception.Message -match 'Unsupported schemaVersion') { $threw = $true }
        }
        if (-not $threw) {
            return @{ Passed = $false; Detail = 'unknown schemaVersion=99 in overlay.json did not fail loudly' }
        }

        # 3. Public-only Validate-AgentHub.ps1 passes with AGENTHUB_OVERLAY=off.
        $env:AGENTHUB_OVERLAY = 'off'
        $hostExe = (Get-Process -Id $PID).Path
        $valOut = & $hostExe -NoProfile -File (Join-Path $repoRoot 'scripts\Validate-AgentHub.ps1') -RepositoryRoot $repoRoot 2>&1 | Out-String
        if ($LASTEXITCODE -ne 0) {
            return @{ Passed = $false; Detail = "public-only Validate-AgentHub.ps1 failed with AGENTHUB_OVERLAY=off: $valOut" }
        }
        return @{ Passed = $true; Detail = $null }
    } finally {
        if ($null -eq $previous) { Remove-Item Env:AGENTHUB_OVERLAY -ErrorAction SilentlyContinue }
        else { $env:AGENTHUB_OVERLAY = $previous }
        if (Test-Path -LiteralPath $scratch) { Remove-Item -LiteralPath $scratch -Recurse -Force -ErrorAction SilentlyContinue }
    }
}

$overlay = Resolve-AgentHubTestOverlay -RepositoryRoot $repoRoot
if ($overlay.Root) {
    Write-Host "OVERLAY: $($overlay.Root) (resolved from $($overlay.Source))"
} else {
    Write-Host "SKIP: overlay-on and policy-fragment checks -- $($overlay.Reason)"
}

$behaviors = @(
    @{ Name = 'AGENTHUB_OVERLAY=off drops private capabilities'; NeedsOverlay = $false; Run = { Test-OverlayOffDropsPrivate } }
    @{ Name = 'synthetic overlay v1 loads private rows, unknown schemaVersion fails loudly, and public-only validation passes'; NeedsOverlay = $false; Run = { Test-SyntheticOverlaySchemaAndPublicOnlyValidation } }
    @{ Name = 'overlay on keeps private capabilities in the effective graph'; NeedsOverlay = $true; Run = { Test-OverlayOnIncludesPrivate -OverlayRoot $overlay.Root } }
    @{ Name = 'public policy has no personal markers and compiled overlay policy resolves distinctly'; NeedsOverlay = $true; Run = { Test-PolicyCoreHasNoOwnerIdentity -OverlayRoot $overlay.Root } }
)
foreach ($behavior in $behaviors) {
    if ($behavior.NeedsOverlay -and -not $overlay.Root) { continue }
    $result = & $behavior.Run
    Report $behavior.Name ([bool]$result.Passed) ([string]$result.Detail)
}

Write-Host ''
Write-Host "RESULT: $($reported - $failures.Count) passed, $($failures.Count) failed"
if ($failures.Count -gt 0) { exit 1 }
exit 0
