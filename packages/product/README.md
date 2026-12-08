# AgentHub Product

Audit, design, build, verify and demo product experiences on evidence, apply portfolio engineering rules, and route a checkout to one of those lanes. Seven skills plus one read-only reviewer agent, no MCP server and no hook.

The reviewer agent issues verdicts; the context that wrote a change never does. Each skill is capped at 500 words, so the detail lives in `references/`: `agentic.md`, `authenticated-acceptance.md`, `demo-handoff.md`, `surfaces.md` and `ui-standard.md` (UI rules for `design`, `build` and `verify`; `scripts/check-ui-rules.mjs` is its static check).

Load `references/portfolio-standard.md` for architecture, hosting, provider, storage or email work. It covers shared deployment patterns and the evidence needed before a provider cutover.

`kits/execution-controls` and `kits/demo-harness` are cross-portfolio contracts. Products vendor the first with `scripts/vendor-execution-controls.mjs` and check drift with `--check`. The first also builds as the `approval-capsule` package for npm and PyPI.

Root `plugin.json` is the version authority; bump it with `scripts/Bump-PackageVersion.ps1`, never by hand. Run `tests/run-all.ps1` after any change, then recompute this package's `contentHash`. See `docs/runbooks/plugin-deployment.md`.

`skills/engineer` carries the always-apply engineering rules, seven book-derived references adapted from ciembor/agent-rules-books (MIT, commit 893a88a, license in `references/`) and `scripts/scan-repo.mjs`, an offline read-only repository scan (`node --test skills/engineer/scripts/scan-repo.test.mjs`).
