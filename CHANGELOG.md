# Changelog

All notable changes to the AgentHub CLI and doctor are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `agenthub migrate` and `agenthub rollback` preview edits to one explicitly marked AgentHub-owned instruction block. Apply is temporarily disabled until concurrent-edit and file-metadata safety can be guaranteed. Migration previews include input and normalized-replacement SHA-256 digests.

### Changed

- Doctor now reports instruction ownership evidence and treats cross-host instruction/MCP differences and registry omissions as informational. It no longer recommends globally matching instruction bodies or applying registry sync to resolve ordinary differences.
- Onboarding now presents native host setup and the read-only doctor first. PowerShell sync/plugin deployment remains available as an explicit legacy opt-in.
- `AgentHub.ps1 sync -Apply` and `plugins -Apply` now skip with exit code 2 and run no writer scripts. `-LegacyManagedSync` is required to deploy; the Node CLI exposes the equivalent `--legacy-managed-sync` option. Native model defaults, instructions, integration keys, and unknown settings are covered by synthetic preservation tests.

## [0.5.1] - 2026-12-10

### Changed

- The npm README matches the repository: the sample output section describes a constructed example home directory with planted test tokens, and the comparison table says "Not claimed" instead of using dashes. No code change.

## [0.5.0] - 2026-12-08

### Security

- **Upgrade from 0.4.0.** 0.4.0 could print MCP server arguments that contain secrets (for example `--api-key <value>`) in drift findings and in reports you share. 0.5.0 scrubs every string read from a config before it reaches any report. If you posted a 0.4.0 report anywhere, rotate any credential you passed to an MCP server as a literal argument.


### Added

- `agenthub audit` is an alias of `agenthub doctor`: same options, output and exit codes. The header reads "AgentHub audit" when invoked that way. The JSON report still says `tool: "agenthub doctor"`.
- Each host in the JSON report gains `sharesConfigWith`: the other detected agents that read exactly the same MCP config files (for example `cursor` and `cursor-agent`).

### Changed

- `summary.agents` and the headline now count distinct configurations: agents that read the same config file are one agent, shown as one row ("Cursor + Cursor Agent CLI"). `summary.hostsFound` keeps the number of agent ids found, and `hosts` is unchanged. Drift findings count and name them as one agent.
- The text and markdown reports print a count of the other supported agents that were not found. The list needs `--all`. The JSON `notFound` list is unchanged.
- Drift fixes are manual edits. They no longer suggest `agenthub sync --apply`, which needs an AgentHub registry. Registry comparison findings (only produced inside an AgentHub checkout) still do.
- A drift fix lists only the config files of the agents that define the server.

### Fixed

- Secret leaks closed (security review). Every string read from a config is scrubbed before it reaches any report, including the MCP tool result: arguments (`--api-key v`, `-e NAME=v`, `--header "X-Api-Key: v"`, `Basic <base64>`, URL userinfo, query and fragment), the `command` field, env and header values (connection strings, `?token=`, PEM private keys, sensitive names such as `SERVICE_KEY`, `PAT`, `DSN`), and `oauth.clientSecret`. Drift findings print the runner and package (`npx some-mcp@1.2.0 (arguments differ)`), never arguments. A value that mixes a literal with `${VAR}` is no longer treated as a reference. URL passwords containing `@ / ? # ' "` and tokens used as the URL user are masked. More token formats are recognised (AWS `ASIA`, npm, Tavily, Supabase, SendGrid, DigitalOcean, Shopify, Figma, Atlassian, Postman, PyPI, Replicate, Docker, Anthropic). Parse errors name the file and line:column and never quote config text. A malformed `%` escape in a URL no longer aborts the scan, values over 8 KB are redacted without scanning, and a 1 MB argument can no longer stall the run. Terminal escapes and control characters are stripped from text output, and markdown link and image syntax from config names is escaped.
- A password inside a URL (`scheme://user:password@host` for any scheme, such as `postgresql://`, `mongodb+srv://`, `redis://`, `amqp://` or `https://`) is now a high `MCP_INLINE_SECRET` finding wherever it appears: arguments, `env` and header values, and `url`. Only the password is masked (`postgresql://admin:***@db.example.com/prod`) and the fix names the environment variable reference for the agent. Literal `Bearer <token>` strings are caught the same way.
- The suggested variable name no longer doubles the server name (`GITHUB_PERSONAL_ACCESS_TOKEN` for server `github`, not `GITHUB_GITHUB_PERSONAL_ACCESS_TOKEN`).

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

[Unreleased]: https://github.com/shmindmaster/agenthub/compare/v0.5.0...HEAD
[0.5.0]: https://github.com/shmindmaster/agenthub/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/shmindmaster/agenthub/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/shmindmaster/agenthub/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/shmindmaster/agenthub/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/shmindmaster/agenthub/releases/tag/v0.1.0
