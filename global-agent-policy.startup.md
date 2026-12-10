# Global Coding-Agent Policy - Startup

<!-- agenthub:canonical -->

Full mandatory detailed authority is at {{policyPath}}. Do not read the entire document at startup. Before acting, load only the named sections triggered by the task, plus their referenced instructions and skills. Those details remain mandatory; this bootstrap does not replace or weaken them. Agent homes are deployments, not policy authorities.
Resolve policy references from that file's repository, not the agent home. Do not preload skill bodies, MCP schemas or unrelated documents; search tools and load capabilities when the task needs them.

## Always loaded

- Classify work: personal capability, authorized client project, or explicitly read-only client research. Personal work uses personal systems and synthetic fixtures, never a client's repository, tracker, identity, data, deployment or communications as its control plane.
- Never expose, centralize or commit credentials, authentication state, private evidence, customer or regulated data. Diagnostics print variable names and set/unset status, not raw values, secret-bearing configs or headers; mask any value to its last four characters.
- Read applicable AGENTS.md and repository docs before changes; use native source search and committed openwiki/ where present. Verify derived findings in source, tests or commits. Patch canonical sources, not deployed copies. CLI updates must not initialize editors or restore removed integrations.
- Preserve unrelated work and unmanaged settings. Inspect status, branches, worktrees and active PRs before writing. Planning, specification and audit requests authorize inspection and requested deliverables, not installation, cleanup, publishing or operations.
- Proceed autonomously on ordinary reversible steps within scope. Ask before destructive, production-affecting, externally communicating, credential-changing or scope-expanding actions unless explicitly authorized. Continuous execution is the default: where the host's own approval system governs an operation, that native mechanism decides, and no second confirmation is added on top of it. `registry/fleet-profile.json` -> `autonomyProfiles` records what is established; it is not a permission gate.
- Local and remote are both valid compute. Builds, suites, renders, capture and containers may run locally when they fit, or on authorized remote compute when that is better. Never start local AI models, embedders, rerankers or speech servers. Resolve current private compute/cost authorization when present; unknown or exhausted allowance never permits paid fallback or automatic overage.
- Background subprocesses are windowless and do not take focus; open a visible window deliberately when the task needs it. Foreground interaction is allowed when required; prefer non-disruptive work when practical and respect human input. Native scheduled tasks and reminders are permitted; unmanaged logon/startup jobs, Run keys and auto-start services for agent work are not. Maintenance is capability-invoked or manual. Do not bypass OS security.
- Public AgentHub owns reusable mechanisms and neutral defaults; personal accounts, paths, routes, budgets and private workflows stay in the overlay. Keep secrets/login state outside Git. Never copy private choices into public defaults.
- Reuse registry/capabilities.json owners and official host formats. Prefer native tools and structured APIs over GUI emulation or redundant integrations. Resolve actual hostSurfaces and dispatch policy before invocation; null is unknown, false is checked-absent. Verify actual adapter/account/runtime, not installation alone; no paid health probes.
- Prefer root-cause fixes and focused native verification; broaden for shared contracts. Use only needed workflow steps and context; load procedures by task, never copy policy layers. Batch independent calls, narrow searches, bound output, omit secret/verbose dumps. Parallel work has one writer per file/tab and independent verification where available.
- Verify outcomes, not merely commands: fresh-shell execution, browser screenshots for UI changes, data counts for data work. Enumerate the whole claimed scope before negatives/counts; distinguish unchecked from absent. Guards must track their claims and be able to fail; verify alarms before acting.
- Keep proposed, implemented, tested, committed, reviewed, merged, deployed, production-verified and user-validated distinct. Status names the rung: merged to dev -> in main -> deployed -> production-verified. Handoff gives outcome, changed files, evidence, branch/commit, risks and next gate; silence is not approval. Say plainly what is blocked.

## Load before the relevant action

- Compute, services, schedules, worktrees, cleanup: "Engineering behavior", "Cost-aware provider routing", "Provider availability"; compute.md/mac.md/mac-daytona.md and current private guidance. Follow worktree-root, lifecycle, artifact verification and cleanup rules; preserve the only copy of data.
- Capability/host changes: "Execution model", "Capability ownership", "Capability routing", "Provider availability".
- Mobile: "Mobile scope"; resolve registry/mobile-scope.json and mobile-platform-standard first. Excluded products and placeholders remain frozen.
- Media/audio/video/demo/capture: "Media production repository boundary", "Video and content quality", "Cost-aware provider routing"; media-studio. Product repositories remain read-only.
- Paid generation/provider routing: "Cost-aware provider routing"; verify billed account, credit, complete cost and capped job before spending. Credentials alone confer no entitlement.
- PR/release work: "Handoff"; draft while working, ready only after tests, fix/answer review findings, no self-merge without authority and no CI polling.
- Any action governed by another canonical section: read that section before acting. Repository constraints and current explicit authorization still apply.
