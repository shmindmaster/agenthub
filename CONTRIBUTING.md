# Contributing

Thanks for helping improve AgentHub. You can contribute a host configuration
fixture, a bug fix, clearer instructions, or a documentation correction.
For a vulnerability, use [SECURITY.md](SECURITY.md), not a public issue.
If AgentHub saves you time, a star helps other developers find it.

## Start with doctor

The read-only doctor is the easiest place to begin. It needs Node.js 20 or
newer; the tests below do not require PowerShell, credentials, or an agent
account. Clone the repository and run from its root:

```bash
node --version
node scripts/agenthub-cli.mjs --version
node scripts/agenthub-cli.mjs doctor --help
npm test
```

`npm test` runs the doctor tests (`node --test test/doctor/*.test.mjs`), the same
command CI runs. To run one file, use `node --test test/doctor/<name>.test.mjs`.

Inside a clone, use `node scripts/agenthub-cli.mjs` rather than `npx @shmindmaster/agenthub`:
npx resolves the clone's own package and fails with `agenthub: not found`.

The tests use fixture homes. Never include your real configuration, tokens,
customer material, or private paths in a fixture or issue. Describe host,
operating system, expected and observed behavior with a minimal
reproduction. [Open an issue](https://github.com/shmindmaster/agenthub/issues/new/choose)
before a substantial change so its scope can be discussed.

For TypeScript checking, run `npm ci` and `npm run typecheck`. The published
npm package contains the doctor and ownership-scoped migration commands; the
legacy deployment utilities require a clone and
PowerShell 7. See [public quickstart](docs/development/quickstart.md) for that
separate workflow.

## Changing sync or registry content

The portable registry, path binder and optional personal overlay are separate
from doctor. Keep machine identity out of Git and never make the private
overlay a default dependency. Use documented host formats and preserve each
host's operating-system-specific paths.

Start with [quickstart](docs/development/quickstart.md), then run:

```powershell
pwsh -NoProfile -File ./scripts/Validate-AgentHub.ps1
pwsh -NoProfile -File ./tests/Test-PathBinding.ps1
pwsh -NoProfile -File ./tests/Test-CapabilityOverlay.ps1
```

Use throwaway `-UserProfile` fixtures for sync tests; never point tests at a
real user profile. See [the change contract](docs/development/agent-change-contract.md)
for registry hashes, package versions, and additional checks. In your pull
request, explain the change, commands run, and any skipped checks.

## Additional repository rules

AgentHub is a host-neutral control plane: portable registry data, one path
binder, and an optional personal overlay. Do not add a second rebase, and
do not put machine identity in git.

## First run

See [docs/development/quickstart.md](./docs/development/quickstart.md).

```powershell
pwsh -NoProfile -File .\scripts\AgentHub.ps1 init
pwsh -NoProfile -File .\scripts\AgentHub.ps1 validate
```

Or: `npm run init` then `npm run validate`.

## Layout

- `packages/`: capability content. Repository-relative `canonicalSource`.
- `registry/`: parity contract. Host destinations are `{userHome}` templates (`/` separators; `{userProfile}` is an alias). OS config roots use `{roamingConfig}` and `{localData}`.
- `scripts/lib/PathBinding.ps1`: the only path materializer.
- `scripts/lib/CapabilityGraph.ps1`: public graph plus overlay.
- `scripts/agenthub-cli.mjs`: thin Node wrapper over `AgentHub.ps1`.
- `overlays/personal.example/`: template for a local private overlay. Not required for public capabilities.
- `overlays/personal/`: this machine's private capability list when present.
- `policy-core.md`: portable policy. `global-agent-policy.md` is the generic public policy; owner-specific policy lives only in `overlays/personal/global-agent-policy.md` (gitignored), which replaces it on an overlay host.
- `agenthub.profile.example.json`: optional local roots. The real `agenthub.profile.json` is gitignored.

## Rules

- Secrets stay in environment variables or the OS credential store, except the Devin MCP headers helper's 12-hour owner-only cache under local app data (DPAPI-encrypted on Windows, 0600 on Unix) to avoid exhausting the 1Password read quota. Registry files reference names, never values.
- A `-UserProfile` override must not write the live profile. Do not weaken `tests/Test-SyncInstructions.ps1` or `tests/Test-SyncAgentHubRegistryRoot.ps1`.
- Core must not import `overlays/personal` or a `visibility: private` package as a default dependency.
- Use official host formats. Do not invent a plugin manifest for a host that has none.
- Personal names, local runtime roots, and client document paths belong in the overlay, not in `policy-core.md` or tracked host templates.
- Platforms are Windows, macOS, and Linux. Do not add a second path layout, and do not invent a mobile host path. A `.cmd` / `.exe` / `AppData` pin is Windows-only; do not map it onto `~/Library` or XDG. When a host's documented location differs by OS, record the macOS/Linux value under that host's `platformPaths.<darwin|linux>` in `registry/agents.json`, with a `note` citing the vendor page it was verified against. Tests and scripts must pass on all three: use `Join-Path`/`[IO.Path]` rather than `\` literals in .NET calls, `[IO.Path]::GetTempPath()` and `$HOME` rather than `$env:TEMP`/`$env:USERPROFILE`, and guard Windows-only cmdlet parameters such as `-WindowStyle`.

## Checks

```powershell
pwsh -NoProfile -File .\scripts\Validate-AgentHub.ps1
pwsh -NoProfile -File .\tests\Test-PathBinding.ps1
pwsh -NoProfile -File .\tests\Test-CapabilityOverlay.ps1
```
