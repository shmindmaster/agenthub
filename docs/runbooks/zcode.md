# Z.ai ZCode

Standalone ZCode is a retained fleet agent. On the verified Windows host, ZCode Desktop is the installed 3.19.1 release (file build 3.19.1.10833). Its bundled Agent CLI reports 0.18.0. AgentHub uses the invoking Windows user's `~/.zcode/cli` profile for this install. AutoClaw's account-specific ZCode runtime has a separate profile. [Install](https://zcode.z.ai/en/docs/install) · [ZCode source and distributions](https://github.com/zai-org/ZCode/blob/main/README.en.md)

## Configure and verify

`Sync-Instructions.ps1` manages ZCode's global policy at `~/.zcode/AGENTS.md`, as it does for the other hosts. It reports an existing file without the `<!-- agenthub:managed -->` marker as `unmanaged` and leaves it alone; move such a file aside once so the managed one can be written.

From the AgentHub checkout, audit the native marketplace or deploy it with ZCode closed:

```powershell
pwsh -NoProfile -File scripts/AgentHub.ps1 plugins -HostId zcode -IncludePrivateOverlay -Json
pwsh -NoProfile -File scripts/AgentHub.ps1 plugins -HostId zcode -IncludePrivateOverlay -Apply -LegacyManagedSync
node scripts/agenthub-cli.mjs doctor --host zcode --native
```

Omit `-IncludePrivateOverlay` for public AgentHub and Parallel only. Use `-PluginId parallel` to limit the marketplace operation to Parallel. The dedicated command uses the native bundled CLI to register tracked AgentHub marketplace snapshots and the official Parallel GitHub marketplace. The seven public packages, three private packages and Parallel 0.12.0 were read back at their expected versions on Windows. The private on-demand LinkedIn plugin is installed and starts disabled. Use Settings → Plugins in ZCode to inspect active packages in the workspace. [ZCode plugins](https://zcode.z.ai/en/docs/plugin) · [Parallel Agent Skills](https://docs.parallel.ai/integrations/agent-skills)

The desktop and bundled CLI are the verified installation surfaces. ZCode Desktop is also the vendor's development environment, with an integrated terminal, previews and DevTools. The open-source unified distribution also provides TUI and local Web modes. Its launcher and Web mode require separate installation and acceptance. Remote Development runs tasks in a separate workspace over SSH, Docker or WSL. Remote Control and Bot Channel connect to an existing desktop session. Both routes need separate acceptance. [ZCode IDE](https://zcode.z.ai/en/docs/ADE-tools) · [ZCode distribution](https://github.com/zai-org/ZCode/blob/main/README.en.md#zcode-cli-distribution)

AgentHub dispatch uses the bundled Windows CLI in guarded mode with the existing standalone provider profile. Sign in and select the intended subscription in ZCode before running unattended work.

```powershell
$dispatch = Join-Path $env:AGENTHUB_OVERLAY 'packages/coding-agent-dispatch/skills/dispatch'
pwsh -NoProfile -File "$dispatch/Invoke-CodingAgent.ps1" -HostId zcode -Cwd $workspace -PromptFile $task
pwsh -NoProfile -File "$dispatch/zcode/Install-ZCodeBrowserRuntime.ps1"
pwsh -NoProfile -File "$dispatch/Invoke-CodingAgent.ps1" -HostId zcode -Cwd $workspace -PromptFile $browserTask -ZCodeBrowser
```

Browser Use starts Edge headlessly with a fresh profile. The desktop CJS bundle resolves Playwright Core as an external dependency when launched through Node. AgentHub installs the upstream-pinned Playwright Core dependency under its runtime directory and supplies it to the browser-enabled child when the bundle cannot resolve the package. This leaves the vendor installation and user profile intact. Desktop-pane acceptance is a separate check.

## MCP and accounts

Use Settings → MCP for native connector inventory and use the managed marketplace plugin where it supplies the service. For additional services ZCode supports HTTP and SSE, with OAuth for compatible remote servers. Use **Open authorization** on that service's row and approve with the intended provider account, then verify the resulting tool list and make a read-only call in a fresh workspace. Local stdio uses the runtime environment. Direct user MCP entries live under `mcp.servers` in `~/.zcode/cli/config.json`. Doctor reads that user file and lists declared plugin MCP names using the native CLI. Account approval and tool invocation are separate checks. [ZCode MCP](https://zcode.z.ai/en/docs/mcp-services)

For model sign-in use the desktop **Connect** action for the intended Z.ai or BigModel account, or the vendor CLI's `login` command. Parallel's official marketplace package declares its Search MCP. For the funded personal account, Parallel's current authenticated route is `https://mcp.parallel.ai/mcp?login` with OAuth enabled in the native MCP form. Keep tokens in the host or provider credential store. [ZCode model connection](https://zcode.z.ai/en/docs/configuration) · [Parallel MCP](https://parallel.ai/mcp)

The Windows desktop protocol listed the configured Clerk, Descript, Exa, Linear and Notion entries as disabled and skipped three imported configurations with unsupported fields. Doctor identifies malformed user entries for repair through ZCode's MCP settings.

In a disposable workspace, the bundled runtime's connection logs confirmed Parallel Search (8 tools), AssemblyAI Docs (3), and the official Documents, PDF, Presentations and Spreadsheets plugins (15 each). The aggregate request exceeded 85 seconds. The same logs recorded a connection timeout for Sites and an OAuth credential-store failure for the authenticated AssemblyAI service in this standalone protocol process. The Parallel plugin connection did not establish account attribution. Separate direct endpoint checks initialized Clerk, Exa and AWS, and the anonymous Parallel endpoint fetched the expected public test page. Funded Parallel consent and tool calls from a ZCode session still require acceptance.

## Browser

ZCode's official Browser Use plugin was verified enabled at 0.5.1. Under **Settings → Browser** enable built-in browser control and start a fresh task. Use the right-hand desktop browser panel to watch the agent work. You can open your own tabs in that panel. For initial verification use a local fixture with a form, a known-value table, and a console message. Confirm which tab the agent controls, test manual work in a separate tab, and verify the screenshot and DevTools output. [ZCode browser automation](https://zcode.z.ai/en/docs/browser-use)

AH Browser was removed from AgentHub on 2026-11-26 (Playwright and Chrome DevTools are official plugins). The notes below are retained for the record. The copy installed in ZCode passed a loopback fixture from a shell. It submitted a form, extracted a known table row, captured console and network evidence, and produced a screenshot and a decodable video. For Media Studio capture and visible, cooperative work, use a dedicated session and the acceptance checks recorded in this file (the fleet browser runbook was removed with the package). The BrowserSkill bridge and native desktop browser interactions have separate acceptance. [BrowserSkill manual](https://browserskill.weixin.qq.com/manual.en.html)

## Private Qwen4 model

`scripts/Sync-InferenceProviders.ps1 -Apply -HostId zcode` writes the provider and its model rule
(context 262144, max output 32768, effort `none`/`low`/`high`/`xhigh`, images, tools, JSON schema) to
`~/.zcode/v2/provider_config.json`. Restart ZCode afterwards. To run the bundled CLI headless outside
the app, set `ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` to
`<install>\resources\config\provider\zcode-builtin.json`.

## Provider keys

Windows user-scope environment variables are the only source for provider API keys.

| Host | How the config gets the key |
| --- | --- |
| OpenCode, Kilo | `{env:NAME}` |
| Factory Droid, OpenClaw | `${NAME}` |
| Codex, Grok | `env_key = "NAME"` |
| Hermes | `key_env: NAME` |
| ZCode, Copilot, Cline | No reference support. `Sync-InferenceProviders.ps1` reads the user-scope variable and writes the value |

After changing a key, restart the hosts that use a reference and run
`scripts/Sync-InferenceProviders.ps1 -Apply -HostId zcode,copilot,cline` for the rest.
The sync maps each ZCode and Copilot provider to a variable by its HTTPS endpoint and lists
providers it cannot map in `unmappedKeys`. Do not paste keys into host configs or `.env` files.

