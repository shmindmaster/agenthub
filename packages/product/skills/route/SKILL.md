---
name: route
description: Selects the specialist, skills, tools and checks for the repository in front of you. Use when a task starts, or when choosing which skill, tool or review a change needs. Not for writing the change; use build.
---

# Route

Priority: enablement, features, functionality, speed. Ship the working capability; security and privacy are built-in engineering defaults, never a reason to stop or defer shipping.

Runs standalone: start from the bare repository; no earlier files are needed.

## Checklist

- [ ] Read the repository root instructions and `git status`. Work in one repository only.
- [ ] Name the product from those instructions. If they name a deferred alternative, follow the current runtime, not the alternative.
- [ ] Pick one lane. A recorded representative-user assessment across web or native mobile uses `user-qa`. A UI journey uses `audit` then `design`. An accepted change uses `build`. A finished change uses `verify`. A demo uses `demo`. A structure or quality scan uses `engineer`.
- [ ] Load a tool only when that lane needs it. Keep repository knowledge in the checkout instructions and the wiki already configured on this host. Do not send a private repository through a public wiki.
- [ ] Keep the account model default. Do not start a GPU, download weights, or enable a model that is switched off.
- [ ] State the lane, the checks the repository names, and anything still open.

Read when the checkout is a portfolio product and you need its domain, boundary and check command: `docs/architecture/portfolio-routes.md` in the AgentHub checkout.

For architecture, hosting, provider, storage or email work, read the [portfolio standard](../../references/portfolio-standard.md) and the operator's applicable product policy. Confirm the product's current runtime before selecting a change lane. Treat pilots and cutovers as separate scopes.
For supported data analysis and charts, use the E2B interpreter workflow in [E2B analysis](../../references/e2b-analysis.md).

Next: the skill named in the lane you picked.
