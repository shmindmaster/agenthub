# Changelog

All notable changes to the AgentHub CLI and doctor are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.4.0] - 2026-12-08

### Added

- `--format sarif` prints SARIF 2.1.0: one rule per finding code, `high`/`warn`/`info` mapped to `error`/`warning`/`note`, the fix in each message, and repository-relative locations. Findings without a config file use the fixed location `agenthub-doctor`; nothing absolute or secret is written.
- `--project <dir>` audits only the project-level agent configs in a directory (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, `.codex/config.toml`, `CLAUDE.md`, `AGENTS.md`, `.claude/`, `.cursor/rules`, Copilot instructions) and never reads the home directory. The JSON report gains `scope`.
- A composite GitHub Action (`action.yml`) that runs doctor on the repository, writes SARIF and, with `strict`, fails on high-severity findings. See `docs/ci.md` for an upload-sarif workflow. A self-test workflow exercises it against a planted fake secret.
- `--format <text|markdown|json>`. `--format markdown` prints a GitHub-safe report to stdout: headline counts, findings grouped by severity, a per-agent table and the context-cost estimate with its method line. `--format json` is the same as `--json`.

### Changed

- Every finding now carries a concrete fix naming the file to open and the edit or command to run, and the text report shows it for info findings too. Fixes never include secret values.

### Fixed

- AutoClaw marketplace staging works on Windows when `tar` resolves to GNU tar (Git Bash).
- The native Devin and Grok CLI tests pass on macOS, where the temporary directory is a symlink.

## [0.3.0] - 2026-12-08

### Added

- Doctor opens with a headline: agents, MCP servers, skills and instruction files found, findings by severity, and an estimated always-on context cost in tokens.
- `--json` output adds `summary.agents`, `summary.instructionFiles` and `summary.alwaysOnContext` (bytes, the bytes-per-token ratio, the token estimate and the method).
- A demo GIF, demo output from a synthetic home and a script that rebuilds it (`scripts/demo/`).
- Code of conduct, pull request template, and issue templates for feature requests and new agent hosts.

### Changed

- The README leads with `doctor`; the sync engine is documented in `docs/sync.md`.
- Doctor ends with one footer line instead of repeating the summary.
- The npm description matches what the package does.

### Fixed

- Findings use "an" before vowel sounds ("an MCP server").

## [0.2.0] - 2026-12-08

### Added

- `agenthub mcp` serves doctor as one read-only tool over stdio, with a `server.json` and `mcpName` for the MCP registry listing.
- Doctor shows effective MCP servers and skills for Devin.
- Doctor reads native MCP transports for Cline, the native inventory for AutoClaw, and the ZCode marketplace inventory.
- Doctor checks effective Grok MCP connectivity.
- Doctor inventories the Manus Studio and Grok Bot desktop hosts.
- Doctor reports MCP definitions that ZCode rejects.

### Changed

- Doctor drift checks respect host MCP ownership.
- The Gemini CLI host is retired from the fleet registry.

### Fixed

- `npm test` runs the doctor test files on Node 24.

## [0.1.0] - 2026-10-24

### Added

- `agenthub doctor`, a read-only inventory of every supported coding agent. It needs no PowerShell.
- A first-run `init` command in the CLI.
- The sync engine and test suite run on macOS and Linux as well as Windows.
- Published to npm as `@shmindmaster/agenthub`.

[Unreleased]: https://github.com/shmindmaster/agenthub/compare/v0.4.0...HEAD
[0.4.0]: https://github.com/shmindmaster/agenthub/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/shmindmaster/agenthub/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/shmindmaster/agenthub/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/shmindmaster/agenthub/releases/tag/v0.1.0
