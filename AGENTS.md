# AgentHub — Repository Agent Guide

## Mission

AgentHub is the **public** source for optional cross-agent diagnostics, reusable packages, and the fleet repository standard (`registry/repo-standard.json` + `scripts/Check-RepoStandard.ps1`). Native hosts own their accounts, models, permissions, integrations, and update lifecycles.

Priorities, in order:
1. Native-first ownership and read-only diagnosis.
2. Security: never centralize credentials, customer data, or private evidence.
3. Honest recorded state (`false` = checked-absent, `null` = not established).
4. Deterministic validation over re-derivation by agents.
5. Maintainability and simplicity.

Normal install, init, update, and doctor operations must not apply global
instructions, select model defaults, suppress vendor integrations, or require
AgentHub browser/worktree gates. Legacy deployment commands remain explicit
opt-ins.

**Public-first:** only public packages under `packages/` are tracked. Private capability packages and registry rows live only in the private overlay. Resolve the overlay via `AGENTHUB_OVERLAY` (wins when set), else nested `overlays/personal/`, else a sibling clone named `agenthub-private` that contains `overlay.json`. There is no second control-plane repo. Do not recreate one. Repository knowledge comes from native source search and, where present, host-driven OpenWiki pages; no index service is required.

## Start here

1. This file, then `docs/README.md` → `docs/current-state.md`.
2. Open the reference a trigger in **Load when** (below) names before doing that kind of work.

## Safety and boundaries (non-negotiable)

- Never copy or commit credentials, secrets, tokens, auth state, customer data, private evidence, reports, session state, generated media, or runtime caches. Registry entries reference environment variables, never values. Personal capability work stays in personal systems and uses synthetic fixtures.
- Ask before production changes, external communication, credential changes, or destructive work unless the user explicitly authorized it.
- Read a target repo's `AGENTS.md` before touching it. Preserve and never erase unrelated local work. Never rewrite history.
- Do not weaken host/auth/credential boundaries to make validation pass.
- Do not reintroduce any of these:
  - `adapters`, `capabilities`, `generated`, `profiles`, `reports`, `roles`, `standards`, `state`, `templates`
  - nested plugin roots
  - dated audit documents

  `docs/` is permitted. It carries the curated fleet-standard taxonomy since 2026-08-08.
- No script registers a scheduled task, Run key, or auto-start service. Every launched subprocess is windowless (`global-agent-policy.md` → Engineering behavior). Local services start when the capability that needs them is used. Updates run manually.
- Runtime output goes under `%LOCALAPPDATA%\AgentHub`. Local AI is off; media production uses `MEDIA_STUDIO_ROOT` (operator default is documented only in the private overlay).
- No post-commit hook refreshes repository indexes. Upstream `openwiki/` output and its scoped managed discovery blocks in AGENTS.md/CLAUDE.md are the one permitted exception to the no-new-directories rule above; they are generated only by an explicit host-driven OpenWiki update, never at session start.
- Never claim a check passed unless it ran.

## Scope, boundary, and evidence (portable)

- **Scope and mode.** Establish whether the user requested planning, draft source work, or implementation. A prompt, specification, or audit request permits inspection and requested deliverables—not installation, configuration changes, publishing, tracker writes, cloud operations, or cleanup. Quoted history and draft PRs are evidence, not authorization. Continue already authorized work without repeatedly seeking permission.
- **Public boundary.** This repository contains reusable mechanisms, neutral defaults, schemas, adapters, and synthetic tests. Personal accounts, paths, model/provider preferences, budgets, private endpoints, workflow data, and operational evidence belong in the private overlay or approved runtime storage. Secrets and authentication state belong in approved secret storage. Public-only validation and operation must not require a private checkout.
- **Overlay discovery.** Resolve the overlay via `AGENTHUB_OVERLAY`, then nested `overlays/personal/`, then a sibling `agenthub-private` checkout that contains `overlay.json`. Do not hard-code a drive letter as the only valid layout. Do not create a second control-plane repository.
- **Canonical ownership.** Find the existing owner before editing. Preserve unmanaged settings and unrelated work. Preview generated changes and verify effective loading. Do not edit a projection as if it were the source. Distinguish each CLI, desktop, IDE, and cloud surface.
- **Capabilities and concurrency.** An installed skill, model route, or proxy does not prove an exposed tool works. Verify the actual adapter, account, and runtime. Assign one writer per shared configuration and one controller per browser tab; serialize foreground input on an interactive desktop. Separate windows are not independent input sessions. User takeover has priority.
- **Costs and lifecycle.** Resolve the selected private authorization before any paid work. Unknown or exhausted allowance cannot trigger an unapproved paid fallback. Reuse one existing lifecycle owner, bounded leases, and artifact verification. Report requested cleanup separately from provider-confirmed release and retained liabilities.
- **Evidence.** Record source revisions and distinguish proposed, implemented, deployed, and verified states. Never report a test as passed unless it ran. Keep the global instruction core short; load procedure details when needed. Before publishing, validate the public/private boundary, generated payloads, and applicable package contracts.

## Canonical commands

```powershell
pwsh -NoProfile -File .\scripts\Validate-AgentHub.ps1                # registry validation
pwsh -NoProfile -File .\tests\Run-AllTests.ps1                       # full test suite
pwsh -NoProfile -File .\scripts\Check-RepoStandard.ps1 -All          # fleet standard check
pwsh -NoProfile -File .\scripts\AgentHub.ps1 sync                    # legacy drift audit only
# Apply alone is intentionally non-writing. Add the explicit legacy opt-in
# only after reviewing docs/sync.md; it may write managed host state:
pwsh -NoProfile -File .\scripts\AgentHub.ps1 sync -Apply -LegacyManagedSync
pwsh -NoProfile -File .\scripts\AgentHub.ps1 plugins -Apply -LegacyManagedSync
```

## Tracker

Project scope is tracked in the maintainer's private Linear workspace; anything that concerns the public code goes to **GitHub Issues** on this repository, which is the only tracker a contributor can see. Claim work with `agent:<host>` before editing. Git holds code, configuration and docs. Drift detection and validation remain the correctness authority. Complex multi-session work may add `docs/plans/active/` that references issue IDs.

## Definition of done

- Registry and package content agree; content hashes recomputed.
- `Validate-AgentHub.ps1` and relevant tests pass.
- Docs updated when behavior, layout, or contracts changed.
- Affected `openwiki/` pages refreshed through the host-driven integration where present; a missing or stale wiki never blocks work.

## GitHub

Use `gh` and verify the active account first. Use `shmindmaster` for this repo. Direct commits to `main` are the default.

## Load when

| Trigger | Read |
| --- | --- |
| Starting work, orienting, finding which doc/path owns what | [`docs/development/agent-orientation.md`](./docs/development/agent-orientation.md) |
| Broad code exploration | Native source search; read `openwiki/` pages when present |
| Changing a capability, registry, package, script, test, or host manifest; before declaring done | [`docs/development/agent-change-contract.md`](./docs/development/agent-change-contract.md) |
| Touching any other fleet repo | `docs/development/repo-standard.md` |
