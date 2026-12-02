# Plugin deployment

Every AgentHub plugin is named `ah-<package folder>` (for example `ah-product`, `ah-media-studio`, `ah-funding`) so the plugins group together in each host's list and are unmistakable when called (`ah-product:audit`). Hosts that show a display name show `AH-Product`, `AH-Brave-Search` and so on. The name is lowercase kebab-case because Grok, Antigravity, Cursor and Devin reject mixed case and Windows folders ignore case.

Keep the portable `plugin.json` within the [Agent Plugins manifest schema](https://agent-plugins.org/plugin-authors/manifest). Bundle square artwork under `assets/`. Use the supported icon fields in each host projection. Codex uses `interface.composerIcon` and `interface.logo`. Cursor, Antigravity and Devin use `logo` on their native manifests. Claude's `icon` is directory listing metadata. VS Code and Cline use their built-in presentation. The marketplace display labels and host projections must agree.

Plugins come from one marketplace, `agenthub` (`C:/Repos/shmindmaster/agenthub`), plus the private `sarosh-private` marketplace for `ah-sarosh`. Validation requires a marketplace entry named `ah-<folder>` that points at `./packages/<folder>`. Each catalog ships three manifests that list the same plugins: `.agents/plugins/marketplace.json` (Codex), `.claude-plugin/marketplace.json` (Claude and the hosts that read it) and `.cursor-plugin/marketplace.json` (Cursor, with `source: packages/<folder>`). Every listed package carries a `.cursor-plugin/plugin.json`; `Validate-AgentHub.ps1` fails on a missing entry or manifest, in this repository and in the private overlay.

**Private knowledge-authority changes:** For resume, career, profile and opportunity work, the authoritative evidence root and source precedence belong to the private `ah-sarosh` overlay and its native workspace loader—not the public core repo or agent auto-memory. When the owner changes that source, update the private policy/skill once, regenerate the existing host-native projections, validate installed copies and start fresh sessions to verify loaded rules. Keep personal paths and career evidence out of this public runbook; a Git commit is not proof that a running Codex, Claude, OpenCode, Kilo, Kiro or Droid session consumed it.


`ah-browser` and its routing skill were removed 2026-11-26: Playwright and Chrome DevTools are official plugins, and each host uses its own browser surface. Media-studio keeps only the screen-capture wrapper it depends on (`packages/media-studio/scripts/capture-browse.mjs`). `ah-mobile-development` is installed disabled or on demand, because the Appium server runs only for mobile work.

## Native marketplace and hosted MCP ownership

Every coding host gets a capability from the first of these that exists: its own official marketplace, its official community marketplace, the vendor's plugin in a catalog the host can load, then an `ah-*` plugin. AgentHub ships an `ah-*` plugin only when no vendor plugin exists for a retained host (owner direction 2026-11-13, SH-4636). `ah-assemblyai` is the remaining thin wrapper; Context7, Linear, Notion, Exa, Daytona, AWS and Descript come from their vendors, and Brave Search is no longer used. Railway was removed on 2026-11-06: do not install `ah-railway` or any official Railway plugin.

`activationPolicy.pluginOnly` in `registry/mcps.json` lists each plugin-only host and the only direct entries allowed there, each with a reason. The sync writes nothing else to those hosts and removes any registry server already there. `pluginOwnersByHost` on each server records which plugin carries it. To add a server, give it an owner on every host, or a reason in `pluginOnly` for the hosts that cannot have one. `tests/Test-PluginOnlyMcp.ps1` fails on any other direct entry, and on anything in the shared `~/.agents/skills` folder.

Cline CLI can load `ah-*` servers, but the VS Code extension reads only `cline_mcp_settings.json`, so its official MCP Marketplace entries stay. OpenCode uses native remote configuration for services without a supported vendor plugin.

AWS supports a direct hosted OAuth MCP connection at `https://aws-mcp.us-east-1.api.aws/mcp`. Use the vendor's documented `?oauth=initialize` suffix for clients that need explicit OAuth discovery. Keep the vendor AWS skills installed and give the connection one owner. Claude can suppress `plugin:aws-core:aws-mcp` through `deniedMcpServers`. Codex can disable the bundled server through `[plugins."<plugin>@<marketplace>".mcp_servers.aws-mcp] enabled = false`. Both can then use a native remote `aws-mcp` entry. OpenCode uses `mcp.servers.aws-mcp` with `type: "remote"`, and Cursor and Kiro use their native remote MCP configuration. Grok's existing disabled state stays until its effective remote override is verified. These owner-configured exceptions are listed in `activationPolicy.pluginOnly`. They remain outside generated `mcpServers` rows.

Complete native OAuth separately in each host and verify the intended AWS identity before invoking account operations. Existing IAM permissions govern access. OAuth uses one identity per connection, so workflows that switch profiles need separate connections or an explicitly selected SigV4 fallback. Preserve a running proxy until its hosted replacement connects. Configuration and plugin installation establish the next session's setup, while a runtime connection check establishes readiness. AWS documents the endpoint, client configuration, identity limitations, and consent requirements in its [OAuth guide](https://docs.aws.amazon.com/agent-toolkit/latest/userguide/oauth-authentication.html).

Minimize authentication prompts by retaining each host's native credential store and automatic refresh. Reuse an active browser sign-in for the selected account; do not log out, clear credentials, recreate an unchanged connection, or reset consent during plugin updates. Keep one active connection per service and identity in each host, suppress duplicate plugin proxies, and authorize optional integrations when their workflows need them. AWS access tokens last one hour and native refresh tokens last up to twelve hours; an expired refresh session can still require sign-in. A manually pasted one-hour bearer token does not provide this refresh behavior. Account authentication is separate from coding-tool approval settings.

For unattended AWS work, an existing automatically renewable profile can use AWS's [non-interactive token grant](https://docs.aws.amazon.com/signin/latest/userguide/aws-mcp-server.html#non-interactive-authorization) through a host's native dynamic header hook. `scripts/aws-mcp-headers.py --profile <explicit-profile> --aws-cli <absolute-cli-path>` emits only the required JSON headers to the host, with no token file or resident server. Give the Python executable and script absolute paths in the hook command. Claude's [`headersHelper`](https://code.claude.com/docs/en/mcp#use-dynamic-headers-for-custom-authentication) and Codex's [`http_headers_helper`](https://learn.chatgpt.com/docs/extend/mcp?surface=cli) refresh after an authentication rejection. Use the base AWS MCP URL for this grant; `?oauth=initialize` is for interactive OAuth discovery. Codex stored OAuth credentials take precedence over helper headers, so check the selected credential source rather than assuming a configured helper is active. Other hosts keep their native OAuth flow unless they document an equivalent hook. The profile must already renew without a human; this helper does not remove an identity provider's sign-in requirements.

The official Devin MCP server uses the same hook (SH-4969). `packages/coding-agent-dispatch/skills/dispatch/Get-DevinMcpHeaders.ps1` reads the Devin service-user key with `op read` through the 1Password service account (`OP_SERVICE_ACCOUNT_TOKEN`) at connect time and prints only `Authorization` and `X-Org-Id` as JSON. Claude uses `headersHelper` for `https://mcp.devin.ai/mcp`. The Claude and Codex plugin-only exceptions preserve existing registrations during pruning. Fleet sync leaves this owner-configured server out of every generated scope, including `all`. Never put the key or a key-bearing environment variable in a host config.

Codex reads the existing `http_headers_helper` registration. On the tested Windows build, the helper's child environment excludes `OP_SERVICE_ACCOUNT_TOKEN`. It exits with code 3 and the native tool list remains empty. Preserve the registration while checking for a vendor-supported credential route. [Codex header-helper environment issue](https://github.com/openai/codex/issues/46244)

A remote URL saves local server resources only when execution moves off the machine. Browser Use offers a hosted browser MCP with separate cloud credentials. Remote Desktop Commander continues to require a local device agent. Local filesystem, signed-in browser, device, and 1Password integrations retain their local dependencies. Use each host's built-in tools where they provide the required workflow and keep remaining local integrations task-scoped. Vendor plugin caches can contain unused servers and previous versions, so an audit must distinguish enabled installations, cached definitions, runtime connections, and authenticated tool calls.

## Per host

Run after a package or marketplace change. Version bumps matter only for hosts that copy.

| Host | Source | Refresh |
|---|---|---|
| Claude | marketplace `agenthub`, `sarosh-private` | `claude plugin marketplace update agenthub`, then `claude plugin install ah-<name>@agenthub --scope user`. The marketplace `renames` map migrates old settings keys. |
| Codex | marketplace `agenthub`, `sarosh-private` | `codex plugin remove <old>@agenthub`, then `codex plugin add ah-<name>@agenthub`. Codex copies into `~/.codex/plugins/cache`. Verified 2026-11-05: `codex plugin add` on an already-installed plugin refreshes it in place and leaves only the new version folder, so the remove is only needed to drop a plugin. `codex plugin marketplace upgrade agenthub` fails with "not configured as a Git marketplace" because this marketplace is a directory source read live, and it is not part of the refresh. |
| Copilot CLI | live local marketplace | First install: `copilot plugin marketplace add C:\Repos\shmindmaster\agenthub` (and the private overlay, which registers as `sarosh-private`), then `copilot plugin install ah-<name>@agenthub`. Loaded live from the repository; nothing is copied, and Copilot 1.0.112 records the install as `enabledPlugins` in `~/.copilot/settings.json`, not in `~/.copilot/installed-plugins`. The CLI is the npm package under fnm, so a shell that has not run `fnm env` finds VS Code Insiders' `copilot-shim\copilot.exe` first, which exits 127 ("GitHub Copilot CLI was not found"). `%USERPROFILE%\bin\copilot.cmd` runs the CLI through fnm's `default` alias and sits earlier on the user PATH; Sync-Plugins readback depends on it (measured 2026-11-17). |
| Factory Droid | marketplace `agenthub`, `personal` | `droid plugin marketplace update agenthub`, then `droid plugin update ah-<name>@agenthub`. Copies the working tree and labels it with the HEAD commit. Verified 2026-11-05: `droid plugin install ah-<name>@agenthub --scope user` now refuses an existing install with "already installed at user scope. Uninstall it first to change scope", so `update` is the refresh and `install` is the first-install form. Since Droid 1.6.0 (measured 2026-11-09) the install renames `.mcp.json` to `mcp.json` with compact JSON and `agents/` to `droids/`; the audit compares those renamed files by content. |
| Grok | local path | `grok plugin uninstall <old>`, then `grok plugin install C:/Repos/shmindmaster/agenthub/packages/<folder> --trust`. Use forward slashes. `plugin update` does nothing for a local install. Uninstall takes the name the manifest declares (`ah-product`), not the `<folder>-<hash>` id that `grok plugin list` prints first; passing that id fails with "not found". Grok renames each installed folder that way, so a scan matching `ah-*` folder names sees none of them. Grok shares Cursor's `.cursor-plugin` format but reads it last: measured 2026-12-01 on grok 1.0.92 with `grok plugin validate`, the root `plugin.json` wins over `.grok-plugin/`, `.claude-plugin/` and `.cursor-plugin/plugin.json`, so every `ah-*` package loads through the portable root manifest. Grok drops any MCP tool whose name contains `__`, because `<server>__<tool>` then becomes ambiguous: `grok mcp doctor --json` reports each AWS `aws___*` tool as "invalid or ambiguous qualified name". Name AgentHub MCP tools without a double underscore. |
| Devin (formerly Windsurf) | local path, plus `CognitionAI/devin-marketplace` | `devin plugins update <name>` re-fetches and reinstalls at the latest HEAD and is the refresh; `devin plugins remove <old>` then `devin plugins install <path> --yes --local` is the first-install form. Desktop and the CLI it bundles share `%APPDATA%\devin\cli\plugins` and `%APPDATA%\devin\mcp_config.json`. `~/.config/devin` and `~/.codeium` are not read on Windows. Plugin manifests are read in the order `.devin-plugin`, `.claude-plugin`, root `plugin.json`. Do not run `devin mcp remove` on a signed-in server: it deletes the stored OAuth token. |
| Antigravity | local path | `agy plugin uninstall <old>`, then `agy plugin install <path>` from a temporary projection of the tracked package. `agy` 1.5.3 strict validation rejects the root `plugin.json`, `mcp.json` and `.mcp.json` that other hosts read, so the projection omits them and Antigravity loads servers from `mcp_config.json`. For AH-Product run `scripts/Install-AntigravityProductPlugin.ps1`. Its validated copy carries the skills and resources and excludes the shared reviewer that Antigravity cannot load. |
| Cursor IDE, Cursor Agent | native Cursor marketplaces `agenthub`, `sarosh-private` | Cursor's import of Claude plugins is off (owner direction 2026-12-01: `importPluginsFromClaudeOnBoot`, `importClaudeCodeAgents` and `cursor/thirdPartyExtensibilityEnabled` are false), so Cursor gets `ah-*` only from its own marketplace format. `scripts/Sync-AgentHub.ps1 -Apply` registers `https://github.com/shmindmaster/agenthub` (`managedMarketplaces` in `registry/native-connectors.json`) and the private overlay's `.cursor-plugin/marketplace.json` from that checkout's origin with `cursor-agent plugin marketplace add <gitUrl>`; the audit reports an unregistered one as `drift`. Registration is account-side and indexes the GitHub default branch, so Cursor serves published `main`, never local edits. `cursor-agent` 2026.11.22 has only `plugin marketplace add/list/update/remove`, and Cursor documents no headless user-scope install (CLI changelog v2026.07.13; Cursor staff on forum.cursor.com, 2026-07-19 and 2026-10-29). So install each `ah-*` plugin once at user scope from Customize > Plugins in the IDE, or `/plugin` > Marketplace in `cursor-agent`; the install is synced to the account and serves both surfaces. After that, `AgentHub.ps1 plugins -Apply` runs `cursor-agent plugin marketplace update <name>` and reads back `~/.cursor/plugins/cache/<marketplace>/<plugin>/<commit>/` (only a copy with `.cache-complete`); a row it cannot finish is reported `blocked` with the step to take. Never write `state.vscdb`, and do not copy a package into `~/.cursor/plugins/local`: Cursor keys plugins by marketplace and name, so a local copy lists every skill twice (the cleanup audit reports one as `cursor-local-duplicate`). `scripts/Install-CursorLocalPlugins.ps1` remains for a mapping that explicitly declares `native-local-plugin`; none does. |
| Cline | junctions in `~/.agents/plugins` | Junction `ah-<name>` to the package folder. A mapping with route `managed-loose-skills` (private `ah-sarosh`, `ah-linkedin`) is deployed by `Sync-Plugins` as loose skills instead, on Cline and on Amp. Check with `loadAgentPluginPackages` from `@cline/core`, which reports each plugin, its servers and any rejected field. The loader needs root `mcp.json` with a `type` on every server, and it rejects Claude-only skill fields such as `argument-hint`. `cline plugin install` is a different format and needs a code entry file. |
| VS Code Insiders | `chat.pluginLocations`, plus the Copilot catalog | Add the package path to `chat.pluginLocations` in `settings.json`. A local mapping defaults to enabled. Set `nativePluginEnabled: false` on the owning mapping to require a disabled registration. See the [VS Code plugin reference](https://code.visualstudio.com/docs/agents/reference/agent-plugin-reference#local-plugin-registration). A mapping that declares `nativeOwnerHost: "copilot"` (as `ah-coding-agent-dispatch` does) reports under `vscode-insiders` and observes and installs through Copilot. |
| Cursor Agent | shares the Cursor install | `cursor-agent` rows declare `nativeOwnerHost: "cursor"`: one account-synced user-scope install from the Cursor marketplace satisfies the IDE and the agent surface. The owner must be an active host with a self-owned mapping for the same capability; chained or cyclic owners are refused before any mutation. |
| OpenCode | npm or git plugins | `opencode plugin add <spec>` for vendor plugins. `ah-*` packages have no manifest format here, so OpenCode has no `ah-*` plugins. |
| Amp | real folders in `~/.config/amp/plugins` | Run `scripts/Install-AmpPlugins.py`, and again after a package changes. It builds `<name>/index.ts` and puts each server in a `mcp.json` beside the plugin's skill. Amp has no catalog, rejects links out of the folder, expands `${VAR}` and sends `${env:VAR}` literally. A plugin's tools stay hidden until its skill loads, but third-party docs say the server still starts, so the installer leaves local servers out. |
| Grok Bot (`grokbot`) | account-side only | Inventory only (CORE-207). Grok Bot 1.6.0 has no CLI, API, config file or import for plugins, and no deep link for a custom connector, so nothing installs it programmatically. The assisted path is in the app: Connect apps > Add a custom connector (Remote HTTPS for a hosted MCP, or Command, which runs on Grok Bot's cloud computer, not this PC), or paste a skill's `SKILL.md` into chat and save it. Pilots: `ah-product` as a chat-saved skill, `ah-assemblyai` through its remote connector (`mcp.assemblyai.com`, OAuth). LinkedIn reaches Grok Bot only through a remote lane (Unipile User MCP); never sign LinkedIn in on its cloud computer, because Grok Bot loads no plugin hooks and so has no write gate. Separately, `~/.grokbot/settings.json` sets `localToolPermission: always`, so tools that Grok Bot's local-exec daemon runs on this PC are not prompted; keep connectors remote rather than giving Grok Bot local access. |
| Kilo | host-local skill junctions | Kilo has no `ah-*` plugin format. `Sync-Plugins` links `skills/*` of a mapped package through `Install-WarpSkills.ps1 -WarpHome ~/.kilocode` (native skill projection; the root is documented in Kilo's vendor migration doc). `ah-coding-agent-dispatch`, `ah-funding` and `ah-media-studio` are mapped this way, because none needs an MCP server (Media Studio's tools are read from `%LOCALAPPDATA%\AgentHub\media-studio\_shared\tools`, which `Sync-MediaStudioKit.ps1` fills for every host); a package with a server stays unmapped until a direct MCP exception is approved for Kilo. |

## OpenCode Go

OpenCode 2.2.7 ran `opencode-go/deepseek-v4.1-flash` with `OPENCODE_API_KEY` supplied at runtime. For a provider-only smoke test, use a synthetic prompt with tools and MCP servers disabled. Keep the key out of configuration files and logs.

If you test OpenCode 1.19.5 alongside 2.x, use separate XDG data, state, and cache directories. The two versions use incompatible session databases.

## Session start

A plugin is packaging, not on-demand. Grok, Claude and Codex start every enabled plugin's servers with a session, and hooks arrive inside plugins too. Plugin servers therefore stay off by default. `activationPolicy.sessionStart` in `registry/mcps.json` lists each host's off switch, including the hosts where none was applied.

Grok also loads plugins installed for Claude. Turn those off with the `disabled` list under `[plugins]` in `~/.grok/config.toml`, because `grok plugin disable` cannot see them. `grok inspect` still lists a disabled plugin's hooks, so restart Grok to confirm. Hooks written for bash fail under PowerShell on Windows.


A host that copies a plugin ignores a content change at the same version: `claude plugin update` says "already at the latest version" and leaves the cached copy stale. Bump the plugin version, or uninstall and install it again (Claude, Codex, Factory, Grok, Devin and Antigravity all work that way). `ah-media-studio` keeps its version until a release changes it, because its kit and policy hard-code the number, so refresh it by reinstalling.

## Keeping hosts lean

`removedPlugins` in `registry/context-limits.json` lists vendor plugins taken off every host on 2026-11-04, with the reason. `scripts/Set-ContextLimits.py` reports any that return on Claude, Codex or Factory. Reinstall one from the host's catalog when a task needs it. Every `ah-*` plugin stayed.

Daytona reaches every host. Claude and Factory use `daytona-skills` from their catalog, Devin installs `daytona/skills` with `devin plugins install daytona/skills --yes --local`, and Grok imports Claude's copy. Codex installs `daytona@daytona` after `codex plugin marketplace add https://github.com/daytona/skills.git`, and Antigravity runs `agy plugin install https://github.com/daytona/skills.git`. AgentHub no longer ships `ah-daytona`.

Clerk also reaches every host, but only ever from its own upstream: there is no `ah-clerk` package and there must not be one. Run `python scripts/Install-ClerkFleet.py` for a read-only plan, add `--apply` to install, or pass `--host <id>` to repair one host. `--audit` reads back the official skill texts against the upstream checkout and checks that each host's entry names `https://mcp.clerk.com/mcp` exactly. Claude, Codex, Copilot, Factory and Devin install the vendor's own plugin through the host's plugin command; Grok and Antigravity install the upstream checkout; Cursor, Cline, Amp, VS Code Insiders, OpenCode and Warp get host-local adapters. Kilo and MiMo Code get the official skills only, with no Clerk server. The installer skips every host in `inactiveAgents` (Warp and MiMo Code, retired 2026-11-19) in plan, apply and `--audit`, and `--audit` lists blocked hosts under `blocked` instead of counting them for or against the result; see [clerk-auth.md](./clerk-auth.md). Desktop and CLI aliases share their primary host's configuration, and nothing is written into `~/.agents/skills`. [clerk-auth.md](clerk-auth.md) carries the rollout detail and the acceptance contract.

OpenCode has no plugin format here and `~/.agents/skills` holds no skills, so run `scripts/Install-WarpSkills.ps1 -WarpHome "$HOME\.config\opencode"` to link its skills.

Codex uses the owner's own `~/.codex/AGENTS.md`, not the compiled policy, and Cursor has no global file route, so a repository `AGENTS.md` carries instructions there. `~/.cursor/rules/agenthub-global-policy.mdc` is not synced: refresh it by hand if anything is found to read it.

## Context limits

`registry/context-limits.json` holds the context settings for every host, or the reason a host has none. `tests/Test-ContextLimits.ps1` fails if a plugin-only host is missing. Audit with `python scripts/Set-ContextLimits.py` and write with `--apply`. It keeps no backup copy and prints each changed file with its before and after hash, and running sessions keep their old values until they restart.

Host updates can rewrite these files, so run the audit after one. Cline's `disabled` key is written over every server in `cline_mcp_settings.json`, so turn a server on in Cline's MCP panel when a task needs it.

Grok ships its user guide inside `grok.exe`. Read it there before guessing a key: `compat.claude.agents` gates `~/.claude/CLAUDE.md` and `compat.claude.rules` only gates rules directories. `grok inspect --json` then reports `compatibilityStatus: disabled` on the file. The file stays in the list, so read the status and not the count.

After any change, run `scripts/Validate-AgentHub.ps1`, `tests/Test-PortablePluginSchemas.ps1`, `tests/Test-PluginManifests.ps1`, and `tests/Test-InstalledPluginFreshness.ps1`. The freshness check also fails if an un-prefixed registration is left on Claude or Codex.

A green freshness run proves the installed **cache** matches source. It does not
prove a host session loaded it. Claude says so out loud when refreshed:
it reports `Restart to apply changes`. Until that restart happens the running session is still using the
previous copy, so record cache parity and loaded-session state as two rungs. The
one claim that follows from the test alone is that a fresh session will resolve
the current version.

`Sync-AgentHub.ps1 -Apply` does not deploy a capability runtime tree; it only
writes host MCP configuration. A package with a `deployedCatalog` row in
`registry/capabilities.json`, such as `mobile-development`, is refreshed solely
by `scripts/Sync-Capabilities.ps1 -Apply`. Measured 2026-11-05: `-Apply` on
`Sync-AgentHub.ps1` reported `Validation: OK` while the deployed catalog stayed
one version behind, and `Test-MobileDevelopment.ps1` correctly failed. That
deployer refuses a destination whose tree no longer matches the hash it recorded,
and the recorded hash does not survive a deployment made by another route, so a
legitimate refresh can need `-AdoptExisting`. Confirm first that the destination
holds nothing the source does not, then scope the run:
`pwsh -NoProfile -File scripts/Sync-Capabilities.ps1 -Apply -AdoptExisting -CapabilityId mobile-development`.

Keeping every host on the latest version is enforced by that test rather than by a schedule, because no AgentHub script may register a recurring job. It reads Claude's `installed_plugins.json` plus every cache a host copies into: Codex by version folder, Cursor by marketplace commit, Antigravity and Cline as flat folders, and Factory by nested manifest. Private overlay packages resolve under `overlays/personal/packages`, so `ah-sarosh` and `ah-linkedin` are covered rather than silently skipped.

It compares content and not only version, because a host that copies ignores a content change at an unchanged version. Measured 2026-11-05: `ah-sarosh` carried a stale `write/SKILL.md` on Antigravity and Factory while every copy reported 1.1.2, which no version comparison could have caught. A failure names the host and the exact command that fixes it. Copilot loads this repository live and Amp is rebuilt from source by `scripts/Install-AmpPlugins.py`, so neither carries a version to compare; `tests/Test-AmpPlugins.ps1` covers Amp's shape instead.

The test reads the live profile, so `tests/ci-skip.json` skips it on CI runners that have no hosts installed. A plain local `tests/Run-AllTests.ps1` run executes it.

`Sync-AgentHub.ps1` does not copy the registry to the runtime folder. After changing `registry/mcps.json`, run `scripts/Sync-Capabilities.ps1 -CapabilityId mobile-development -Apply`, or `tests/Test-MobileDevelopment.ps1` fails on `authorityParity=False`.

## Instructions

`scripts/Sync-Instructions.ps1` compiles the host instruction files from the overlay policy. Audit does not restage, so diff a real render before applying: run `-Apply -UserProfile <empty temp dir>` and compare its output with the deployed file.

## Fleet plugin command

Run a read-only plan with optional filters.

~~~powershell
pwsh -NoProfile -File scripts/AgentHub.ps1 plugins -Json
pwsh -NoProfile -File scripts/AgentHub.ps1 plugins -HostId cursor -PluginId ah-funding -Json
~~~

Add `-Apply` to repair managed drift. Apply requires the clean primary `main` checkout, matching published `origin/main`, successful CI on that exact commit, and registry validation. Alternate user profiles are audit-only. The planner distinguishes source/cache parity from session load. Native activation, account entitlement and provider acceptance remain separate checks.

The command records version and source-hash evidence under the local AgentHub runtime before invoking an installer. It holds an exclusive deployment lock and stops on failed readback. Cursor and Amp package copies restore from the prior package backup. Grok and Antigravity can reinstall the backed-up package through their native CLI. Other native registration failures retain the prior cache evidence and stop with a host-specific recovery requirement. Review the receipt before resuming that wave. A verified install deletes its rollback copy, and a run where every change verified deletes its receipt, so `runtime/plugin-deployment` only ever holds evidence for a failure.

An absent native registration stays blocked until its approved ownership and activation are established. The audit reports direct Claude MCP entries and loose shared skills as unmanaged conflicts. It preserves them. Unsupported legacy mappings stay blocked.

The plugin audit includes a `cleanup` list. Apply runs cleanup after native readback and content verification, even when the selected package is already current. It removes older managed Claude and Codex cache versions, the retired Codex Media Studio registration, and direct Copilot copies on Windows when the published marketplace copy is active. On other platforms, the audit reports direct Copilot registrations and preserves their configuration. The audit reports a Cursor-local copy beside a current Cursor marketplace install as `cursor-local-duplicate` and preserves it. Cursor and VS Code aliases share their native owner's installation. Windows cache removals go to the Recycle Bin.

A version referenced by any Claude scope stays in use. Linked paths, unrelated marketplaces, and registrations whose ownership is ambiguous are reported and preserved. Disk cache and Copilot registration cleanup defer while their host may be using them and retry on the next apply. Native AutoClaw and ZCode installations use their own updater and refuse ambiguous duplicate IDs. Copied hosts outside these cleanup routes retain their native updater's cache behavior. No scheduled job or app shutdown is added.


## Client sign-in and plan routes

Use `Invoke-CodingAgent.ps1 -Auth` for sign-in commands, and add `-HostId grok`
or another listed ID to narrow the output. The command lists each client's
native sign-in command. When operating for the user, start the login in the
target client and open the provider's authorization URL in the user's browser.
Leave sign-in and consent to the user. Keep the login process running until it
confirms completion. An installed binary or registered MCP endpoint is not an
authenticated smoke.

For GitHub, authorize with `gh auth login --hostname github.com
--git-protocol https --web` and run `gh auth setup-git`. Verify repository
access before pushing. Git and `gh` cover branch and pull request operations
for clients with a shell.

Prefer each plan's native client integration when it is available. Clients
can also use the Anthropic or OpenAI compatible endpoint documented for the
plan. Keep native Claude and Codex logins on Windows. Grok uses its native
account login. On Windows, select the Z.ai Coding Plan with
`-HostId opencode -Model zai-coding-plan/glm-5.4`; this route supports
workspace edits and Z.ai MCPs, with shell tools disabled. The plan model ids that dispatch accepts for opencode, kilo and
factory are in `skills/dispatch/references/hosts.md` -> Plan routes.

The official [Z.ai Cursor guide](https://docs.z.ai/devpack/tool/cursor)
describes Cursor editor model settings for vendor-compatible endpoints. Cursor
CLI does not consume those editor settings and instead requires Cursor
credentials through its [native CLI authentication](https://cursor.com/docs/cli/reference/authentication).

In the MiMo Codex profile set `web_search = "disabled"`: its Responses gateway
rejects the built-in web search tool. This does not disable browser QA or MCPs.

OpenCode v2 stores remote MCP servers under `mcp.servers`. Linear OAuth is per
client: use `opencode mcp auth linear` for OpenCode and `codex mcp login linear`
for Codex. If a client uses a loopback callback, relay it to that client's
active listener or use the client's callback input when supported. Keep the
listener private; never put the callback URL in chat, logs, or an issue. Verify
the resulting session by reading a Linear issue from the client that signed in.

Run supported Linux builds, tests and software renders on E2B. With a workspace
key in the controller environment, run
`node scripts/e2b-run.mjs --owner <project> --template agenthub-work-v1 --archive -- <command>`.
Personal work uses the credited-workspace launcher in the private overlay.
Use a macOS or GPU provider when the job requires those capabilities.

## Provider removal and presentation

Owner direction on 2026-11-06 removes Firecrawl and Supabase plugins, loose skills and MCP routes. Supabase credits do not imply current activation. The rollout now contains 14 public and three private plugins.

AgentHub packages retain stable `ah-*` IDs and `AH-*` display names with distinct icons. Clerk is an official upstream plugin and retains vendor identity.
