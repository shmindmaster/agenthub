## What changed

<!-- One or two sentences. Name the files, commands, or registry entries affected. -->

## Why

<!-- The problem this solves, or the issue it closes. -->

## How it was tested

<!-- List the commands you ran and their result. Name any check you skipped and why. -->

- [ ] `npm test` (doctor tests; they use fixture homes and need no credentials)
- [ ] `pwsh -NoProfile -File ./scripts/Validate-AgentHub.ps1` (for registry, package, sync, or script changes)

## Checklist

- [ ] No secrets, tokens, real configuration, customer data, private paths, or personal names or emails in code, fixtures, or docs
- [ ] Docs updated when behavior, layout, or a contract changed
- [ ] `CHANGELOG.md` Unreleased section updated for a user-visible doctor or CLI change
