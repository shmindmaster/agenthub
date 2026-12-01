// Small lifecycle helpers for an E2B MCP gateway and an optional Archil mount.
// Callers supply the SDK classes and only the servers and secrets they need.
import { posix } from 'node:path';

const shellQuote = (value) => `'${value.replaceAll("'", "'\"'\"'")}'`;

export async function withGateway({ Sandbox, Client, Transport, servers, template, owner, timeoutMs = 3600000 }, work) {
  if (!owner || !servers || Object.keys(servers).length === 0) {
    throw new Error('owner and at least one MCP server are required');
  }
  const options = { mcp: servers, timeoutMs, metadata: { owner } };
  if (template) options.template = template;
  const sandbox = await Sandbox.create(options);
  let client;
  try {
    client = new Client({ name: 'agenthub-e2b-gateway', version: '1.0.0' });
    const transport = new Transport(new URL(sandbox.getMcpUrl()), {
      requestInit: { headers: { Authorization: `Bearer ${await sandbox.getMcpToken()}` } },
    });
    await client.connect(transport);
    return await work({ client, sandbox });
  } finally {
    try {
      if (client) await client.close();
    } finally {
      await sandbox.kill();
    }
  }
}

export async function callGatewayTool(client, name, args) {
  const result = await client.callTool({ name, arguments: args });
  if (result.isError) throw new Error(`MCP tool ${name} failed: ${JSON.stringify(result.content)}`);
  return result;
}

export async function withArchil({ sandbox, disk, region, token, mountPath = '/home/user/archil', shared = false }, work) {
  if (!disk || !region || !token || !posix.normalize(mountPath).startsWith('/home/user/')) {
    throw new Error('disk, region, mount token and a path under /home/user are required');
  }
  const path = shellQuote(mountPath);
  await sandbox.commands.run(`mkdir -p ${path}`, { user: 'root' });
  await sandbox.commands.run(
    `archil mount ${shellQuote(disk)} ${path} --region ${shellQuote(region)}${shared ? ' --shared' : ''}`,
    { user: 'root', envs: { ARCHIL_MOUNT_TOKEN: token } },
  );
  try {
    await sandbox.commands.run(`chown user:user ${path}`, { user: 'root' });
    return await work(mountPath);
  } finally {
    await sandbox.commands.run(`archil unmount ${path}`, { user: 'root' });
  }
}
