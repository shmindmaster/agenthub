#Requires -Version 5.1
<#
Behavior test for the plugin-only MCP rule (policy).

Why: the sync used to write every registry server to every host unless that
server was marked plugin-owned, so direct entries came back after each removal.
activationPolicy.pluginOnly in registry/mcps.json flips the default: a listed
host gets no direct entry unless the policy names it with a reason.

Checks that the rule holds in three places:
- the registry: every plugin-only host is real and every exception has a reason;
- the sync: Get-HostMcpEntries, run on a fixture, drops what the policy does not allow;
- the machine: each host's real config holds nothing beyond its allowed entries.
  A missing config file is skipped, so this passes on a machine without the host.

The detector runs on a fixture first, so a clean machine cannot hide a broken check.

Run: pwsh -NoProfile -File tests/Test-PluginOnlyMcp.ps1
#>
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
. (Join-Path $repoRoot 'scripts/lib/McpConfigShape.ps1')
. (Join-Path $repoRoot 'scripts/lib/RegistryOverlay.ps1')
$failures = New-Object System.Collections.Generic.List[string]
$passed = 0

function Assert-True([bool]$Condition, [string]$Message) {
    if ($Condition) { $script:passed++ } else { $script:failures.Add($Message) }
}

$registry = Read-AgentHubRegistryDocument -RepositoryRoot $repoRoot -Name 'mcps.json'
$agents = Get-Content -LiteralPath (Join-Path $repoRoot 'registry/agents.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$agentIds = @($agents.activeAgents.id) + @($agents.inactiveAgents.id)
$policy = $registry.activationPolicy.pluginOnly

# --- registry -----------------------------------------------------------------
Assert-True ($null -ne $policy) 'activationPolicy.pluginOnly is missing'
foreach ($hostEntry in $policy.hosts.PSObject.Properties) {
    Assert-True ($hostEntry.Name -in $agentIds) "pluginOnly names unknown host '$($hostEntry.Name)'"
    foreach ($allowed in $hostEntry.Value.PSObject.Properties) {
        Assert-True (-not [string]::IsNullOrWhiteSpace([string]$allowed.Value)) "$($hostEntry.Name)/$($allowed.Name) has no reason"
    }
}
foreach ($named in 'claude', 'codex', 'cursor', 'grok', 'factory', 'antigravity', 'copilot', 'vscode-insiders', 'cline', 'opencode', 'amp', 'devin', 'kilo', 'mimo-code') {
    Assert-True ($null -ne $policy.hosts.PSObject.Properties[$named]) "coding host '$named' is not plugin-only"
}

$overlayScratch = Join-Path ([IO.Path]::GetTempPath()) ('mcp-overlay-policy-' + [guid]::NewGuid().ToString('N'))
$previousOverlay = $env:AGENTHUB_OVERLAY
try {
    New-Item -ItemType Directory -Path (Join-Path $overlayScratch 'privacy') -Force | Out-Null
    @'
{
  "mcpServers": [],
  "activationPolicy": {
    "pluginOnly": {
      "hosts": {
        "claude": {
          "parallel": "overlay reason wins",
          "owner-direct": "owner-configured direct entry"
        },
        "zcode": {
          "owner-direct": "owner-configured direct entry"
        }
      }
    }
  }
}
'@ | Set-Content -LiteralPath (Join-Path $overlayScratch 'privacy\mcps.json') -Encoding UTF8 -NoNewline
    $publicDocument = [pscustomobject]@{
        schemaVersion = 6
        mcpServers = @()
        activationPolicy = [pscustomobject]@{
            preferenceOrder = @('shared-remote', 'on-demand-local')
            pluginOnly = [pscustomobject]@{
                hosts = [pscustomobject]@{
                    claude = [pscustomobject]@{ parallel = 'public reason' }
                }
            }
        }
    }
    $env:AGENTHUB_OVERLAY = $overlayScratch
    $merged = Merge-AgentHubRegistryOverlay -Document $publicDocument -Name 'mcps.json' -RepositoryRoot $repoRoot
    Assert-True ($merged.activationPolicy.pluginOnly.hosts.claude.parallel -eq 'overlay reason wins') 'overlay pluginOnly reason did not replace the public reason for the same host and key'
    Assert-True ($merged.activationPolicy.pluginOnly.hosts.claude.'owner-direct' -eq 'owner-configured direct entry') 'overlay pluginOnly entry did not merge into an existing host'
    Assert-True ($merged.activationPolicy.pluginOnly.hosts.zcode.'owner-direct' -eq 'owner-configured direct entry') 'overlay pluginOnly entry did not add a missing host'
    Assert-True (($merged.activationPolicy.preferenceOrder -join ',') -eq 'shared-remote,on-demand-local') 'pluginOnly overlay merge dropped activationPolicy.preferenceOrder'

    @'
{
  "maintainerSharedSkills": {
    "skills": [
      {
        "name": "sample-skill",
        "kind": "mirror",
        "sourcePath": "C:/private/canonical",
        "files": [ "SKILL.md" ],
        "reason": "overlay reason wins"
      },
      {
        "name": "added-skill",
        "kind": "home-canonical",
        "reason": "overlay addition"
      }
    ]
  }
}
'@ | Set-Content -LiteralPath (Join-Path $overlayScratch 'privacy\native-connectors.json') -Encoding UTF8 -NoNewline
    $publicConnectors = [pscustomobject]@{
        schemaVersion = 1
        managedMarketplaces = @()
        maintainerSharedSkills = [pscustomobject]@{
            policy = 'public policy stays'
            skills = @(
                [pscustomobject]@{ name = 'sample-skill'; kind = 'home-canonical'; reason = 'public reason' }
            )
        }
    }
    $mergedConnectors = Merge-AgentHubRegistryOverlay -Document $publicConnectors -Name 'native-connectors.json' -RepositoryRoot $repoRoot
    $sampleSkill = @($mergedConnectors.maintainerSharedSkills.skills | Where-Object { $_.name -eq 'sample-skill' } | Select-Object -First 1)[0]
    $addedSkill = @($mergedConnectors.maintainerSharedSkills.skills | Where-Object { $_.name -eq 'added-skill' } | Select-Object -First 1)[0]
    Assert-True ($sampleSkill.kind -eq 'mirror' -and $sampleSkill.sourcePath -eq 'C:/private/canonical' -and $sampleSkill.reason -eq 'overlay reason wins') 'overlay maintainer shared-skill row did not replace the same-name public row'
    Assert-True ($null -ne $addedSkill -and $addedSkill.kind -eq 'home-canonical') 'overlay maintainer shared-skill row did not add a missing name'
    Assert-True ($mergedConnectors.maintainerSharedSkills.policy -eq 'public policy stays') 'maintainer shared-skill overlay merge dropped the public policy'
} finally {
    if ($null -eq $previousOverlay) { Remove-Item Env:AGENTHUB_OVERLAY -ErrorAction SilentlyContinue }
    else { $env:AGENTHUB_OVERLAY = $previousOverlay }
    if (Test-Path -LiteralPath $overlayScratch) { Remove-Item -LiteralPath $overlayScratch -Recurse -Force -ErrorAction SilentlyContinue }
}

# --- sync: run the real function on a fixture ---------------------------------
$syncPath = Join-Path $repoRoot 'scripts/Sync-AgentHub.ps1'
$tokens = $null; $errors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($syncPath, [ref]$tokens, [ref]$errors)
$functionAst = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Get-HostMcpEntries' }, $true)
Assert-True ($null -ne $functionAst) 'Get-HostMcpEntries not found in Sync-AgentHub.ps1'
if ($functionAst) {
    function Resolve-McpAliasKey([string]$Key) { return $Key }
    function ConvertTo-Hashtable($Value) { return $Value }
    Invoke-Expression $functionAst.Extent.Text
    $base = @{ alpha = @{ url = 'https://a.example' }; beta = @{ url = 'https://b.example' } }
    $common = @{ HostId = 'fixture'; BaseEntries = $base; HostAllowlist = @{}; HostConfigOverrides = @{}; PluginProvidedByHost = @{}; GatewayPlan = $null }
    $open = Get-HostMcpEntries @common
    Assert-True ($open.Count -eq 2) 'a host outside the policy should keep every entry'
    $none = Get-HostMcpEntries @common -PluginOnlyAllowed ([string[]]@())
    Assert-True ($none.Count -eq 0) 'a plugin-only host with no exceptions should get no direct entry'
    $one = Get-HostMcpEntries @common -PluginOnlyAllowed ([string[]]@('beta'))
    Assert-True ($one.Count -eq 1 -and $one.ContainsKey('beta')) 'a plugin-only host should get only its allowed entry'
}

# Verify the exact references sent to hosts that expand the same token differently.
# Hosted bearer-token MCP fixture. The registry row itself lives in the private overlay
# (privacy/mcps.json); the sync engine still migrates its retired key, so the writers are
# exercised against the same shape here.
$docwise = [pscustomobject]@{
    transport = 'http'
    url = 'https://docwise.invalid/mcp'
    headers = [pscustomobject]@{ Authorization = 'Bearer ${env:DOCWISE_MCP_TOKEN}' }
    hostConfigOverrides = [pscustomobject]@{
        cursor = [pscustomobject]@{ headerEnvStyle = 'native' }
        copilot = [pscustomobject]@{ tools = @('search_docs', 'get_document', 'index_status') }
    }
}
foreach ($name in 'Convert-McpEnvironmentReference', 'Convert-McpStringMapEnvironmentReferences', 'ConvertTo-HostEnvironmentReference', 'ConvertTo-CursorMcpEntry', 'ConvertTo-CopilotMcpEntry', 'ConvertTo-AmpMcpEntry', 'ConvertTo-OpenCodeEnvReferences', 'ConvertTo-OpenCodeMcpEntry') {
    $helperAst = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
    Assert-True ($null -ne $helperAst) "$name not found in Sync-AgentHub.ps1"
    if ($helperAst) { Invoke-Expression $helperAst.Extent.Text }
}
$hostedDocwise = @{ type = $docwise.transport; url = $docwise.url; headers = @{ Authorization = $docwise.headers.Authorization } }
$hostedDocwise.headerEnvStyle = $docwise.hostConfigOverrides.cursor.headerEnvStyle
$cursorDocwise = ConvertTo-CursorMcpEntry $hostedDocwise
Assert-True ($cursorDocwise.headers.Authorization -ceq 'Bearer ${env:DOCWISE_MCP_TOKEN}') 'Cursor must use its environment reference for DocWise'
$hostedDocwise.tools = @($docwise.hostConfigOverrides.copilot.tools)
$copilotDocwise = ConvertTo-CopilotMcpEntry $hostedDocwise
Assert-True ($copilotDocwise.headers.Authorization -ceq 'Bearer ${DOCWISE_MCP_TOKEN}') 'Copilot must use its environment reference for DocWise'
Assert-True (($copilotDocwise.tools -join ',') -eq 'search_docs,get_document,index_status') 'Copilot must expose the hosted DocWise read tools'
$openCodeDocwise = ConvertTo-OpenCodeMcpEntry $hostedDocwise
Assert-True ($openCodeDocwise.headers.Authorization -ceq 'Bearer {env:DOCWISE_MCP_TOKEN}' -and $openCodeDocwise.oauth -eq $false) 'OpenCode must use its environment reference for DocWise and skip OAuth'
$ampDocwise = ConvertTo-AmpMcpEntry $hostedDocwise
Assert-True ($ampDocwise.headers.Authorization -ceq 'Bearer ${DOCWISE_MCP_TOKEN}') 'Amp must use its environment reference for DocWise'
$grokHeader = ConvertTo-HostEnvironmentReference -Value $docwise.headers.Authorization -TargetHost grok
Assert-True ($grokHeader -ceq 'Bearer ${DOCWISE_MCP_TOKEN}') 'Grok Build must use its environment reference for DocWise'

# A disabled entry is a host's off switch for a plugin server, so the sync must leave it in place.
foreach ($name in 'Test-McpEntryDisabled', 'Remove-McpTargetKeys') {
    $helperAst = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
    Assert-True ($null -ne $helperAst) "$name not found in Sync-AgentHub.ps1"
    if ($helperAst) { Invoke-Expression $helperAst.Extent.Text }
}
if (Get-Command Remove-McpTargetKeys -ErrorAction SilentlyContinue) {
    function Get-McpAliasesForCanonicalKey([string]$Key) { return @() }
    $switches = @{ live = @{ url = 'https://a.example' }; off = @{ disabled = $true } }
    $kept = Remove-McpTargetKeys -Target $switches -Keys @('live', 'off')
    Assert-True ((@($kept.Keys) -join ',') -eq 'off') 'the sync removed a disabled entry, which starts that plugin server again'
}

# Exercise the real user-profile writers, including collisions and repeat sync.
foreach ($name in 'ConvertTo-Hashtable', 'ConvertTo-StableJsonObject', 'Get-StableJsonString', 'Resolve-McpAliasKey', 'Get-McpAliasesForCanonicalKey', 'Normalize-McpTargetKeys', 'Test-McpEntryDisabled', 'Remove-McpTargetKeys', 'Resolve-McpWriteStatus', 'Write-Utf8NoBom', 'Get-FileHash256', 'Get-CodexMcpSectionPattern', 'Test-LegacyMcpUrl', 'ConvertTo-TomlString', 'Sync-HostMcp-ConvertedJsonFile', 'Sync-HostMcp-Grok') {
    $helperAst = $ast.Find({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
    Assert-True ($null -ne $helperAst) "fixture helper $name missing"
    if ($helperAst) { Invoke-Expression $helperAst.Extent.Text }
}
$script:mcpMigrationAliases = @{}
$script:mcpLegacyUrls = @{ 'docwise-remote' = @('https://docwise.invalid/mcp') }
$script:state = @{ managedFiles = @{} }
$fixtureDir = Join-Path ([IO.Path]::GetTempPath()) ('docwise-writer-' + [guid]::NewGuid())
$cursorPath = Join-Path $fixtureDir 'cursor.json'
$grokPath = Join-Path $fixtureDir 'grok.toml'
try {
    New-Item -ItemType Directory -Path $fixtureDir | Out-Null
    $canonical = @{ 'docwise-remote' = $hostedDocwise }
    $legacyUrl = 'https://docwise.invalid/mcp'
    $cursorInput = @{ mcpServers = @{ docwise = @{ url = $legacyUrl; disabled = $true }; 'docwise-remote' = @{ url = $docwise.url } } }
    [IO.File]::WriteAllText($cursorPath, ($cursorInput | ConvertTo-Json -Depth 8))
    $null = Sync-HostMcp-ConvertedJsonFile -Path $cursorPath -McpEntries $canonical -Converter ${function:ConvertTo-CursorMcpEntry} -ReplaceExistingEntries
    $cursorResult = Get-Content -LiteralPath $cursorPath -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-True ($null -eq $cursorResult.mcpServers.PSObject.Properties['docwise'] -and $cursorResult.mcpServers.'docwise-remote'.disabled -eq $true -and $cursorResult.mcpServers.'docwise-remote'.url -eq $docwise.url) 'Cursor must collapse the retired hosted route and preserve its disabled preference'
    $localInput = @{ mcpServers = @{ docwise = @{ command = 'local-docwise' } } }
    [IO.File]::WriteAllText($cursorPath, ($localInput | ConvertTo-Json -Depth 8))
    $null = Sync-HostMcp-ConvertedJsonFile -Path $cursorPath -McpEntries $canonical -Converter ${function:ConvertTo-CursorMcpEntry} -ReplaceExistingEntries
    $cursorResult = Get-Content -LiteralPath $cursorPath -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-True ($cursorResult.mcpServers.docwise.command -eq 'local-docwise') 'Cursor must retain an unrelated local docwise server'
    [IO.File]::WriteAllText($cursorPath, '{"mcpServers":{"docwise":null,"docwise-remote":null}}')
    $null = Sync-HostMcp-ConvertedJsonFile -Path $cursorPath -McpEntries $canonical -Converter ${function:ConvertTo-CursorMcpEntry} -ReplaceExistingEntries
    $cursorResult = Get-Content -LiteralPath $cursorPath -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-True ($cursorResult.mcpServers.'docwise-remote'.url -eq $docwise.url) 'Malformed legacy or canonical Cursor entries must not block sync'
    $grokInput = "[mcp_servers.docwise]`nurl = `"$legacyUrl`"`nenabled = false`n`n[mcp_servers.docwise-remote]`nurl = `"$($docwise.url)`"`n"
    [IO.File]::WriteAllText($grokPath, $grokInput)
    $agent = @{ nativePaths = @{ config = $grokPath } }
    $null = Sync-HostMcp-Grok -Agent $agent -Mcps $canonical
    $first = Get-Content -LiteralPath $grokPath -Raw -Encoding UTF8
    $null = Sync-HostMcp-Grok -Agent $agent -Mcps $canonical
    $second = Get-Content -LiteralPath $grokPath -Raw -Encoding UTF8
    Assert-True ($first -notmatch '(?m)^\[mcp_servers\.docwise\]$' -and $first -match '(?m)^enabled = false$' -and $first -match [regex]::Escape($docwise.url) -and $second -eq $first) 'Grok must collapse the retired route, retain disabled, and remain stable on resync'
    Assert-True ($second.Contains('Bearer ${DOCWISE_MCP_TOKEN}')) 'The Grok writer must preserve the credential reference on resync'
    [IO.File]::WriteAllText($grokPath, "[mcp_servers.docwise]`ncommand = `"local-docwise`"`n")
    $null = Sync-HostMcp-Grok -Agent $agent -Mcps $canonical
    Assert-True ((Get-Content -LiteralPath $grokPath -Raw -Encoding UTF8) -match '(?m)^\[mcp_servers\.docwise\]$') 'Grok must retain an unrelated local docwise server'
} finally {
    Remove-Item -LiteralPath $cursorPath, $grokPath -Force -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $fixtureDir) { [IO.Directory]::Delete($fixtureDir) }
}

# --- machine ------------------------------------------------------------------
function Get-JsonKeys([string]$Path, [string]$Property) {
    $data = Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json
    $node = $data.PSObject.Properties[$Property]
    if (-not $node -or $null -eq $node.Value) { return @() }
    # A disabled entry is how Devin and Antigravity switch a plugin's server off. It runs nothing.
    $entries = @($node.Value.PSObject.Properties)
    if ($Property -eq 'mcp' -and (Test-OpenCodeNativeMcpCatalog $node.Value.servers)) {
        $entries = @($entries | Where-Object Name -ne 'servers') + @($node.Value.servers.PSObject.Properties)
    }
    return @($entries | Where-Object { $_.Value.disabled -ne $true -and $_.Value.enabled -ne $false } | ForEach-Object Name)
}

function Get-TomlKeys([string]$Path) {
    return @(Select-String -LiteralPath $Path -Pattern '^\[mcp_servers\.([^.\]]+)\]\s*$' | ForEach-Object { $_.Matches[0].Groups[1].Value })
}

function Get-Disallowed([string[]]$Actual, [string[]]$Allowed) {
    return @($Actual | Where-Object { $_ -and $_ -notin $Allowed })
}

$found = @(Get-Disallowed -Actual @('node_repl', 'context7') -Allowed @('node_repl'))
Assert-True ($found.Count -eq 1 -and $found[0] -eq 'context7') 'the detector missed a stray entry on its fixture'
$jsonFixture = Join-Path ([IO.Path]::GetTempPath()) "plugin-only-$PID.json"
try {
    Set-Content -LiteralPath $jsonFixture -Value '{"mcpServers":{"off":{"disabled":true},"also-off":{"enabled":false},"on":{"url":"x"}}}'
    Assert-True ((@(Get-JsonKeys $jsonFixture 'mcpServers') -join ',') -eq 'on') 'the JSON reader should skip a disabled server and keep a live one'
    Set-Content -LiteralPath $jsonFixture -Value '{"mcp":{"legacy":{"url":"x"},"servers":{"browse":{"type":"local"},"off":{"disabled":true},"servers":{"url":"x"}}}}'
    Assert-True ((@(Get-JsonKeys $jsonFixture 'mcp') | Sort-Object) -join ',' -eq 'browse,legacy,servers') 'the OpenCode reader should inspect nested servers and legacy entries without treating the container as a server'
} finally {
    Remove-Item -LiteralPath $jsonFixture -Force -ErrorAction SilentlyContinue
}
$tomlFixture = Join-Path ([IO.Path]::GetTempPath()) "plugin-only-$PID.toml"
try {
    Set-Content -LiteralPath $tomlFixture -Value "[mcp_servers.stray]`nurl = 'x'`n[mcp_servers.stray.env]`nA = 'b'`n"
    Assert-True ((@(Get-TomlKeys $tomlFixture) -join ',') -eq 'stray') 'the TOML reader missed a server on its fixture'
} finally {
    Remove-Item -LiteralPath $tomlFixture -Force -ErrorAction SilentlyContinue
}

$userHome = [Environment]::GetFolderPath('UserProfile')
$roaming = [Environment]::GetFolderPath('ApplicationData', 'DoNotVerify')
$targets = @(
    @{ HostId = 'claude'; Path = (Join-Path $userHome '.claude.json'); Reader = { param($p) Get-JsonKeys $p 'mcpServers' } }
    @{ HostId = 'codex'; Path = (Join-Path $userHome '.codex/config.toml'); Reader = { param($p) Get-TomlKeys $p } }
    @{ HostId = 'grok'; Path = (Join-Path $userHome '.grok/config.toml'); Reader = { param($p) Get-TomlKeys $p } }
    @{ HostId = 'cursor'; Path = (Join-Path $userHome '.cursor/mcp.json'); Reader = { param($p) Get-JsonKeys $p 'mcpServers' } }
    @{ HostId = 'factory'; Path = (Join-Path $userHome '.factory/mcp.json'); Reader = { param($p) Get-JsonKeys $p 'mcpServers' } }
    @{ HostId = 'antigravity'; Path = (Join-Path $userHome '.gemini/config/mcp_config.json'); Reader = { param($p) Get-JsonKeys $p 'mcpServers' } }
    @{ HostId = 'antigravity'; Path = (Join-Path $userHome '.gemini/antigravity/mcp_config.json'); Reader = { param($p) Get-JsonKeys $p 'mcpServers' } }
    @{ HostId = 'copilot'; Path = (Join-Path $userHome '.copilot/mcp-config.json'); Reader = { param($p) Get-JsonKeys $p 'mcpServers' } }
    @{ HostId = 'cline'; Path = (Join-Path $userHome '.cline/data/settings/cline_mcp_settings.json'); Reader = { param($p) Get-JsonKeys $p 'mcpServers' } }
    @{ HostId = 'cline'; Path = (Join-Path $roaming 'Code - Insiders/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json'); Reader = { param($p) Get-JsonKeys $p 'mcpServers' } }
    @{ HostId = 'opencode'; Path = (Join-Path $userHome '.config/opencode/opencode.json'); Reader = { param($p) Get-JsonKeys $p 'mcp' } }
    @{ HostId = 'vscode-insiders'; Path = (Join-Path $roaming 'Code - Insiders/User/mcp.json'); Reader = { param($p) Get-JsonKeys $p 'servers' } }
    @{ HostId = 'amp'; Path = (Join-Path $userHome '.config/amp/settings.json'); Reader = { param($p) Get-JsonKeys $p 'amp.mcpServers' } }
    @{ HostId = 'devin'; Path = (Join-Path $roaming 'devin/mcp_config.json'); Reader = { param($p) Get-JsonKeys $p 'mcpServers' } }
    @{ HostId = 'kilo'; Path = (Join-Path $userHome '.config/kilo/config.json'); Reader = { param($p) Get-JsonKeys $p 'mcp' } }
    @{ HostId = 'kilo'; Path = (Join-Path $userHome '.config/kilo/kilo.jsonc'); Reader = { param($p) Get-JsonKeys $p 'mcp' } }
    @{ HostId = 'mimo-code'; Path = (Join-Path $userHome '.config/mimocode/mimocode.jsonc'); Reader = { param($p) Get-JsonKeys $p 'mcp' } }
    @{ HostId = 'mimo-code'; Path = (Join-Path $userHome '.config/mimocode/config.json'); Reader = { param($p) Get-JsonKeys $p 'mcp' } }
)

$checked = 0
foreach ($target in $targets) {
    if (-not (Test-Path -LiteralPath $target.Path)) { continue }
    $checked++
    $allowed = @($policy.hosts.PSObject.Properties[$target.HostId].Value.PSObject.Properties.Name)
    try { $actual = @(& $target.Reader $target.Path) } catch { Assert-True $false "$($target.HostId): MCP config at $($target.Path) failed to parse"; continue }
    $stray = @(Get-Disallowed -Actual $actual -Allowed $allowed)
    Assert-True ($stray.Count -eq 0) "$($target.HostId): direct MCP entries outside the policy in $($target.Path): $($stray -join ', ')"
}

# Hook files outside a plugin run on every tool call and nothing in a plugin list shows them.
foreach ($strayHook in (Join-Path $userHome '.cursor/hooks.json'), (Join-Path $userHome '.grok/hooks/repowise.json')) {
    Assert-True (-not (Test-Path -LiteralPath $strayHook)) "a hook file outside any plugin is back: $strayHook"
}

# Receipt-verified vendor skills and overlay-declared maintainer skills are
# permitted. All other loose entries still fail the check.
. (Join-Path $repoRoot 'scripts/lib/SharedSkillOwnership.ps1')
$nativeConnectors = Read-AgentHubRegistryDocument -RepositoryRoot $repoRoot -Name 'native-connectors.json'
foreach ($row in @($nativeConnectors.maintainerSharedSkills.skills)) {
    Assert-True (-not [string]::IsNullOrWhiteSpace([string]$row.name) -and [string]$row.name -notmatch '[\\/]') "maintainerSharedSkills has an invalid skill name '$($row.name)'"
    Assert-True ([string]$row.kind -in @('mirror', 'home-canonical')) "maintainerSharedSkills/$($row.name) has invalid kind '$($row.kind)'"
    Assert-True (-not [string]::IsNullOrWhiteSpace([string]$row.reason)) "maintainerSharedSkills/$($row.name) has no reason"
    if ([string]$row.kind -eq 'mirror') {
        Assert-True (-not [string]::IsNullOrWhiteSpace([string]$row.sourcePath) -and $null -ne $row.files -and @($row.files).Count -gt 0) "maintainerSharedSkills/$($row.name) mirror lacks a sourcePath or files"
    }
}
$loose = @(Get-UnmanagedSharedSkills -UserProfile $userHome -NativeConnectors $nativeConnectors)
Assert-True ($loose.Count -eq 0) "~/.agents/skills has unmanaged loose entries: $($loose.Name -join ', ')"

Write-Host "Test-PluginOnlyMcp: passed=$passed failed=$($failures.Count) configsChecked=$checked"
if ($failures.Count -gt 0) {
    $failures | ForEach-Object { Write-Host "  FAIL: $_" }
    exit 1
}
exit 0
