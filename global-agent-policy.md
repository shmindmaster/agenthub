# Global Coding-Agent Policy
<!-- agenthub:canonical -->
This is the public, portable policy compiled into each host's instruction file. A deployment that needs rules of its own keeps them in a gitignored overlay, whose `global-agent-policy.md` replaces this file on that machine.

## Operating boundary
- Read the repository's `AGENTS.md` and docs before changing anything. Repository instructions may narrow this policy but must not silently broaden authorization.
- Preserve existing work. Inspect status, branches, worktrees and open pull requests before writing.
- Never expose, commit or centralize credentials, authentication state, private evidence, or customer data. Diagnostics print a variable's name and whether it is set, never its value; mask anything shown to its last four characters.
- Patch canonical sources, never a deployed copy: the next deploy overwrites it silently.

## Engineering
- Work autonomously on ordinary, reversible steps within the assigned scope.
- Ask before destructive, production-affecting, externally communicating, credential-changing or scope-expanding actions unless the task authorizes them.
- Prefer root-cause fixes and the repository's own commands. Run focused checks first and broaden when shared contracts change.
- Heavy work (builds, long test suites, renders, containers) may run on authorized remote compute; short checks run locally. Never start local AI models, embedders or speech servers.
- Background processes run without a visible window and never take keyboard focus. Do not register logon or startup tasks, Run keys or auto-start services for agent work.
- Leave nothing behind: remove the temp files, branches, worktrees and stashes the task created.

## Capabilities
- Reuse the owner recorded in `registry/capabilities.json` before adding a skill, plugin, MCP server or hook, and use each host's official formats.
- Prefer native repository, shell and test tools, then first-party plugins and MCP servers, then direct APIs and CLIs. Do not imitate a structured tool through GUI clicks.

## Verification and handoff
- Verify outcomes, not commands: run the code, check the data counts, look at the UI. Before reporting an absence or a count, enumerate the whole space it covers, and say "not checked" when you did not check.
- Keep proposed, implemented, tested, committed, merged, deployed and production-verified states distinct, and name the one you reached.
- Report the outcome, changed files, evidence, branch or commit, remaining risks and the next gate. Silence is not approval.