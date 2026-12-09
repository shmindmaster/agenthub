# AgentHub Agent Audit plugin (`ah-agent-audit`)

One skill, **audit-agents**. Ask your agent to "audit my agents" and it checks every coding agent on the machine: the MCP servers, skills and instruction files each one loads, secrets written into configs, unpinned packages, and drift between agents. It leads with the headline and every HIGH finding with its fix.

The skill runs the published CLI, pinned: `npx -y @shmindmaster/agenthub@0.5.0 audit --json`. Audit reads files only, never calls the network, and redacts the secret values it recognises. The plugin bundles no MCP server; if you want doctor as an MCP tool, add `npx -y @shmindmaster/agenthub mcp` to your agent's MCP config (it is listed in the official MCP Registry as `io.github.shmindmaster/agenthub`).

## Install

Claude Code:

```sh
claude plugin marketplace add shmindmaster/agenthub
claude plugin install ah-agent-audit@agenthub
```

Cursor and Codex read the same package through `.cursor-plugin/plugin.json` and `.codex-plugin/plugin.json`. The catalogs that list it are `.cursor-plugin/marketplace.json` and `.agents/plugins/marketplace.json` at the repository root.

No plugin? The same check runs from any shell:

```sh
npx @shmindmaster/agenthub doctor
```

## Layout

- `plugin.json`: the version authority. Every host manifest and the skill's `metadata.version` carry the same number.
- `.claude-plugin/`, `.codex-plugin/`, `.cursor-plugin/`: host manifests.
- `skills/audit-agents/SKILL.md`: how to run the check and report it.

When the CLI version changes, move the pin in the skill and its test fixture together.
