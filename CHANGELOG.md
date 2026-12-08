# Changelog

All notable changes to the AgentHub CLI and doctor are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

- Doctor headline summary and launch-readiness cleanup.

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

[Unreleased]: https://github.com/shmindmaster/agenthub/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/shmindmaster/agenthub/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/shmindmaster/agenthub/releases/tag/v0.1.0
