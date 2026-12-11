# ask-before-write

**Claude Code is one tool call away from emailing the wrong person. ask-before-write makes it show you the call and wait.**

Reads go straight through. Anything that writes (send, create, delete, pay) stops at a prompt showing the exact arguments, including hidden right-to-left characters that would reorder what you read, and tools you deny never run. Your rules are one JSON file.

```bash
git clone https://github.com/shmindmaster/agenthub && claude --plugin-dir agenthub/packages/security/ask-before-write/plugin
```

![A write to a local MCP server stops at a prompt; zero calls reach the server.](docs/media/ask-before-write.gif)

Next: [Write your rules](#rules). Part of [AgentHub](https://github.com/shmindmaster/agenthub); a star there keeps it maintained.

What the prompt looks like:

```text
Hook PreToolUse:mcp__mail__send_email requires confirmation for this tool:
No rule says this only reads, so it is treated as a write. Approve only if this exact call is what you want.
Tool: mcp__mail__send_email
Arguments:
{
  "to": "someone@example.com",
  "body": "Q3 report attached \u{202e} hidden"
} [plugin:ask-before-write]
Do you want to proceed?
```

The `\u{202e}` is a right-to-left override that would otherwise reorder what you
read.

## Install

You need `node` on your PATH. Tested on Claude Code 2.1.310 and 2.1.337. Before
2.1.295, a hook that fails to start does not block the call.

```text
claude --plugin-dir <path-to-agenthub>/packages/security/ask-before-write/plugin
```

## What happens to a call

Only MCP tools (`mcp__server__tool`) are checked, in this order:

| The tool matches | Result |
|---|---|
| a `deny` rule | refused, in every permission mode |
| a `write` rule | a person is asked |
| a `read` rule | left to Claude Code's own permission flow |
| nothing | a person is asked (or refused, with `"unmatched": "deny"`) |

The plugin never answers "allow", so it cannot widen what you already permit. A
permission rule that allows a tool, including one made by "don't ask again",
does not silence the gate.

A long value is shown as its start and end, with its length and hash, and the
prompt says `NOT EVERYTHING IS SHOWN`. Every argument is still named, and short
ones are shown whole. A call with too many arguments to name is refused.

## Rules

With no rules file, tools named `get_*`, `list_*`, `search_*` and `read_*` are
reads and everything else asks. To write your own, put this in
`~/.claude/ask-before-write.json` ([starter file](examples/ask-before-write.json)):

```json
{
  "read": [
    "mcp__*__get_*",
    "mcp__github__list_*",
    { "tool": "mcp__mail__send_email", "args": { "dry_run": true } }
  ],
  "write": ["mcp__*__create_*"],
  "deny": ["mcp__*__delete_*"],
  "unmatched": "ask",
  "bypass": "deny"
}
```

- `*` matches any text. A `read` rule with a `*` matches only names that are
  plainly `mcp__server__tool`: with an extra `__`, as in `delete__get_all` or a
  server named `gh__get`, the call asks. An exact name always matches.
- A `read` rule with `args` passes only when each argument is exactly that
  value. `"true"` is not `true`, and a missing argument does not match. Use it
  for dry runs, and do not also list the tool under `write`: `write` wins. It
  trusts the server to honour the flag.
- Your file replaces the built-in rules; it does not add to them.
- `bypass` says what happens to an ask in `bypassPermissions` mode. The default
  refuses it.
- A project may add `.claude/ask-before-write.json`. It can only make the gate
  stricter: its `read` list is ignored.
- A typo cannot switch a rule off without telling you. If your own file has a
  syntax error or an unknown key, every MCP call is refused until you fix it. If
  a project's file does, your `deny` rules still apply and every other call asks.

## What it does not stop

This is a check on one path. Do not treat it as a sandbox.

- **Shell and file access.** An agent that can run commands can call the same
  service with `curl`, a CLI or an SDK, using whatever credentials your machine
  holds. Built-in tools (`Bash`, `Write`, `Edit`, `WebFetch`) are not checked.
- **A lying tool name.** Rules match names, not behaviour. A `get_` tool that
  deletes things passes as a read. A repository's `.mcp.json` chooses the names
  of its servers. List reads explicitly for servers you do not trust.
- **Being switched off.** `disableAllHooks`, disabling the plugin, or editing
  your rules file turns the gate off or loosens it, and a repository's settings
  can set `disableAllHooks`. For enforcement an agent cannot undo, use
  [managed settings](https://code.claude.com/docs/en/settings).
- **Other automation.** A `PermissionRequest` hook, `--permission-prompt-tool` or
  an SDK `canUseTool` callback can answer the prompt in place of a person, and
  another `PreToolUse` hook that rewrites tool input can change what runs.
- **A person who does not read**, or approves a value the prompt had to cut.
- **Look-alike letters.** Hidden and reordering characters are shown as escapes;
  a Cyrillic letter that looks Latin is not.
- **Other hosts.** This is a Claude Code plugin. It was not tested with others.

## Compared with a plain ask rule

You can already write `permissions.ask: ["mcp__*"]` in Claude Code's settings.
These are the measured differences. Each result is from a run of `tests/e2e`
against the real `claude` CLI on Linux (E2B sandbox), on Claude Code 2.1.310 and
2.1.337, on 2026-12-08. Every pass/fail result below was the same on both versions. Cells say whether the
call reached the MCP server; every setup also has an allow rule for the tool, so
the allow rule is not what stops it.

Non-interactive (`claude -p`, nobody to answer a prompt):

| Setup | write: default / auto / bypass | read: default / auto / bypass |
|---|---|---|
| allow rule only | ran / ran / ran | ran / ran / ran |
| plus `ask: ["mcp__*"]` | not run / not run / not run | not run / not run / not run |
| this plugin | not run / not run / refused | ran / ran / ran |
| both | not run / not run / not run | not run / not run / not run |

Interactive (tmux), a person at the prompt:

| Setup | default | auto | bypassPermissions |
|---|---|---|---|
| `ask: ["mcp__*"]` | prompt; "No" ran nothing, "Yes" ran it | same | same |
| this plugin, with an allow rule | prompt; "No" ran nothing, "Yes" ran it | prompt; "No" ran nothing | refused with no prompt (the default `"bypass": "deny"`) |
| both | the rule's prompt; "No" ran nothing | same | refused with no prompt |

What the numbers say:

- An ask rule alone already stops an unattended write in every mode, bypass
  included. The plugin is not needed for that.
- An ask rule also stops reads. The plugin lets reads that your rules name pass.
- In `bypassPermissions` an ask rule still shows a prompt and "Yes" runs the
  call. The plugin refuses without a prompt unless you set `"bypass": "ask"`.
- With an ask rule in place, Claude Code shows the rule's prompt, not the
  plugin's, so the plugin's argument display (elided long values, hash, the
  argument-count limit) is not shown. Without the rule you see the plugin's
  prompt, as in the recording above.
- On 2.1.337 Claude Code's own prompt shows U+202E as `<U+202E>`. On 2.1.310 it
  did not show it that way; the plugin shows it as `‮` on both.

## How it was checked

`tests/e2e/` runs the real `claude` CLI against a scripted stand-in for the model
and a small MCP server that records every call, so no account, key or secret is
needed. CI runs `run.mjs` on Linux and macOS, on Claude Code 2.1.310 and the
latest release, and `interactive.mjs` on Linux. The results below are from Linux,
Claude Code 2.1.310 and 2.1.337, non-interactive:

- A write with an allow rule did not run in default, `dontAsk`, `acceptEdits`,
  `auto` or `plan` mode.
- A write and a denied tool did not run with `--dangerously-skip-permissions`.
- A broken gate module, or a hook command that does not exist, blocked the call.
  Without `"onFailure": "block"` the missing command let the write run.
- A project's settings file switched the gate off with `disableAllHooks`. Setting
  `CLAUDE_CONFIG_DIR` there did not change which rules the gate read.

Interactive, on both versions:

- The prompt appeared in default and `auto` mode despite an allow rule, and the
  call ran only after "Yes".
- After "Yes, and don't ask again", the next write asked again.
- With `"bypass": "ask"`, the prompt still appeared in `bypassPermissions` mode.

Claude Code changes quickly. Run the tests against your version before you rely
on these results:

```bash
node --test tests/*.test.mjs
```

```bash
node tests/e2e/run.mjs
```

```bash
node tests/e2e/interactive.mjs
```

The end-to-end tests use `bypassPermissions`; run them in a disposable machine.
`interactive.mjs` needs `tmux`. The recording was made headlessly with
`tests/demo/record.mjs` (tmux and [agg](https://github.com/asciinema/agg)), on
a local MCP server.

## Where this lives

This directory is the only copy of ask-before-write. It used to be a separate repository, which was folded into AgentHub on 2026-12-09 and no longer exists. It is a Claude Code hook rather than a plugin for every AgentHub host.

## License

Apache-2.0. Author: Sarosh Hussain. See [CHANGELOG.md](CHANGELOG.md), [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md).

---

**More tools for agents that act on real systems** (all Apache-2.0):
[AgentHub](https://github.com/shmindmaster/agenthub) keeps your coding agents on one standard ·
[faultplane](https://github.com/shmindmaster/faultplane) replays retries and timeouts in CI ·
[Heatlot](https://github.com/shmindmaster/heatlot) checks supplier certs with cited verdicts ·
[Torq](https://github.com/shmindmaster/torq) keeps SAP and Maximo in step with human approval ·
[ask-before-write](https://github.com/shmindmaster/agenthub/tree/main/packages/security/ask-before-write) ·
[approval-capsule](https://github.com/shmindmaster/agenthub/tree/main/packages/product/kits/execution-controls) ·
[replyonce](https://github.com/shmindmaster/faultplane/tree/main/packages/replyonce) ·
[subtext-scan](https://github.com/shmindmaster/faultplane/tree/main/packages/subtext-scan) ·
[prompt-safeguards](https://github.com/shmindmaster/faultplane/tree/main/packages/safeguards)
