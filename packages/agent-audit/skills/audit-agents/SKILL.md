---
name: audit-agents
description: Audits every coding agent on this machine and reports the headline plus each HIGH finding with its fix. Use when asked to audit or check my agents, find secrets in agent configs, or see which MCP servers and skills each agent loads.
metadata:
  version: "0.3.1"
---

# Audit my agents

AgentHub doctor reads the config files of the coding agents on this machine (Claude Code, Codex, Cursor, Copilot CLI, Windsurf, Cline and more) and reports what each one loads. It is read-only and offline: it never changes a file, never calls the network, and redacts the secret values it recognises.

## Run it

Run the published CLI, pinned, in a shell:

```sh
npx -y @shmindmaster/agenthub@0.5.0 audit --json
```

- Add `--host claude,codex` only when the user names specific agents, and `--all` only when they ask which agents were not found.
- To audit one repository's project-level configs (`.mcp.json`, `AGENTS.md`, `.cursor/rules` and similar) instead of the home directory, add `--project <dir>`.
- If the session already has the AgentHub MCP server configured (`npx -y @shmindmaster/agenthub mcp`), you can call its `doctor` tool instead. It returns the same report.

## Report it

The result is a JSON report. Lead with the headline and give the full detail only for what matters:

1. **Headline**, in one line from `summary`: how many agents were found (`hostsFound`), how many distinct MCP servers and skills they load, and the counts of `high` and `warn` findings.
2. **Every HIGH finding** (`findings[]` where `severity` is `high`): what it is, which agents it affects (`hosts`), the file, and the fix the finding gives. Quote the finding's own wording for the fix; do not invent one.
3. **WARN findings**: a count and one line per distinct code. List them in full only when the user asks.
4. Leave out INFO findings unless the user asks.

If there are no HIGH findings, say so plainly in the headline.

## Rules

- Never print a secret. The report redacts secret values; do not try to read the underlying file to recover one.
- Do not edit any agent config as part of the audit. If the user asks you to fix a finding, show the exact change and make it only after they agree, one file at a time.
- A finding names the config file it came from. When you suggest a fix, point to that file, not a guess.
