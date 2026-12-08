#Requires -Version 5.1
<#
Behavior tests for the retired droplet Android lane and its E2B successor.

The retired worker stays removed while Android testing routes to E2B. These checks are local and read-only. They never start ssh, adb, an emulator, VMware, a Mac or a sandbox.
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repoRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$packageRoot = Join-Path $repoRoot 'packages/mobile-development'
$entrypoint = Join-Path $packageRoot 'mobile.ps1'
$labRoot = Join-Path $packageRoot 'skills/mobile-device-lab'
$hostExe = (Get-Process -Id $PID).Path
$failures = [Collections.Generic.List[string]]::new()
$reported = 0

function Report([string]$Name, [bool]$Passed, [string]$Detail) {
    $script:reported++
    if ($Passed) { Write-Host "PASS: $Name" -ForegroundColor Green }
    else { Write-Host "FAIL: $Name -- $Detail" -ForegroundColor Red; $script:failures.Add($Name) }
}

function Read-Text([string]$Path) { Get-Content -LiteralPath $Path -Raw -Encoding UTF8 }

# 1. Invalid Android inputs fail before the E2B runner starts.
$remoteRefusal = @(& $hostExe -NoProfile -File $entrypoint remote rexa -Apk missing.apk -Package invalid -Screenshot screen.png 2>&1)
$remoteExit = $LASTEXITCODE
$remoteText = $remoteRefusal -join "`n"
Report 'mobile.ps1 remote validates the Android package before starting a sandbox' (
    $remoteExit -eq 1 -and $remoteText -match 'Invalid Android package name' -and $remoteText -notmatch 'E2B sandbox|ssh\s+mobile-lab'
) "exit=$remoteExit output=$remoteText"
$entrypointText = Read-Text $entrypoint
Report 'mobile.ps1 remote routes Android testing to the E2B template and retrieves a screenshot' (
    $entrypointText -match "'android-16'" -and $entrypointText -match 'agenthub-screen\.png' -and
    $entrypointText -match 'topResumedActivity=' -and $entrypointText -match 'AGENTHUB_E2B_LAUNCHER'
) 'The E2B Android execution or evidence route is missing.'

# 2. The remote Android worker is gone from the tree and the registry.
$gone = @(
    'references/remote-android.md', 'scripts/worker', 'scripts/Invoke-MobileLabRemote.ps1'
) | Where-Object { Test-Path -LiteralPath (Join-Path $labRoot $_) }
$contract = Get-Content -LiteralPath (Join-Path $repoRoot 'registry/mobile-development.json') -Raw -Encoding UTF8 | ConvertFrom-Json
Report 'the remote Android worker is removed' (
    @($gone).Count -eq 0 -and $null -eq $contract.remoteAndroid
) "still present: $(@($gone) -join ', '); remoteAndroid=$($null -ne $contract.remoteAndroid)"
$retiredTests = @('Test-MobileLabArchiveChunks.ps1', 'Test-MobileLabLaunchUrl.ps1', 'Test-MobileLabMetroStop.ps1', 'Test-MobileLabPreCommandGate.ps1') |
    Where-Object { Test-Path -LiteralPath (Join-Path $repoRoot "tests/$_") }
Report 'the tests of the removed remote worker are removed with it' (@($retiredTests).Count -eq 0) "still present: $(@($retiredTests) -join ', ')"

# 3. Mac lane docs: ondemand-mac first; Daytona Mac needs owner approval; skill points at simple names.
$macPath = Join-Path $labRoot 'references/mac-daytona.md'
$ondemandPath = Join-Path $labRoot 'references/mac.md'
$computePath = Join-Path $labRoot 'references/compute.md'
$mac = if (Test-Path -LiteralPath $macPath) { Read-Text $macPath } else { '' }
$ondemand = if (Test-Path -LiteralPath $ondemandPath) { Read-Text $ondemandPath } else { '' }
$skill = Read-Text (Join-Path $labRoot 'SKILL.md')
Report 'mac.md / mac-daytona.md / compute.md exist and SKILL.md points at them' (
    (Test-Path -LiteralPath $macPath) -and (Test-Path -LiteralPath $ondemandPath) -and (Test-Path -LiteralPath $computePath) -and
    $mac -match '(?i)owner' -and $mac -match '(?i)24h|24-hour' -and $mac -match '(?i)AWS' -and
    $ondemand -match '(?i)ondemand|Mac vendor|per-second' -and $ondemand -match '(?i)Cloudflare' -and
    $skill -match 'references/mac-daytona\.md' -and $skill -match 'references/mac\.md' -and
    -not (Test-Path -LiteralPath (Join-Path $labRoot 'forge/mac')) -and
    -not (Test-Path -LiteralPath (Join-Path $labRoot 'references/forge-mac.md')) -and
    -not (Test-Path -LiteralPath (Join-Path $labRoot 'references/ondemand-mac.md')) -and
    -not (Test-Path -LiteralPath (Join-Path $labRoot 'references/daytona-mac.md'))
) 'Mac lane docs or SKILL links are missing or still use old filenames.'

# 4. No DigitalOcean/forge Mac leftovers outside the mac lane docs.
$forbid = '(?i)forge\.shtrial|/opt/forge|forge guest|retired-do-host|dockurr/macos|/opt/macos/compose'
$macFiles = @('references[\\/]mac\.md$', 'references[\\/]mac-daytona\.md$', 'references[\\/]compute\.md$', 'references[\\/]lab-operations\.md$', 'references[\\/]mobile-mcp\.md$', 'mobile-device-lab[\\/]SKILL\.md$', 'MobileLabGuest\.psm1$', '^mobile\.ps1$') -join '|'
$hits = @(Get-ChildItem -LiteralPath $packageRoot -Recurse -File -Force |
    Where-Object { $_.FullName -notmatch '[\/](node_modules|fixtures)[\/]' } |
    Where-Object { $_.FullName.Substring($packageRoot.Length + 1) -notmatch $macFiles } |
    Where-Object { (Read-Text $_.FullName) -match $forbid } |
    ForEach-Object { $_.FullName.Substring($packageRoot.Length + 1) })
Report 'package has no forge/DigitalOcean Mac leftovers outside mac lane docs' ($hits.Count -eq 0) "files=$($hits -join ',')"

$registryHits = @('registry/mobile-scope.json', 'registry/mcps.json') |
    Where-Object { (Read-Text (Join-Path $repoRoot $_)) -match $forbid }
Report 'the scope and MCP registries do not name forge/DO Mac hosts' (@($registryHits).Count -eq 0) "files=$(@($registryHits) -join ',')"

# 5. The retired local VMware VM refusal points at ondemand-mac (mac.md).
$guestText = Read-Text (Join-Path $labRoot 'scripts/MobileLabGuest.psm1')
Report 'the retired-VM refusal names the ondemand-mac route' (
    $guestText -match 'AGENTHUB_ALLOW_LOCAL_VM' -and $guestText -match 'references/mac\.md'
) 'MobileLabGuest.psm1 omits the ondemand-mac route.'

# 6. The runner kit that served forge is not shipped any more.
$runnerPath = Join-Path $repoRoot 'ci/do-runner'
$runnerFiles = if (Test-Path -LiteralPath $runnerPath) {
    @(Get-ChildItem -LiteralPath $runnerPath -Recurse -File | Where-Object { $_.FullName -notmatch '[\\/]__pycache__[\\/]' })
} else { @() }
Report 'ci/do-runner is removed' (
    @($runnerFiles).Count -eq 0
) 'ci/do-runner still exists.'

if ($failures.Count) {
    Write-Host "`nRESULT: $($reported - $failures.Count) passed, $($failures.Count) failed" -ForegroundColor Red
    exit 1
}
Write-Host "`nRESULT: $reported passed, 0 failed" -ForegroundColor Green
exit 0
