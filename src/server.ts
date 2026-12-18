import { Server, type McpRequestContext, type McpServerFactory } from '@modelcontextprotocol/server';
import { ALL_TOOLS, dispatchToolCall } from './tools/index.js';
import { wrapToolResult } from './untrusted-content.js';
import { logger } from './utils/logger.js';
import type { UniFiCredentials } from './types.js';

/** Header the gateway uses to carry the caller's UniFi API key (gateway mode). */
export const API_KEY_HEADER = 'x-unifi-api-key';

/**
 * Optional header carrying the key for the UniFi Network Integration API (the
 * unifi_network_* tools). Separate from X-UniFi-Api-Key; never a fallback for it.
 */
export const NETWORK_API_KEY_HEADER = 'x-unifi-network-api-key';

export const SERVER_NAME = 'unifi-mcp';
export const SERVER_VERSION = '0.1.0';

/**
 * Where credentials come from.
 *  - gateway: the API key arrives on every request in X-UniFi-Api-Key. Nothing
 *    else is ever consulted; UNIFI_API_KEY in the environment is ignored.
 *  - env: UNIFI_API_KEY (Site Manager tools) and UNIFI_NETWORK_API_KEY (unifi_network_* tools)
 *    from the process environment (stdio and local HTTP); either may be set alone.
 */
export type AuthMode = 'gateway' | 'env';

/**
 * Build one MCP server bound to one set of credentials. The handlers close
 * over `creds`, so a call can only use the credentials of the request whose
 * factory call created it.
 */
export function createServer(creds: UniFiCredentials | null): Server {
  const server = new Server(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { tools: {}, logging: {} } }
  );

  server.setRequestHandler('tools/list', async () => ({ tools: ALL_TOOLS }));

  server.setRequestHandler('tools/call', async (request) => {
    const { name, arguments: args } = request.params;
    try {
      return await dispatchToolCall(name, (args || {}) as Record<string, unknown>, creds);
    } catch (error) {
      logger.error('Tool call failed', { tool: name, error: (error as Error).message });
      return wrapToolResult(name, {
        content: [{ type: 'text' as const, text: `Error: ${(error as Error).message}` }],
        isError: true,
      });
    }
  });

  return server;
}

/**
 * Gateway mode: the key must come from the request's own headers. Fails
 * closed: no request context or no key throws, and there is no fallback to
 * environment credentials.
 */
export function gatewayCredentials(ctx: McpRequestContext): UniFiCredentials {
  const headers = ctx.requestInfo?.headers;
  if (!headers) {
    throw new Error('Gateway mode requires request headers; refusing to build a server without them.');
  }
  const apiKey = headers.get(API_KEY_HEADER)?.trim();
  if (!apiKey) {
    throw new Error(`Gateway mode requires the ${API_KEY_HEADER} header; refusing to build a server without it.`);
  }
  const networkApiKey = headers.get(NETWORK_API_KEY_HEADER)?.trim();
  return networkApiKey ? { apiKey, networkApiKey } : { apiKey };
}

function envCredentials(): UniFiCredentials | null {
  const apiKey = process.env.UNIFI_API_KEY?.trim() ?? '';
  const networkApiKey = process.env.UNIFI_NETWORK_API_KEY?.trim() ?? '';
  if (!apiKey && !networkApiKey) {
    logger.warn('Neither UNIFI_API_KEY nor UNIFI_NETWORK_API_KEY is set; tool calls will return a credentials error.');
    return null;
  }
  // An empty apiKey means only the Network tools are configured; the Site Manager tools refuse to run.
  return networkApiKey ? { apiKey, networkApiKey } : { apiKey };
}

/**
 * The one server factory behind both entry points (createMcpHandler for HTTP
 * and serveStdio for stdio), so both protocol eras serve the same surface.
 * Called once per request; no server outlives its request. In gateway mode the
 * credentials are read from ctx.requestInfo.headers on every call, never from
 * module or closure state.
 */
export function requestFactory(mode: AuthMode): McpServerFactory {
  return (ctx) => createServer(mode === 'gateway' ? gatewayCredentials(ctx) : envCredentials());
}
