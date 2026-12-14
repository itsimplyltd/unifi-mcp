/**
 * Gateway mode fails closed: the server factory throws if the request context
 * or the API key header is missing, and never falls back to UNIFI_API_KEY.
 * Credentials are bound per request, so concurrent requests cannot mix them.
 */
import { createMcpHandler, type McpRequestContext } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { API_KEY_HEADER, gatewayCredentials, requestFactory } from '../server.js';
import { jsonResponse } from './test-helpers.js';

const ENV_KEY = 'env-key-must-never-be-used';
const ctxWith = (headers?: Record<string, string>): McpRequestContext => ({
  era: 'modern',
  requestInfo: headers === undefined ? undefined : new Request('http://localhost/mcp', { method: 'POST', headers }),
});

const callBody = (id: number) =>
  JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'unifi_list_sites', arguments: {} } });
const mcpPost = (headers: Record<string, string>, body: string) =>
  new Request('http://localhost/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body,
  });

beforeEach(() => {
  process.env.UNIFI_API_KEY = ENV_KEY;
});
afterEach(() => {
  delete process.env.UNIFI_API_KEY;
  vi.unstubAllGlobals();
});

describe('gateway-mode factory', () => {
  it('throws when the request context is missing', () => {
    expect(() => requestFactory('gateway')(ctxWith(undefined))).toThrow(/request headers/);
  });

  it('throws when the API key header is missing, empty or whitespace, even with UNIFI_API_KEY set', () => {
    const cases: Record<string, string>[] = [{}, { [API_KEY_HEADER]: '' }, { [API_KEY_HEADER]: '   ' }];
    for (const headers of cases) {
      expect(() => requestFactory('gateway')(ctxWith(headers))).toThrow(new RegExp(API_KEY_HEADER));
    }
  });

  it('reads the key from the request headers, trimmed', () => {
    expect(gatewayCredentials(ctxWith({ [API_KEY_HEADER]: '  fake-key-a ' }))).toEqual({ apiKey: 'fake-key-a' });
  });

  it('through the real handler, a request without the key never reaches UniFi', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const handler = createMcpHandler(requestFactory('gateway'), { legacy: 'stateless' });
    try {
      const cases: Record<string, string>[] = [{}, { [API_KEY_HEADER]: ' ' }];
      for (const headers of cases) {
        const res = await handler.fetch(mcpPost(headers, callBody(1)));
        const text = await res.text();
        // The factory throws, so the request is an internal error and says nothing about why.
        expect(res.status).toBe(500);
        expect(text).not.toContain(ENV_KEY);
        expect(text).not.toContain(API_KEY_HEADER);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await handler.close();
    }
  });

  it('binds credentials per request: concurrent requests each reach UniFi with their own key', async () => {
    const seen: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string, init: RequestInit) => {
        const key = (init.headers as Record<string, string>)['X-API-Key'];
        seen.push(key);
        await new Promise((r) => setTimeout(r, key === 'fake-key-a' ? 20 : 1));
        return jsonResponse({ data: [{ siteId: key }] });
      }),
    );
    const handler = createMcpHandler(requestFactory('gateway'), { legacy: 'stateless' });
    try {
      const [a, b] = await Promise.all([
        handler.fetch(mcpPost({ [API_KEY_HEADER]: 'fake-key-a' }, callBody(1))),
        handler.fetch(mcpPost({ [API_KEY_HEADER]: 'fake-key-b' }, callBody(2))),
      ]);
      const [ta, tb] = [await a.text(), await b.text()];
      expect(ta).toContain('fake-key-a');
      expect(ta).not.toContain('fake-key-b');
      expect(tb).toContain('fake-key-b');
      expect(tb).not.toContain('fake-key-a');
      expect(seen.sort()).toEqual(['fake-key-a', 'fake-key-b']);
    } finally {
      await handler.close();
    }
  });
});

describe('env-mode factory (stdio and local HTTP)', () => {
  it('uses UNIFI_API_KEY and does not require headers', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({ data: [] }));
    vi.stubGlobal('fetch', fetchMock);
    const handler = createMcpHandler(requestFactory('env'), { legacy: 'stateless' });
    try {
      const res = await handler.fetch(mcpPost({}, callBody(1)));
      expect(res.status).toBe(200);
      await res.text();
      expect((fetchMock.mock.calls[0][1] as RequestInit).headers).toMatchObject({ 'X-API-Key': ENV_KEY });
    } finally {
      await handler.close();
    }
  });
});
