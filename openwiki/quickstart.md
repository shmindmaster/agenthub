---
type: guide
title: AgentHub quickstart
description: Choose the read-only doctor or the repository sync engine and find detailed workflow guidance.
tags: [quickstart, doctor, sync]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-03T14:33:59.320Z
sources:
  - id: openwiki-source-23775c3de52f3ab95a13cb8b
    resource: repo://README.md
  - id: openwiki-source-07f019385ef71e694a1a9ab1
    resource: repo://scripts/agenthub-cli.mjs
generated: { by: "codex", at: "2026-12-03T14:33:59.320Z" }
---

# AgentHub quickstart

AgentHub provides a read-only configuration doctor and a separate synchronization engine for coding-agent configuration.

## Inspect configuration

Run `npx @shmindmaster/agenthub doctor` with Node 20 or newer. Doctor discovers host declarations and reports configuration issues without changing them. See [Doctor inventory and risk analysis](architecture/doctor.md) for optional network and native checks.

## Audit or synchronize

The synchronization engine runs from a repository clone and requires PowerShell 7. Run `npm run init` to create an overlay and profile from the examples, then `npm run validate` and `npm run sync` for a drift audit. Applying changes requires `sync --apply`; consult [Configuration synchronization](workflows/sync.md) for behavior and safeguards.

The published npm package contains the doctor; the synchronization engine ships with the repository clone.


## More guides

- [Personal overlay](architecture/overlay.md)
- [Capability delivery](architecture/capabilities.md)
- [E2B remote execution](operations/e2b.md)
