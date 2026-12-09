Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

<#
Set-ContextLimits.py is what keeps every coding host's context settings in line.

Covers:
- the registry: every plugin-only host has a setting or a stated reason, so no host is skipped;
- the script, on a fixture: audit writes nothing, apply sets each format and keeps other keys,
  a second run changes nothing, a '*' key reaches every server, and it backs up before writing;
- secrecy: a string value beside a managed key never reaches the output.
#>

$repoRoot = Split-Path -Parent $PSScriptRoot
$script:passed = 0
$script:failed = @()
function Assert-True([bool]$Condition, [string]$Message) {
    if ($Condition) { $script:passed++ } else { $script:failed += $Message }
}

$registryPath = Join-Path $repoRoot 'registry/context-limits.json'
$registry = Get-Content -LiteralPath $registryPath -Raw -Encoding utf8 | ConvertFrom-Json
$policy = (Get-Content -LiteralPath (Join-Path $repoRoot 'registry/mcps.json') -Raw -Encoding utf8 | ConvertFrom-Json).activationPolicy.pluginOnly
$covered = @($registry.settings.host) + @($registry.noDocumentedSetting.PSObject.Properties.Name)
foreach ($hostName in $policy.hosts.PSObject.Properties.Name) {
    Assert-True ($hostName -in $covered) "host '$hostName' has no context setting and no stated reason"
}
foreach ($row in $registry.settings) {
    Assert-True (-not [string]::IsNullOrWhiteSpace($row.why)) "$($row.host) $($row.key -join '.') has no reason"
    Assert-True (-not [string]::IsNullOrWhiteSpace($row.source)) "$($row.host) $($row.key -join '.') has no source"
}
Assert-True (@($registry.settings | Where-Object {
    $_.host -eq 'cline' -and $_.key[0] -eq 'mcpServers' -and $_.key[-1] -eq 'disabled'
}).Count -eq 0) 'context settings must not change Cline MCP activation'
Assert-True ('tavily' -notin @($registry.removedPlugins.names)) 'Tavily is active and must not be reported as a removed plugin'

$fixture = Join-Path ([IO.Path]::GetTempPath()) "context-limits-$([guid]::NewGuid().ToString('N'))"
New-Item -ItemType Directory -Path $fixture | Out-Null
try {
    $clineDir = Join-Path $fixture '.cline/data/settings'
    New-Item -ItemType Directory -Path $clineDir -Force | Out-Null
    $clineConfig = Join-Path $clineDir 'cline_mcp_settings.json'
    $clineOriginal = '{"mcpServers":{"enabled":{"disabled":false},"deferred":{"disabled":true},"default":{}}}'
    [IO.File]::WriteAllText($clineConfig, $clineOriginal)
    New-Item -ItemType Directory -Path (Join-Path $fixture '.claude'), (Join-Path $fixture '.codex') -Force | Out-Null
    $claudeConfig = Join-Path $fixture '.claude/settings.json'
    [IO.File]::WriteAllText($claudeConfig, '{"model":"owner-model","modelSettings":{"claude-opus-5-5":{"autoCompactWindow":"400k"}}}')
    $codexConfig = Join-Path $fixture '.codex/config.toml'
    [IO.File]::WriteAllText($codexConfig, "model = `"owner-model`"`nmodel_provider = `"owner-provider`"`nmodel_auto_compact_token_limit = 180000`ntool_output_token_limit = 4000`n")
    $realRegistryScript = Join-Path $repoRoot 'scripts/Set-ContextLimits.py'
    $realRegistryApply = @(& python $realRegistryScript --home $fixture --registry $registryPath --apply 2>&1 | ForEach-Object { "$_" })
    Assert-True ($LASTEXITCODE -eq 0) "real registry fixture apply failed: $($realRegistryApply -join ' ')"
    Assert-True ([IO.File]::ReadAllText($clineConfig) -ceq $clineOriginal) 'context apply changed Cline per-server activation state'
    $claudeAfter = [IO.File]::ReadAllText($claudeConfig) | ConvertFrom-Json
    Assert-True ($claudeAfter.model -eq 'owner-model' -and
        $claudeAfter.modelSettings.'claude-opus-5-5'.autoCompactWindow -eq '400k') 'context apply changed Claude model or compaction threshold'
    Assert-True ([IO.File]::ReadAllText($codexConfig) -match 'model_auto_compact_token_limit = 180000' -and
        [IO.File]::ReadAllText($codexConfig) -match 'model_provider = "owner-provider"') 'context apply changed Codex provider or compaction threshold'

    $secret = 'fixture-secret-value-do-not-print'
    New-Item -ItemType Directory -Path (Join-Path $fixture 'a') | Out-Null
    $json = Join-Path $fixture 'a/settings.json'
    $toml = Join-Path $fixture 'a/config.toml'
    $jsonc = Join-Path $fixture 'a/editor.json'
    $mcp = Join-Path $fixture 'a/mcp.json'
    [IO.File]::WriteAllText($json, "{`n  `"apiKey`": `"$secret`",`n  `"models`": { `"m`": { `"window`": 1 } }`n}`n")
    [IO.File]::WriteAllText($toml, "# keep me`nmodel = `"x`"`nlimit = 120000`n`n[table]`ntoken = `"$secret`"`nflag = true`n")
    [IO.File]::WriteAllText($jsonc, "{`n    // keep me`n    `"edit.size`": 12`n}`n")
    [IO.File]::WriteAllText($mcp, "{`n  `"mcpServers`": { `"one`": { `"token`": `"$secret`" }, `"two`": { `"disabled`": false } }`n}`n")

    $rows = @(
        @{ host = 'a'; file = '~/a/settings.json'; format = 'json'; key = @('models', 'm', 'window'); value = 5 }
        @{ host = 'a'; file = '~/a/settings.json'; format = 'json'; key = @('fresh', 'on'); value = $true }
        @{ host = 'b'; file = '~/a/config.toml'; format = 'toml'; key = @('limit'); value = 240000 }
        @{ host = 'b'; file = '~/a/config.toml'; format = 'toml'; key = @('added'); value = 12000 }
        @{ host = 'b'; file = '~/a/config.toml'; format = 'toml'; key = @('table', 'flag'); value = $false }
        @{ host = 'b'; file = '~/a/config.toml'; format = 'toml'; key = @('table', 'other'); value = $false }
        @{ host = 'c'; file = '~/a/editor.json'; format = 'jsonc'; key = @('edit.size'); value = 14 }
        @{ host = 'c'; file = '~/a/editor.json'; format = 'jsonc'; key = @('edit.on'); value = $false }
        @{ host = 'd'; file = '~/a/mcp.json'; format = 'json'; key = @('mcpServers', '*', 'disabled'); value = $true }
        @{ host = 'e'; format = 'user-env'; key = @('FIXTURE_ONLY'); value = '1' }
        @{ host = 'f'; file = '~/a/absent.json'; format = 'json'; key = @('x'); value = 1 }
    )
    $plugins = Join-Path $fixture 'a/plugins.json'
    [IO.File]::WriteAllText($plugins, '{ "enabledPlugins": { "gone@market": true, "kept@market": true, "off@market": false } }')
    $removedPlugins = @{ names = @('gone', 'off'); configs = @(@{ host = 'p'; file = '~/a/plugins.json'; format = 'json'; key = 'enabledPlugins' }) }
    $fixtureRegistry = Join-Path $fixture 'registry.json'
    [IO.File]::WriteAllText($fixtureRegistry, (@{ settings = $rows; removedPlugins = $removedPlugins } | ConvertTo-Json -Depth 6))
    $script = Join-Path $repoRoot 'scripts/Set-ContextLimits.py'
    function Invoke-Limits([string[]]$Extra) {
        return @(& python $script --home $fixture --registry $fixtureRegistry @Extra 2>&1 | ForEach-Object { "$_" })
    }

    $original = Get-Content -LiteralPath $toml -Raw -Encoding utf8
    $audit = Invoke-Limits @()
    Assert-True ($LASTEXITCODE -eq 0) "audit failed: $($audit -join ' ')"
    Assert-True ((Get-Content -LiteralPath $toml -Raw -Encoding utf8) -eq $original) 'audit changed a file'
    Assert-True (($audit -join ' ') -match 'drift') 'audit did not report drift'
    Assert-True (($audit -join ' ') -match 'gone@market: removed plugin is back') 'a removed plugin that returned was not reported'
    Assert-True (($audit -join ' ') -notmatch 'kept@market|off@market') 'only enabled plugins on the removed list are reported'

    $apply = Invoke-Limits @('--apply')
    Assert-True ($LASTEXITCODE -eq 0) "apply failed: $($apply -join ' ')"
    Assert-True ((($audit + $apply) -join ' ') -notmatch $secret) 'a secret beside a managed key reached the output'

    $data = Get-Content -LiteralPath $json -Raw -Encoding utf8 | ConvertFrom-Json
    Assert-True ($data.models.m.window -eq 5 -and $data.fresh.on -eq $true) 'JSON keys not set'
    Assert-True ($data.apiKey -eq $secret) 'JSON lost a neighbouring key'
    $text = Get-Content -LiteralPath $toml -Raw -Encoding utf8
    Assert-True ($text -match '(?m)^limit = 240000') 'TOML key not replaced'
    Assert-True ($text.IndexOf('added = 12000') -lt $text.IndexOf('[table]')) 'TOML key must go before the first table'
    Assert-True ($text -match '# keep me' -and $text.Contains($secret)) 'TOML lost a comment or table'
    Assert-True ($text -match '(?m)^flag = false' -and $text -match '(?m)^other = false') 'TOML table keys not set'
    Assert-True ($text.IndexOf('other = false') -gt $text.IndexOf('[table]')) 'a table key must stay inside its table'
    $editor = Get-Content -LiteralPath $jsonc -Raw -Encoding utf8
    Assert-True ($editor -match '// keep me' -and $editor -match '"edit\.size": 14' -and $editor -match '"edit\.on": false') 'JSONC edit wrong'
    $servers = (Get-Content -LiteralPath $mcp -Raw -Encoding utf8 | ConvertFrom-Json).mcpServers
    Assert-True ($servers.one.disabled -eq $true -and $servers.two.disabled -eq $true) "'*' did not reach every server"
    Assert-True ($servers.one.token -eq $secret) 'a server lost its token'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $fixture 'backups'))) 'apply must not leave backup copies'
    Assert-True (@($apply | Where-Object { $_ -match '^changed .+ sha256 [0-9a-f]{12} -> [0-9a-f]{12}$' }).Count -eq 4) 'each changed file needs its before and after hash'
    Assert-True (($apply -join ' ') -match 'file missing') 'a missing file should be reported'
    Assert-True (($apply -join ' ') -match '\[e\] FIXTURE_ONLY: skipped') 'a fixture run must not touch the user environment'

    $again = Invoke-Limits @('--apply')
    Assert-True (($again -join ' ') -match 'files written=0') 'a second run should change nothing'
    [IO.File]::WriteAllText($plugins, '{ "enabledPlugins": { "kept@market": true } }')
    $again = Invoke-Limits @('--apply')
    Assert-True (($again -join ' ') -notmatch 'drift') 'a second run should report no drift'
} finally {
    Remove-Item -LiteralPath $fixture -Recurse -Force -Confirm:$false
}

# --- CORE-364: versioned hook manifest (registry/hooks.json) and deterministic hook hygiene ---
$hooksManifestPath = Join-Path $repoRoot 'registry/hooks.json'
Assert-True (Test-Path -LiteralPath $hooksManifestPath -PathType Leaf) 'registry/hooks.json manifest is missing'
if (Test-Path -LiteralPath $hooksManifestPath -PathType Leaf) {
    $hooksManifest = Get-Content -LiteralPath $hooksManifestPath -Raw -Encoding utf8 | ConvertFrom-Json
    Assert-True ($hooksManifest.schemaVersion -eq 1) 'registry/hooks.json schemaVersion must be 1'
    Assert-True ($hooksManifest.policy.noSessionStartFullRepoScan -eq $true) 'registry/hooks.json must enforce noSessionStartFullRepoScan=true'
    Assert-True ($hooksManifest.policy.noAutoStartOrScheduledTasks -eq $true) 'registry/hooks.json must enforce noAutoStartOrScheduledTasks=true'
    Assert-True (@($hooksManifest.hooks).Count -ge 1) 'registry/hooks.json must declare at least one canonical hook'
    foreach ($hk in @($hooksManifest.hooks)) {
        foreach ($field in @('id','triggerEvent','canonicalOwner','revision','runtime','launchPath','inputSchema','outputSchema','permissions','sideEffects','timeoutSeconds','recursionAndRetry','failureMode','measuredLatencyMs')) {
            Assert-True ($null -ne $hk.$field -and "$($hk.$field)".Trim().Length -gt 0) "hook '$($hk.id)' missing required CORE-364 field '$field'"
        }
        Assert-True ($hk.sessionStartRepoScan -eq $false) "hook '$($hk.id)' must set sessionStartRepoScan=false"
        Assert-True (Test-Path -LiteralPath (Join-Path $repoRoot ([string]$hk.launchPath)) -PathType Leaf) "hook '$($hk.id)' launchPath missing: $($hk.launchPath)"
    }
}

# Deterministic hook hygiene: Sync-AgentHub.ps1 -Audit must fail when a forbidden
# opencode-console blocking hook or SessionStart full-repo scan is present in a synthetic profile.
$hookFixture = Join-Path ([IO.Path]::GetTempPath()) "hook-hygiene-$([guid]::NewGuid().ToString('N'))"
try {
    $claudeDir = Join-Path $hookFixture '.claude'
    $codexDir = Join-Path $hookFixture '.codex'
    New-Item -ItemType Directory -Path $claudeDir, $codexDir -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $claudeDir 'settings.json'), '{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"opencode-console.exe","onFailure":"block"}]}]}}')
    [IO.File]::WriteAllText((Join-Path $codexDir 'hooks.json'), '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"node check-config-payloads.mjs"}]}]}}')
    $syncAgentHub = Join-Path $repoRoot 'scripts/Sync-AgentHub.ps1'
    $hostExe = (Get-Process -Id $PID).Path
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $hookOut = & $hostExe -NoProfile -File $syncAgentHub -Audit -RegistryRoot $repoRoot -UserProfile $hookFixture -QuietOverlayResolution 2>&1 | Out-String
        $hookExit = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
    Assert-True ($hookExit -ne 0) 'Sync-AgentHub.ps1 -Audit must exit non-zero when forbidden opencode-console or SessionStart scan hooks are present'
    Assert-True ($hookOut -match 'forbidden opencode-console hook detected') 'Sync-AgentHub.ps1 did not flag forbidden opencode-console hook'
    Assert-True ($hookOut -match 'SessionStart hook matches disallowed full-repo-scan pattern') 'Sync-AgentHub.ps1 did not flag disallowed SessionStart full-repo-scan hook'
} finally {
    Remove-Item -LiteralPath $hookFixture -Recurse -Force -Confirm:$false -ErrorAction SilentlyContinue
}

Write-Host "Test-ContextLimits: passed=$script:passed failed=$($script:failed.Count)"
foreach ($failure in $script:failed) { Write-Host "  FAIL: $failure" }
if ($script:failed.Count -gt 0) { exit 1 }
