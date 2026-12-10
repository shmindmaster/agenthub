# Current State

What is true of AgentHub now. Keep this page to one screen: replace a line when the fact changes. History is in git and Linear.

## What ships

- **Public core.** `github.com/shmindmaster/agenthub` is the only control-plane repository. Private packages and registry rows live in the overlay beside it, `agenthub-private`; core never imports the overlay.
- **Packages.** `browser`, `funding`, `media-studio`, `product`, `research`, `security`. The `assemblyai`, `coding-agent-dispatch` and `mobile-development` packages are owner-specific and ship from the private overlay, which the sync resolves like any other private package. Each version is in the package's `plugin.json`; `registry/capabilities.json` owns the list.
- **Vendor first.** AgentHub ships a plugin only where no vendor marketplace provides one.
- **Fleet removals.** AssemblyAI, Clerk, Descript, Sentry and Google Drive agent integrations are suppressed from fleet sync. AutoGLM is a retired fleet skill. Existing provider application code and credentials are outside this change.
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
- Inference gateway: `registry/inference-providers.json` holds the provider shape and host adapters with placeholder values (the private overlay's `privacy/inference-providers.json` supplies the gateway and model); `scripts/daytona-inference` holds the gateway code. Public pointer: [aws-qwen4-inference.md](./runbooks/aws-qwen4-inference.md). Operator routes and recovery live in the private overlay.
- Default and escalation standard: `scripts/Set-AgentStandard.py` (audit by default, `--apply` writes) sets every coding host's default model from one ladder, drops retired models and dead providers, and deletes stale backups. Neutral rows are in `registry/agent-standard.json`; the provider id and ladder come from the overlay's `privacy/agent-standard.json`. Run `Sync-InferenceProviders.ps1 -Apply` first, because the ladder names models that adapter writes. The `edit-items` op edits matching list items in place, which is how a hand-curated Codex model catalog is kept reproducible. `scripts/Test-CodexCatalogSweep.py` proves the result: one real `codex exec` turn per catalog model (write a file, copy it in the shell), with a verifier that cannot be satisfied by echoing the prompt; it spends model calls, so it is never part of the test suite beyond `--selftest`. `scripts/Test-CodexModelSwitch.py` goes further per model: a fresh turn, a shell tool-call turn, and a mid-thread switch to the next model in a ring (so each model is switched into and out of once); `--drill rate-limit|unavailable` sends the gateway's `x-agenthub-drill` header so the requested model fails and its fallback has to answer. Same spending rule.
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
