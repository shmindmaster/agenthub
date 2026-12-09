// PreToolUse entry point. The decision is in decide.mjs, imported inside the try
// so that a broken or missing module blocks the call instead of crashing past it.
//
// Claude Code lets a call continue when a hook crashes or exits 1. Exit 2 blocks
// it, so every internal failure here ends in exit 2. hooks.json also sets
// onFailure "block" for the cases this file cannot catch (node missing, timeout).
//
// This file has no "am I the main module" check: such checks fail under symlinks
// and junctions, and a hook that prints nothing lets the call continue.

function block(why) {
  process.stderr.write(`ask-before-write blocked this call: ${why}\n`);
  process.exit(2);
}

process.on('uncaughtException', (error) => block(error?.message ?? String(error)));
process.on('unhandledRejection', (error) => block(error?.message ?? String(error)));

const chunks = [];
process.stdin.on('data', (chunk) => chunks.push(chunk));
process.stdin.on('error', (error) => block(error.message));
process.stdin.on('end', async () => {
  try {
    const { decide } = await import('./decide.mjs');
    const { loadRules } = await import('./rules.mjs');
    const event = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!event || typeof event !== 'object' || typeof event.tool_name !== 'string') {
      block('the hook input has no tool name');
    }
    const projectDir = process.env.CLAUDE_PROJECT_DIR || event.cwd;
    const decision = decide(event, loadRules({ projectDir }));
    if (decision) {
      process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...decision } }));
    }
  } catch (error) {
    block(error?.message ?? String(error));
  }
});
