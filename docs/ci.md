# Run doctor in CI

`agenthub doctor` can audit the agent configs a repository carries (`.mcp.json`, `.cursor/mcp.json`, `.vscode/mcp.json`, `.codex/config.toml`, `CLAUDE.md`, `AGENTS.md`, `.claude/`, `.cursor/rules`, Copilot instructions) and report the result as SARIF, so findings show up as GitHub code scanning alerts on the files that cause them.

Doctor only reads files. With `--project` it reads nothing outside the project directory, so the runner's own home directory is never inspected.

## The action

```yaml
name: Agent config audit

on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  doctor:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      security-events: write   # lets upload-sarif create code scanning alerts
    steps:
      - uses: actions/checkout@v5

      - name: Audit agent configs
        id: doctor
        uses: shmindmaster/agenthub@main
        with:
          strict: 'false'             # 'true' fails the job on a high-severity finding
          sarif-file: agenthub-doctor.sarif

      - name: Upload to code scanning
        if: always()                  # still upload when strict mode failed the audit step
        uses: github/codeql-action/upload-sarif@v3
        with:
          sarif_file: agenthub-doctor.sarif
          category: agenthub-doctor
```

Pin `shmindmaster/agenthub` to a release tag or commit SHA once you depend on it. Pull requests from forks get a read-only token and cannot upload SARIF; run the audit step there and skip the upload, or gate the upload on `github.event.pull_request.head.repo.full_name == github.repository`.

### Inputs

| Input | Default | Meaning |
| --- | --- | --- |
| `strict` | `false` | Fail the step when doctor reports a high-severity finding (an `error` result in SARIF). Warnings and notes never fail it. |
| `hosts` | empty | Comma-separated agent ids to check, for example `claude,cursor`. Empty checks everything doctor knows. |
| `sarif-file` | `agenthub-doctor.sarif` | Where to write the report, relative to the workspace. |
| `version` | the package version this action was released with | The `@shmindmaster/agenthub` version `npx` runs. Pin it so results do not change under you. |
| `project` | `.` | Directory to audit, relative to the workspace. |
| `cli` | `npx` | `local` runs `scripts/agenthub-cli.mjs` from the action checkout instead of the published package (the self-test uses it). |

The action runs `npx -y @shmindmaster/agenthub@<version> doctor --project <project> --format sarif`, writes stdout to `sarif-file`, and exits non-zero only when it could not run, or in strict mode when there are high-severity findings. The SARIF file is written either way.

## Without the action

```bash
npx -y @shmindmaster/agenthub@<version> doctor --project . --format sarif --strict > agenthub-doctor.sarif
```

`--strict` exits 1 when a high-severity finding exists; the SARIF is still printed. Exit code 2 means doctor could not run.

## What the SARIF contains

- One rule per finding code (`MCP_INLINE_SECRET`, `MCP_PLAINTEXT_REMOTE`, `SKILL_FRONTMATTER`, and so on).
- Severity maps `high` to `error`, `warn` to `warning` and `info` to `note`. Secret and plain-text-transport rules also carry a `security-severity` so GitHub ranks them as security alerts.
- Each result message ends with the concrete fix: the file to open and the edit to make.
- Locations are paths relative to the audited project, for example `.mcp.json`. A finding with no config file (such as a drift note between agents) uses the fixed location `agenthub-doctor`; a config under the home directory is shown as `~/...`. Absolute paths and user names are never written.
- Recognised secret values are redacted before they reach the report. The finding names the file and the key (`env.GITHUB_TOKEN`), not the value. Detection is by name and by format, so review a report before you publish it.
