# E2B coding agents and handoff

Use the private E2B wrapper and the approved workspace route in
`agenthub-private/guidance/operations.md`. Select an agent whose account and
execution route are already authorized. A published template does not establish
account access or enable a disabled host. The existing E2B runner transfers
committed HEAD only, creates a fresh sandbox, streams output, retrieves files
named by `--get`, checks their hashes and kills the sandbox at the end.

For repository-wiki work with Codex, Claude Code, OpenCode, Cursor,
Antigravity, GitHub Copilot CLI or Kiro, add `--openwiki` to the one-shot
wrapper before the agent command. It installs OpenWiki and configures all seven
inside that sandbox. Initialize the wiki explicitly and retrieve or commit the
generated `openwiki/` directory to preserve it. The resumable session and ACP
launchers do not use this bootstrap.

E2B documents templates for [Amp](https://docs.e2b.dev/agents/amp) (`amp`),
[Antigravity CLI](https://docs.e2b.dev/agents/antigravity-cli) (`antigravity` template, `agy` executable),
[Claude Code](https://docs.e2b.dev/agents/claude-code) (`claude`),
[Codex](https://docs.e2b.dev/agents/codex) (`codex`),
[GitHub Copilot CLI](https://docs.e2b.dev/agents/copilot-cli) (`copilot`),
[Devin for Terminal](https://docs.e2b.dev/agents/devin) (`devin`),
[Grok Build](https://docs.e2b.dev/agents/grok) (`grok`) and
[Kiro](https://docs.e2b.dev/agents/kiro) (`kiro`). Provider sign-in and inference
access are separate from E2B access. Do not copy host login files or credentials
into a sandbox. E2B also documents [ACP](https://docs.e2b.dev/agents/acp);
verify the live integration and its authentication before use. See `e2b-acp.md` for the E2B ACP route. The separate
Cline ACP client in this package targets a local child.

[Cursor Self-Hosted Machines](https://docs.e2b.dev/agents/cursor) use the `cursor-agents` template for a
dispatcher and separate workers and require Cursor Enterprise and an eligible
service account. They are not the existing local Cursor CLI dispatch route.
[Claude Toolsets](https://docs.e2b.dev/agents/claude-toolsets) provide Claude SDK toolsets backed by an E2B desktop sandbox, and [e2e](https://docs.e2b.dev/agents/e2e)
provides E2B-backed Android (`android-16`) and browser test providers, with a custom Playwright-based browser template. Neither is a drop-in
replacement for `Invoke-CodingAgent.ps1`.

## Return code changes

Upload `e2b-handoff.sh` from this skill alongside the task script with `--put`.
At the end of the sandbox job, including after an agent failure, run
`bash /tmp/e2b-handoff.sh /tmp/handoff.tar.gz` from the checkout and retrieve
`/tmp/handoff.tar.gz` with `--get`. The bundle contains the source revision,
working-tree status, a binary-capable patch against that revision, and a tar of
untracked, non-ignored files. Review those files for sensitive material before
sharing. Check the baseline and inspect the patch and untracked archive before
applying them in an appropriate checkout. The archive is never applied
automatically. Submodule contents and ignored files are not included.

For example, place an authorized, non-interactive agent command in a local job
script. Finish that script with the following so the bundle is produced even
when the agent exits unsuccessfully:

```bash
set +e
# Run the configured agent and any follow-up turns here.
agent_exit=$?
set -e
bash /tmp/e2b-handoff.sh /tmp/handoff.tar.gz
exit "$agent_exit"
```

Pass the absolute paths of the job and handoff script to the runner:

```powershell
pwsh -NoProfile -File C:/Repos/shmindmaster/agenthub-private/scripts/e2b-run.ps1 `
  --owner <project> --repo <repo> --template <agent-template> `
  --put <skill-dir>/e2b-handoff.sh=/tmp/e2b-handoff.sh `
  --get /tmp/handoff.tar.gz=<local-output>/handoff.tar.gz --script <job-script>
```

The runner retrieves the bundle after a normal nonzero exit as well as success.
An interrupted, timed-out or terminated process may not reach the handoff step.

## Pause and resume across processes

The session launcher uses the same scoped personal E2B workspace credential.
`start` uploads committed HEAD, records owner, run and revision in sandbox
metadata and pauses the sandbox. Save the JSON `id` from its output. Each `run`
validates owner and run metadata before reconnecting, executes the local script
in `/home/user/repo`, and requires an explicit choice of `--pause` or `--finish`.
Set `--minutes` to the required running timeout up to 120. Paused sandboxes stay
allocated until explicitly terminated, so track and finish each session.

```powershell
$session = 'C:/Repos/shmindmaster/agenthub-private/scripts/e2b-session.ps1'
pwsh -NoProfile -File $session start --owner <project> --run <run-id> --repo <repo> --template <template> --minutes 120 --pause
pwsh -NoProfile -File $session run --owner <project> --run <run-id> --id <sandbox-id> --minutes 120 --script <task-script> --pause
pwsh -NoProfile -File $session run --owner <project> --run <run-id> --id <sandbox-id> --minutes 120 --script <follow-up-script> --finish
```

`run` supports repeatable `--put <local>=<sandbox>` and `--get
<sandbox>=<local>`. Downloads are hash-checked and refuse to overwrite different
existing files. If an export fails, the launcher pauses the sandbox even when
`--finish` was selected. Retry the downloads without running the agent again:

```powershell
pwsh -NoProfile -File $session export --owner <project> --run <run-id> --id <sandbox-id> --get <sandbox-file>=<local-file> --pause
```

Previously downloaded files with matching hashes are accepted during a retry.
Select `--finish` on a successful export to terminate the sandbox. Before
`--finish`, create and retrieve the code handoff bundle as above.
To end a paused session separately, use `finish --owner <project> --run <run-id>
--id <sandbox-id>`. If a pause fails, the error includes the sandbox ID so the
session can be recovered or terminated. Runtime timeout applies while running.

E2B's Codex example records the `thread.started` ID from JSON output and calls
`codex exec resume` in the same sandbox. Preserve that ID with the sandbox ID
for a subsequent turn. Provider-specific session and authentication behavior
must be verified for the chosen agent. Never transfer login state as a handoff
artifact.

On a clean host, `node <skill-dir>/e2b-session.mjs setup` installs the pinned
SDK without launching a sandbox or requiring the workspace credential. Other
session commands also install it on demand.
