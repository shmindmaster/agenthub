# Quickstart (public core)

Use your agent's native setup and vendor documentation first. AgentHub's doctor
is optional, read-only, and independent of a repository clone:

```bash
npx @shmindmaster/agenthub doctor
```

## Optional repository utilities

Only clone AgentHub if you want to inspect or validate its public packages,
contribute, initialize a local overlay, or use its retained legacy deployment
scripts. These utilities do not configure a host unless you explicitly apply
them.

```bash
git clone https://github.com/shmindmaster/agenthub
cd agenthub
npm install
npm run init
npm run validate
npm run sync          # read-only legacy drift audit
```

`init` creates only local AgentHub overlay/profile files; it does not write any
agent configuration. `sync -Apply` and `plugins -Apply` are non-writing by
default. Add `-LegacyManagedSync` only to deliberately run the legacy
deployment operations and may write host configuration. Read
[Legacy deployment utilities](../sync.md) before using them.

## Ownership-scoped migration

From the clone above, run:

```bash
node scripts/agenthub-cli.mjs migrate --help
node scripts/agenthub-cli.mjs rollback --help
```

Migration is currently preview-only. A preview requires a uniquely marked
AgentHub-owned block; apply and rollback writes remain disabled until a
supported path can protect against concurrent writers and preserve file
metadata. It does not install or uninstall native plugins.

## Public vs private

The doctor and ownership-scoped migration preview work from the public npm
package alone. Optional private packages use `overlays/personal/` and are not
required for native host setup.

Turn the overlay off for a public-only graph:

```bash
# PowerShell
$env:AGENTHUB_OVERLAY = 'off'
npm run validate
```

## Optional packages

Install an AgentHub workflow only when it solves a demonstrated gap. Native
plugins, model selection, browser/computer tools, and workspaces stay with the
host. Community approval-oriented packages are optional and are not loaded by
the doctor or migration commands.

See [setup.md](./setup.md) for machine requirements and
[Legacy deployment utilities](../sync.md) for the retained opt-in sync tools.
