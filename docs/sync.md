# Legacy deployment utilities

AgentHub's core is the read-only Node doctor. Each native agent remains
responsible for its own account, models, permissions, integrations, browser
and computer tools, workspaces, and updates. Normal installation, initialization,
doctor, and update paths do not apply global instructions or model defaults,
remove vendor integrations, or require AgentHub browser/worktree gates.

The repository retains PowerShell sync and plugin commands for existing users.
They are separate legacy utilities—not prerequisites for using an agent or
running doctor. `-Apply` alone is deliberately non-writing. Legacy writers run
only when both `-Apply` and `-LegacyManagedSync` are provided. Review the target
scope before opting in.

## Read-only audit

```powershell
pwsh -NoProfile -File .\scripts\AgentHub.ps1 sync
pwsh -NoProfile -File .\scripts\AgentHub.ps1 plugins
```

These inspect registered state and report drift or plugin inventory. They do
not alter a host configuration.

## Explicit legacy apply

```powershell
pwsh -NoProfile -File .\scripts\AgentHub.ps1 sync -Apply -LegacyManagedSync
pwsh -NoProfile -File .\scripts\AgentHub.ps1 plugins -Apply -LegacyManagedSync
```

`sync -Apply -LegacyManagedSync` validates first, then can write AgentHub-managed instructions
(including the compiled global policy), subagents, capabilities, MCP settings,
and Cursor marketplace registrations. Its legacy registry also contains
retirements and suppressions, so applying it can remove direct MCP entries
listed by that policy. `plugins -Apply -LegacyManagedSync` can install, update, or remove
AgentHub-managed plugin registrations/packages. These are broad legacy
deployment tools, not ownership-scoped migrations; they can alter settings
that a host user may consider vendor-owned. Inspect the active manifests and
target diff first. Do not use them to reconcile intentional host differences,
suppress native integrations, or set native model defaults. For a narrow,
reversible edit, use the Node `migrate` command below.

The scripts use the manifests in `registry/` and their applicable private
overlay. Ordinary `sync -Apply` and `plugins -Apply` return a skipped status
(exit 2) and invoke zero writer scripts; only the additional opt-in selects
the legacy behavior. `Set-AgentStandard.py --apply` is a separate legacy
utility and is not activated by these commands. `init` scaffolds local
AgentHub files and does not write host configuration. Public-only doctor and
migration usage does not require the private repository.

## Ownership-scoped migration

`agenthub migrate` changes only the content between one matching pair of
explicit owner markers:

```markdown
<!-- agenthub:owned:my-policy -->
AgentHub-managed text
<!-- /agenthub:owned:my-policy -->
```

Preview first; apply requires the current whole-file SHA-256 and a journal
path. Files with missing or ambiguous markers are not changed. The migration
preserves content outside the marked block, is idempotent, and refuses to
overwrite a block changed since migration during rollback.

```bash
agenthub migrate --help
agenthub rollback --help
```

The journal contains only the original and migrated owned-block content and
its hashes. Store it locally with appropriate access controls. This basic
utility does not infer ownership of unmarked state and does not replace a
native plugin install/uninstall command.

## Validation and tests

```powershell
pwsh -NoProfile -File .\scripts\Validate-AgentHub.ps1
pwsh -NoProfile -File .\tests\Run-AllTests.ps1
```

The Node doctor and migration are cross-platform and do not require PowerShell:

```bash
npm test
npm run typecheck
```
