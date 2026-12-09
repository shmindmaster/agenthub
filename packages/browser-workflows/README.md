# AH Browser Workflows

Run end-to-end browser workflows for personal productivity, portfolio operations, product testing, structured extraction and recorded demonstrations.

For isolated test sites and public browser tests, use an E2B sandbox with a suitable Playwright template or the E2B Desktop SDK. E2B's Kernel integration uses a separately hosted browser and requires a Kernel credential. See [E2B computer use](https://docs.e2b.dev/use-cases/computer-use) and [cloud browser](https://docs.e2b.dev/use-cases/remote-browser).

For workflows requiring an existing authorized account, the skills use Tencent BrowserSkill through the host shell. Install the upstream CLI and matching browser extension on the controlling host, connect the intended Chromium profile, and verify it with bsk doctor and bsk browsers --json. All AgentHub BrowserSkill workflows start through the packaged launcher. Remote agents need their own authorized browser connection or a paired controller.

## Background work

Bind each authorized browser profile explicitly in your private overlay (`guidance/fleet-browser/routing.json`) and select it via `AGENTHUB_BROWSER_PROFILE` (with `AGENTHUB_OVERLAY` or `AGENTHUB_BROWSER_ROUTING`). Do not rely on a hardcoded browser label or silent fallback to another connected browser. Route MCP and CLI calls through `scripts/browser-guard.mjs` (or `scripts/start-session.mjs` bundled with `browser-operate`), which resolves one bound instance, enforces `--no-focus` and `BSK_AUTO_START=0`, and fails closed if the bound profile is missing, ambiguous, or disconnected.

Use a separate session ID and task-owned tabs for each parallel job. BrowserSkill 0.5.0 uses separate Agent Windows even inside one browser profile. Sessions share that profile's cookies and sign-in state. Tab groups are organizational and do not isolate accounts. BrowserSkill allows one active video recording per connected browser. For concurrent video captures, use separate connected browser instances or an isolated headless capture tool. Requests for human help, interactive action recording, tab borrowing and native popups have additional focus or ownership effects. Keep those out of ordinary unattended work.

[BrowserSkill manual](https://browserskill.weixin.qq.com/manual.en.html)

### Browser workflow acceptance

Use the repository's [loopback browser round-trip test](../../tests/browser-roundtrip/README.md) when validating a host installation end to end. The suite exercises file intake, persisted readback, byte-for-byte download and silent recording.
