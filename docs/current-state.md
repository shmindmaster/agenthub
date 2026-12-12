# Current State

What is true of AgentHub now. Keep this page to one screen: replace a line when the fact changes. History is in git and Linear.

## What ships

- **Public core.** `github.com/shmindmaster/agenthub` is the public source for optional diagnostics and packages. Native hosts own accounts, models, permissions, integrations and updates. Private packages and registry rows live in the overlay beside it, `agenthub-private`; public-only doctor/migration use does not require that checkout.
- **Packages.** `browser`, `funding`, `media-studio`, `product`, `research`, `security`. The `assemblyai`, `coding-agent-dispatch` and `mobile-development` packages are owner-specific and ship from the private overlay, which the sync resolves like any other private package. Each version is in the package's `plugin.json`; `registry/capabilities.json` owns the list.
- **Explicit deployment only.** Doctor and ordinary installation/update operations do not write host configuration. Retained PowerShell sync/plugin applies are legacy opt-ins; see [docs/sync.md](sync.md).
- **Legacy registry state.** Older fleet manifests still describe package exclusions and host-specific deployment policy. They are not native host policy or a default doctor dependency; applying legacy deployment commands can enforce those manifests.
- **Plugins only.** `deployLooseSkills` is false, so no loose skills are copied to hosts. `activationPolicy.pluginOnly` in `registry/mcps.json` lists the only direct MCP entries each host may have.

## Hosts

- `scripts/lib/FleetRoles.ps1` and `registry/agents.json` own which hosts are retained or supported. `registry/fleet-profile.json` owns what may be dispatched and why a host is refused.
- Install, refresh and remove commands per host: the plugin deployment runbook, kept in the operator overlay.
- Retired, do not restore: Warp, Kiro, Qoder, Hermes, Gemini CLI, CodeRabbit, MiMo Desktop, Windsurf (now Devin Desktop). MiMo Code and Qwen Code carry no capability deployments; the dispatch policy still allows them.
- Policy: custom models such as MiMo are extra selectable options and never replace a host's default.
- Cursor installs `ah-*` from its own `agenthub` and private-overlay marketplaces (`.cursor-plugin/marketplace.json`, registered by `Sync-AgentHub.ps1 -Apply`, which also re-registers one whose pinned commit lags the remote HEAD); Claude import is off since 2026-12-01, and each plugin is installed once from Cursor's Plugins panel because Cursor has no headless install.

## Retired, do not reintroduce

- Local AI on this PC: models, embedders, speech and local gateways.
- Railway, Firecrawl, Supabase and Chrome DevTools packages or routes. The Slack package is retired too; its plan stays only as the design record that `registry/bundles.json` cites.
- `.vscode/mcp.json` as AgentHub-authored state.

## Compute and CI

- Heavy work prefers E2B: `node scripts/e2b-run.mjs --owner <project> -- <command>`. Use `--archive` for a committed snapshot without Git history, with the source revision available as `E2B_SOURCE_REVISION`. If E2B cannot, pick Daytona or AWS by lower cost for that job.
- [Reusable Linux CI and Kubernetes checks](runbooks/e2b-ci.md) use the caller's committed source. The coding-agent dispatch plugin owns sandbox handoff, MCP gateway access and Archil mounts. The product plugin runs [analysis and charts](../packages/product/references/e2b-analysis.md) in E2B Code Interpreter.
- Inference gateway: `registry/inference-providers.json` holds the provider shape and host adapters with placeholder values (the private overlay's `privacy/inference-providers.json` supplies the gateway and model); the gateway code, operator routes and recovery live in the private overlay.
- **Legacy model tooling:** `scripts/Set-AgentStandard.py` and inference-provider sync are not part of ordinary doctor, init, update, or plugin workflows. They remain explicit legacy utilities and can modify host model/provider configuration when applied; they do not define native defaults.
- Pull-request CI runs on GitHub-hosted runners (`.github/workflows/ci.yml`). `ci/codebuild` is an unadopted template (its runbook is kept in the operator overlay).

## Known constraints

- Installed and list-verified is not the same as exercised in a fresh host session. Say which one was checked.
- A `Run-AllTests.ps1` hang at `Test-SyncAgentHubRegistryRoot` was seen twice on 2026-08-11 and not since. Run that file alone before treating it as a failure.
- `tests/ci-skip.json` lists the tests that need this PC or one operating system.

## Verify

```powershell
pwsh -NoProfile -File .\scripts\Validate-AgentHub.ps1
pwsh -NoProfile -File .\tests\Run-AllTests.ps1
pwsh -NoProfile -File .\scripts\Check-RepoStandard.ps1 -All
```
