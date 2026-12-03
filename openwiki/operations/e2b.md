---
type: operations
title: E2B remote execution
description: How the remote runner transports committed source and retrieves artifacts.
tags: [e2b, remote, artifacts]
verified:
  - by: openwiki/0.9.0
    at: 2026-12-03T14:33:59.320Z
sources:
  - id: openwiki-source-915156d3efb0f865f62bf3a9
    resource: repo://scripts/e2b-run.mjs
generated: { by: "codex", at: "2026-12-03T14:33:59.320Z" }
---

# E2B remote execution

The runner selects a repository and resolves its committed HEAD; working tree modifications are not sent. It packages that revision as an archive or Git bundle and creates a bounded E2B sandbox. The sandbox and local temporary bundle are cleaned up by the runner.

Optional OpenWiki setup occurs remotely. Requested artifact downloads are checked against the remote SHA-256 before the runner places them locally. This runner does not imply that every repository or credential is eligible for a general-purpose sandbox.
