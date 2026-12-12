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

For the recorded Parallel plugin on AutoClaw or ZCode, the registry specifies
an explicit legacy plugin opt-in scoped to that host and
`parallel@parallel-agent-skills`. This can register or refresh the upstream
marketplace as well as install or update the selected plugin; it does not run
the broad `sync` workflow. AutoClaw also requires an explicit account. Review
the target first; these Windows desktop applies require the invoking profile,
published plugin sources, and the target application to be closed.

## Ownership-scoped migration

`agenthub migrate` previews replacement of content between one matching pair of
explicit owner markers:

```markdown
<!-- agenthub:owned:my-policy -->
AgentHub-managed text
<!-- /agenthub:owned:my-policy -->
```

Doctor's structured output reports unambiguous, non-overlapping marker pairs as `ownedBlocks`
on the instruction file. This is block-level evidence only: it does not mark
the whole file as managed or establish an owner for surrounding content.
Owner identifiers that resemble credentials are redacted in reports.
Duplicate, unmatched, nested, or crossed markers do not establish an
ambiguous block's ownership. An unmatched opener can enclose later blocks; an
unmatched closer can enclose earlier blocks, so those blocks are not reported.
Migration and rollback previews use the same validation, and replacement
content cannot contain recognized ownership marker lines for any owner.

Apply and rollback writes are intentionally disabled. The portable Node
filesystem API has no compare-and-replace operation that binds the content
validation to the replacement. Even where same-directory rename is atomic, it
prevents partial replacement visibility but does not stop a non-cooperating
writer from changing the target between the final check and rename. Advisory
locks do not constrain writers that ignore them.

Replacement also changes the filesystem object. Copying basic mode bits to a
temporary file does not preserve all ACLs, ownership, extended attributes, or
platform metadata. Windows `ReplaceFileW` can merge several attributes and
ACLs, but does not condition replacement on an expected content digest; POSIX
`rename` atomically replaces a name but is likewise unconditional. See the
[Node filesystem API](https://nodejs.org/api/fs.html),
[Linux rename semantics](https://man7.org/linux/man-pages/man2/renameat2.2.html),
and [Windows ReplaceFileW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-replacefilew).
Windows byte-range locks also do not cover writes through mapped file views
([LockFileEx](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-lockfileex));
Linux removed mandatory file locking, so advisory locks cannot supply a portable
non-cooperating-writer guarantee
([kernel file-locking documentation](https://www.kernel.org/doc/html/latest/filesystems/locks.html)).

Preview displays digests for the input file and normalized replacement. Those
digests detect changes observed before apply starts; they are not a lock or a
concurrency guarantee. Files with missing or ambiguous markers are rejected.
Existing journals can be previewed, including conflict detection. No journal
is written while apply is disabled.
UTF-8 BOMs are preserved in target files. Terminal previews remove control
characters from displayed content and paths; the displayed text is not a
byte-for-byte representation of the input.

Re-enabling writes requires a supported OS-native path with documented
non-cooperating-writer exclusion and metadata preservation for each supported
platform and filesystem, plus race tests. A user confirmation, re-read, hash
check, or advisory lock alone is not that guarantee. Until such a path exists,
use preview only; a separately coordinated maintenance window is an operational
precondition, not a guarantee this utility can verify.

```bash
node scripts/agenthub-cli.mjs migrate --help
node scripts/agenthub-cli.mjs rollback --help
```

When writes are supported, a journal will contain only the original and
migrated owned-block content and its hashes. Store existing journals locally
with appropriate access controls. This basic utility does not infer ownership
of unmarked state and does not replace a native plugin install/uninstall
command.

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
