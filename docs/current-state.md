# Current State

What is true of AgentHub now. Keep this page to one screen: replace a line when the fact changes. History is in git and Linear.

## What ships

- **Public core.** `github.com/shmindmaster/agenthub` is the only control-plane repository. Private packages and registry rows live in the overlay beside it, `agenthub-private`; core never imports the overlay.
- **Packages.** `assemblyai`, `browser`, `coding-agent-dispatch`, `funding`, `media-studio`, `mobile-development`, `product`, `research`, `security`. Each version is in the package's `plugin.json`; `registry/capabilities.json` owns the list.
- **Vendor first.** AgentHub ships a plugin only where no vendor marketplace provides one.
- **Fleet removals.** AssemblyAI, Clerk, Descript, Sentry and Google Drive agent integrations are suppressed from fleet sync. AutoGLM is a retired fleet skill. Existing provider application code and credentials are outside this change.
- **Plugins only.** `deployLooseSkills` is false, so no loose skills are copied to hosts. `activationPolicy.pluginOnly` in `registry/mcps.json` lists the only direct MCP entries each host may have.

## Hosts

- `scripts/lib/FleetRoles.ps1` and `registry/agents.json` own which hosts are retained or supported. `registry/fleet-profile.json` owns what may be dispatched and why a host is refused.
- Install, refresh and remove commands per host: [runbooks/plugin-deployment.md](./runbooks/plugin-deployment.md).
- Retired, do not restore: Warp, Kiro, Qoder, Hermes, Gemini CLI, CodeRabbit, MiMo Desktop, Windsurf (now Devin Desktop). MiMo Code and Qwen Code carry no capability deployments; the dispatch policy still allows them.
- Owner rule (2026-11-09): custom models such as MiMo are extra selectable options and never replace a host's default.
- Cursor installs `ah-*` from its own `agenthub` and `sarosh-private` marketplaces (`.cursor-plugin/marketplace.json`, registered by `Sync-AgentHub.ps1 -Apply`, which also re-registers one whose pinned commit lags the remote HEAD); Claude import is off since 2026-12-01, and each plugin is installed once from Cursor's Plugins panel because Cursor has no headless install.

## Retired, do not reintroduce

- RepoWise (SH-4670). Use native source search and committed `openwiki/` pages.
- Local AI on this PC: models, embedders, speech and local gateways.
- Railway, Firecrawl, Supabase and Chrome DevTools packages or routes. The Slack package is retired too; its plan stays only as the design record that `registry/bundles.json` cites.
- `.vscode/mcp.json` as AgentHub-authored state.

## Compute and CI

- Heavy work prefers E2B: `node scripts/e2b-run.mjs --owner <project> -- <command>`. Use `--archive` for a committed snapshot without Git history, with the source revision available as `E2B_SOURCE_REVISION`. Use Daytona for workloads E2B cannot satisfy.
- [Reusable Linux CI and Kubernetes checks](runbooks/e2b-ci.md) use the caller's committed source. The coding-agent dispatch plugin owns sandbox handoff, MCP gateway access and Archil mounts. The product plugin runs [analysis and charts](../packages/product/references/e2b-analysis.md) in E2B Code Interpreter.
- Inference gateway: `registry/inference-providers.json` lists its two model aliases (`qwen3.8-27b-unc-q8`, `inkling2-min-26b-unc-q8-128k`) and hosts; `scripts/daytona-inference` deploys it. The official `inkling-mini` AWS backend and stable gateway were verified on 2026-12-01; see [aws-inkling-inference.md](./runbooks/aws-inkling-inference.md) for host routes and current operating limits.
- Pull-request CI runs on GitHub-hosted runners (`.github/workflows/ci.yml`). [`ci/codebuild`](./runbooks/codebuild-pr-ci.md) is an unadopted template (CORE-26).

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
