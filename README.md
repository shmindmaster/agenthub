# AgentHub

<a href="https://glama.ai/mcp/servers/shmindmaster/agenthub"><img width="380" height="200" src="https://glama.ai/mcp/servers/shmindmaster/agenthub/badge" alt="agenthub MCP server on Glama" /></a>

**Keep each agent native.** AgentHub gives you a read-only view of what coding agents load, plus explicit tools for migrating only state that is clearly AgentHub-owned.

Use each product's own account, model picker, permissions, plugins, browser/computer tools, workspaces and updates. AgentHub's doctor reads local configuration without installing plugins, changing global instructions, selecting models, suppressing vendor integrations or requiring AgentHub runtimes.

```bash
npx @shmindmaster/agenthub audit
```

`agenthub doctor` is an alias of `audit` and works the same way.

The GIF shows the audit report: agents found, MCP servers, skills, and each HIGH finding with the file and the fix.

![AgentHub audit report across coding agents](docs/assets/doctor-demo.gif)

Start here: [Native-first quickstart](docs/development/quickstart.md) · [Legacy sync utilities](docs/sync.md)

Optional community packages remain available, including [ask-before-write](packages/security/ask-before-write) and [approval-capsule](packages/product/kits/execution-controls). They are opt-ins, not dependencies of the doctor or default onboarding.

If this saves you time, a star helps other developers find it.

The audit needs Node 20+ on Windows, macOS and Linux. It is read-only: no account, no network, and nothing is written.

You use more than one coding agent. Each keeps its own MCP servers, skills and instruction files, and they quietly drift apart. `audit` reads all of them and tells you:

- **What you pay for in always-on context:** agents found, MCP servers, skills, and an estimated token footprint for instruction files and skill descriptions.
- **What is unsafe:** secrets written into MCP config and plain-`http://` remote servers. Recognised secrets are redacted (by name or by format) before printing anything; it cannot recognise a secret that has neither, so read a report before you post it publicly.
- **Where your agents disagree:** the same MCP server defined differently, a server one agent has and another lacks, and instruction files that diverge.

## What the report looks like

This is real `audit` output from a fixture home directory, trimmed. The full text is in [`docs/assets/doctor-demo.txt`](docs/assets/doctor-demo.txt). Your own run will show your machine.

```text
AgentHub audit: 6 agents · 25 MCP servers · 37 skills · 6 instruction files
Findings: 4 high · 3 warn · 35 info      Always-on context: ~4,100 tokens (estimate)

AGENT                        MCP  SKILLS  INSTRUCTIONS         ISSUES
Claude Code                    6      37  CLAUDE.md ~1.4k tok  2 high · 2 warn
OpenAI Codex                   4      34  AGENTS.md ~796 tok   1 high · 2 warn
OpenCode + OpenCode Desktop    4      34  AGENTS.md ~467 tok   2 warn
GitHub Copilot CLI             3      34  via vscode-insiders  ok
Google Antigravity             3      34  GEMINI.md ~214 tok   1 high · 1 warn
Cursor + Cursor Agent CLI      5      34  2 files ~408 tok     3 warn
21 other supported agents not found (use --all to list)

HIGH  MCP server 'github' has a GitHub token written into env.GITHUB_PERSONAL_ACCESS_TOKEN. Anything that reads, backs up or syncs this file can copy it.
      agents: claude · ~/.claude.json
      fix: In ~/.claude.json, replace the value at env.GITHUB_PERSONAL_ACCESS_TOKEN for 'github' with a reference to an environment variable (such as GITHUB_PERSONAL_ACCESS_TOKEN, set in your shell profile or OS keychain, using Claude Code's variable syntax, ${GITHUB_PERSONAL_ACCESS_TOKEN}), then rotate the exposed value at its provider.
HIGH  MCP server 'internal-docs' talks to a remote host over plain http://, so requests and any credentials travel unencrypted.
      agents: antigravity · ~/.gemini/config/mcp_config.json
      fix: In ~/.gemini/config/mcp_config.json, change the url of 'internal-docs' from http:// to https:// (the server must offer TLS; if it does not, run it on loopback or put it behind a TLS proxy).
WARN  MCP server 'figma' will not start: '~/.local/bin/figma-mcp' is not on PATH or does not exist.
      agents: cursor + cursor-agent · ~/.cursor/mcp.json
      fix: Install '~/.local/bin/figma-mcp' (check with `which figma-mcp`), or set the command of 'figma' in ~/.cursor/mcp.json to its full path.
```

## Supported agents

Claude Code, Claude Desktop, OpenAI Codex, Cursor, Cursor Agent CLI, GitHub Copilot CLI, OpenCode (CLI and Desktop), Cline, Sourcegraph Amp, Devin, Factory Droid, Grok CLI, Google Antigravity (CLI, Desktop and IDE), Kilo CLI, VS Code and VS Code Insiders, Z.ai ZCode, plus inventory-only support for AutoClaw, Grok Bot and Manus Studio. Retired tools such as Windsurf and Warp are still detected. The catalog is [`registry/agents.json`](registry/agents.json); to add an agent, use the "new agent host" issue template.

## Options

```bash
npx @shmindmaster/agenthub audit [options]
```

| Option | What it does |
| --- | --- |
| `--format <text|markdown|json>` | Choose the output. `markdown` prints a GitHub-safe report (headline counts, findings grouped by severity, a per-agent table and the context-cost estimate with its method); paste it into an issue or PR. `json` is the same as `--json`. |
| `--json` | Print the full report as JSON (recognised secret values are redacted) |
| `--strict` | Exit 1 when any high-severity finding is reported |
| `--host <id>` | Only check these agents (repeat the flag or comma-separate) |
| `--all` | Also list agents that were not found |
| `--verbose`, `-v` | List every info finding |
| `--home <dir>` | Inspect another home directory, such as a fixture or a copied config |
| `--registry <dir>` / `--no-registry` | Compare against the AgentHub registry in a directory, or compare agents only with each other |
| `--probe-remote` | Send one unauthenticated MCP `initialize` to remote servers that have no credentials configured, to see whether they answer. Opt-in; this is the one option that touches the network. |
| `--timeout <ms>` | Probe timeout per server (default 5000) |
| `--native` | Read inventory from an installed Devin CLI or Windows AutoClaw runtime |
| `--native-health`, `--native-timeout <ms>` | Check MCP connectivity through the installed Grok CLI. It can contact remote servers or start configured MCP processes. |
| `--color`, `--no-color` | Force colour on or off (`NO_COLOR` and `FORCE_COLOR` also work) |

`agenthub doctor --help` prints the same list.

Every finding prints a concrete fix: the file to open and the edit or command to run. Findings and fixes name the file and the key, and never include a recognised secret value; arguments and command lines are shown with recognised credentials masked.

```bash
npx @shmindmaster/agenthub audit --format markdown > doctor-report.md
```

**Audit from inside your agent.** `npx @shmindmaster/agenthub mcp` serves doctor as one read-only MCP tool over stdio, so an agent can audit itself:

```json
{
  "mcpServers": {
    "agenthub": { "command": "npx", "args": ["-y", "@shmindmaster/agenthub", "mcp"] }
  }
}
```

In Claude Code, the `ah-agent-audit` plugin adds an "audit my agents" skill that runs doctor and leads with the headline and every HIGH finding:

```bash
claude plugin marketplace add shmindmaster/agenthub
claude plugin install ah-agent-audit@agenthub
```

Cursor and Codex can install the same plugin from this repository's catalogs. Details are in [packages/agent-audit](packages/agent-audit/README.md).

## Use it in CI

Exit codes: `0` report printed, `1` with `--strict` when there is a high-severity finding, `2` usage or runtime error.

```bash
npx @shmindmaster/agenthub audit --strict --no-color
```

Doctor inspects the home directory of the machine it runs on. In CI, point `--home` at a directory that holds the agent config files you want checked.

To audit the agent configs in a repository and get GitHub code scanning alerts, use `--project <dir> --format sarif` or the `shmindmaster/agenthub` action: see [docs/ci.md](docs/ci.md).

## Explicit, ownership-scoped migration

Migration is separate from diagnosis and previews changes only for uniquely marked `agenthub:owned:<id>` blocks. Applying or rolling back changes is temporarily disabled: the current replacement mechanism cannot guarantee preservation of concurrent edits and file metadata. Existing journals can still be previewed; unknown or ambiguous ownership is left untouched.

From a repository clone:

```bash
node scripts/agenthub-cli.mjs migrate --help
node scripts/agenthub-cli.mjs rollback --help
```

The repository still contains legacy PowerShell deployment utilities for existing users. Normal `sync -Apply` and `plugins -Apply` are non-writing and invoke no writers unless paired with `-LegacyManagedSync`. That explicit opt-in can deploy AgentHub instructions, skills, MCP entries, and plugin registrations, and can prune entries under legacy suppression policy. Review the scope before using it. See [docs/sync.md](docs/sync.md).

## How it compares

As of December 2026. These tools mostly do different jobs and work well together: use native setup or install tooling, then run `agenthub audit` to inspect the result. "Not claimed" means this README makes no claim; see each project's own documentation.

| | Audits what is loaded | Shows cross-agent disagreement | Writes config | Checks for secrets |
| --- | --- | --- | --- | --- |
| AgentHub audit | Yes | Yes | No (read-only) | Yes, recognised values are redacted |
| ruler | Not claimed | Not claimed | Yes | Not claimed |
| rulesync | Not claimed | Not claimed | Yes | Not claimed |
| `npx skills` | Not claimed | Not claimed | Yes (installs skills) | Not claimed |
| Skill bundles (Superpowers and similar) | No | No | Yes (add skills and workflows) | No |
| Vendor managed settings | Single vendor | No | Enforces policy for that vendor | Not claimed |

The table row describes doctor only. Legacy sync utilities can write configuration, but run separately and only when explicitly invoked.

## Privacy

No telemetry. Doctor reads local files and prints a report. It does not write anything or phone home. Only `--probe-remote`, `--native` and `--native-health` go beyond reading files, and only when you pass them. See [SECURITY.md](SECURITY.md) to report a vulnerability.

## Contributing

Start with [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Look for issues labelled [good first issue](https://github.com/shmindmaster/agenthub/labels/good%20first%20issue). Changes are recorded in [CHANGELOG.md](CHANGELOG.md); scope and known gaps are in [ROADMAP.md](ROADMAP.md).

## License

[Apache-2.0](LICENSE)

---

**More tools for agents that act on real systems** (all Apache-2.0):
[AgentHub](https://github.com/shmindmaster/agenthub) keeps your coding agents on one standard ·
[faultplane](https://github.com/shmindmaster/faultplane) replays retries and timeouts in CI ·
[Heatlot](https://github.com/shmindmaster/heatlot) checks supplier certs with cited verdicts ·
[Torq](https://github.com/shmindmaster/torq) keeps SAP and Maximo in step with human approval ·
[ask-before-write](https://github.com/shmindmaster/agenthub/tree/main/packages/security/ask-before-write) ·
[approval-capsule](https://github.com/shmindmaster/agenthub/tree/main/packages/product/kits/execution-controls) ·
[replyonce](https://github.com/shmindmaster/faultplane/tree/main/packages/replyonce) ·
[subtext-scan](https://github.com/shmindmaster/faultplane/tree/main/packages/subtext-scan) ·
[prompt-safeguards](https://github.com/shmindmaster/faultplane/tree/main/packages/safeguards)
