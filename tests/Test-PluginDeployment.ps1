#Requires -Version 7
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$testRoot = [IO.Directory]::CreateTempSubdirectory('agenthub-plugin-audit-')
try {
    $cli = Join-Path $root 'scripts/AgentHub.ps1'
    $output = & pwsh -NoProfile -File $cli plugins -RepositoryRoot $root -UserProfile $testRoot.FullName -HostId amp -PluginId ah-funding -Json
    if ($LASTEXITCODE) { throw "Plugin audit failed: $output" }
    $report = $output | ConvertFrom-Json
    if ($report.mode -ne 'audit' -or @($report.mappings).Count -ne 1) { throw 'Expected one audit row' }
    $row = $report.mappings[0]
    if ($row.host -ne 'amp' -or $row.plugin -ne 'ah-funding' -or $row.status -ne 'missing' -or -not $row.expected) { throw 'Incorrect filtered row' }
    if (@(Get-ChildItem $testRoot.FullName -Force).Count) { throw 'Read-only audit created files' }
    & pwsh -NoProfile -File $cli plugins -RepositoryRoot $root -UserProfile $testRoot.FullName -HostId amp -PluginId ah-funding -Apply *> $null
    if ($LASTEXITCODE -eq 0 -or @(Get-ChildItem $testRoot.FullName -Force).Count) { throw 'Apply accepted an unpublished checkout or alternate profile' }
    & pwsh -NoProfile -File $cli plugins -RepositoryRoot $root -UserProfile $testRoot.FullName -HostId invalid-host -Json *> $null
    if ($LASTEXITCODE -eq 0) { throw 'Unknown host filter reported success' }
    $tokens = $null
    $parseErrors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile((Join-Path $root 'scripts/Sync-Plugins.ps1'), [ref]$tokens, [ref]$parseErrors)
    if ($parseErrors.Count) { throw 'Plugin script has parse errors' }
    $function = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Test-SkillCopy' }, $true)
    Invoke-Expression $function.Extent.Text
    . (Join-Path $root 'scripts/RegistryContentHash.ps1')
    function Get-AgentHubGitTrackedRelativeFiles([string]$Path) { return @('skills/example/SKILL.md', 'scripts/example.ps1', 'mcp.json', 'agents/reviewer.md') }
    $source = Join-Path $testRoot.FullName 'source'
    $installed = Join-Path $testRoot.FullName 'installed'
    foreach ($tree in $source,$installed) {
        [void][IO.Directory]::CreateDirectory((Join-Path $tree 'skills/example'))
        [void][IO.Directory]::CreateDirectory((Join-Path $tree 'scripts'))
        [void][IO.Directory]::CreateDirectory((Join-Path $tree 'agents'))
        [IO.File]::WriteAllText((Join-Path $tree 'skills/example/SKILL.md'), '# Synthetic workflow')
        [IO.File]::WriteAllText((Join-Path $tree 'scripts/example.ps1'), 'Write-Output 1')
        [IO.File]::WriteAllText((Join-Path $tree 'mcp.json'), '{"mcpServers":{}}')
        [IO.File]::WriteAllText((Join-Path $tree 'agents/reviewer.md'), '# Synthetic reviewer')
    }
    if (-not (Test-SkillCopy $source $installed)) { throw 'Matching copy was marked stale' }
    [IO.File]::WriteAllText((Join-Path $installed 'scripts/example.ps1'), 'Write-Output 2')
    if (Test-SkillCopy $source $installed) { throw 'Script drift at the same version was ignored' }
    [IO.File]::WriteAllText((Join-Path $installed 'scripts/example.ps1'), 'Write-Output 1')
    [void][IO.Directory]::CreateDirectory((Join-Path $installed 'skills/obsolete'))
    [IO.File]::WriteAllText((Join-Path $installed 'skills/obsolete/SKILL.md'), '# Obsolete')
    if (Test-SkillCopy $source $installed) { throw 'An obsolete skill was ignored' }
    [IO.File]::Delete((Join-Path $installed 'skills/obsolete/SKILL.md'))
    [IO.Directory]::Delete((Join-Path $installed 'skills/obsolete'))
    [IO.File]::WriteAllText((Join-Path $installed 'mcp.json'), '{"mcpServers":{"foreign":{}}}')
    if (Test-SkillCopy $source $installed) { throw 'Root MCP drift was ignored' }
    [IO.File]::WriteAllText((Join-Path $installed 'mcp.json'), '{"mcpServers":{}}')
    [IO.File]::Delete((Join-Path $installed 'agents/reviewer.md'))
    if (Test-SkillCopy $source $installed) { throw 'Missing shared reviewer was ignored' }
    [IO.File]::WriteAllText((Join-Path $installed 'agents/reviewer.md'), '# Synthetic reviewer')

    # The mobile plugin is loaded by different native hosts. Both manifest
    # formats and the executable they reference must stay in sync even when
    # the plugin version does not change.
    function Get-AgentHubGitTrackedRelativeFiles([string]$Path) {
        return @('skills/example/SKILL.md', 'scripts/launch-pinned-mcp.mjs', 'mcp.json', '.mcp.json')
    }
    foreach ($tree in $source, $installed) {
        [IO.File]::WriteAllText((Join-Path $tree '.mcp.json'), '{"mcpServers":{"mobile":{}}}')
        [IO.File]::WriteAllText((Join-Path $tree 'scripts/launch-pinned-mcp.mjs'), 'export const pinned = true;')
    }
    foreach ($hostName in 'claude', 'codex', 'cursor', 'grok') {
        if (-not (Test-SkillCopy $source $installed $hostName)) { throw "Matching mobile package was marked stale on $hostName" }
        foreach ($relative in 'mcp.json', '.mcp.json', 'scripts/launch-pinned-mcp.mjs') {
            $path = Join-Path $installed $relative
            $original = [IO.File]::ReadAllText($path)
            [IO.File]::WriteAllText($path, 'changed')
            if (Test-SkillCopy $source $installed $hostName) { throw "$hostName ignored changed $relative" }
            [IO.File]::Delete($path)
            if (Test-SkillCopy $source $installed $hostName) { throw "$hostName ignored missing $relative" }
            [IO.File]::WriteAllText($path, $original)
        }
    }

    & {
        foreach ($name in 'Get-RowNativeHost', 'Set-PluginStatus') {
            $definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
            Invoke-Expression $definition.Extent.Text
        }
        $live = $false
        $blockedRoutes = @{}
        function Get-PluginObservation($Row, [switch]$Fresh) { return $script:mobileObservation }
        foreach ($hostName in 'claude', 'codex', 'cursor', 'grok') {
            $row = [pscustomobject]@{
                host=$hostName; nativeOwnerHost=$hostName; capability='mobile-development'
                route='native-plugin-installed'; expected='2.0.0'; source=$source
                observed=$null; previousPath=$null; status=$null; detail=$null
            }
            $script:mobileObservation = @{ version='1.0.0'; path=$installed; status=$null; detail=$null }
            Set-PluginStatus $row
            if ($row.status -ne 'drift' -or $row.detail -notmatch 'version') { throw "$hostName failed to report an upgrade" }
            $script:mobileObservation.version = '2.0.0'
            Set-PluginStatus $row
            if ($row.status -ne 'current') { throw "$hostName rejected an up-to-date mobile package" }
            [IO.File]::WriteAllText((Join-Path $installed '.mcp.json'), '{"changed":true}')
            Set-PluginStatus $row
            if ($row.status -ne 'drift' -or $row.detail -notmatch 'content') { throw "$hostName failed to report same-version content drift" }
            [IO.File]::WriteAllText((Join-Path $installed '.mcp.json'), '{"mcpServers":{"mobile":{}}}')
        }
    }

    & {
        foreach ($name in 'Get-RowNativeHost', 'Read-Document', 'Initialize-MobilePluginMcp') {
            $definition = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
            Invoke-Expression $definition.Extent.Text
        }
        $script:prewarmedPackages = @()
        function Invoke-MobileMcpPackagePrewarm([string]$Launcher, [string]$Package) {
            $script:prewarmedPackages += $Package
            if ($script:failPrewarm -eq $Package) { throw 'Synthetic installation failure.' }
        }
        $manifestText = '{"mcpServers":{"appium-mobile":{"args":["appium-mcp@1.2.3"]},"mobile-mcp":{"args":["@mobilenext/mobile-mcp@4.5.6"]}}}'
        [IO.File]::WriteAllText((Join-Path $source 'mcp.json'), $manifestText)
        [IO.File]::WriteAllText((Join-Path $source '.mcp.json'), $manifestText)
        $rows = @('claude', 'codex', 'cursor', 'grok') | ForEach-Object {
            [pscustomobject]@{ host=$_; nativeOwnerHost=$_; capability='mobile-development'; route='native-plugin-installed'; status='drift'; source=$source }
        }
        Initialize-MobilePluginMcp $rows
        if (($script:prewarmedPackages -join ',') -ne 'appium-mcp@1.2.3,@mobilenext/mobile-mcp@4.5.6') {
            throw 'Mobile plugin preflight must install each exact pin once for all selected hosts.'
        }
        $script:prewarmedPackages = @()
        foreach ($row in $rows) { $row.status = 'current' }
        Initialize-MobilePluginMcp $rows
        if ($script:prewarmedPackages.Count) { throw 'A current plugin triggered package prewarming.' }
        $rows[0].status = 'drift'
        $script:failPrewarm = 'appium-mcp@1.2.3'
        $failedAsExpected = $false
        try { Initialize-MobilePluginMcp $rows } catch { $failedAsExpected = $_.Exception.Message -eq 'Synthetic installation failure.' }
        if (-not $failedAsExpected -or $rows[0].status -ne 'drift') { throw 'A failed preflight altered the existing plugin status.' }
        $script:failPrewarm = $null
        [IO.File]::WriteAllText((Join-Path $source '.mcp.json'), $manifestText.Replace('appium-mcp@1.2.3', 'appium-mcp@1.2.4'))
        $failedAsExpected = $false
        try { Initialize-MobilePluginMcp $rows } catch { $failedAsExpected = $_.Exception.Message -match 'consistent exact pin' }
        if (-not $failedAsExpected) { throw 'A mismatched pin passed the mobile plugin preflight.' }
        [IO.File]::WriteAllText((Join-Path $source 'mcp.json'), '{"mcpServers":{}}')
        [IO.File]::WriteAllText((Join-Path $source '.mcp.json'), '{"mcpServers":{"mobile":{}}}')
    }

    function Get-AgentHubGitTrackedRelativeFiles([string]$Path) { return @('skills/example/SKILL.md', '.mcp.json', 'mcp_config.json', 'agents/reviewer.md') }
    [IO.File]::WriteAllText((Join-Path $source '.mcp.json'), "{`n  `"mcpServers`": {`n    `"synthetic`": { `"command`": `"pyw`" }`n  }`n}")
    [IO.File]::WriteAllText((Join-Path $source 'mcp_config.json'), '{"mcpServers":{"synthetic":{}}}')
    $droid = Join-Path $testRoot.FullName 'droid'
    [void][IO.Directory]::CreateDirectory((Join-Path $droid 'skills/example'))
    [void][IO.Directory]::CreateDirectory((Join-Path $droid 'droids'))
    [IO.File]::WriteAllText((Join-Path $droid 'skills/example/SKILL.md'), '# Synthetic workflow')
    [IO.File]::WriteAllText((Join-Path $droid 'droids/reviewer.md'), '# Synthetic reviewer')
    [IO.File]::WriteAllText((Join-Path $droid 'mcp.json'), '{"mcpServers":{"synthetic":{"command":"pyw"}}}')
    if (-not (Test-SkillCopy $source $droid 'factory')) { throw 'Droid renamed install was marked stale' }
    [IO.File]::WriteAllText((Join-Path $droid 'mcp.json'), '{"mcpServers":{"synthetic":{"command":"python"}}}')
    if (Test-SkillCopy $source $droid 'factory') { throw 'Droid MCP drift was ignored' }
    if (Test-SkillCopy $source $droid 'claude') { throw 'Droid renames were accepted for another host' }
    $agy = Join-Path $testRoot.FullName 'agy'
    [void][IO.Directory]::CreateDirectory((Join-Path $agy 'skills/example'))
    [void][IO.Directory]::CreateDirectory((Join-Path $agy 'agents'))
    [IO.File]::WriteAllText((Join-Path $agy 'skills/example/SKILL.md'), '# Synthetic workflow')
    [IO.File]::WriteAllText((Join-Path $agy 'agents/reviewer.md'), '# Synthetic reviewer')
    [IO.File]::WriteAllText((Join-Path $agy 'mcp_config.json'), '{"mcpServers":{"synthetic":{}}}')
    if (-not (Test-SkillCopy $source $agy 'antigravity')) { throw 'Antigravity projection without other hosts MCP files was marked stale' }
    [IO.File]::WriteAllText((Join-Path $agy 'mcp_config.json'), '{"mcpServers":{"foreign":{}}}')
    if (Test-SkillCopy $source $agy 'antigravity') { throw 'Antigravity MCP config drift was ignored' }
    function Get-AgentHubGitTrackedRelativeFiles([string]$Path) { return @('skills/example/SKILL.md', 'scripts/example.ps1', 'mcp.json', 'agents/reviewer.md') }
    foreach ($name in 'Read-Document','New-Observation','Get-ManifestObservation','Get-CodexManifestObservation','Get-VersionedObservation','Get-PluginSnapshotHash','Test-PluginRollbackSource') {
        $node = $ast.Find({ param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq $name }, $true)
        Invoke-Expression $node.Extent.Text
    }
    [IO.File]::WriteAllText((Join-Path $installed 'plugin.json'), '{"name":"foreign","version":"1.0.0"}')
    if ((Get-ManifestObservation $installed 'plugin.json' 'ah-funding').status -ne 'unmanaged') { throw 'Foreign manifest was treated as managed' }
    $codexCache = Join-Path $testRoot.FullName 'codex-cache/ah-native/1.2.3'
    [void][IO.Directory]::CreateDirectory((Join-Path $codexCache '.codex-plugin'))
    [IO.File]::WriteAllText((Join-Path $codexCache '.codex-plugin/plugin.json'), '{"name":"ah-native","version":"1.2.3"}')
    if ((Get-CodexManifestObservation $codexCache 'ah-native').version -ne '1.2.3') { throw 'Native Codex manifest was not recognized' }
    if ((Get-VersionedObservation (Split-Path $codexCache) -Codex).version -ne '1.2.3') { throw 'Offline Codex cache did not recognize native manifest' }
    if ((Get-CodexManifestObservation $codexCache 'foreign').status -ne 'unmanaged') { throw 'Foreign native Codex manifest was treated as managed' }
    [IO.File]::WriteAllText((Join-Path $codexCache 'plugin.json'), '{"name":"foreign","version":"1.2.3"}')
    if ((Get-CodexManifestObservation $codexCache 'ah-native').status -ne 'unmanaged') { throw 'Native manifest hid a foreign root manifest' }
    function Get-AgentHubDefaultLocalData { return $testRoot.FullName }
    $backupRoot = Join-Path $testRoot.FullName 'AgentHub/runtime/plugin-deployment'
    [void][IO.Directory]::CreateDirectory($backupRoot)
    $backup = Join-Path $backupRoot 'synthetic-backup'
    Copy-Item -LiteralPath $source -Destination $backup -Recurse
    Remove-Item Function:Get-AgentHubGitTrackedRelativeFiles
    $digest = Get-PluginSnapshotHash $backup
    @{ originalSource=$source; plugin='ah-funding'; version='1.0.0'; contentHash=$digest } |
        ConvertTo-Json | Set-Content -LiteralPath "$backup.json"
    if (-not (Test-PluginRollbackSource $backup $source 'ah-funding' '1.0.0')) { throw 'Intact rollback source lost ownership' }
    [IO.File]::WriteAllText((Join-Path $backup 'scripts/example.ps1'), 'Write-Output 999')
    if (Test-PluginRollbackSource $backup $source 'ah-funding' '1.0.0') { throw 'Modified rollback source retained ownership' }

    # --- Host-local skill projections: Kilo audits its dispatch link, but
    # retired MiMo Code stays out of the plan even with old files on disk.
    # Junction on Windows, SymbolicLink elsewhere.
    function New-TestLink([string]$Path, [string]$Target) {
        $kind = if ($env:OS -eq 'Windows_NT') { 'Junction' } else { 'SymbolicLink' }
        New-Item -ItemType $kind -Path $Path -Target $Target | Out-Null
    }
    $skillHome = Join-Path $testRoot.FullName 'skillhome'
    [void][IO.Directory]::CreateDirectory($skillHome)
    $audit = & pwsh -NoProfile -File $cli plugins -RepositoryRoot $root -UserProfile $skillHome -PluginId coding-agent-dispatch -Json
    if ($LASTEXITCODE) { throw "dispatch audit failed: $audit" }
    $dispatchReport = $audit | ConvertFrom-Json
    $kiloStatus = [string](@($dispatchReport.mappings | Where-Object host -EQ 'kilo')).status
    if ($kiloStatus -ne 'missing') { throw "uninstalled Kilo skill link should audit missing, got $kiloStatus" }
    if (@($dispatchReport.mappings | Where-Object host -EQ 'mimo-code').Count) { throw 'Retired MiMo Code must not be audited' }
    if (@(Get-ChildItem $skillHome -Force).Count) { throw 'Read-only audit created files in the skill home' }
    $dispatchSkill = Join-Path $root 'packages/coding-agent-dispatch/skills/dispatch'
    [void][IO.Directory]::CreateDirectory((Join-Path $skillHome '.kilocode/skills'))
    [void][IO.Directory]::CreateDirectory((Join-Path $skillHome '.mimocode/skills'))
    New-TestLink (Join-Path $skillHome '.kilocode/skills/dispatch') $dispatchSkill
    New-TestLink (Join-Path $skillHome '.mimocode/skills/dispatch') $dispatchSkill
    $dispatchReport = (& pwsh -NoProfile -File $cli plugins -RepositoryRoot $root -UserProfile $skillHome -PluginId coding-agent-dispatch -Json | ConvertFrom-Json)
    $kiloStatus = [string](@($dispatchReport.mappings | Where-Object host -EQ 'kilo')).status
    if ($kiloStatus -ne 'current') { throw "linked Kilo dispatch skill should audit current, got $kiloStatus" }
    if (@($dispatchReport.mappings | Where-Object host -EQ 'mimo-code').Count) { throw 'Retired MiMo Code must not be audited even with an old managed link' }
    Remove-Item -LiteralPath (Join-Path $skillHome '.kilocode/skills/dispatch') -Force
    New-TestLink (Join-Path $skillHome '.kilocode/skills/dispatch') (Join-Path $root 'packages/funding/skills/scout')
    Remove-Item -LiteralPath (Join-Path $skillHome '.mimocode/skills/dispatch') -Force
    [void][IO.Directory]::CreateDirectory((Join-Path $skillHome '.mimocode/skills/dispatch'))
    $dispatchReport = (& pwsh -NoProfile -File $cli plugins -RepositoryRoot $root -UserProfile $skillHome -PluginId coding-agent-dispatch -Json | ConvertFrom-Json)
    $kiloStatus = [string](@($dispatchReport.mappings | Where-Object host -EQ 'kilo')).status
    if ($kiloStatus -ne 'unmanaged') { throw "foreign Kilo dispatch skill should audit unmanaged, got $kiloStatus" }
    if (@($dispatchReport.mappings | Where-Object host -EQ 'mimo-code').Count) { throw 'Retired MiMo Code must not be audited even with old unmanaged files' }

    foreach ($hostFolder in '.kilocode', '.config/opencode') {
        $researchHome = Join-Path $skillHome $hostFolder
        $install = & pwsh -NoProfile -File (Join-Path $root 'scripts/Install-WarpSkills.ps1') -Root $root -WarpHome $researchHome -PluginId funding
        if ($LASTEXITCODE) { throw "Funding skill installation failed for $hostFolder`: $install" }
    }
    $researchReport = (& pwsh -NoProfile -File $cli plugins -RepositoryRoot $root -UserProfile $skillHome -PluginId funding -Json | ConvertFrom-Json)
    foreach ($researchHost in 'kilo', 'opencode') {
        $researchRow = @($researchReport.mappings | Where-Object host -EQ $researchHost)
        if ([string]$researchRow.status -ne 'current') { throw "Funding skill install did not audit current on $researchHost" }
    }

    # --- Surface routing: cursor owns a native install from the agenthub Cursor
    # marketplace (Cursor's Claude import is off since 2026-12-01) and
    # cursor-agent observes that account-synced install; vscode-insiders
    # observes Copilot's. One owner install satisfies every row. ---
    $aliasHome = Join-Path $testRoot.FullName 'aliashome'
    [void][IO.Directory]::CreateDirectory($aliasHome)
    $dispatchReport = (& pwsh -NoProfile -File $cli plugins -RepositoryRoot $root -UserProfile $aliasHome -PluginId coding-agent-dispatch -Json | ConvertFrom-Json)
    $surfaceRow = @($dispatchReport.mappings | Where-Object host -EQ 'cursor-agent')
    $cursorRow = @($dispatchReport.mappings | Where-Object host -EQ 'cursor')
    $insiderRow = @($dispatchReport.mappings | Where-Object host -EQ 'vscode-insiders')
    foreach ($aliasRow in $surfaceRow, $cursorRow) {
        if ([string]$aliasRow.nativeOwnerHost -ne 'cursor' -or [string]$aliasRow.route -ne 'native-plugin-installed' -or [string]$aliasRow.status -ne 'missing' -or [string]$aliasRow.detail -notmatch 'no headless plugin install') {
            throw "$($aliasRow.host) should report the missing Cursor marketplace install and its one-time step, got status=$($aliasRow.status) owner=$($aliasRow.nativeOwnerHost) route=$($aliasRow.route)"
        }
    }
    if ([string]$insiderRow.nativeOwnerHost -ne 'copilot' -or [string]$insiderRow.status -ne 'blocked') { throw "vscode-insiders should stay blocked on the absent copilot registration, got status=$($insiderRow.status) owner=$($insiderRow.nativeOwnerHost)" }
    if (Test-Path -LiteralPath (Join-Path $aliasHome '.cursor')) { throw 'Read-only audit created a Cursor copy' }
    # Cursor keeps an installed marketplace plugin as a complete copy per indexed commit.
    $cursorCache = Join-Path $aliasHome '.cursor/plugins/cache/agenthub/ah-coding-agent-dispatch'
    $staleCopy = Join-Path $cursorCache 'stale0000'
    [void][IO.Directory]::CreateDirectory($staleCopy)
    [IO.File]::WriteAllText((Join-Path $staleCopy 'plugin.json'), '{"name":"ah-coding-agent-dispatch","version":"0.0.1"}')
    $cursorCopy = Join-Path $cursorCache 'a1b2c3d4'
    Copy-Item -LiteralPath (Join-Path $root 'packages/coding-agent-dispatch') -Destination $cursorCopy -Recurse
    $dispatchReport = (& pwsh -NoProfile -File $cli plugins -RepositoryRoot $root -UserProfile $aliasHome -PluginId coding-agent-dispatch -Json | ConvertFrom-Json)
    foreach ($aliasHost in 'cursor', 'cursor-agent') {
        $aliasRow = @($dispatchReport.mappings | Where-Object host -EQ $aliasHost)
        if ([string]$aliasRow.status -ne 'missing') { throw "An incomplete Cursor cache copy was treated as installed on $aliasHost, got $($aliasRow.status)" }
    }
    [IO.File]::WriteAllText((Join-Path $cursorCopy '.cache-complete'), '')
    $dispatchReport = (& pwsh -NoProfile -File $cli plugins -RepositoryRoot $root -UserProfile $aliasHome -PluginId coding-agent-dispatch -Json | ConvertFrom-Json)
    foreach ($aliasHost in 'cursor', 'cursor-agent') {
        $aliasRow = @($dispatchReport.mappings | Where-Object host -EQ $aliasHost)
        if ([string]$aliasRow.status -ne 'current') { throw "Cursor marketplace install not observed by $aliasHost, got $($aliasRow.status)" }
    }
    $claudeRow = @($dispatchReport.mappings | Where-Object host -EQ 'claude')
    if ([string]$claudeRow.status -eq 'current') { throw 'A Cursor install satisfied the Claude row' }
    [IO.File]::WriteAllText((Join-Path $cursorCopy 'skills/dispatch/SKILL.md'), '# foreign')
    $dispatchReport = (& pwsh -NoProfile -File $cli plugins -RepositoryRoot $root -UserProfile $aliasHome -PluginId coding-agent-dispatch -Json | ConvertFrom-Json)
    foreach ($aliasHost in 'cursor', 'cursor-agent') {
        $aliasRow = @($dispatchReport.mappings | Where-Object host -EQ $aliasHost)
        if ([string]$aliasRow.status -ne 'drift') { throw "changed owner content not drift on $aliasHost, got $($aliasRow.status)" }
    }

    # --- Invalid nativeOwnerHost declarations are rejected before any
    # observation or mutation. ---
    $fakeRoot = Join-Path $testRoot.FullName 'fakeroot'
    [void][IO.Directory]::CreateDirectory((Join-Path $fakeRoot 'scripts'))
    Copy-Item -LiteralPath (Join-Path $root 'scripts/Sync-Plugins.ps1') -Destination (Join-Path $fakeRoot 'scripts/Sync-Plugins.ps1')
    Copy-Item -LiteralPath (Join-Path $root 'scripts/RegistryContentHash.ps1') -Destination (Join-Path $fakeRoot 'scripts/RegistryContentHash.ps1')
    Copy-Item -LiteralPath (Join-Path $root 'scripts/lib') -Destination (Join-Path $fakeRoot 'scripts/lib') -Recurse
    [void][IO.Directory]::CreateDirectory((Join-Path $fakeRoot 'registry'))
    [void][IO.Directory]::CreateDirectory((Join-Path $fakeRoot 'packages/fake-cap/skills/fake'))
    [IO.File]::WriteAllText((Join-Path $fakeRoot 'packages/fake-cap/plugin.json'), '{"name":"ah-fake-cap","version":"1.0.0"}')
    [IO.File]::WriteAllText((Join-Path $fakeRoot 'packages/fake-cap/skills/fake/SKILL.md'), '# fake')
    [IO.File]::WriteAllText((Join-Path $fakeRoot 'registry/mcps.json'), '{"activationPolicy":{"pluginOnly":{"hosts":{"claude":{}}}}}')
    [void][IO.Directory]::CreateDirectory((Join-Path $fakeRoot 'packages/aws/skills/fake'))
    [IO.File]::WriteAllText((Join-Path $fakeRoot 'packages/aws/plugin.json'), '{"name":"aws","version":"1.0.0"}')
    [IO.File]::WriteAllText((Join-Path $fakeRoot 'packages/aws/skills/fake/SKILL.md'), '# fake')
    [IO.File]::WriteAllText((Join-Path $fakeRoot 'registry/agents.json'), (@{ activeAgents = @('owner-a','owner-b','owner-c','surf-a','surf-c','surf-d','surf-x','surf-y','opencode','surf-o','surf-r') | ForEach-Object { @{ id = $_; executable = 'x' } } } | ConvertTo-Json -Depth 5))
    [IO.File]::WriteAllText((Join-Path $fakeRoot 'registry/capabilities.json'), (@{ capabilities = @(
        @{ id = 'fake-cap'; canonicalSource = 'packages/fake-cap'; hostMappings = @(
            @{ hostId = 'surf-a'; deploymentStatus = 'native-local-plugin'; nativeOwnerHost = 'ghost-owner' },
            @{ hostId = 'surf-c'; deploymentStatus = 'native-local-plugin'; nativeOwnerHost = 'owner-b' },
            @{ hostId = 'owner-b'; deploymentStatus = 'native-local-plugin'; nativeOwnerHost = 'owner-c' },
            @{ hostId = 'owner-c'; deploymentStatus = 'native-local-plugin' },
            @{ hostId = 'surf-d'; deploymentStatus = 'native-local-plugin'; nativeOwnerHost = 'owner-a' },
            @{ hostId = 'surf-x'; deploymentStatus = 'native-local-plugin'; nativeOwnerHost = 'surf-y' },
            @{ hostId = 'surf-y'; deploymentStatus = 'native-local-plugin'; nativeOwnerHost = 'surf-x' }
        ) },
        @{ id = 'aws'; canonicalSource = 'packages/aws'; hostMappings = @(
            @{ hostId = 'opencode'; deploymentStatus = 'managed-loose-skills' },
            @{ hostId = 'surf-o'; deploymentStatus = 'managed-loose-skills'; nativeOwnerHost = 'opencode' },
            @{ hostId = 'surf-r'; deploymentStatus = 'native-local-plugin'; nativeOwnerHost = 'opencode' }
        ) }
    ) } | ConvertTo-Json -Depth 10))
    $fakeReport = (& pwsh -NoProfile -File $cli plugins -RepositoryRoot $fakeRoot -UserProfile $skillHome -PluginId fake-cap -Json | ConvertFrom-Json)
    $fakeRows = @{}
    foreach ($m in @($fakeReport.mappings)) { $fakeRows[$m.host] = [string]$m.status }
    foreach ($case in 'surf-a','surf-c','surf-d','surf-x','surf-y') {
        if ($fakeRows[$case] -ne 'blocked') { throw "invalid owner declaration accepted on $case ($($fakeRows[$case]))" }
    }
    $detail = [string](@($fakeReport.mappings | Where-Object host -EQ 'surf-a')).detail
    if ($detail -notmatch 'ghost-owner') { throw "unknown owner was not named in the refusal: $detail" }
    # The aws capability carries an owner-routed blocked route on opencode:
    # both aliased surfaces must inherit the block, and a misleading surface
    # deploymentStatus must not override the owner's effective route.
    $repoReport = (& pwsh -NoProfile -File $cli plugins -RepositoryRoot $fakeRoot -UserProfile $skillHome -PluginId aws -Json | ConvertFrom-Json)
    $surfO = @($repoReport.mappings | Where-Object host -EQ 'surf-o')
    $surfR = @($repoReport.mappings | Where-Object host -EQ 'surf-r')
    if ([string]$surfO.status -ne 'blocked' -or [string]$surfR.status -ne 'blocked') { throw "alias rows escaped the owner's blocked aws route: surf-o=$($surfO.status) surf-r=$($surfR.status)" }
    if ([string]$surfR.route -ne 'managed-loose-skills') { throw "misleading surface route was not overridden by the owner route: $($surfR.route)" }

    # --- Rollback and pending-row helpers resolve through the native owner. ---
    foreach ($name in 'Get-RowNativeHost','Invoke-PluginRollback','Test-PluginRowPending') {
        $function = $ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true) | Select-Object -First 1
        Invoke-Expression $function.Extent.Text
    }
    $liveProfile = $testRoot.FullName
    $rollbackDest = Join-Path $liveProfile 'plugins/alias-prev'
    $rollbackBackup = Join-Path $testRoot.FullName 'rollback-backup'
    [void][IO.Directory]::CreateDirectory($rollbackBackup)
    [IO.File]::WriteAllText((Join-Path $rollbackBackup 'plugin.json'), '{"name":"ah-x","version":"1.0.0"}')
    $aliasRow = [pscustomobject]@{ host = 'cursor-agent'; nativeOwnerHost = 'cursor'; plugin = 'ah-x'; capability = 'x' }
    Invoke-PluginRollback -Row $aliasRow -Entry ([pscustomobject]@{ previous = 'prev'; previousPath = $rollbackDest }) -Backup $rollbackBackup
    if (-not (Test-Path (Join-Path $rollbackDest 'plugin.json'))) { throw 'Alias rollback did not restore through the owner copy branch' }
    # A stubbed change sequence: two rows sharing one owner install once.
    function Set-PluginStatus($Row, [switch]$Fresh) { $Row.status = if ($script:ownerInstalled) { 'current' } else { 'missing' } }
    $script:ownerInstalled = $false
    $installs = 0
    $ownerRow = [pscustomobject]@{ host = 'cursor'; nativeOwnerHost = 'cursor'; status = 'missing' }
    $surfaceRow = [pscustomobject]@{ host = 'cursor-agent'; nativeOwnerHost = 'cursor'; status = 'missing' }
    foreach ($pendingRow in @($ownerRow, $surfaceRow)) {
        if (-not (Test-PluginRowPending $pendingRow)) { continue }
        $installs++
        $script:ownerInstalled = $true
    }
    if ($installs -ne 1) { throw "two rows sharing an owner triggered $installs installs" }

    # --- A failed Cursor marketplace refresh fails every row of that marketplace;
    # no later row reports a re-index that never ran, and the CLI runs once. ---
    $function = $ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Update-CursorMarketplaceRow' }, $true) | Select-Object -First 1
    Invoke-Expression $function.Extent.Text
    $cursorRefreshed = @{}
    $cursorRefreshFailure = @{}
    $script:cursorCalls = 0
    function Invoke-Client([string]$Command, [string[]]$Arguments) {
        $script:cursorCalls++
        if ($Arguments[2] -eq 'list') { return '[{"name":"agenthub"}]' }
        throw 'synthetic update failure'
    }
    $script:ownerInstalled = $false
    foreach ($n in 1, 2) {
        $failRow = [pscustomobject]@{ host = 'cursor'; marketplace = 'agenthub'; status = 'missing'; detail = $null }
        $threw = $null
        try { Update-CursorMarketplaceRow $failRow } catch { $threw = $_.Exception.Message }
        if ($threw -ne 'synthetic update failure') { throw "row $n of a failed marketplace refresh did not fail with the cached error: $threw / $($failRow.detail)" }
    }
    if ($script:cursorCalls -ne 2) { throw "a failed marketplace refresh re-ran the CLI: $($script:cursorCalls) calls" }

    # --- Cursor pins a marketplace to a commit and update only re-indexes the pin:
    # a pin behind the remote HEAD is re-registered, a current pin is re-indexed. ---
    $pinned = 'a' * 40
    foreach ($case in @(@{ Head = ('b' * 40); Expect = 'remove,add' }, @{ Head = $pinned; Expect = 'update' })) {
        $cursorRefreshed = @{}
        $cursorRefreshFailure = @{}
        $script:mutations = @()
        $script:remoteHead = $case.Head
        function Invoke-Client([string]$Command, [string[]]$Arguments) {
            if ($Command -eq 'git') { return "$($script:remoteHead)`tHEAD" }
            if ($Arguments[2] -eq 'list') { return ('[{"name":"agenthub","gitUrl":"https://github.com/o/agenthub","gitRef":"' + $pinned + '"}]') }
            $script:mutations += $Arguments[2]
            if ($Arguments[2] -eq 'add' -and $Arguments[3] -ne 'https://github.com/o/agenthub') { throw "re-registered the wrong URL: $($Arguments[3])" }
        }
        $row = [pscustomobject]@{ host = 'cursor'; marketplace = 'agenthub'; status = 'current'; detail = $null }
        function Set-PluginStatus($Row, [switch]$Fresh) { }
        Update-CursorMarketplaceRow $row
        if (($script:mutations -join ',') -ne $case.Expect) { throw "marketplace refresh with remote HEAD $($case.Head.Substring(0,4)) ran '$($script:mutations -join ',')', expected '$($case.Expect)'" }
    }

    # --- A Copilot plugin installed but disabled is reported blocked, never
    # current; wrong-marketplace handling is preserved. ---
    foreach ($name in 'Get-RowNativeHost','New-Observation','Get-PluginObservation','Get-ListedPlugin') {
        $function = $ast.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true) | Select-Object -First 1
        Invoke-Expression $function.Extent.Text
    }
    function Get-PluginClientList([string]$Command, [switch]$Fresh) {
        foreach ($entry in @($script:listedEntry)) {
            if ($entry) { [pscustomobject]@{ name='ah-x'; version=$entry.version; marketplace=$entry.marketplace; enabled=$entry.enabled } }
        }
    }
    $copilotRow = [pscustomobject]@{ host = 'vscode-insiders'; nativeOwnerHost = 'copilot'; plugin = 'ah-x'; capability = 'x'
                                    route = 'managed-loose-skills'; expected = '1.0.0'; source = 'x'; marketplace = 'agenthub' }
    $script:listedEntry = [pscustomobject]@{ version = '1.0.0'; marketplace = 'agenthub'; enabled = $false }
    $obs = Get-PluginObservation $copilotRow
    if ($obs.status -ne 'blocked' -or $obs.detail -notmatch 'disabled') { throw "disabled copilot plugin was not reported blocked: $($obs.status)" }
    $script:listedEntry = [pscustomobject]@{ version = '1.0.0'; marketplace = 'agenthub'; enabled = $true }
    $obs = Get-PluginObservation $copilotRow
    if ($obs.status -eq 'blocked' -or $obs.version -ne '1.0.0') { throw "enabled copilot plugin was not observed normally: $($obs.status) $($obs.version)" }
    $script:listedEntry = [pscustomobject]@{ version = '1.0.0'; marketplace = 'other-market' }
    $obs = Get-PluginObservation $copilotRow
    if ($obs.status -ne 'unmanaged') { throw "wrong marketplace was not preserved as unmanaged: $($obs.status)" }
    $UserProfile = Join-Path $testRoot.FullName 'editor-profile'
    $settingsDir = Join-Path $UserProfile 'AppData/Roaming/Code - Insiders/User'
    $null = New-Item -ItemType Directory -Path $settingsDir -Force
    $settingsPath = Join-Path $settingsDir 'settings.json'
    $editorRow = [pscustomobject]@{
        host = 'vscode-insiders'; nativeOwnerHost = 'vscode-insiders'; plugin = 'ah-x'
        route = 'native-local-plugin'; source = 'C:\fixtures\plugin'; expectedEnabled = $false
    }
    Set-Content -LiteralPath $settingsPath -Encoding utf8 -Value @'
{
  "chat.pluginLocations": {
    // The commented entry is not the registered value.
    // "C:/fixtures/plugin": true,
    "C:/fixtures/plugin": false,
  },
}
'@
    if ((Get-PluginObservation $editorRow).status -ne 'current') { throw 'Disabled VS Code plugin did not match its expected state.' }
    $editorRow.expectedEnabled = $true
    if ((Get-PluginObservation $editorRow).status -ne 'drift') { throw 'Disabled VS Code plugin did not report drift when enablement was required.' }
    Set-Content -LiteralPath $settingsPath -Encoding utf8 -Value '{"chat.pluginLocations":{"C:\\fixtures\\plugin":true}}'
    if ((Get-PluginObservation $editorRow).status -ne 'current') { throw 'Enabled VS Code plugin did not match its expected state.' }
    $editorRow.expectedEnabled = $false
    if ((Get-PluginObservation $editorRow).status -ne 'drift') { throw 'Enabled VS Code plugin did not report drift when disabled registration was required.' }
    Write-Host 'RESULT: 44 passed, 0 failed'
} finally {
    $resolved = (Get-Item -LiteralPath $testRoot.FullName).FullName
    if ($resolved -eq $testRoot.FullName -and (Split-Path -Parent $resolved) -eq $testRoot.Parent.FullName) {
        Remove-Item -LiteralPath $resolved -Force -Recurse
    }
}
