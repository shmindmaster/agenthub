// @ts-check
// `agenthub mcp`: doctor as a read-only MCP tool over stdio, so an agent can ask
// what the coding agents on this machine load. Newline-delimited JSON-RPC, no
// dependencies. It never probes the network or runs a native CLI.

import { createInterface } from 'node:readline';
import { runDoctor } from './doctor.js';

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export const DOCTOR_TOOL = {
  name: 'doctor',
  title: 'Check what every coding agent on this machine loads',
  description:
    'Read the config files of the coding agents on this machine (Claude Code, Codex, Cursor, Copilot CLI and more) and report their MCP servers, skills and instruction files, with findings for secrets written into configs, unpinned packages and drift between agents. Read-only and offline. Recognised secret values are redacted.',
  inputSchema: {
    type: 'object',
    properties: {
      hosts: { type: 'array', items: { type: 'string' }, description: 'Only check these agent ids, for example ["claude","codex"].' },
      all: { type: 'boolean', description: 'Also list agents that were not found.' },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

class RpcError extends Error {
  /** @param {number} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** @param {any} args */
function doctorOptions(args) {
  const { hosts, all, ...rest } = args ?? {};
  const unknown = Object.keys(rest);
  if (unknown.length) throw new Error(`unknown argument: ${unknown.join(', ')}`);
  if (hosts !== undefined && !(Array.isArray(hosts) && hosts.every((h) => typeof h === 'string'))) {
    throw new Error('hosts must be an array of strings');
  }
  if (all !== undefined && typeof all !== 'boolean') throw new Error('all must be a boolean');
  return { hosts, includeMissing: all };
}

/**
 * @param {string} method
 * @param {any} params
 * @param {{ version: string, env: NodeJS.ProcessEnv }} context
 */
async function dispatch(method, params, context) {
  if (method === 'initialize') {
    const requested = params?.protocolVersion;
    return {
      protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
      capabilities: { tools: {} },
      serverInfo: { name: 'agenthub', version: context.version },
    };
  }
  if (method === 'ping') return {};
  if (method === 'tools/list') return { tools: [DOCTOR_TOOL] };
  if (method === 'tools/call') {
    if (params?.name !== DOCTOR_TOOL.name) throw new RpcError(-32602, `unknown tool: ${params?.name}`);
    try {
      const report = await runDoctor({ ...doctorOptions(params.arguments), env: context.env });
      return { content: [{ type: 'text', text: JSON.stringify(report) }], structuredContent: report };
    } catch (error) {
      return { content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }], isError: true };
    }
  }
  throw new RpcError(-32601, `method not found: ${method}`);
}

/**
 * Serve until the input closes.
 * @param {{ version: string, input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream, env?: NodeJS.ProcessEnv }} options
 */
export async function serve({ version, input = process.stdin, output = process.stdout, env = process.env }) {
  /** @param {object} message */
  const send = (message) => output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (!line.trim()) continue;
    let request;
    try {
      request = JSON.parse(line);
    } catch {
      send({ id: null, error: { code: -32700, message: 'parse error' } });
      continue;
    }
    if (typeof request?.method !== 'string') {
      // A response to a request we never send, or not a request at all.
      if (request?.result === undefined && request?.error === undefined) {
        send({ id: request?.id ?? null, error: { code: -32600, message: 'invalid request' } });
      }
      continue;
    }
    if (request.id === undefined) continue; // notification
    try {
      send({ id: request.id, result: await dispatch(request.method, request.params, { version, env }) });
    } catch (error) {
      send({
        id: request.id,
        error: {
          code: error instanceof RpcError ? error.code : -32603,
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }
}
