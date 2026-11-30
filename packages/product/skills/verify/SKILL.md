---
name: verify
description: Produces an independent Pass, Fail or Blocked verdict with command evidence and outcome metrics. Use when a built change or workflow needs verifying, QA, sign-off or a ship decision, or asks whether it worked. Not for assessing a whole app; use audit.
---

# Verify

Priority: enablement, features, functionality, speed. Ship the working capability; security and privacy are built-in engineering defaults, never a reason to stop or defer shipping.

## Workflow contract

1. Use the acceptance contract, candidate revision and independent evidence source.
2. Exercise normal, failure and permission paths against the candidate, then hand a passing journey to `demo` if requested.
3. Return a Pass, Fail or Blocked verdict with evidence for each criterion.
4. If the candidate revision, role or environment is unproven, prove it yourself, or record what was run and continue.

Step 4 of 4: ground, decide, build, prove. Start from the request, the diff and the running app; no earlier files are needed.

The builder never issues the verdict. If this context wrote the change, start `product:reviewer`, or a new session on a host without subagents.

Use the repository's Playwright, axe and Lighthouse; run the missing one with `npx` or record what was run.

## Checklist

Copy this list and tick each item. Report the command and its output for every check.

- [ ] Take the acceptance tests from the contract, or derive them from the request and label them Assumed.
- [ ] Record the environment: revision, viewports, synthetic accounts, permissions.
- [ ] Read when a journey needs a session: [authenticated acceptance](../../references/authenticated-acceptance.md). Prove sign-in, each role and denial backend-side.
- [ ] Run the repository's type, lint, test and build commands.
- [ ] Drive each in-scope journey with Playwright, using role locators and ARIA snapshots. Capture console and network output.
- [ ] Run axe, then test by hand with keyboard, zoom and a screen reader.
- [ ] Compare visuals with `toHaveScreenshot`: animations disabled, dynamic content masked, fixed viewports. Report baseline diffs; route any baseline update to the builder.
- [ ] UI change: run `node ../../scripts/check-ui-rules.mjs <repo>` and the measured checks. Name any rule the design system exempts.
- [ ] Measure with Lighthouse and a trace, plus field data: LCP 2.5 s, INP 200 ms, CLS 0.1 or below.
- [ ] Compare outcome metrics with their thresholds.

## Rules

- Do not fix what you find. Report it with reproduction steps.
- Do not infer runtime behaviour from code. If the app will not start, record the failure; environment setup that touches no project file is yours, and project-file fixes go to the builder.
- Do not claim causality from an uncontrolled before-and-after comparison.

## Output

Return these sections, in order:

1. Environment
2. Checks, with commands and output
3. Defects, with reproduction steps
4. Outcome metrics
5. Verdict

Save to `_product-experience/05-verify.md` only when asked. Then run `node ../../scripts/validate-artifact.mjs --type verify <file>` and repeat until it passes.

Next: `build` on Fail, `demo` when a Pass is headed for a recording.

Read when a change has a UI: [UI standard](../../references/ui-standard.md).
Read when a change makes product or architecture claims: [portfolio standard](../../references/portfolio-standard.md). Prove each claim against the implementation; never report demo fixtures as production behaviour.
Read when executing this skill for its detailed commands and gates. [Workflow detail](references/workflow-detail.md)
