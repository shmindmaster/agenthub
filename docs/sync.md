# Keep your agents in sync

[`agenthub doctor`](../README.md) shows where your coding agents disagree. The sync engine is the second step: you keep one source of truth for your instructions, skills and MCP servers, and it writes them into each agent's own configuration format.

It covers Claude Code, OpenAI Codex, Cursor, GitHub Copilot CLI and the other agents listed in [`registry/agents.json`](../registry/agents.json). It is a set of PowerShell 7 scripts over plain JSON and Markdown, and runs on Windows, macOS (Apple silicon and Intel) and Linux. CI runs `validate`, the `sync` audit and the full test suite on all three. Nothing is written to an agent's configuration until you run `sync --apply`.

## What it keeps in sync

You describe your setup once, in your clone. AgentHub works out what each agent needs.

| You keep | AgentHub writes, per agent |
| --- | --- |
| Global instructions, as one Markdown file | The agent's global instruction file |
| Skills, in `packages/<name>/` | The agent's skills directory |
| Plugins | The agent's native plugin package where it has one, loose skills and MCP configuration where it does not |
| MCP servers, in `registry/mcps.json` | An entry in the agent's own MCP config file |
| Subagents, as `agents/*.agent.md` | Native subagent files for Codex, OpenCode and Antigravity |

An agent with no documented location for one of these is skipped rather than guessed at.

## Why it is safe to point at your agents' config

- **Audit first.** `sync` reports where agents disagree and changes nothing. `sync --apply` runs validation first and stops if it fails.
- **It never overwrites files you wrote.** An instruction file is rewritten only if AgentHub's own marker is in it. Anything else is reported as `unmanaged` and left alone. Each agent is reported as `current`, `drift` (it disagrees with your source of truth), `missing`, `unmanaged` or `skipped`.
- **No secrets in the registry.** MCP entries refer to environment variables or OAuth, never to values. [SECURITY.md](../SECURITY.md) lists what must never be committed.
- **A rehearsal mode.** The sync scripts take `-UserProfile`, which points every read and write at a throwaway home directory. The tests use it, so they cannot touch your real configuration.
- **Unknown stays unknown.** In the registry, `false` means checked and absent, and `null` means not established. Reports keep that distinction.
- **Formats come from the vendors.** [`registry/plugin-formats.json`](../registry/plugin-formats.json) names the vendor documentation each agent's plugin format was checked against. An agent without a verified plugin format gets loose skills and MCP configuration, not an invented format.
- **Private rules stay private.** Your own instructions and private packages go in a gitignored private layer (below).

## Setup

You need:

- A clone of this repository (the published npm package carries only `doctor`).
- [PowerShell 7+](https://aka.ms/powershell) (`pwsh`)
- Git
- [ripgrep](https://github.com/BurntSushi/ripgrep#installation) (`rg`, used by `validate`)
- Python 3.11+ (`python3`, or `py`/`python` on Windows). `sync --apply` uses it to parse the TOML it writes for Codex and Grok.
- Node 20+ is optional and provides the `agenthub` wrapper.

```bash
git clone https://github.com/shmindmaster/agenthub
cd agenthub

npm run init               # create your private layer and profile from examples
npm run validate
npm run sync               # read-only audit
# npm run sync -- --apply
```

`init` copies the example private layer and profile into place and writes nothing to any agent.

Without Node:

```powershell
pwsh -NoProfile -File .\scripts\AgentHub.ps1 init
pwsh -NoProfile -File .\scripts\AgentHub.ps1 validate
pwsh -NoProfile -File .\scripts\AgentHub.ps1 sync          # audit
pwsh -NoProfile -File .\scripts\AgentHub.ps1 sync -Apply   # write, after validation passes
```

A longer walkthrough is in [development/quickstart.md](development/quickstart.md).

## Try it without touching your own config

`scripts/AgentHubDemoProfile.ps1` builds a throwaway profile, applies the policy to it, edits one line, and shows the audit go from `current` to `drift` and back.

```powershell
pwsh -NoProfile -File scripts\AgentHubDemoProfile.ps1 -Action New
pwsh -NoProfile -File scripts\AgentHubDemoProfile.ps1 -Action Audit
pwsh -NoProfile -File scripts\AgentHubDemoProfile.ps1 -Action Apply
pwsh -NoProfile -File scripts\AgentHubDemoProfile.ps1 -Action Audit
pwsh -NoProfile -File scripts\AgentHubDemoProfile.ps1 -Action EditPolicy
pwsh -NoProfile -File scripts\AgentHubDemoProfile.ps1 -Action Audit
pwsh -NoProfile -File scripts\AgentHubDemoProfile.ps1 -Action Apply
pwsh -NoProfile -File scripts\AgentHubDemoProfile.ps1 -Action Audit
pwsh -NoProfile -File scripts\AgentHubDemoProfile.ps1 -Action Remove
```

The sequence and the cases where the script refuses to run are in [runbooks/demo-profile.md](runbooks/demo-profile.md).

## The private layer

Some of what you give your agents should not be public: your own instructions, private skill packs, local paths. AgentHub keeps that in `overlays/personal/`, which is gitignored. `init` creates it from [`overlays/personal.example/`](../overlays/personal.example/).

- Core never imports a private package by default. A capability is private only if its registry row says so.
- `AGENTHUB_OVERLAY=off` loads the public set only.
- Machine-specific roots go in `agenthub.profile.json`, also gitignored. [`agenthub.profile.example.json`](../agenthub.profile.example.json) is the template.

## Where things live

- `packages/<name>/` holds the canonical skill and plugin content.
- `registry/capabilities.json` records ownership and which agents get each capability.
- `registry/mcps.json` lists the shared MCP servers, with environment or OAuth references and no credential values.
- `registry/agents.json` holds each agent's native paths as `{userHome}`, `{localData}` and `{roamingConfig}` templates.
- `policy-core.md` and `global-agent-policy.md` are the portable instructions that get compiled into each agent's instruction file.
- `.agents/plugins/marketplace.json` is the plugin catalog. `.claude-plugin/marketplace.json` is its Claude-compatible projection.

Runtime output goes under the OS local-data root: `%LOCALAPPDATA%\AgentHub` on Windows, `~/Library/Application Support/AgentHub` on macOS and `${XDG_DATA_HOME:-~/.local/share}/AgentHub` on Linux.

## Platform support

| | Windows | macOS (Apple silicon, Intel) | Linux |
| --- | --- | --- | --- |
| `agenthub doctor` (Node 20+) | yes | yes | yes |
| `validate`, `sync` audit, `sync --apply` (PowerShell 7+) | yes | yes | yes |
| Test suite in CI | full | full, minus Windows-only features | full, minus Windows-only features |

An agent whose config location differs by OS declares the macOS and Linux paths in `platformPaths` in [`registry/agents.json`](../registry/agents.json), with the vendor documentation each was checked against. A Windows install path is never mapped onto another OS. [`tests/ci-skip.json`](../tests/ci-skip.json) lists every test CI does not run and why.

## Commands

```powershell
pwsh -NoProfile -File .\scripts\Validate-AgentHub.ps1
pwsh -NoProfile -File .\scripts\Sync-AgentHub.ps1 -Audit -Validate
pwsh -NoProfile -File .\tests\Run-AllTests.ps1
pwsh -NoProfile -File .\scripts\Check-RepoStandard.ps1 -All
```

`npm ci`, `npm test` and `npm run typecheck` cover doctor's own unit and fixture-home tests. `doctor` lives in `src/doctor/` as dependency-free JavaScript checked by TypeScript, so `npx` runs it without a build step.

## More documentation

- [docs/README.md](README.md) is the map.
- [product/vision.md](product/vision.md) covers what AgentHub is for and what must never enter this repository.
- [runbooks/sync-and-validate.md](runbooks/sync-and-validate.md) covers audits, deploys and validation.
