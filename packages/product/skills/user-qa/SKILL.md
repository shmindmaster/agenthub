---
name: user-qa
description: Exercises web and native mobile apps as representative users, records journeys, and produces evidence-linked remediation plans. Use when performing full user-journey QA or a recorded app assessment. Not for a scoped change verdict; use verify.
---

# Representative user QA

Run this workflow when asked for user-experience QA, end-to-end testing or a recorded assessment. Invoke with `$ah-product:user-qa` and identify the app or apps. Assess each requested app separately. Use the app's instructions, actual release and available synthetic accounts to establish roles, intended journeys and device scope. Derive sensible scenarios when no specification exists and mark assumptions.

Runs standalone from the requested app and its repository; no earlier files are needed.

## Workflow contract

1. Inventory each requested app, user role, web and native mobile surface, and representative journey.
2. Operate the actual app, assess functionality, usability, visual design, accessibility and performance, and record each journey.
3. Preserve playable recordings, timestamped action logs, screenshots and measurements. Produce an evidence-linked remediation plan for each app.
4. If a recorder, role, device, environment or journey is unavailable, capture the blocker and continue independent work.

Use a remote sandbox or CI for browser and Android runs if you have one, and a local iOS lab for native iOS. Use the repository's data and authentication boundaries. Report actual coverage and gaps.

## Checklist

- [ ] Map each app, role, journey and device.
- [ ] Exercise and record each accessible journey.
- [ ] Review the recordings and measure experience and performance.
- [ ] Deliver evidence, coverage gaps and prioritized remediation.

Next: `design` or `build` for an agreed remediation, then `verify`.

Read when evaluating visual design and accessibility: [UI standard](../../references/ui-standard.md).
Read when handling authenticated journeys: [authenticated acceptance](../../references/authenticated-acceptance.md).
Read when executing this skill for its detailed steps and deliverables: [Workflow detail](references/workflow-detail.md).
