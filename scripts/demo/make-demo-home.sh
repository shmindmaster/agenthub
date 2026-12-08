#!/usr/bin/env bash
# Builds a deliberately messy, fully synthetic Linux home directory for the
# AgentHub doctor demo. Everything is fake: the "secrets" are inert strings,
# the hosts are example domains, and nothing outside the target directory is
# touched.
#
#   scripts/demo/make-demo-home.sh /tmp/demo-home
#   HOME=/tmp/demo-home PATH=/tmp/demo-home/bin:$PATH \
#     node scripts/agenthub-cli.mjs doctor
#
# Six agents (Claude Code, Codex, Cursor, OpenCode, Copilot CLI, Antigravity)
# are detected from their config files; no agent binaries are needed. The only
# executables are two empty stubs in $1/bin (uvx, docker) so doctor does not
# report them missing. Prepend that directory to PATH in the recording only.
set -euo pipefail

if [ $# -ne 1 ] || [ -z "$1" ]; then
  echo "usage: $0 <demo-home-dir>" >&2
  exit 2
fi
H=$1
case "$H" in
  /|/home|/root|/usr|/etc|/var|/tmp) echo "refusing to use $H as the demo home" >&2; exit 2 ;;
esac
if [ -e "$H" ] && [ ! -f "$H/.agenthub-demo-home" ] && [ -n "$(ls -A "$H" 2>/dev/null)" ]; then
  echo "refusing to write into non-empty $H that this script did not create" >&2
  exit 2
fi
mkdir -p "$H"
find "$H" -mindepth 1 -delete
H=$(cd "$H" && pwd)
echo "synthetic home for the AgentHub doctor demo; safe to delete" > "$H/.agenthub-demo-home"

# Fake credentials, assembled from pieces so no real secret scanner or
# push-protection rule mistakes this file for a leak. None of them is valid.
FAKE_ANTHROPIC="sk-ant-""demo-00000000000000000000000000000000"
FAKE_GITHUB="ghp_""demoFAKE000000000000000000000000000000"
FAKE_SLACK="xoxb-""0000000000-demoFAKE-000000000000"

mkdir -p "$H/bin"
for stub in uvx docker; do
  printf '#!/bin/sh\nexit 0\n' > "$H/bin/$stub"
  chmod +x "$H/bin/$stub"
done

# ---------------------------------------------------------------- skills ---
# name|description
SKILLS='code-review|Reviews a diff for correctness bugs, risky changes and missing tests. Use before merging any pull request.
pr-description|Writes a pull request title and description from the commits and diff. Use when opening a PR.
test-writer|Adds focused unit tests for changed code, matching the repository test style. Use after a feature or fix.
refactor-planner|Breaks a large refactor into safe, reviewable steps with a rollback point for each.
debug-detective|Finds the root cause of a failing test or runtime error by reproducing it first. Use for any bug report.
sql-optimizer|Explains slow SQL with EXPLAIN output and proposes index or query changes.
api-designer|Designs REST and RPC endpoints with consistent naming, errors and pagination.
openapi-linter|Checks an OpenAPI document for breaking changes, missing examples and inconsistent schemas.
docker-doctor|Diagnoses Dockerfile and compose problems: layer bloat, cache misses, missing healthchecks.
k8s-triage|Triages crashlooping pods, pending workloads and failed rollouts from kubectl output.
terraform-plan-review|Reads a terraform plan and flags destructive changes, drift and missing tags.
git-bisect-helper|Drives git bisect to find the commit that introduced a regression.
changelog-writer|Turns merged pull requests into a user-facing changelog entry.
release-notes|Drafts release notes with upgrade steps and known issues from the changelog and tags.
security-audit|Scans a codebase for injection, secrets, unsafe deserialization and weak auth. Use before a release.
dependency-upgrade|Plans and applies dependency upgrades one major version at a time, running tests between each.
perf-profiler|Profiles a slow endpoint or build and ranks the hot spots with evidence.
accessibility-check|Audits a UI change for keyboard, contrast and screen reader problems.
i18n-extractor|Finds hard-coded strings and moves them into translation catalogs.
migration-planner|Plans a database or framework migration with a staged rollout and verification queries.
incident-postmortem|Builds a blameless postmortem timeline from logs, alerts and chat excerpts.
runbook-writer|Writes an on-call runbook for a service: symptoms, checks, fixes, escalation.
log-analyzer|Clusters noisy logs into distinct error signatures and counts them.
regex-builder|Builds and explains regular expressions from examples, with test cases.
shell-explainer|Explains an unfamiliar shell pipeline line by line and flags destructive commands.
type-hardener|Replaces any and loose types with precise types and fixes the fallout.
flaky-test-hunter|Reruns and isolates flaky tests, then proposes a deterministic fix.
commit-message|Writes a conventional commit message from the staged diff.
adr-writer|Records an architecture decision with context, options considered and consequences.
readme-polish|Rewrites a README for a first-time reader: install, quick start, examples.
cost-explorer|Reads a cloud bill export and points at the three largest avoidable costs.
schema-diff|Compares two database schemas and generates a safe migration script.
cache-strategy|Chooses cache keys, TTLs and invalidation for a read-heavy endpoint.
load-test-planner|Designs a load test with realistic traffic shapes and pass/fail thresholds.'

CLAUDE_ONLY='pdf-reader|Extracts text and tables from PDF files for summarizing or quoting. Use when a PDF is attached.
slack-digest|Summarizes a Slack channel into decisions, open questions and action items.
deploy-checklist|Runs the pre-deploy checklist: migrations, flags, alerts, rollback plan.'

write_skills() { # dir, list
  local dir=$1 list=$2 name desc
  while IFS='|' read -r name desc; do
    [ -n "$name" ] || continue
    mkdir -p "$dir/$name"
    {
      printf -- '---\nname: %s\ndescription: %s\n---\n\n' "$name" "$desc"
      printf '# %s\n\nFollow the steps below. Keep output short and cite file paths.\n\n' "$name"
      printf '1. Read the relevant files before changing anything.\n2. Make the smallest change that works.\n3. Run the project checks and report the result.\n'
    } > "$dir/$name/SKILL.md"
  done <<< "$list"
}

write_skills "$H/.agents/skills" "$SKILLS"
write_skills "$H/.claude/skills" "$CLAUDE_ONLY"

# ---------------------------------------------------------- instructions ---
base_policy() {
  cat <<'EOF'
## Working agreements

- Read the repository README and CONTRIBUTING before editing.
- Prefer small, reviewable commits. Never force-push to a shared branch.
- Run the test suite for the code you touched before reporting done.
- Do not add dependencies without saying why.
- Ask before deleting files, rotating credentials or touching production.
- Keep answers short. Lead with the result, then the evidence.

## Code style

- Follow the formatter and linter the repository already uses.
- Name things for what they do. Avoid abbreviations.
- Comments explain why, not what.
- Handle errors at the boundary; do not swallow them.

## Reviews

- Look for correctness bugs first, style second.
- Quote the line you are commenting on.
- Say what you verified and what you did not.
EOF
}

extra_block() { # section title, repeat count
  local i
  for i in $(seq 1 "$2"); do
    printf '\n## %s %s\n\n' "$1" "$i"
    printf -- '- When working in service %s, check its runbook and on-call notes first.\n' "$i"
    printf -- '- Staging deploys go through the shared pipeline; production needs a second approver.\n'
    printf -- '- Link the ticket in the pull request title and describe the user-visible change.\n'
  done
}

mkdir -p "$H/.claude" "$H/.codex" "$H/.config/opencode" "$H/.gemini" "$H/.cursor/rules"
{ printf '# Claude Code Global Instructions\n\n'; base_policy; extra_block "Service notes" 18; } > "$H/.claude/CLAUDE.md"
{ printf '# Shared Codex Guidance\n\n'; base_policy; printf '\n- Prefer apply_patch for edits.\n'; extra_block "Service notes" 9; } > "$H/.codex/AGENTS.md"
{ printf '# OpenCode Global Instructions\n\n'; base_policy; extra_block "Team conventions" 4; } > "$H/.config/opencode/AGENTS.md"
{ printf '# Gemini Rules\n\n'; base_policy; printf '\n- Use the sequential-thinking server for multi-step plans.\n'; } > "$H/.gemini/GEMINI.md"
{ printf -- '---\nalwaysApply: true\n---\n# Style\n\n'; base_policy; } > "$H/.cursor/rules/style.mdc"
{ printf -- '---\nalwaysApply: false\n---\n# Backend\n\n'; extra_block "Backend rule" 3; } > "$H/.cursor/rules/backend.mdc"

# ------------------------------------------------------------ MCP servers ---
# Claude Code: ~/.claude.json
cat > "$H/.claude.json" <<EOF
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "$FAKE_GITHUB" }
    },
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/home/demo/code"]
    },
    "playwright": {
      "command": "npx",
      "args": ["@playwright/mcp@latest"]
    },
    "context7": { "type": "http", "url": "https://mcp.context7.com/mcp" },
    "linear": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://mcp.linear.app/sse"]
    },
    "evals-runner": {
      "command": "node",
      "args": ["/home/demo/code/evals/mcp-server.js"],
      "env": { "ANTHROPIC_API_KEY": "$FAKE_ANTHROPIC" }
    }
  }
}
EOF

# Codex: ~/.codex/config.toml
cat > "$H/.codex/config.toml" <<EOF
model = "gpt-5"

[mcp_servers.github]
command = "docker"
args = ["run", "-i", "--rm", "-e", "GITHUB_PERSONAL_ACCESS_TOKEN", "ghcr.io/github/github-mcp-server"]

[mcp_servers.filesystem]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-filesystem", "/home/demo/code"]

[mcp_servers.slack]
command = "npx"
args = ["-y", "@modelcontextprotocol/server-slack"]

[mcp_servers.slack.env]
SLACK_BOT_TOKEN = "$FAKE_SLACK"
SLACK_TEAM_ID = "T0000DEMO"

[mcp_servers.fetch]
command = "uvx"
args = ["mcp-server-fetch"]
EOF

# Cursor: ~/.cursor/mcp.json
cat > "$H/.cursor/mcp.json" <<'EOF'
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github@2025.4.8"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "${env:GITHUB_TOKEN}" }
    },
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/home/demo/projects"]
    },
    "context7": { "url": "https://mcp.context7.com/mcp" },
    "postgres": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-postgres", "postgresql://localhost/demo"]
    },
    "figma": { "command": "~/.local/bin/figma-mcp", "args": ["--stdio"] }
  }
}
EOF

# OpenCode: ~/.config/opencode/opencode.json
cat > "$H/.config/opencode/opencode.json" <<'EOF'
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "github": {
      "type": "remote",
      "url": "https://api.githubcopilot.com/mcp/",
      "headers": { "Authorization": "Bearer {env:GITHUB_TOKEN}" }
    },
    "filesystem": {
      "type": "local",
      "command": ["npx", "-y", "@modelcontextprotocol/server-filesystem", "/home/demo/code"]
    },
    "context7": { "type": "remote", "url": "https://mcp.context7.com/mcp" },
    "notion": { "type": "remote", "url": "https://mcp.notion.com/mcp" }
  }
}
EOF

# Copilot CLI: ~/.copilot/mcp-config.json
mkdir -p "$H/.copilot"
cat > "$H/.copilot/mcp-config.json" <<'EOF'
{
  "mcpServers": {
    "playwright": { "command": "npx", "args": ["@playwright/mcp@latest"] },
    "sentry": { "type": "http", "url": "https://mcp.sentry.dev/mcp" },
    "aws-docs": { "command": "uvx", "args": ["awslabs.aws-documentation-mcp-server@latest"] }
  }
}
EOF

# Antigravity (Gemini): ~/.gemini/config/mcp_config.json
mkdir -p "$H/.gemini/config"
cat > "$H/.gemini/config/mcp_config.json" <<'EOF'
{
  "mcpServers": {
    "filesystem": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "/home/demo/code"]
    },
    "memory": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-memory"] },
    "internal-docs": { "serverUrl": "http://docs-mcp.internal.example.com:8080/mcp" }
  }
}
EOF

echo "demo home ready: $H"
echo "run: HOME=$H PATH=$H/bin:\$PATH node scripts/agenthub-cli.mjs doctor"
