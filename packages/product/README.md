# AgentHub Product (`ah-product`)

A product audit, design, build, verify and demo loop for coding agents. Seven skills plus one read-only reviewer agent:

- **audit**: an evidence-labelled, prioritised assessment of an existing app.
- **design**: a testable acceptance contract (states, keyboard behaviour, smallest slice) before code.
- **build**: a tested implementation of a scoped UI or workflow change in the repository's own idiom.
- **verify**: an independent Pass, Fail or Blocked verdict with command evidence.
- **demo**: a validated demo-readiness handoff before anyone records a walkthrough.
- **user-qa**: recorded representative-user QA across web and native mobile.
- **engineer**: engineering rules for changes, refactors and reviews, with an offline repository scan.
- **route**: picks which of the above fits the task in front of you.

The reviewer agent issues verdicts; the context that wrote a change never does. Each skill stays short; detail lives in `references/` (`agentic.md`, `architecture-checklist.md`, `authenticated-acceptance.md`, `demo-handoff.md`, `e2b-analysis.md`, `surfaces.md`, `ui-standard.md`).

## What it runs and fetches

- **No MCP server, no hook, no background process.** The plugin starts nothing on its own.
- **No network access by the plugin, with one opt-in exception.** The skills are instructions; your agent may use its own tools (browser, shell) as the task needs. The exception is `e2b-analysis.mjs` below, which runs only when you call it and have set `E2B_API_KEY`.
- **Scripts** are run only when a skill tells the agent to, from `scripts/` and `skills/engineer/scripts/`. All are Node.js (no dependencies to install) and read files in the repository you point them at:
  - `scan-repo.mjs`: offline, read-only repository quality scan.
  - `check-ui-rules.mjs`: static check of CSS and component files against `references/ui-standard.md`.
  - `inventory-application-surfaces.mjs`, `detect-repository-profile.mjs`: read-only inventories of a checkout.
  - `validate-artifact.mjs`, `validate-demo-readiness-handoff.mjs`, `validate-demo-harness.mjs`: validate audit, design, verify and demo documents.
  - `vendor-execution-controls.mjs`: copies the bundled execution-controls kit into a repository you name; `--check` only reports drift.
  - `demo-stack.mjs`: starts and supervises a product's own demo stack from its `demo/harness.json`, with state kept under `AGENTHUB_DEMO_STACK_ROOT` (default `~/.local/share/AgentHub/demo-stack`, or `%LOCALAPPDATA%\AgentHub\demo-stack` on Windows). It runs only the commands the product's harness file declares.
- `e2b-analysis.mjs` (optional): sends the analysis scripts and input files you name to an [E2B](https://e2b.dev) Code Interpreter sandbox and saves the results and charts locally. On first use it installs a pinned `@e2b/code-interpreter` SDK into a local cache. It needs `E2B_API_KEY` and does nothing without it. See `references/e2b-analysis.md`.
- **Kits** (`kits/execution-controls`, `kits/demo-harness`) are reference contracts and tests you can copy into your own products; nothing imports them at runtime.

## Install

Claude Code:

```sh
claude plugin marketplace add shmindmaster/agenthub
claude plugin install ah-product@agenthub
```

Cursor and Codex read the same package through `.cursor-plugin/plugin.json` and `.codex-plugin/plugin.json`. The catalogs that list it are `.claude-plugin/marketplace.json`, `.cursor-plugin/marketplace.json` and `.agents/plugins/marketplace.json` at the repository root.

Then ask your agent for the loop, for example "audit this app", "design a fix for finding 3", "verify this change" or "is this ready to demo?".

## Layout

- `plugin.json`: the version authority. Every host manifest carries the same number.
- `.claude-plugin/`, `.codex-plugin/`, `.cursor-plugin/`, `.antigravity-plugin/`: host manifests.
- `skills/`, `agents/reviewer.agent.md`: the skills and the reviewer.
- `references/`, `scripts/`, `kits/`: shared references, helper scripts and contracts.
- `tests/`: `tests/run-all.ps1` runs the package checks (needs PowerShell 7 and Node.js).

`skills/engineer` carries seven book-derived references adapted from ciembor/agent-rules-books (MIT, commit 893a88a, license in `references/`) and `scripts/scan-repo.mjs` (`node --test skills/engineer/scripts/scan-repo.test.mjs`).
