# Architecture Overview

## The registry model

`registry/*.json` is the parity contract between canonical package content
and per-host deployment:

- `agents.json` — host-native config paths, surfaces, instruction files.
- `capabilities.json` — capability ownership, canonical sources, content
  hashes (over git-tracked files), per-host deployment status.
- `mcps.json` — shared MCP servers with environment/OAuth credential
  references (never values), protocol-revision evidence, activation policy.
- `fleet-profile.json` — dispatch policy, autonomy profiles, host surfaces.
- `repo-standard.json` — fleet repository roster + standard rule parameters
  for the checker.
- `mobile-scope.json` — which products may receive native mobile work, and
  which have their mobile identity frozen pending repositioning. Absence from
  it never means eligible; `tests/Test-MobileScope.ps1` fails on any
  unclassified fleet repository.
- `plugin-formats.json`, `subagent-formats.json`, `native-connectors.json`,
  `gateway-profiles.json`, `product-video-delivery.json` — host format and
  delivery records. `native-connectors.json` -> `thirdPartyExtensions` is
  the inventory of official plugins and skills AgentHub does not own
  (Superpowers, Clerk, Daytona, Expo, Framer, Remotion,
  `slack-skills-plugin`, and similar). Those install from each host's
  official channel. AgentHub marketplace entries are only for capabilities
  no vendor marketplace provides (vendor-first). Firecrawl,
  Supabase and Railway were removed on 2026-11-06.

## Flow

```text
policy-core.md / global-agent-policy.md   agents/*.agent.md
        │                                       │
        ▼                                       ▼
Sync-Instructions.ps1                   Sync-Subagents.ps1
(host instruction files)                (native subagent files)

packages/<capability>  ──hash──▶  registry/capabilities.json + mcps.json
        │                                │
        ▼                                ▼
Sync-Capabilities.ps1            Sync-AgentHub.ps1
(loose skills to hosts)          (MCP config to hosts)
        │
        ▼
Sync-Plugins.ps1 (native ah-* plugins, or managed loose skills
                  on hosts with no plugin format)

Validate-AgentHub.ps1 + tests/ keep every step honest.
```

`scripts/lib/SyncOrchestrator.ps1` runs validate, then Sync-Instructions,
Sync-Subagents, Sync-Capabilities and Sync-AgentHub in that order.
`Sync-Plugins.ps1` is invoked separately through `scripts/AgentHub.ps1`.
Only hosts in `activeAgents` are targeted; `inactiveAgents` rows are kept
for detection and sweeping.

- `scripts/AgentHub.ps1` is the lifecycle entry point
  (inventory / validate / sync / drift). Path materialization, host
  binding, and overlay filtering live in `scripts/lib/` — see
  [control-plane-modules.md](./control-plane-modules.md).
- `scripts/Check-RepoStandard.ps1` sweeps every fleet repo for the knowledge
  standard; `registry/repo-standard.json` is its roster.
- Content hashes are recomputed with `scripts/RegistryContentHash.ps1`
  whenever package content changes. `scripts/registry-content-hash.mjs` is the
  byte-identical Node port, for hosts without PowerShell.

## Code knowledge

Agents use native source search, each repository's `AGENTS.md` and `docs/`, and
its committed `openwiki/` pages where present. No index or MCP server is
required.

## Document knowledge layer

Curated business documents are not a code repository and are not versioned
here. A deployment that has a private document library keeps its index,
retrieval skills and runtime state in the personal overlay and reaches them
through that overlay's own plugin. Direction is one-way: content, then index,
then logic. A script that writes content into the library, or an index treated
as authority over the file on disk, breaks the contract.

Pick the store by how you know what you are looking for. When you know the
meaning but not the words, use the semantic document index. When you know the
word or need structure, use native search and git. Keyword search misses a
concept that shares no vocabulary with the query, so try a synonym before
concluding absence, and treat an index miss as "not found in the index", not as
absence.
