#!/usr/bin/env node
// Dual-era smoke test: boots the built HTTP server in gateway mode and proves
// it serves BOTH MCP protocol eras to a caller signed the way the gateway signs
// (S2S v3, API key bound into the signature).
//
//   (a) LEGACY leg: hand-written 2025-era JSON-RPC POSTs
//       (initialize, notifications/initialized, tools/list).
//   (b) MODERN leg: @modelcontextprotocol/client v2 (2026-07-28 negotiation):
//       connect, tools/list. Each request is signed by a custom fetch.
//
// Both legs must see the same non-empty tool list, and an unsigned request must
// be refused. Exits non-zero on any failure. Run from the repo root after
// `npm run build`:
//
//   CONDUIT_S2S_SECRET="$(openssl rand -hex 32)" node scripts/smoke-dual-era.mjs

import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const serverEntry = resolve(root, 'dist/http.js');
const PORT = 38900 + Math.floor(Math.random() * 200);
const BASE = `http://127.0.0.1:${PORT}`;
const AUDIENCE = 'unifi';
const FAKE_API_KEY = 'smoke-fake-api-key';

// Throwaway secret for this run (the server needs 32+ characters).
const S2S_SECRET = process.env.CONDUIT_S2S_SECRET || 'smoke-test-only-not-a-real-secret-0123456789';

const sha256hex = (v) => createHash('sha256').update(v).digest('hex');

/** Sign one request as the gateway does: method, exact target, body hash and the listed headers. */
function signV3({ method, path, body, signedHeaders }) {
  const t = Math.floor(Date.now() / 1000);
  const n = randomBytes(16).toString('hex');
  const entries = Object.entries(signedHeaders)
    .map(([k, v]) => [k.toLowerCase(), String(v).trim()])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const sh = entries.map(([k]) => k).join(';');
  const canonical = [
    'ITSL-S2S-v3',
    `t=${t}`,
    `n=${n}`,
    `aud=${AUDIENCE}`,
    `m=${method.toUpperCase()}`,
    `p=${path}`,
    `b=${sha256hex(Buffer.from(body ?? '', 'utf8'))}`,
    `sh=${sh}`,
    ...entries.map(([k, v]) => `${k}:${sha256hex(Buffer.from(v, 'utf8'))}`),
  ].join('\n');
  const v3 = createHmac('sha256', S2S_SECRET).update(canonical, 'utf8').digest('hex');
  return `t=${t},n=${n},sh=${sh},v3=${v3}`;
}

function signedHeaders(method, body) {
  const bound = { 'x-unifi-api-key': FAKE_API_KEY };
  return { ...bound, 'x-gateway-s2s': signV3({ method, path: '/mcp', body, signedHeaders: bound }) };
}

const failures = [];
function check(label, ok, detail = '') {
  console.log(`  [${ok ? 'PASS' : 'FAIL'}] ${label}${detail ? ` - ${detail}` : ''}`);
  if (!ok) failures.push(label);
}

/** Parse a Streamable HTTP response body: plain JSON or a single-message SSE stream. */
async function mcpBody(res) {
  const text = await res.text();
  if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const last = text.split('\n').filter((l) => l.startsWith('data:')).pop();
    if (!last) throw new Error(`No data frame in SSE body: ${JSON.stringify(text)}`);
    return JSON.parse(last.slice('data:'.length).trim());
  }
  return JSON.parse(text);
}

async function legacyPost(body, { sign = true } = {}) {
  const text = JSON.stringify(body);
  return fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(sign ? signedHeaders('POST', text) : {}),
    },
    body: text,
  });
}

async function waitForHealth(timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/health`);
      if (res.ok) return res.json();
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Server did not become healthy on ${BASE} within ${timeoutMs}ms`);
}

async function legacyLeg() {
  console.log('\nLEGACY leg (2025-era JSON-RPC handshake, signed):');
  const initRes = await legacyPost({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'smoke-legacy', version: '0.0.0' } },
  });
  check('initialize HTTP 200', initRes.status === 200, `status=${initRes.status}`);
  const result = (await mcpBody(initRes))?.result;
  check(
    'InitializeResult has protocolVersion, serverInfo and capabilities',
    typeof result?.protocolVersion === 'string' &&
      result?.serverInfo?.name === 'unifi-mcp' &&
      typeof result?.capabilities === 'object',
    `serverInfo=${result?.serverInfo?.name}`,
  );

  const notifRes = await legacyPost({ jsonrpc: '2.0', method: 'notifications/initialized' });
  check('notifications/initialized accepted', notifRes.status >= 200 && notifRes.status < 300, `status=${notifRes.status}`);
  await notifRes.text();

  const toolsRes = await legacyPost({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  check('tools/list HTTP 200', toolsRes.status === 200, `status=${toolsRes.status}`);
  const tools = (await mcpBody(toolsRes))?.result?.tools ?? [];
  check('tools/list returns >0 tools', tools.length > 0, `count=${tools.length}`);

  const unsigned = await legacyPost({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }, { sign: false });
  check('an unsigned request is refused with 401', unsigned.status === 401, `status=${unsigned.status}`);
  await unsigned.text();
  return tools;
}

async function modernLeg() {
  console.log('\nMODERN leg (@modelcontextprotocol/client v2, 2026-07-28 era, signed):');
  const { Client, StreamableHTTPClientTransport } = await import('@modelcontextprotocol/client');

  // Every request carries its own signature, because the signature covers the body.
  const signingFetch = async (url, init = {}) => {
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' ? init.body : undefined;
    if (init.body !== undefined && typeof init.body !== 'string') {
      throw new Error('smoke signer only handles string request bodies');
    }
    const headers = new Headers(init.headers);
    for (const [k, v] of Object.entries(signedHeaders(method, body))) headers.set(k, v);
    return fetch(url, { ...init, headers });
  };

  const client = new Client({ name: 'smoke-modern', version: '0.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { fetch: signingFetch });
  await client.connect(transport);
  check('client connected', true);
  const { tools } = await client.listTools();
  check('tools/list returns >0 tools', tools.length > 0, `count=${tools.length}`);
  await client.close();
  return tools;
}

async function main() {
  if (!existsSync(serverEntry)) {
    console.error(`Missing ${serverEntry} - run 'npm run build' first.`);
    process.exit(1);
  }

  console.log(`Starting HTTP server on ${BASE} (gateway mode, fake key supplied per request)...`);
  const child = spawn(process.execPath, [serverEntry], {
    cwd: root,
    env: {
      ...process.env,
      MCP_TRANSPORT: 'http',
      AUTH_MODE: 'gateway',
      MCP_HTTP_PORT: String(PORT),
      MCP_HTTP_HOST: '127.0.0.1',
      CONDUIT_S2S_SECRET: S2S_SECRET,
      LOG_LEVEL: 'error',
    },
    stdio: ['ignore', 'inherit', 'inherit'],
  });

  try {
    const health = await waitForHealth();
    check('health probe ok', health?.status === 'ok' && health?.mode === 'gateway', `mode=${health?.mode}`);

    const legacyTools = await legacyLeg();
    const modernTools = await modernLeg();

    console.log('\nCross-era comparison:');
    check('both eras serve the same tool count', legacyTools.length === modernTools.length, `legacy=${legacyTools.length} modern=${modernTools.length}`);
    const legacyNames = new Set(legacyTools.map((t) => t.name));
    const modernNames = new Set(modernTools.map((t) => t.name));
    const drift = [...legacyNames].filter((n) => !modernNames.has(n)).concat([...modernNames].filter((n) => !legacyNames.has(n)));
    check('both eras serve the same tool names', drift.length === 0, drift.join(', ') || 'no drift');
  } catch (error) {
    check('smoke run completed without exception', false, String(error));
  } finally {
    child.kill('SIGTERM');
  }

  if (failures.length > 0) {
    console.error(`\nSMOKE FAILED: ${failures.length} check(s) failed: ${failures.join('; ')}`);
    process.exit(1);
  }
  console.log('\nSMOKE PASSED: both protocol eras served by the same factory.');
  process.exit(0);
}

main().catch((error) => {
  console.error('Smoke script crashed:', error);
  process.exit(1);
});
