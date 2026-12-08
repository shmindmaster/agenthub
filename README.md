# AgentHub

[![CI](https://github.com/shmindmaster/agenthub/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/shmindmaster/agenthub/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@shmindmaster/agenthub.svg)](https://www.npmjs.com/package/@shmindmaster/agenthub)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](./LICENSE)

**Works in Claude Code but not in Codex?** Every coding agent on your machine keeps its own copy of your MCP servers, skills and instruction files, and they quietly stop matching. `agenthub doctor` reads all of them and reports what is unsafe, unpinned or out of sync.

```bash
npx @shmindmaster/agenthub doctor
```

Read-only, no account, no PowerShell, nothing to configure. Node 20+ on Windows, macOS and Linux. Or install it for a shorter command: `npm install -g @shmindmaster/agenthub`, then `agenthub doctor`.

```text
AgentHub doctor 0.1.0 · read-only · no network
Home: /home/you   Registry: none, comparing agents with each other

AGENT             MCP  SKILLS  INSTRUCTIONS        ISSUES
Claude Code         3       2  CLAUDE.md ~684 tok  1 high · 2 warn
OpenAI Codex        2       2  AGENTS.md ~10 tok   2 warn
Cursor              2       2  -                   1 high
Cursor Agent CLI    2       2  -                   1 high

HIGH  MCP server 'postgres' has a GitHub token written into env.PG_TOKEN. Anything that reads, backs up or syncs this file can copy it.
      agents: claude · ~/.claude.json
      fix: Move it to an environment variable or the OS keychain and reference it, then rotate the exposed value.
HIGH  MCP server 'docs' talks to a remote host over plain http://, so requests and any credentials travel unencrypted.
      agents: cursor, cursor-agent · ~/.cursor/mcp.json
WARN  MCP server 'postgres' is configured differently across agents: claude -> stdio:node pg-mcp.js --readonly; codex -> stdio:node pg-mcp.js.
      agents: claude, codex
Summary: 5 of 29 agents found, 8 MCP server entries, 2 skills. 2 high, 3 warn, 8 info. Nothing was written.
```

That output is from a test fixture home, trimmed. Run it against your own machine to see yours.

## What doctor checks

- **Which agents are set up**, from their own config files: Claude Code, Claude Desktop, OpenAI Codex, Cursor and the Cursor CLI, GitHub Copilot CLI, OpenCode, Cline, Amp, Devin, Factory Droid, Grok CLI, Google Antigravity, Kilo CLI, VS Code and VS Code Insiders, plus the retired hosts it still detects. Hosts come from [`registry/agents.json`](./registry/agents.json), and paths resolve per OS.
- **What each host declares**: MCP servers (JSON, JSONC and TOML, in each agent's own dialect), skills including the shared `~/.agents/skills` library, and global instruction files with a rough token count.
- **Risky MCP configs**: keys and tokens written into a config (the value is never printed), remote servers over plain `http://`, remote servers with no credentials, commands not on `PATH` so the server cannot start, and `npx`/`uvx` packages with no pinned version.
- **Drift**: the same server defined differently in two agents, servers present in some agents but not others, two copies of one skill, skills without `name`/`description` frontmatter, and instruction files that differ between agents. Inside an AgentHub checkout, or with `--registry <dir>`, it also compares each agent with the registry.

By default Doctor reads files without starting a subprocess or connecting to the network. `--probe-remote` sends an unauthenticated MCP `initialize` request to remote servers without configured credentials. `--native` reports Devin CLI's MCP and skill discovery, including entries supplied by plugins. On Windows it also reports plugin status, declared plugin MCPs, and skills from AutoClaw's bundled runtime when one initialized account profile is available. Native inventory does not verify credentials or exercise MCP tools. Use `--native-health --host grok` to check Grok's effective MCP connections, including plugin imports, using the installed client. Grok can contact remote servers or start configured local MCP processes during the check. [Devin CLI plugins](https://docs.devin.ai/cli/extensibility/plugins/overview) · [AutoClaw setup](docs/runbooks/autoclaw.md)

| Option | What it does |
| --- | --- |
| `--json` | Full report as JSON, with secret values redacted |
| `--host codex,cursor` | Only check these agents |
| `--home <dir>` | Inspect another home directory, such as a fixture or a teammate's copied config |
| `--probe-remote` | Check whether remote MCP servers without credentials answer anyway |
| `--native-health` | Check Grok's native MCP connectivity. Add `--host grok --json` for per-server outcomes and tool counts. Automation should evaluate those outcomes directly. |
| `--native-timeout <ms>` | Set the overall native health deadline. Default is 120000 milliseconds. |
| `--native` | Add native Devin CLI and Windows AutoClaw discovery. Use `--host devin --native --json` or `--host autoclaw --native --json` to see the names and activation state. |
| `--strict` | Exit 1 when there is any high-severity finding, for CI |
| `--no-registry` | Compare agents with each other even inside an AgentHub checkout |
| `--verbose` | List every info finding |

`agenthub doctor --help` lists the rest.

## Use doctor from your agent (MCP)

`agenthub mcp` serves the same check as one read-only MCP tool, `doctor`, over stdio. It never probes the network or runs another CLI, and secret values stay redacted.

```json
{
  "mcpServers": {
    "agenthub": { "command": "npx", "args": ["-y", "@shmindmaster/agenthub@0.2.0", "mcp"] }
  }
}
```

Matching your agents up is the other half of the repository: a sync engine that writes one canonical policy, skill set and MCP list into every host, so they stop disagreeing in the first place. It runs from a clone and needs PowerShell 7 — [jump to it](#keeping-them-in-sync).

## Keeping them in sync

If you run more than one AI coding agent, you end up with several copies of the same instructions, skills and MCP server settings, and they slowly stop matching. AgentHub keeps one canonical copy, writes it into each agent's own configuration format, and tells you when an agent has drifted from it.

It targets Claude Code, OpenAI Codex, Cursor, GitHub Copilot CLI and the other agents listed in [`registry/agents.json`](./registry/agents.json). The sync engine is a set of PowerShell 7 scripts over plain JSON and Markdown. It runs on Windows, macOS (Apple silicon and Intel) and Linux: CI runs `validate`, the `sync` audit and the full test suite on all of them. Each host's paths follow its documented layout per OS, for example `~/.claude` everywhere, Cursor and VS Code settings under `%APPDATA%`, `~/Library/Application Support` or `~/.config`, and Devin under `%APPDATA%\devin` on Windows but `~/.config/devin` on macOS and Linux. A few owner-workstation integrations are Windows-only (see [Platform support](#platform-support)). Nothing is written to an agent's configuration until you run `sync --apply`.

### What it keeps in sync

You describe your setup once, in this repository. AgentHub works out what each host needs.

| You keep | AgentHub writes, per host |
| --- | --- |
| Global policy, as one Markdown file | The host's global instruction file |
| Skills, in `packages/<name>/` | The host's skills directory |
| Plugins | The host's native plugin package where it has one, loose skills and MCP configuration where it does not |
| MCP servers, in `registry/mcps.json` | An entry in the host's own MCP config file |
| Subagents, as `agents/*.agent.md` | Native subagent files for Codex, OpenCode and Antigravity |

A host with no documented location for one of these is skipped rather than guessed at.

The registry's active hosts are the six retained families (Claude Code, OpenAI Codex, OpenCode, Kilo CLI, Factory Droid and Devin), the supported hosts (GitHub Copilot CLI, Google Antigravity, Grok CLI, Cline, Cursor, Cursor Agent and Amp), VS Code Insiders as an editor, and OpenCode Desktop as a companion. Retired hosts (Windsurf, Warp, MiMo Code, MiMo Desktop, Qwen Code and CodeRabbit) stay in `inactiveAgents`: `doctor` still detects them, but `sync` no longer targets them.

### Why you can trust it with your agents' config

AgentHub edits files your agents read at startup, so its defaults are cautious.

- **Audit first.** `sync` reports drift and changes nothing. `sync --apply` runs validation first and stops if it fails.
- **Your hand-written files are safe.** A host instruction file is rewritten only if AgentHub's own managed marker is in it. Anything else is reported as `unmanaged` and left alone. Each host is reported as `current`, `drift`, `missing`, `unmanaged` or `skipped`.
- **No secrets in the registry.** MCP entries refer to environment variables or OAuth, never to values. [SECURITY.md](./SECURITY.md) lists what must never be committed.
- **A rehearsal mode.** The sync scripts take `-UserProfile`, which points every read and write at a throwaway home directory. The tests use it, so they cannot touch your real configuration.
- **Unknown stays unknown.** In the registry, `false` means checked and absent, and `null` means not established. Reports keep that distinction instead of rounding it off.
- **Formats come from the vendors.** [`registry/plugin-formats.json`](./registry/plugin-formats.json) names the vendor documentation each host's plugin format was checked against. A host without a verified plugin format gets loose skills and MCP configuration, not an invented format.
- **Private rules stay private.** Your own policy and private packages go in a gitignored overlay (below). On a machine marked as an overlay host, a sync that cannot find the overlay policy fails instead of deploying the public one over it.

AgentHub was built by Sarosh Hussain as the control plane for his own machine. The registry, scripts and tests in this repository are the ones he runs, with his private overlay left out.

## Sync engine quickstart

You need [PowerShell 7+](https://aka.ms/powershell) (`pwsh`), Git, [ripgrep](https://github.com/BurntSushi/ripgrep#installation) (`rg`, used by `validate`) and Python 3.11+ (`python3`, or `py`/`python` on Windows; `sync --apply` parses the TOML it writes for Codex and Grok with `tomllib`). Node 20+ is optional and provides the `agenthub` wrapper. The sync engine runs from a clone; the published npm package `@shmindmaster/agenthub` carries only `doctor`, so in a clone run the wrapper through the repository's npm scripts (or `npm install -g .` for an `agenthub` command that points at the clone).

```bash
git clone https://github.com/shmindmaster/agenthub
cd agenthub

npm run init               # local overlay + profile from examples
npm run validate
npm run sync               # read-only drift audit
# npm run sync -- --apply
```

`init` copies the example overlay and profile into place and writes nothing to any host.

Or, without Node:

```powershell
pwsh -NoProfile -File .\scripts\AgentHub.ps1 init
pwsh -NoProfile -File .\scripts\AgentHub.ps1 validate
pwsh -NoProfile -File .\scripts\AgentHub.ps1 sync
```

Walkthrough: [docs/development/quickstart.md](./docs/development/quickstart.md).

### Watch drift happen without touching your own config

`scripts/AgentHubDemoProfile.ps1` builds a throwaway profile, applies the policy to it, edits one policy line, and shows the audit go from `current` to `drift` and back.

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

The sequence and the cases where the script refuses to run are in [docs/runbooks/demo-profile.md](./docs/runbooks/demo-profile.md).

## The personal overlay

Some of what you give your agents should not be public: owner-specific policy, private skill packs, local paths. AgentHub keeps that in `overlays/personal/`, which is gitignored. `init` creates it from [`overlays/personal.example/`](./overlays/personal.example/).

- Core never imports an overlay package by default. A capability is private only if its registry row says so.
- `AGENTHUB_OVERLAY=off` loads the public graph only.
- Machine-specific roots go in `agenthub.profile.json`, also gitignored. [`agenthub.profile.example.json`](./agenthub.profile.example.json) is the template.

## Where things live

- `packages/<name>/` holds the canonical capability content.
- `registry/capabilities.json` records ownership and which hosts get each capability.
- `registry/mcps.json` lists the shared MCP servers, with environment or OAuth references and no credential values.
- `registry/agents.json` holds each host's native paths as `{userHome}`, `{localData}` and `{roamingConfig}` templates. [docs/architecture/control-plane-modules.md](./docs/architecture/control-plane-modules.md) explains how they resolve.
- `policy-core.md` and `global-agent-policy.md` are the portable policy that gets compiled into each host's instruction file.
- `.agents/plugins/marketplace.json` is the plugin catalog. `.claude-plugin/marketplace.json` is its Claude-compatible projection.

Runtime output goes under the OS local-data root: `%LOCALAPPDATA%\AgentHub` on Windows, `~/Library/Application Support/AgentHub` on macOS and `${XDG_DATA_HOME:-~/.local/share}/AgentHub` on Linux. Do not commit credentials, customer data or generated media.

## Platform support

| | Windows | macOS (Apple silicon, Intel) | Linux |
| --- | --- | --- | --- |
| `agenthub doctor` (Node 20+) | yes | yes | yes |
| `validate`, `sync` audit, `sync --apply` (PowerShell 7+) | yes | yes | yes |
| Coding-agent dispatch, demo profile | yes | yes | yes |
| Test suite in CI | full | full, minus Windows-host features | full, minus Windows-host features |

A host whose config location differs by OS declares the macOS and Linux paths in `platformPaths` in [`registry/agents.json`](./registry/agents.json), with the vendor documentation each was checked against. A Windows install pin (`.exe`, `.cmd`, `AppData`) is never mapped onto another OS; for a CLI that installs onto `PATH`, its command name is looked up there instead.

Windows-only by design, because they depend on Windows facilities with no macOS or Linux equivalent:

- **The mobile device lab** installs synthetic APKs and captures their screens on E2B Android. Physical-device checks and iOS simulator jobs use the device or Mac selected by the mobile lab.

[`tests/ci-skip.json`](./tests/ci-skip.json) lists every test CI does not run and why: tests that read the owner's own machine, and the Windows-host features above on macOS and Linux.

## Commands

```powershell
pwsh -NoProfile -File .\scripts\Validate-AgentHub.ps1
pwsh -NoProfile -File .\scripts\Sync-AgentHub.ps1 -Audit -Validate
pwsh -NoProfile -File .\tests\Run-AllTests.ps1
pwsh -NoProfile -File .\scripts\Check-RepoStandard.ps1 -All

npm ci                     # doctor's dev tooling: TypeScript checking only
npm test                   # doctor unit and fixture-home tests
npm run typecheck
```

`doctor` lives in `src/doctor/` as dependency-free JavaScript checked by TypeScript (`checkJs`), so `npx` runs it without a build step.

`Check-RepoStandard.ps1` checks the repositories named in `registry/repo-standard.json` against the repository standard. That roster is the author's; edit it, or pass `-ConfigPath`, to check your own.

## Documentation

- [docs/README.md](./docs/README.md) is the map.
- [docs/product/vision.md](./docs/product/vision.md) covers what AgentHub is for and what must never enter this repository.
- [docs/runbooks/sync-and-validate.md](./docs/runbooks/sync-and-validate.md) covers drift audits, deploys and validation.

## Project

- [CONTRIBUTING.md](./CONTRIBUTING.md) — layout, rules and the checks to run before a pull request.
- [SECURITY.md](./SECURITY.md) — report a vulnerability privately.
- [ROADMAP.md](./ROADMAP.md) — scope, known gaps, and what is deliberately not planned.
- [LICENSE](./LICENSE) — Apache-2.0.
