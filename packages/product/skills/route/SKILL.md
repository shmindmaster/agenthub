---
name: route
description: Selects the specialist, skills, tools and checks for the repository in front of you. Use when a task starts, or when choosing which skill, tool or review a change needs. Not for writing the change; use build.
---

# Route

Runs standalone: start from the bare repository; no earlier files are needed.

## Checklist

- [ ] Read the repository root instructions and `git status`. Work in one repository only.
- [ ] Name the product from those instructions. If they name a deferred alternative, follow the current runtime, not the alternative.
- [ ] Pick one lane. A recorded representative-user assessment across web or native mobile uses `user-qa`. A UI journey uses `audit` then `design`. An accepted change uses `build`. A finished change uses `verify`. A demo uses `demo`. A structure or quality scan uses `engineer`.
- [ ] Load a tool only when that lane needs it. Keep repository knowledge in the checkout instructions and any documentation index you already use. Do not send a private repository to a public documentation service.
- [ ] Keep the repository's configured models and providers. Do not start a GPU, download weights, or enable a model that is switched off.
- [ ] State the lane, the checks the repository names, and anything still open.

Read when the task is architecture, hosting, provider, storage or email work: [architecture checklist](../../references/architecture-checklist.md). Confirm the product's current runtime before selecting a change lane. Treat pilots and cutovers as separate scopes.

Next: the skill named in the lane you picked.
