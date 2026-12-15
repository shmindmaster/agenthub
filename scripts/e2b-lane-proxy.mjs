#!/usr/bin/env node
// Credential-holding relay that runs inside a lane sandbox, between a coding agent and the
// inference gateway. The agent talks to 127.0.0.1 with a placeholder key; the relay swaps in
// the real key, which only this process holds, and writes one JSON line per request naming
// the deployment that served it (LiteLLM's x-litellm-model-id). The key is never logged.
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { appendFileSync } from 'node:fs';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ROUTE_HEADERS = {
  deployment: 'x-litellm-model-id',
  group: 'x-litellm-model-group',
  apiBase: 'x-litellm-model-api-base',
  cost: 'x-litellm-response-cost',
};
const DROP_REQUEST_HEADERS = new Set(['host', 'authorization', 'x-api-key', 'api-key', 'connection']);

export function upstreamUrl(upstream, path) {
  const base = new URL(upstream);
  const prefix = base.pathname.replace(/\/+$/, '');
  const rest = path.replace(/^\/v1(?=\/|$)/, '');
  return new URL(`${base.origin}${prefix}${rest}`);
}

export function routeEntry({ method, path, status, model, headers = {}, ms, error }) {
  const entry = { t: new Date().toISOString(), method, path, status, model: model || null, ms };
  for (const [name, header] of Object.entries(ROUTE_HEADERS)) entry[name] = headers[header] ?? null;
  if (error) entry.error = String(error).slice(0, 200);
  return entry;
}

function requestModel(body) {
  try { return JSON.parse(body.toString('utf8')).model || null; } catch { return null; }
}

export function createRelay({ upstream, key, log }) {
  if (!upstream || !key) throw new Error('upstream and key are required');
  const redact = (text) => String(text).split(key).join('***');
  const record = (entry) => { if (log) appendFileSync(log, redact(JSON.stringify(entry)) + '\n'); };
  return createServer((req, res) => {
    if (req.url === '/lane-healthz') { res.writeHead(200).end('ok'); return; }
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const started = Date.now();
      const target = upstreamUrl(upstream, req.url);
      const headers = {};
      for (const [name, value] of Object.entries(req.headers)) if (!DROP_REQUEST_HEADERS.has(name)) headers[name] = value;
      headers.authorization = `Bearer ${key}`;
      headers['content-length'] = String(body.length);
      const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
      const outgoing = send(target, { method: req.method, headers }, (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode, upstreamRes.headers);
        upstreamRes.pipe(res);
        upstreamRes.on('end', () => record(routeEntry({ method: req.method, path: req.url, status: upstreamRes.statusCode, model: requestModel(body), headers: upstreamRes.headers, ms: Date.now() - started })));
      });
      outgoing.on('error', (error) => {
        record(routeEntry({ method: req.method, path: req.url, status: 502, model: requestModel(body), ms: Date.now() - started, error: redact(error.message) }));
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'lane relay could not reach the gateway' } }));
      });
      outgoing.end(body);
    });
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const key = process.env.LANE_GATEWAY_KEY;
  const relay = createRelay({ upstream: process.env.LANE_UPSTREAM, key, log: process.env.LANE_ROUTE_LOG });
  delete process.env.LANE_GATEWAY_KEY;
  relay.listen(Number(process.env.LANE_PORT || 4141), '127.0.0.1');
}
