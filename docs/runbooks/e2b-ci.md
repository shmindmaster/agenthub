# E2B CI and Kubernetes checks

## Private repositories: ephemeral self-hosted runners

Private repositories run their Linux jobs with `runs-on: [self-hosted, e2b]`. A GitHub App webhook for `workflow_job` reaches a dispatcher, which registers a repository-scoped just-in-time runner and starts it in a disposable E2B sandbox built from a runner template. The runner takes one job, and the dispatcher kills the sandbox when that job completes. A periodic sweep and a hard sandbox lifetime cover lost webhooks and cancelled jobs. The job itself runs in E2B, so no GitHub-hosted minutes are used. The dispatcher, template and operating notes live in the private overlay (`packages/e2b-gha-runners`). Install the App only on private repositories; the dispatcher also refuses jobs from public ones.

`e2b-reusable.yml` below keeps a controller job on a GitHub-hosted runner. It suits public repositories, whose hosted minutes are free; private repositories should use the self-hosted runners instead. Public repositories never use the self-hosted runners, so fork pull requests cannot reach them.

## Reusable workflow

`e2b-reusable.yml` runs a caller's committed checkout in a disposable E2B Linux sandbox. The controller is checked out separately at a reviewed AgentHub commit. It transfers a source archive by default, runs the requested command in the sandbox, propagates its exit status, and terminates the sandbox. Set `git_history: true` for jobs that need a Git worktree or history, including AgentHub registry validation. That mode fetches history and transfers a Git bundle. The E2B key is available to the controller and is not passed to the sandbox. Call the workflow from a trusted, pinned AgentHub revision. Fork pull requests cannot access the caller's repository secrets.

A caller must provide its authorized E2B workspace credential through its existing CI secret provider as `E2B_API_KEY`. The workflow requires that secret and cannot silently report success without it. A Linux job can use it as follows, replacing `PINNED_COMMIT` with the reviewed commit containing the workflow:

```yaml
jobs:
  linux-tests:
    uses: shmindmaster/agenthub/.github/workflows/e2b-reusable.yml@PINNED_COMMIT
    with:
      owner: agenthub
      command: node --test tests/e2b-run.test.mjs
    secrets:
      E2B_API_KEY: ${{ secrets.E2B_API_KEY }}
```

AgentHub's Linux core, package, documentation, and doctor jobs use E2B for trusted main-branch runs when the repository variable `E2B_CI_ENABLED` is `true`. Otherwise the hosted Linux jobs run. Pull requests use hosted CI, and macOS and Windows checks remain on their platforms. The switch requires an authorized `E2B_API_KEY` CI secret. A missing key fails the E2B job. A k3s job selects `e2b/k3s` and can run `bash ci/e2b/k3s-smoke.sh` when that script is in the caller's checkout. The script waits for a node and cluster DNS before reporting cluster state.

Run a repository command from the personal workspace using the approved wrapper:

```powershell
pwsh -NoProfile -File C:/Repos/shmindmaster/agenthub-private/scripts/e2b-run.ps1 --owner agenthub --repo C:/Repos/shmindmaster/agenthub --template agenthub-work-v1 --minutes 20 -- node --test tests/e2b-run.test.mjs
```

For a disposable Kubernetes cluster, use the wrapper with `--template e2b/k3s --script ci/e2b/k3s-smoke.sh`. A script can deploy and test manifests after the readiness steps. Add `--get /remote/file=local-file` for each artifact that must survive sandbox termination. The runner sends committed HEAD, so commit changes before a run and inspect its printed revision.

Add `--openwiki` to provision OpenWiki 0.9.0 inside the E2B workspace before the command starts. The official installer configures Codex, Claude Code, OpenCode, Cursor, Antigravity, GitHub Copilot CLI and Kiro in the sandbox. Each uses the repository in that workspace and the running agent's model session. Ask the agent to initialize the wiki explicitly when needed. Keep the generated `openwiki/` directory as a committed or retrieved artifact if it must outlive the disposable sandbox. Node.js 22.22 or newer is required.

The same bootstrap adds a ZCode stdio configuration and the upstream skill in the sandbox, using [ZCode's documented MCP and skill paths](https://zcode.z.ai/en/docs/mcp-services). ZCode is not an upstream OpenWiki installer target; connection from a real ZCode session requires separate verification. AgentHub's existing headless ZCode dispatch restriction remains in force.

OpenWiki also accepts generic host identities for its stdio MCP server, but it does not install integrations for Devin, Grok Bot or Z.ai AutoClaw. A credential-free handshake only proves the server starts, not that those products are connected. [Grok Bot](https://docs.grok.com/grok-bot/mcp) can start a command on its own cloud computer; [AutoClaw](https://autoclaw.z.ai/en/docs/advanced/mcp-connectors/) has account-specific tool settings, separate from standalone ZCode. Their live account setup and repository access require separate verification. None of these paths creates a hosted OpenWiki service; the MCP process needs the repository in its execution environment.

E2B describes the [GitHub Actions integration](https://docs.e2b.dev/use-cases/ci-cd) and the [k3s template](https://docs.e2b.dev/use-cases/k3s).
