# Privacy

AgentHub doctor and the `ah-agent-audit` plugin collect no data. There is no account, no telemetry, no analytics and no server operated by AgentHub.

## What doctor reads

Doctor reads the configuration files of the coding agents on the machine where you run it: MCP server lists, skills and instruction files such as `CLAUDE.md` or `AGENTS.md`. It reads them to build a report, prints that report to your terminal or to the agent that ran it, and keeps nothing afterwards.

- **Secret values are redacted.** When a config file holds a key or token, the report names where it is and prints `[redacted]` instead of the value. This covers env values, headers, URLs (password, user, query, fragment), arguments, the command line and parse errors. Detection is by name (`API_KEY`, `--token`, `X-Api-Key`) and by format (provider token prefixes, URL passwords, connection strings, private key blocks), so it is heuristic: read a report before you post it publicly.
- **Nothing is written.** Doctor never changes a file.
- **No network by default.** Doctor makes no network requests unless you pass one of these options:
  - `--probe-remote` sends one unauthenticated MCP `initialize` request to each remote server in your configs that has no credentials configured.
  - `--native-health` asks the installed Grok CLI to check MCP connectivity, which can contact the servers you have configured.

## What your package manager does

Running `npx @shmindmaster/agenthub` downloads the package from the npm registry. That request is made by npm under npm's own privacy policy, not by AgentHub.

## The plugin

The `ah-agent-audit` plugin is one skill. It tells your agent how to run doctor and summarize the report. The agent you use, such as Claude Code, Codex or Cursor, handles the report under its own privacy terms.

## Contact

Open an issue at <https://github.com/shmindmaster/agenthub/issues>.
