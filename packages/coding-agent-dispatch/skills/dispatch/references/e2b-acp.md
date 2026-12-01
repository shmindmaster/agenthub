# ACP agents in E2B

`../scripts/e2b-acp.mjs` drives an ACP agent in a disposable E2B sandbox using `@e2b/acp` and the ACP SDK. It initializes the connection, optionally starts a session and sends a prompt, then stops the agent and kills the sandbox. The sandbox timeout bounds an abandoned process. E2B's ACP transport keeps ACP filesystem and terminal requests inside the sandbox boundary. See the [E2B ACP guide](https://docs.e2b.dev/agents/acp).

In a separate dependency directory, install Node 22.19 or later and `npm install e2b@2.67.1 @e2b/acp@0.1.1 @agentclientprotocol/sdk@2.12.0`. Run the helper from that directory so Node resolves those dependencies. Resolve the personal E2B workspace key with the approved scoped service-account mechanism. Do not copy host login state into a sandbox. E2B documents the `goose`, `opencode`, and `claude` templates. Select an already authorized provider and template, and pass only environment variables the agent requires with repeated `--env NAME` options. E2B documents that sandbox environment values are readable by sandbox code.

```powershell
node <skill-dir>/scripts/e2b-acp.mjs --owner <project> --template <template> `
  --command '<agent ACP command>' --prompt-file <task.txt> --timeout-ms 600000
```

The process prints text updates and the final ACP response. `--cwd` selects a sandbox working directory. `--upload local=absolute-sandbox-path` adds one input file and `--get absolute-sandbox-path=local` retrieves one output file after a successful prompt with a SHA-256 check. An agent can package multiple output files into one archive. Inspect returned artifacts before applying them. Permission requests are cancelled by default. `--allow-once` selects the agent's `allow_once` option for one request during the session. Workspace and vault authentication tokens cannot be forwarded through `--env`. No agent provider or credential is enabled by this helper.

For a provider-free transport check, upload `../scripts/e2b-acp-fixture.py`, select a Python-enabled template, and start `python3 /tmp/e2b-acp-fixture.py` without `--prompt-file`. A successful response reports ACP protocol version 1. The fixture exercises initialization and cleanup without inference. A real agent's provider access, task behavior, and artifact output require their own verification.
