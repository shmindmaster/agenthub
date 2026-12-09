# Control-plane modules

The sync scripts are orchestrators. Path materialization, host loading, and
capability visibility each have one module under `scripts/lib/`. A script
must not invent a second rebase.

## Layering

1. **Portable registry data.** Tracked host destinations are templates,
   never a machine username. Package `canonicalSource` values stay
   repository-relative. Templates use `/` and these tokens:

   | Token | Alias | Windows | macOS | Linux |
   | --- | --- | --- | --- | --- |
   | `{userHome}` | `{userProfile}` | `%USERPROFILE%` | `$HOME` | `$HOME` |
   | `{localData}` | `{localAppData}` | `%LOCALAPPDATA%` | `~/Library/Application Support` | `$XDG_DATA_HOME` or `~/.local/share` |
   | `{roamingConfig}` |  | `%APPDATA%` | `~/Library/Application Support` | `$XDG_CONFIG_HOME` or `~/.config` |

   A vendor path that is `~/.foo` on every OS stays `{userHome}/.foo`.
   Use `{roamingConfig}` or `{localData}` only where the product actually
   uses the OS config or data root (Cursor and VS Code user settings,
   Devin's `%APPDATA%` / `~/.config` split, this control plane's own
   runtime). An `AppData` segment left in a template is a Windows install
   pin (Programs, WinGet, a `.exe` under AppData). It expands on Windows
   and is left unbound on macOS and Linux — it is not rewritten into a
   fake `Application Support/Programs` path.
2. **Binding at the edge.** `scripts/lib/PathBinding.ps1` is the only
   expander and the only absolute-path rebase. Callers pass a binding
   context (target profile, recorded registry profile, invoking profile).
3. **Host catalog.** `scripts/lib/HostCatalog.ps1` loads `agents.json` and
   binds every path-shaped field before a writer reads it.
4. **Capability graph.** `scripts/lib/CapabilityGraph.ps1` loads
   `capabilities.json` and merges `overlays/personal/capabilities.json` when
   the personal overlay is present. Private packages resolve under
   `overlays/personal/packages/<id>/`. Public packages
   stay under `packages/<id>/`. Core never imports a personal package id that
   the overlay has not enabled.
5. **Sync orchestration.** `scripts/lib/SyncOrchestrator.ps1` names the
   validate-then-sync step list. `scripts/AgentHub.ps1` delegates; it does
   not reimplement writers.
6. **Policy split.** The tracked `global-agent-policy.md` is the public,
   generic policy (no owner identity, career material or personal paths);
   `policy-core.md` is the smaller portable core. A
   machine with owner-specific rules keeps the complete effective policy in
   the gitignored `overlays/personal/global-agent-policy.md`, which replaces
   the public file whenever an overlay resolves (including from a linked
   worktree's primary checkout). `Resolve-AgentHubPolicyPath` implements the
   order: overlay policy, else public policy.
   **Fail closed:** a machine is an overlay host when
   `AGENTHUB_OVERLAY_REQUIRED=1` or the marker file
   `%LOCALAPPDATA%\AgentHub\overlay-required` exists. On an overlay host,
   if no overlay policy resolves, `Sync-Instructions` (audit and apply)
   throws instead of resolving the public policy, so a sync from a checkout
   without the overlay can never strip owner rules from every host.
   `tests/Test-PublicRepoPrivacy.ps1` keeps private material out of tracked
   files (generic patterns, plus `overlays/personal/privacy-denylist.txt`
   when present).

## Dependency direction

```text
PathBinding  <—  HostCatalog  <—  Sync-* scripts
CapabilityGraph  <—  Sync-* scripts
overlays/personal  —depends on—>  core registry
core  —must not import—>  overlays/personal or packages/sarosh-*
private packages live only under overlays/personal/packages/
```

## PathBinding contract

- Tokens expand against the binding context, then `/` becomes the host
  separator. `{userProfile}` and `{localAppData}` remain aliases.
- Supported platforms are `windows`, `darwin`, and `linux`. Those three
  cover the coding-agent market. PowerShell 7+ is the runtime on macOS
  and Linux; Windows PowerShell 5.1 remains supported on Windows. There
  is no iOS or Android host layout.
- An absolute path under the recorded registry profile (or, if that field
  is absent, the invoking profile) rebases onto the target home. A POSIX
  absolute (`/home/...`) rebases the same way; it is not refused.
- A UNC path or a drive-letter path that uses forward slashes is refused.
  Those shapes previously skipped rebase and wrote the live destination.
- Binding is idempotent: a path already under the target profile is left
  alone. `{{globalPolicy}}` is not a path token and is not rewritten.
- A Windows-only install pin is not materialized on darwin or linux.

## Overlay

`overlays/personal/overlay.json` lists private capability ids this machine
loads. `overlays/personal.example/` is the template for a fresh checkout.
`AGENTHUB_OVERLAY=off` resolves the public graph only. Absence of the
overlay directory is the same as off. `Get-AgentHubOverlayRoot` checks an
explicit `AGENTHUB_OVERLAY` first (a path that does not exist is an error),
then the current checkout's `overlays/personal`, then (for a linked
worktree) its primary checkout's, using `.git` -> `gitdir:` -> `commondir`
without spawning Git, and finally an `agenthub-private` clone holding
`overlay.json` beside the checkout or beside its primary checkout. Private package sources are
rebased onto that resolved overlay root.

Deployment-specific inference selections live in the overlay's `privacy/`
folder. The public files hold `.invalid` placeholders, and nothing is written
or routed while a host name is still a placeholder.

| Overlay file | Replaces | Read by |
| --- | --- | --- |
| `privacy/inference-providers.json` | `provider` (its optional `defaultModel` is the one model a single-model host such as Cline gets; without it, the first model), `models`, `legacyProviderIds` | `sync_inference_providers.py`, the `Invoke-*Qwen4.ps1` launchers (they pick the `qwen4`-family model), `daytona_media_client.py` |
| `privacy/agent-standard.json` | adds the provider id, model ladder, retired ids, `linkedRoots` (real locations of host folders moved by a junction) and owner rows to `registry/agent-standard.json` | `Set-AgentStandard.py` |
| `privacy/daytona-catalog.json` | the whole `scripts/daytona-inference/catalog.json` | `scripts/daytona-inference/gpu.py` |
| `privacy/factory-custom-models.json` | adds or replaces models by id | `Install-FactoryCustomModels.ps1` |
| `privacy/cloud-media-routing.json` | media gateway and download URLs | `openwebui_media_lab_tool.py` |

The installed-package scripts (the Factory installer and the media client) see
the overlay only through `AGENTHUB_OVERLAY`.

The overlay is gitignored, so a linked worktree under `C:\wt` never contains
it. Sync and validate runs report the primary-checkout overlay path when
they resolve it there. Tests that assert private-package facts use the same
production resolver through `tests/lib/PrivateOverlay.ps1`; when no overlay
exists, they print one `SKIP:` line naming every location checked.

A gitignored `agenthub.profile.json` (see `agenthub.profile.example.json`)
may pin local roots. It is never required for a checkout that can use
`$env:USERPROFILE` (Windows) or `$env:HOME` (macOS and Linux). An optional
`platform` field forces `windows`, `darwin`, or `linux` for a dry run.
