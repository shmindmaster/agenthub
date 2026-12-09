# Contributing

Thanks for helping. A bug report, a failing case, or a clearer sentence in the README are all welcome. For a vulnerability, use [SECURITY.md](SECURITY.md), not a public issue.

## Run the tests

You need Node.js 20 or newer. The unit tests need nothing else:

```bash
node --test tests/*.test.mjs
```

The end-to-end tests drive the real `claude` CLI against a scripted stand-in for the model, so they need no account or key. They use `bypassPermissions`, so run them in a disposable machine or container:

```bash
npm install -g @anthropic-ai/claude-code
node tests/e2e/run.mjs
node tests/e2e/interactive.mjs   # needs tmux
```

## Changing the gate

- Every internal failure must end in exit 2, so a broken gate blocks the call instead of letting it run.
- Add an end-to-end case for any new behaviour, and say in the pull request which Claude Code versions you ran it on.
- Use synthetic data in tests, examples and screenshots.
- Do not claim a result in the README that the tests did not produce.

Open an issue before a large change. In your pull request, describe the change and the commands you ran.
