# E2B MCP gateway and shared storage

Use the gateway when an E2B agent needs MCP tools inside its disposable sandbox. Select only the servers needed for the task and provide their required credentials at runtime. The gateway can start catalog servers and custom stdio servers from public GitHub repositories. The [catalog](https://docs.e2b.dev/mcp-gateway/available-servers) documents each server's configuration. The gateway prefixes tool names, so list tools before calling them. A tool failure is returned with `isError`.

The helper at `../scripts/e2b-gateway.mjs` creates a sandbox, authenticates an MCP client, surfaces tool errors, and closes the client and sandbox. It accepts the official SDK classes so the caller can use its existing locked dependencies. Install `e2b` and `@modelcontextprotocol/sdk` in the calling project and set `E2B_API_KEY` using the approved runtime secret path. This example lists the credential-free fetch server and fetches public content.

```js
import { Sandbox } from 'e2b';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { withGateway, callGatewayTool } from './e2b-gateway.mjs';

await withGateway({
  Sandbox, Client, Transport: StreamableHTTPClientTransport,
  owner: 'example', servers: { fetch: {} }, timeoutMs: 600000,
}, async ({ client }) => {
  console.log((await client.listTools()).tools.map(({ name }) => name));
  const result = await callGatewayTool(client, 'fetch-fetch', { url: 'https://example.com' });
  console.log(result.content);
});
```

The import path in the example assumes the helper is copied or referenced relative to the caller. For a catalog server that requires credentials, pass only its documented configuration in `servers`, resolving secrets at runtime. Custom server keys use `github/owner/repo` with `installCmd` and `runCmd`, and the latter must start a stdio MCP server. Review the repository and commands before running it. A gateway-enabled custom template can preload selected servers with `Template().fromTemplate('mcp-gateway').addMcpServer([...])`. Select that template with the helper's `template` field. See [quickstart](https://docs.e2b.dev/mcp-gateway/quickstart), [custom servers](https://docs.e2b.dev/mcp-gateway/custom-servers), [custom templates](https://docs.e2b.dev/mcp-gateway/custom-templates), and [examples](https://docs.e2b.dev/mcp-gateway/examples).

## Archil

Use Archil for an explicitly provisioned, scoped disk when multiple sandboxes need shared POSIX files backed by object storage. The sandbox template needs the Archil CLI and FUSE library. The [E2B Archil guide](https://docs.e2b.dev/storage/archil) shows template installation and disk setup. Obtain a disk-scoped mount token from the runtime secret store. Do not put it in template images, command strings, or logs.

```js
import { withArchil } from './e2b-gateway.mjs';

await withArchil({
  sandbox, disk: process.env.ARCHIL_DISK, region: process.env.ARCHIL_REGION,
  token: process.env.ARCHIL_MOUNT_TOKEN, shared: true,
}, async (mountPath) => {
  // Run the authorized workload using mountPath, then verify its artifacts.
});
```

The helper mounts and unmounts around the callback. The caller owns sandbox lifecycle. For concurrent writers, follow Archil's shared-disk checkout model and verify synchronization before terminating the sandbox. Use the sandbox data boundary in `agenthub-private/guidance/operations.md` when selecting data and credentials.
