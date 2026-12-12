# Runbook: Legacy Sync, Validation, and Fleet Sweeps

These are explicit repository utilities, not prerequisites for native agent
setup, diagnosis, or updates. `sync -Apply` and `plugins -Apply` are
non-writing unless paired with `-LegacyManagedSync`. That opt-in can write
managed instructions and MCP settings, enforce registry retirements, and
install or remove managed plugins. Prefer the read-only doctor for diagnosis
and ownership-scoped migration preview for planning narrow changes; migration
apply and rollback are currently disabled.

## Validate the registry

```powershell
pwsh -NoProfile -File .\scripts\Validate-AgentHub.ps1
```

Fails on: missing canonical packages, content-hash drift, forbidden roots,
stale legacy paths, malformed registry references.

## Audit deployment drift (read-only)

```powershell
pwsh -NoProfile -File .\scripts\AgentHub.ps1 sync      # instructions, subagents, capabilities, host MCP, Cursor pins
pwsh -NoProfile -File .\scripts\AgentHub.ps1 plugins   # installed plugin versions per host
```

## Explicitly apply legacy managed state

```powershell
pwsh -NoProfile -File .\scripts\AgentHub.ps1 sync -Apply -LegacyManagedSync
pwsh -NoProfile -File .\scripts\AgentHub.ps1 plugins -Apply -LegacyManagedSync
```

`AgentHub.ps1 sync -Apply` and `plugins -Apply` report a skipped apply (exit
2) and invoke zero writer scripts unless `-LegacyManagedSync` is also present.
`AgentHub.ps1 sync -Apply -LegacyManagedSync` refuses to run if validation
fails, then runs, in order, `Sync-Instructions.ps1` (the compiled global
policy into every host's instruction file), `Sync-Subagents.ps1`,
`Sync-Capabilities.ps1` and `Sync-AgentHub.ps1` (host MCP config and Cursor
marketplaces), and fails if any step fails.
`Sync-AgentHub.ps1 -Apply -Validate` on its own is only that last step: it
does not deploy instructions, so a policy change reaches no host through it
(2026-12-02). Deployments write only to documented host user-level config
locations; they never carry credentials.

### Startup context

Instruction sync uses `global-agent-policy.startup.md` beside the resolved
canonical policy when present. The compact startup policy is limited to 8,000
UTF-8 bytes after substitution; `{{policyPath}}` becomes the absolute path to
the unchanged `global-agent-policy.md`. Load only task-relevant detailed
sections, not the whole document at session start. Overlay resolution still
owns both files: a private deployment never imports the public bootstrap.
Older deployments without a startup file retain their existing full-policy
render. `PAYLOAD` reports the loaded bytes and approximate tokens (bytes / 4),
not the model's context-window capacity or a measured whole-session token count.

Apply and then audit host-native context settings separately:

```powershell
python .\scripts\Set-ContextLimits.py --apply
python .\scripts\Set-ContextLimits.py
```

These operations preserve compaction thresholds, model/provider selections, credentials, and MCP
activation. Existing conversations retain their loaded context; verify the
effect in a new session. A compaction threshold is not a startup payload.

For an explicitly requested context-only repair of an alternate or retired
profile, `Sync-Instructions.ps1 -ExistingManagedInstructionFiles <paths>`
accepts only existing managed files under the target user profile. It preserves
native front matter and does not install, enable, or recreate the host. Ordinary
sync still skips retired/inventory-only hosts and refuses owner-authored files.

A Cursor marketplace is pinned to the commit it resolved when added, and
`cursor-agent plugin marketplace update` only re-indexes that pin. The sync
reports a pin behind the remote HEAD as `drift` and `-Apply` re-registers the
marketplace (remove, then add); installed plugins survive.

`Sync-Capabilities.ps1 -Apply` also quotes unmanaged `SKILL.md` frontmatter
in `~/.agents/skills` that strict YAML parsers (Zed) reject. Standalone:

```powershell
pwsh -NoProfile -File .\scripts\Repair-SkillFrontmatterYaml.ps1          # audit
pwsh -NoProfile -File .\scripts\Repair-SkillFrontmatterYaml.ps1 -Apply   # quote
```

## Fleet repository-standard sweep

```powershell
pwsh -NoProfile -File .\scripts\Check-RepoStandard.ps1 -All            # report
pwsh -NoProfile -File .\scripts\Check-RepoStandard.ps1 -All -Fix       # repair deterministic drift
```

Run after: adding a repo to the fleet, changing the standard, or any large
documentation/agent-instruction change in a member repo.

## After changing package content

1. `pwsh -NoProfile -File .\scripts\RegistryContentHash.ps1` usage:
   dot-source it and call `Get-AgentHubRegistryHashBasisValue -Path packages\<name>`;
   write the value into `registry/capabilities.json` `contentHash`.
   No `pwsh` on the host: `node scripts/registry-content-hash.mjs packages/<name>` prints
   the same hash and `node scripts/registry-content-hash.mjs --check` re-verifies every
   recorded `hashBasis`. It only reads and prints, so the `contentHash` still goes in by hand.
2. Validate + affected tests.
3. Sync audit to see deployment drift.
