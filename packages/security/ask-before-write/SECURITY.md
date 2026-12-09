# Security

## Reporting

Report a vulnerability privately through [GitHub private vulnerability reporting](https://github.com/shmindmaster/ask-before-write/security/advisories/new) on this repository. Do not open a public issue that includes tokens, customer data, or a reproduction that writes to a live service.

## Scope

ask-before-write checks MCP tool calls in Claude Code. The README section "What it does not stop" lists what is out of scope, such as shell access, a lying tool name, and `disableAllHooks`. A way to make a write run without the prompt, or a denied tool run, through the path the plugin does govern is a vulnerability.

## What must never enter git

- Credentials, tokens, or session state.
- Customer data or private evidence. Tests and examples use synthetic data only.
