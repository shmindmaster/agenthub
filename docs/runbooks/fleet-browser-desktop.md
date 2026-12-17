# Fleet browser, desktop, and compute

Portable defaults for coding-agent hosts. Operator-specific profiles, account maps, instance IDs, preference order, spend caps, app allowlists, and inference routes live in the **private overlay**, not in this public tree.

## Governing visible non-activating standard

Normal local BUA and CUA should run in **visible, inspectable, task-owned windows/tabs** with **human control retained at all times**. Headless/windowless rendering is optional, not preferred. "Background" means **non-activating and input-independent**, not hidden.

Across the full lifecycle (init, process/browser start, attach, window/tab creation, ordinary actions, file handling, retries, reconnect, fallback, cancellation, and cleanup), normal local operation must **never**:

- activate another OS window or switch the owner's active browser tab
- move, click, scroll, or drag using the shared OS pointer
- inject keyboard input into the shared foreground input queue
- overwrite or clear the system clipboard
- suppress human input, lock out the human from viewing/interacting/stopping, or spawn cursor overlays (`AgentCursorOverlay`)

Briefly stealing focus and restoring it afterward is still a failure. An idle period is not permission to take over the desktop.

- **Fail closed before side effects:** unknown tools/flags or foreground/global-input-required operations must return `{status: "BLOCKED", ...}` with `side_effects: "none"` BEFORE execution, with **zero automatic fallback** to foreground control, `bring_to_front`, `--focus`, `--headed`, global click/drag/hotkey, clipboard paste, or another wrapper.
- **Single controller & human takeover:** one agent controller per owned tab or window; competing agents queue or are denied before mutation. Human interaction/takeover fences further agent mutations until explicitly released. On cancellation or takeover, retain the internal ownership fence until all admitted in-flight actions finish, cancel, or are fenced from further mutation.
- **Proof discipline:** a windowless MCP launcher, a `delivery_mode: background` argument, UIA usage, or a tool name does **not** prove non-interference. Enforcement must happen at the tool/guard boundary (`scripts/browser-guard.mjs`, `scripts/cua-guard.mjs`) and be backed by live before/after telemetry (`GetForegroundWindow`, cursor position, clipboard sequence number, top-level overlay windows).

## Browser (BUA)

- **Native-first for isolated QA / local previews:** when a host provides a qualified native built-in browser (e.g., an isolated preview/QA browser with foreground/tab isolation), prefer that native browser for isolated QA instead of forcing a shared MCP; keep qualified native browser extensions intact (never delete them merely to reduce counts). For hosts without a built-in browser, use `agent-browser` / Playwright / remote sandbox for isolated QA — never signed-in operator profiles.
- **Guarded shared bridge for signed-in profiles & CLI hosts (`scripts/browser-guard.mjs`):** reserve `browser-guard` (`browse` default; `bsk` opt-in for visible Agent Window / shared-control with `BSK_AUTO_START=0` and a capability-invoked foreground daemon when host Job Objects block daemon auto-start) for existing signed-in browser profiles, cross-agent tab ownership/fencing, and CLI hosts without a built-in browser.
- **Fail-closed enforcement:** `scripts/browser-guard.mjs` enforces explicit profile/account binding (missing or mismatched profiles fail closed and never silently substitute), visible non-activating preferences, per-tab ownership leases, human-takeover fencing, safe cancellation, and pre-execution rejection of `--focus`, `focus:true`, ungranted `tab borrow`, clipboard/native-dialog auto-accept, and unknown flags.
- **Registry contract:** `registry/mcps.json` declares machine-readable `nonintrusive` metadata for `browse` and `browser-skill`. Per-machine routing tables stay in the private overlay.
- **Loose shared-skill ownership:** `browser-skill` is recognized only when its vendor `.bsk-source` receipt matches every deployed file hash. Maintainer-owned routing skills are not public defaults; when a maintainer keeps one loose in the shared library, the private overlay must declare it in `native-connectors.json` `maintainerSharedSkills.skills` either as an exact `mirror` of a canonical source or as `home-canonical` when the shared copy is itself the source. Anything else in the shared skill library remains unmanaged drift.

## Desktop (CUA)

- **`cua-driver` retired / blocked:** raw `cua-driver` is in `registry/mcps.json` `retiredMcpIds` and must not be registered to hosts (its MCP startup spawned `Cua.AgentCursorOverlay.default` and exposed unguarded foreground tools).
- **Guarded local accessibility lane (`cua-guard` + pinned `agent-desktop` v1.4.0):** keep `cua-guard` + `agent-desktop` for normal-local Windows CUA (read-only public default until interactive-desktop qualification promotes apps via overlay allowlist).
  - Entry point: `scripts/cua-guard.mjs` (zero-dependency stdio MCP server & CLI, registered as opt-in `on-demand-desktop` `cua-guard` in `registry/mcps.json`, `startupEnabled: false`).
  - Backend binary: pinned `agent-desktop` v1.4.0 supplied via generic `AGENTHUB_CUA_BACKEND` (verified by SHA-256 before execution; never added to `PATH`, never registered raw to any host, and never launched with `--headed`).
  - **Public default = read-only:** `list_apps`, `list_windows`, bounded window-scoped `snapshot`, `status`, `cancel` (plus `takeover`/`release`). `window_screenshot` stays blocked (`UNVERIFIED_NONACTIVATING`) until non-activating capture is verified for the host.
  - **Qualified writes only:** `set_value`, `invoke`, `toggle`, `select`, `expand_collapse`, and `scroll` via ref require an explicit overlay allowlist (`AGENTHUB_CUA_ALLOWLIST`, `schemaVersion: 1`) matching exact `exe` + `version` + window `class` + `action`, plus guard-issued `pid + hwnd + snapshot_id` identity verification, single-controller window lease, human-takeover fencing, per-call timeout + process-tree kill on `cancel`, startup overlay detection, and before/after focus/cursor/clipboard telemetry.
  - **Hard-blocked before execution (`BLOCKED` / `FOREGROUND_REQUIRED`, `side_effects: "none"`):** `focus-window`, `focus`, `bring_to_front`, `launch`, `close-app`, `minimize`/`maximize`/`restore`/`move-window`/`resize-window`, `open-system-surface`, all `clipboard-*`, all global `key`/`hotkey`/`mouse`/`drag`/`type`, `--headed`, coordinate clicks, and any unknown tool.
- **Optional Open Computer Use backend behind `cua-guard` (local background lane):** set `AGENTHUB_CUA_BACKEND_KIND=open-computer-use` and `AGENTHUB_CUA_OCU_EXE` to the Windows binary of the `open-computer-use` npm package (pinned 1.1.7, `dist/windows/amd64/open-computer-use.exe`; SHA-256 checked before use, `AGENTHUB_CUA_OCU_SHA256` overrides the pin after a deliberate upgrade). The guard runs it as a long-lived `mcp` child with `OPEN_COMPUTER_USE_ALLOW_GLOBAL_POINTER_FALLBACKS=0`, `OPEN_COMPUTER_USE_WINDOWS_ALLOW_FOCUS_ACTIONS=0` and `OPEN_COMPUTER_USE_WINDOWS_ALLOW_APP_LAUNCH=0`, and maps the same guard tools onto its accessibility calls only (`click` with `click_method: accessibility` by element, `set_value`, `perform_secondary_action` for toggle/expand/collapse/select). `scroll`, `type_text`, `press_key`, `drag`, coordinate clicks and every other click method are unreachable: OCU 1.1.7 scroll can fall back to posted wheel input, so the guard does not offer it on this backend. Every guard protection above still applies, and because OCU captures the window after every action, writes through this backend are also refused unless the host has qualified non-activating window capture (`windowScreenshotVerified`).
  - Open Computer Use lists windows per app, so pass `app` to `list_windows`, `snapshot` and `window_screenshot` (for example `"app": "Taskbar"`).
  - Its element indexes belong to the live child and to the latest observation of each app: a newer snapshot or a screenshot of the same app makes older refs `SNAPSHOT_STALE`, and writes work only in `mcp` mode (one-shot `call` writes fail closed).
  - Some apps ignore background accessibility input and Open Computer Use's own tests have seen a background action change focus; the guard's before/after telemetry fences the window if that happens. Use it for supported background tasks, not as the only CUA.
- **Primary full CUA (separate desktop):** work that needs real foreground input runs in a dedicated Windows VM with its own desktop (Windows-MCP there), one VM session per agent doing concurrent GUI work. See the explicit escalation rule below.
- **Not default locally:** raw `agent-desktop`, `Windows-MCP`, `Terminator`, raw (unguarded) `open-computer-use`, and native host foreground computer-use daemons.
- **Explicit foreground-worker escalation:** when a task genuinely requires foreground/physical GUI input (drag, stubborn dialogs, unallowlisted apps, or full mouse/keyboard takeover), escalate explicitly to a dedicated viewable remote session — an authorized remote Windows worker (Daytona or AWS, comparing complete cost) for Windows apps, or `e2b-dev/desktop` for Linux GUI — **never** by auto-retrying foreground/headed input on the owner's workstation.

## Compute (lean operator host)

Canonical skill refs: the private dispatch plugin's `compute.md` and the private mobile lab's `mac.md` / `mac-daytona.md`.

1. Prefer an authorized Linux sandbox for work it can do (builds, tests, isolated browser/desktop, analysis).
2. Else compare authorized overflow providers on complete job cost.
3. **Mac:** short non-interactive jobs via already-funded CI when suitable; longer interactive Mac work compares authorized Mac reservations (owner approves spend).
4. DNS/edge products are not compute unless the task is DNS.
5. Operator workstation stays light — approved signed-in browser/desktop bridges and orchestration only.

Private operator mirrors: overlay `global-agent-policy.md`, `guidance/operations.md`, `guidance/fleet-browser-desktop.md`, `config/cua-allowlist.json`.
