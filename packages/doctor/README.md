# AgentHub Doctor plugin (`ah-doctor`)

One skill, **audit-agents**, and one read-only MCP tool, `doctor`. Ask your agent to "audit my agents" and it checks every coding agent on the machine: the MCP servers, skills and instruction files each one loads, secrets written into configs, unpinned packages, and drift between agents. It leads with the headline and every HIGH finding with its fix.

The MCP server is the published CLI, pinned: `npx -y @shmindmaster/agenthub@0.4.0 mcp`. It reads files only, never calls the network, and redacts secret values.

## Install

Claude Code:

```sh
claude plugin marketplace add shmindmaster/agenthub
claude plugin install ah-doctor@agenthub
```

Cursor and Codex read the same package through `.cursor-plugin/plugin.json` and `.codex-plugin/plugin.json`. The catalogs that list it are `.cursor-plugin/marketplace.json` and `.agents/plugins/marketplace.json` at the repository root.

No plugin? The same check runs from any shell:

```sh
npx @shmindmaster/agenthub doctor
```

## Layout

- `plugin.json`: the version authority. Every host manifest and the skill's `metadata.version` carry the same number.
- `.claude-plugin/`, `.codex-plugin/`, `.cursor-plugin/`: host manifests.
- `.mcp.json` (Claude Code, Codex) and `mcp.json` (Cursor): the pinned `agenthub-doctor` server.
- `skills/audit-agents/SKILL.md`: how to run the check and report it.

When the CLI version changes, move the pin in both MCP files and in the skill together.
