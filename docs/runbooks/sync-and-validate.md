# Runbook: Sync, Validate, and Fleet Sweeps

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

## Deploy managed state to hosts

```powershell
pwsh -NoProfile -File .\scripts\AgentHub.ps1 sync -Apply      # validates first, then deploys everything below
pwsh -NoProfile -File .\scripts\AgentHub.ps1 plugins -Apply   # plugins; needs clean published main with green CI
```

`AgentHub.ps1 sync -Apply` refuses to run if validation fails, then runs, in
order, `Sync-Instructions.ps1` (the compiled global policy into every host's
instruction file), `Sync-Subagents.ps1`, `Sync-Capabilities.ps1` and
`Sync-AgentHub.ps1` (host MCP config and Cursor marketplaces), and fails if any
step fails. `Sync-AgentHub.ps1 -Apply -Validate` on its own is only that last
step: it does not deploy instructions, so a policy change reaches no host
through it (2026-12-02). Deployments write only to documented host user-level
config locations; they never carry credentials.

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
