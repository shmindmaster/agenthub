---
type: architecture
title: Doctor inventory and risk analysis
description: How AgentHub inspects host configurations, reports risks, and controls optional probes.
tags: [doctor, mcp, security]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-03T06:39:58.566Z
sources:
  - id: openwiki-source-23775c3de52f3ab95a13cb8b
    resource: repo://README.md
  - id: openwiki-source-07f019385ef71e694a1a9ab1
    resource: repo://scripts/agenthub-cli.mjs
generated: { by: "codex", at: "2026-12-03T06:39:58.566Z" }
---

# Doctor inventory and risk analysis

AgentHub Doctor is the read-only inventory path. The Node entry point dispatches `doctor` to `src/doctor/cli.js`; the PowerShell synchronization engine is separate. The command can be run as `npx @shmindmaster/agenthub doctor` on Node 20 or newer.

## What it examines

Doctor discovers supported host paths from the agent registry and reads MCP server declarations, skills and global instructions. It identifies configuration drift and risky settings such as secrets written to configuration, plaintext remote endpoints, missing commands and unpinned packages. Reported secret values are redacted.

## Side effects and optional checks

The default mode reads files without starting processes or contacting a network. `--probe-remote` opts into unauthenticated MCP initialization for remote servers lacking configured credentials. `--native` discovers supported native host integrations; this inventory does not itself verify credentials or exercise MCP tools. Grok native health is a separate opt-in check which may contact servers or launch local MCP processes.

See [quickstart](../quickstart.md) and [configuration synchronization](../workflows/sync.md).
