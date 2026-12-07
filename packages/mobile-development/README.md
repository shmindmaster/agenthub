# Mobile development

Generated current-contract view for the canonical local mobile capability.
The machine-readable source is
[`registry/mobile-development.json`](../../registry/mobile-development.json).

## Public entrypoint

```powershell
pwsh -NoProfile -File C:\Repos\shmindmaster\agenthub\packages\mobile-development\mobile.ps1 catalog
pwsh -NoProfile -File C:\Repos\shmindmaster\agenthub\packages\mobile-development\mobile.ps1 scope <productId>
pwsh -NoProfile -File C:\Repos\shmindmaster\agenthub\packages\mobile-development\mobile.ps1 check files both
pwsh -NoProfile -File C:\Repos\shmindmaster\agenthub\packages\mobile-development\mobile.ps1 check runtime both
pwsh -NoProfile -File C:\Repos\shmindmaster\agenthub\packages\mobile-development\mobile.ps1 remote <productId> -Apk <synthetic.apk> -Package <app.package> -Screenshot <screen.png>
```

The paths above are the canonical source contract for repository development.
Fleet-loaded loose skills use the checkout-independent mirror managed by
`scripts/Sync-Capabilities.ps1` at
`$env:LOCALAPPDATA\AgentHub\capabilities\mobile-development\mobile.ps1`.
The sync ledger enforces whole-package source/deployed parity; do not point a
deployed skill at a repository checkout or maintain a second manual copy. The
same guarded sync mirrors AgentHub's registry authority under
`$env:LOCALAPPDATA\AgentHub\registry`, preserving the package's relative
registry lookup without tying it to an unmerged checkout.

Use `mobile.ps1` for catalog, scope, read-only checks, Appium activation,
lab lifecycle, deep validation, guest sync, Metro, and mobile-web routes.
The command catalog and lifecycle metadata come from
`registry/mobile-development.json`.

## Authorities and exposure

- Product eligibility and identity come only from
  [`registry/mobile-scope.json`](../../registry/mobile-scope.json). Only an
  exact `include` record authorizes product-targeted work.
- [`registry/mcps.json`](../../registry/mcps.json) sets both mobile MCP pins
  and their supported hosts. The enabled native plugin supplies the servers to
  Claude, Codex, Cursor and Grok. Open a new task after a plugin update to load
  the new configuration.
- Node.js 22+ runs each MCP directly in its stdio process. The first connection
  installs the pinned package into the user cache if needed. AgentHub prepares
  both pins before applying a managed plugin install or update. For a manual
  install on a host with a short MCP startup timeout, run
  `node scripts/launch-pinned-mcp.mjs --install-only <the pinned package from registry/mcps.json>`
  for each package from this directory. Later connections reuse the cache.
- Every active coding host maps `mobile-platform-standard`,
  `mobile-device-lab` and the lab catalog.
- Guest expectations come from `registry/mobile-development.json`; live VM
  hardware comes from the VMX authority named there and is not copied here.

Lab operating rules and fixed choices are in
[`lab-operations.md`](./skills/mobile-device-lab/references/lab-operations.md).
Nothing in this contract proves physical-device, credential, signing, cloud,
or store readiness.
