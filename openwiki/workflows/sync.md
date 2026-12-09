---
type: workflow
title: Configuration synchronization
description: Registry-driven host configuration, audit, apply and safeguards.
tags: [sync, configuration, registry]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-03T06:39:58.566Z
sources:
  - id: openwiki-source-23775c3de52f3ab95a13cb8b
    resource: repo://README.md
  - id: openwiki-source-87b7c11638bf2a52b1a9a3d3
    resource: repo://scripts/Sync-AgentHub.ps1
generated: { by: "codex", at: "2026-12-03T06:39:58.566Z" }
---

# Configuration synchronization

AgentHub maintains canonical policy, skills, plugins, MCP server declarations and subagents, then adapts them to documented locations and formats for supported hosts. The PowerShell sync engine loads registry files from the repository root, which defaults to the directory containing the engine itself.

## Audit and apply

Run `sync` for a read-only drift audit. `sync --apply` validates first and stops if validation fails before deployment. The engine documents separate audit, apply, prune and validation modes. Pruning requires apply.

Host instruction files without AgentHub's managed marker are reported as unmanaged and left alone. Registry MCP entries reference environment variables or OAuth rather than recording secret values. An alternate `-UserProfile` allows rehearsal against a separate home directory.

Instruction sync prefers the compact `global-agent-policy.startup.md` beside
the resolved public or overlay canonical policy. It substitutes an absolute
detail-policy path and rejects startup payloads over 8,000 UTF-8 bytes. Detailed
policy remains mandatory but is read by task, not all at startup. Explicit
context-only migrations accept existing managed instruction files without
enabling retired hosts. See the [sync runbook](../../docs/runbooks/sync-and-validate.md).

See [Doctor](../architecture/doctor.md) for inventory and [quickstart](../quickstart.md) for entry points.
