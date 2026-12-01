import { createRequire } from 'node:module';
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export async function runAcp({ Sandbox, ACPAgent, client, methods, protocolVersion, template, command, owner, prompt, cwd = '/home/user', timeoutMs = 600000, envs = {}, upload, download, allowOnce = false }) {
  if (!template || !command || !owner || !Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('template, command, owner and positive timeout are required');
  const forbidden = /^(E2B_API_KEY|OP_SERVICE_ACCOUNT_TOKEN|OP_CONNECT_TOKEN|OP_SESSION_.*|ONEPASSWORD_.*TOKEN|VAULT_TOKEN|HC_VAULT_TOKEN)$/i;
  for (const name of Object.keys(envs)) {
    if (forbidden.test(name)) throw new Error(`sandbox forwarding is prohibited for ${name}`);
  }
  let permissionGranted = false;
  const app = client()
    .onRequest(methods.client.session.requestPermission, async ({ params }) => {
      const option = allowOnce && !permissionGranted && params.options.find((item) => item.kind === 'allow_once');
      if (option) permissionGranted = true;
      return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
    })
    .onNotification(methods.client.session.update, ({ params: { update } }) => {
      if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') process.stdout.write(update.content.text);
    });
  const sandbox = await Sandbox.create(template, { timeoutMs, metadata: { owner } });
  let agent;
  try {
    if (upload) await sandbox.files.write(upload.remote, readFileSync(upload.local));
    agent = new ACPAgent(sandbox, command, app, { envs });
    await agent.start();
    const initialized = await agent.connection.agent.request(methods.agent.initialize, { protocolVersion });
    if (prompt === undefined) return initialized;
    const { sessionId } = await agent.connection.agent.request(methods.agent.session.new, { cwd, mcpServers: [] });
    const result = await agent.connection.agent.request(methods.agent.session.prompt, { sessionId, prompt: [{ type: 'text', text: prompt }] });
    if (download) {
      const quoted = `'${download.remote.replaceAll("'", "'\"'\"'")}'`;
      const hash = await sandbox.commands.run(`sha256sum ${quoted}`);
      const bytes = await sandbox.files.read(download.remote, { format: 'bytes' });
      if (createHash('sha256').update(bytes).digest('hex') !== hash.stdout.trim().split(/\s+/)[0]) throw new Error('download hash mismatch');
      mkdirSync(dirname(download.local), { recursive: true });
      const temporary = `${download.local}.part`;
      try { writeFileSync(temporary, bytes); renameSync(temporary, download.local); } finally { rmSync(temporary, { force: true }); }
    }
    return result;
  } finally {
    try { if (agent) await agent.stop(); } finally { await sandbox.kill(); }
  }
}

async function main(args) {
  const options = { timeoutMs: 600000, envs: {} };
  while (args.length) {
    const name = args.shift();
    if (name === '--allow-once') { options.allowOnce = true; continue; }
    const value = args.shift();
    if (!value) throw new Error(`missing value for ${name}`);
    if (name === '--template') options.template = value;
    else if (name === '--command') options.command = value;
    else if (name === '--owner') options.owner = value;
    else if (name === '--cwd') options.cwd = value;
    else if (name === '--timeout-ms') options.timeoutMs = Number(value);
    else if (name === '--prompt-file') options.prompt = readFileSync(resolve(value), 'utf8');
    else if (name === '--env') {
      if (!/^[A-Z_][A-Z0-9_]*$/.test(value) || process.env[value] === undefined) throw new Error(`missing environment variable ${value}`);
      options.envs[value] = process.env[value];
    } else if (name === '--upload') {
      const split = value.indexOf('=');
      if (split < 1 || !value.slice(split + 1).startsWith('/')) throw new Error('--upload requires local=absolute-sandbox-path');
      options.upload = { local: resolve(value.slice(0, split)), remote: value.slice(split + 1) };
    } else if (name === '--get') {
      const split = value.indexOf('=');
      if (split < 1 || !value.startsWith('/') || !value.slice(split + 1)) throw new Error('--get requires absolute-sandbox-path=local');
      options.download = { remote: value.slice(0, split), local: resolve(value.slice(split + 1)) };
    } else throw new Error(`unknown option ${name}`);
  }
  const require = createRequire(resolve('package.json'));
  const { Sandbox } = require('e2b');
  const { ACPAgent } = require('@e2b/acp');
  const { client, methods, PROTOCOL_VERSION } = require('@agentclientprotocol/sdk');
  const result = await runAcp({ ...options, Sandbox, ACPAgent, client, methods, protocolVersion: PROTOCOL_VERSION });
  process.stdout.write(`\n${JSON.stringify(result)}\n`);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((error) => { process.stderr.write(`${error.message}\n`); process.exitCode = 1; });
}
