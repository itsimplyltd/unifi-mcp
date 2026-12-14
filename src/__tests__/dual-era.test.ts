/**
 * Both MCP protocol eras through the real HTTP server, signed the way the
 * gateway signs (S2S v3, API key bound into the signature): 2026-07-28
 * `server/discover` and tool calls, and the 2025-06-18 handshake that
 * Copilot Studio and older clients still use.
 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { startHttpTransport } from '../http.js';
import { ALL_TOOLS } from '../tools/index.js';
import { gatewayPostHeaders, parseRpcBody } from './s2s-v3-signer.js';
import { stripWrapper } from './test-helpers.js';

const SECRET = 'test-dual-era-secret-do-not-use-in-prod-0123';
const API_KEY = 'fake-gateway-key-0001';
const ENV_KEYS = ['CONDUIT_S2S_SECRET', 'AUTH_MODE', 'MCP_HTTP_PORT', 'MCP_HTTP_HOST', 'UNIFI_API_KEY', 'LOG_LEVEL'];

const realFetch = globalThis.fetch;
let server: Server;
let base: string;
const upstreamKeys: string[] = [];

const post = (body: unknown, extra: Record<string, string> = {}) => {
  const text = JSON.stringify(body);
  return realFetch(`${base}/mcp`, {
    method: 'POST',
    headers: { ...gatewayPostHeaders(SECRET, text, { apiKey: API_KEY }), ...extra },
    body: text,
  });
};

const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'dual-era-test', version: '0.0.0' },
};
const modernHeaders = (method: string) => ({ 'mcp-protocol-version': '2026-07-28', 'mcp-method': method });

beforeAll(async () => {
  Object.assign(process.env, {
    CONDUIT_S2S_SECRET: SECRET,
    AUTH_MODE: 'gateway',
    MCP_HTTP_PORT: '0',
    MCP_HTTP_HOST: '127.0.0.1',
    LOG_LEVEL: 'error',
  });
  delete process.env.UNIFI_API_KEY;
  // UniFi itself is faked; the test client keeps using the real fetch.
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (new URL(String(url)).origin === 'https://api.ui.com') {
        upstreamKeys.push((init?.headers as Record<string, string>)['X-API-Key']);
        return new Response(JSON.stringify({ data: [{ siteId: 'site-1', meta: { name: 'Example Site' } }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return realFetch(url, init);
    }),
  );
  server = await startHttpTransport();
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  vi.unstubAllGlobals();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  for (const k of ENV_KEYS) delete process.env[k];
});

describe('dual-era serving', () => {
  it('answers server/discover under protocol 2026-07-28 with 200 and server info', async () => {
    const res = await post(
      { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: MODERN_META } },
      modernHeaders('server/discover'),
    );
    expect(res.status).toBe(200);
    const body = parseRpcBody(await res.text());
    expect(body.error).toBeUndefined();
    expect(body.result._meta['io.modelcontextprotocol/serverInfo'].name).toBe('unifi-mcp');
    expect(body.result.supportedVersions).toContain('2026-07-28');
  });

  it('serves tools/list and a wrapped tools/call under 2026-07-28', async () => {
    const list = await post(
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: MODERN_META } },
      modernHeaders('tools/list'),
    );
    expect(list.status).toBe(200);
    const names = (parseRpcBody(await list.text()).result.tools as Array<{ name: string }>).map((t) => t.name);
    expect(names.sort()).toEqual(ALL_TOOLS.map((t) => t.name).sort());

    const call = await post(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'unifi_list_sites', arguments: {}, _meta: MODERN_META },
      },
      { ...modernHeaders('tools/call'), 'mcp-name': 'unifi_list_sites' },
    );
    expect(call.status).toBe(200);
    const text = parseRpcBody(await call.text()).result.content[0].text as string;
    expect(text.startsWith('<unifi-data>\n')).toBe(true);
    expect(JSON.parse(stripWrapper(text)).data[0].siteId).toBe('site-1');
    expect(upstreamKeys.at(-1)).toBe(API_KEY);
  });

  it('still serves the 2025-06-18 initialize, notifications/initialized, tools/list sequence', async () => {
    const init = await post({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'legacy-test', version: '0.0.0' } },
    });
    expect(init.status).toBe(200);
    const initBody = parseRpcBody(await init.text());
    expect(initBody.result.serverInfo.name).toBe('unifi-mcp');
    expect(initBody.result.protocolVersion).toBe('2025-06-18');

    const notified = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(notified.status).toBe(202);
    await notified.text();

    const list = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    expect(list.status).toBe(200);
    const tools = parseRpcBody(await list.text()).result.tools as Array<{ name: string }>;
    expect(tools).toHaveLength(ALL_TOOLS.length);
  });

  it('answers a 2025-era POST as a single-message SSE frame, not a JSON body', async () => {
    const res = await post({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    await res.text();
  });

  it('serves the same tool names in both eras', async () => {
    const modern = await post(
      { jsonrpc: '2.0', id: 4, method: 'tools/list', params: { _meta: MODERN_META } },
      modernHeaders('tools/list'),
    );
    const legacy = await post({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} });
    const names = async (r: Response) =>
      (parseRpcBody(await r.text()).result.tools as Array<{ name: string }>).map((t) => t.name).sort();
    expect(await names(legacy)).toEqual(await names(modern));
  });
});
