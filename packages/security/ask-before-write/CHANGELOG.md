# Changelog

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-12-08

First release.

### Added

- A Claude Code `PreToolUse` hook for MCP tools (`mcp__server__tool`): reads pass, writes ask a person and show the arguments, denied tools never run.
- Rules in `~/.claude/ask-before-write.json` (`read`, `write`, `deny`, `unmatched`, `bypass`) with an optional project file that can only make the gate stricter.
- Long values are shown as start and end with length and hash; reordering and hidden characters are shown as escapes.
- End-to-end tests against the real `claude` CLI with a scripted model and a fake MCP server, including `permissions.ask: ["mcp__*"]` in default, auto and bypassPermissions modes, run on Claude Code 2.1.310 and the latest release, on Linux and macOS.
- CI on Linux, macOS and Windows (unit tests) and on Linux and macOS (end to end).
