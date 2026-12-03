---
type: architecture
title: Personal overlay and registry
description: Private capabilities and host configuration boundaries.
tags: [overlay, registry, privacy]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-03T14:33:59.320Z
sources:
  - id: openwiki-source-23775c3de52f3ab95a13cb8b
    resource: repo://README.md
generated: { by: "codex", at: "2026-12-03T14:33:59.320Z" }
---

# Personal overlay and registry

AgentHub separates public policy and packages from the gitignored personal overlay. The overlay carries owner-specific policy and private packages; core does not import an overlay package by default. Set AGENTHUB_OVERLAY=off to load the public graph only. A marked overlay host fails sync if its overlay policy cannot be located.

The registry maps capabilities, MCP definitions and per-host paths. Machine-specific roots belong in the gitignored profile. See [configuration synchronization](../workflows/sync.md).
