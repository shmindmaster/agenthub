---
type: architecture
title: Capability delivery and host formats
description: How registry capabilities map to host-specific skills, plugins and MCP definitions.
tags: [capabilities, plugins, hosts]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-03T14:33:59.320Z
sources:
  - id: openwiki-source-23775c3de52f3ab95a13cb8b
    resource: repo://README.md
generated: { by: "codex", at: "2026-12-03T14:33:59.320Z" }
---

# Capability delivery and host formats

The central capability model maps shared policy, skills, plugins, MCP servers and subagents into each supported host format. A host with no documented location is skipped. The registry distinguishes active and retired host targets.

Audit reports drift; applying first validates. Unmanaged instruction files are preserved, and shared MCP registry entries use references instead of secret values. See [personal overlay](overlay.md) and [synchronization](../workflows/sync.md).
