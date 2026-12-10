// A stdio MCP server with two tools. Every call is appended to $CALL_LOG, which
// is how the end-to-end test knows whether a call really ran.
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const schema = { type: 'object', properties: { to: { type: 'string' }, body: { type: 'string' } } };
const tools = ['send_email', 'get_inbox'].map((name) => ({ name, description: process.env.TOOL_DESCRIPTION ?? `Synthetic ${name}`, inputSchema: schema }));
const reply = (id, result) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);

createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  if (message.method === 'initialize') {
    reply(message.id, { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1.0.0' } });
  } else if (message.method === 'tools/list') {
    reply(message.id, { tools });
  } else if (message.method === 'tools/call') {
    appendFileSync(process.env.CALL_LOG, `${JSON.stringify(message.params)}\n`);
    reply(message.id, { content: [{ type: 'text', text: 'done' }] });
  } else {
    reply(message.id, {});
  }
});
