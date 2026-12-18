import { createServer as createHttpServer, type Server } from 'node:http';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { API_KEY_HEADER, requestFactory } from './server.js';
import { logger } from './utils/logger.js';
import {
  NonceCache,
  ReportRateLimiter,
  assertRequireSignedHeaders,
  effectiveMinVersion,
  handleGatewayRequest,
  type GatewayOptions,
} from './itsl/s2s-v3.js';

/**
 * HTTP transport fails closed (CWE-306).
 *
 * An empty CONDUIT_S2S_SECRET used to skip the X-Gateway-S2S check. Startup
 * now refuses to listen unless the secret is set and is not a known
 * placeholder. MCP_ALLOW_INSECURE_DEV=1 is the only bypass for an empty
 * secret: it logs a warning, does not enforce S2S, and binds 127.0.0.1
 * even when MCP_HTTP_HOST is a wider address. A known placeholder is never
 * accepted, including when that flag is set.
 *
 * A real secret honors MCP_HTTP_HOST. When that variable is unset the
 * process keeps the historical 0.0.0.0 bind. The secret value is never logged.
 *
 * Gateway mode requires X-UniFi-Api-Key on every /mcp request and does not
 * fall back to UNIFI_API_KEY. /health and /healthz stay unauthenticated and
 * do not read credentials. The stdio transport does not use S2S auth.
 */

/** Public example values. A copied placeholder must not verify as a real secret. */
const KNOWN_PLACEHOLDER_SECRETS = new Set([
  'replace-with-a-real-secret',
  'your-s2s-secret',
  'your-secret',
  'changeme',
  'change-me',
  'placeholder',
  'secret',
  'example',
  'replace-me',
  's2s-secret',
]);

const LOOPBACK_HOST = '127.0.0.1';
const MIN_S2S_SECRET_LENGTH = 32;

// Audience the gateway binds into every signature for this backend.
export const S2S_AUDIENCE = 'unifi';
// This backend has never been deployed, so it never accepted the older v1/v2
// headers: the floor is fixed at 3 in code and ITSL_S2S_MIN_VERSION cannot lower it.
const S2S_FLOOR = 3;

// Every header this backend trusts for credentials or caller identity. If one
// is present on a request it must be covered by the signature. The gateway sets
// x-unifi-api-key (and optionally x-unifi-network-api-key); the x-mcp-* identity headers are not read here, but listing
// them means an unsigned copy is refused instead of silently passed along.
export const REQUIRE_SIGNED_HEADERS = [
  'x-unifi-api-key',
  'x-unifi-network-api-key',
  'x-mcp-user-upn',
  'x-mcp-user-extension',
  'x-mcp-tier',
  'x-mcp-profile',
];

const SHORT_S2S_SECRET_ERROR =
  'Refusing to start HTTP transport: CONDUIT_S2S_SECRET is shorter than 32 characters. ' +
  'Generate a secret with `openssl rand -hex 32`.';

const MISSING_S2S_SECRET_ERROR =
  'Refusing to start HTTP transport: CONDUIT_S2S_SECRET is empty. ' +
  'Set CONDUIT_S2S_SECRET to the gateway-provisioned secret (openssl rand -hex 32), ' +
  'or set MCP_ALLOW_INSECURE_DEV=1 for local development only.';

const PLACEHOLDER_S2S_SECRET_ERROR =
  'Refusing to start HTTP transport: CONDUIT_S2S_SECRET is a known placeholder. ' +
  'Generate a secret with `openssl rand -hex 32` and set CONDUIT_S2S_SECRET to that value.';

const INSECURE_DEV_WARNING =
  'SECURITY WARNING: CONDUIT_S2S_SECRET is empty and MCP_ALLOW_INSECURE_DEV=1. ' +
  'HTTP /mcp is starting with service-to-service authentication DISABLED, bound to 127.0.0.1 only. ' +
  'Local development only; do not expose this port.';

function refuseStart(message: string): never {
  logger.error(message);
  process.exit(1);
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/** 127.0.0.1, the rest of 127.0.0.0/8, localhost, and ::1. */
function isLoopbackBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[(.+)\]$/, '$1');
  if (normalized === 'localhost' || normalized === '::1') return true;
  const bare = normalized.startsWith('::ffff:') ? normalized.slice('::ffff:'.length) : normalized;
  const parts = bare.split('.');
  if (parts.length !== 4) return false;
  if (parts.some((part) => !/^\d{1,3}$/.test(part) || Number(part) > 255)) return false;
  return parts[0] === '127';
}

/**
 * Fail closed. A known placeholder is never a configured secret, including
 * when MCP_ALLOW_INSECURE_DEV=1 is also set. Empty is the only case the dev
 * flag may bypass, and that bypass does not check X-Gateway-S2S.
 */
function resolveS2sSecret(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env.CONDUIT_S2S_SECRET ?? '').trim();
  if (raw && KNOWN_PLACEHOLDER_SECRETS.has(raw.toLowerCase())) {
    refuseStart(PLACEHOLDER_S2S_SECRET_ERROR);
  }
  if (raw) {
    if (raw.length < MIN_S2S_SECRET_LENGTH) refuseStart(SHORT_S2S_SECRET_ERROR);
    return raw;
  }
  if (env.MCP_ALLOW_INSECURE_DEV === '1') return '';
  refuseStart(MISSING_S2S_SECRET_ERROR);
}

/**
 * No real secret: force 127.0.0.1. A non-loopback MCP_HTTP_HOST is ignored
 * and the override is logged. A real secret honors MCP_HTTP_HOST; unset
 * stays 0.0.0.0 so existing container deploys keep their bind.
 */
function resolveBindHost(s2sSecret: string, env: NodeJS.ProcessEnv = process.env): string {
  const configured = (env.MCP_HTTP_HOST ?? '').trim();
  if (s2sSecret) return configured || '0.0.0.0';
  if (configured && !isLoopbackBindHost(configured)) {
    logger.error(
      `WARNING: MCP_HTTP_HOST=${configured} is not a loopback address. ` +
        'MCP_ALLOW_INSECURE_DEV=1 without CONDUIT_S2S_SECRET cannot listen there. ' +
        `Binding ${LOOPBACK_HOST} only.`,
    );
  }
  return LOOPBACK_HOST;
}

const INSECURE_DEV_REFUSED_ERROR =
  'Refusing to start HTTP transport: MCP_ALLOW_INSECURE_DEV is set while AUTH_MODE=gateway or NODE_ENV=production. ' +
  'It disables S2S verification and is for local development only. Unset it and set CONDUIT_S2S_SECRET.';

export async function startHttpTransport(): Promise<Server> {
  if (
    (process.env.MCP_ALLOW_INSECURE_DEV ?? '').trim() !== '' &&
    (process.env.AUTH_MODE === 'gateway' || process.env.NODE_ENV === 'production')
  ) {
    refuseStart(INSECURE_DEV_REFUSED_ERROR);
  }
  const s2sSecret = resolveS2sSecret();
  const port = parseInt(process.env.MCP_HTTP_PORT || '8080', 10);
  const host = resolveBindHost(s2sSecret);
  const insecureDev = !s2sSecret;
  if (insecureDev) {
    // error level so LOG_LEVEL=warn|error cannot hide the bypass.
    logger.error(INSECURE_DEV_WARNING);
  }
  const isGatewayMode = process.env.AUTH_MODE === 'gateway';

  assertRequireSignedHeaders(REQUIRE_SIGNED_HEADERS);

  // One nonce cache and one set of limiters for the life of the process.
  const nonceCache = new NonceCache();
  const reportLimiter = new ReportRateLimiter();
  const failureLimiter = new ReportRateLimiter();
  const effective = effectiveMinVersion(S2S_FLOOR, Number(process.env.ITSL_S2S_MIN_VERSION ?? String(S2S_FLOOR)));
  if (!insecureDev) {
    logger.info(
      `S2S gateway auth: effective minimum version ${effective}, v3 header rule ${
        effective === 3 ? 'enforced' : 'in report mode'
      }`,
    );
  }

  // One dual-era handler for the process. 2026-07-28 traffic (server/discover
  // and the per-request envelope) is served natively; 2025-era clients are
  // served per request by the stateless legacy fallback. The factory runs once
  // per request, so no server instance outlives its request, and in gateway
  // mode it reads the API key from ctx.requestInfo.headers every time.
  const mcpHandler = createMcpHandler(requestFactory(isGatewayMode ? 'gateway' : 'env'), {
    legacy: 'stateless',
    onerror: (error) => logger.error('MCP handler error', { error: error.message }),
  });
  const nodeMcpHandler = toNodeHandler(mcpHandler, {
    onerror: (error) => logger.error('MCP node adapter error', { error: error.message }),
  });

  const gatewayLogger = {
    warn: (msg: string, meta?: Record<string, unknown>) => logger.warn(msg, meta),
    error: (msg: string, meta?: Record<string, unknown>) => logger.error(msg, meta),
    debug: (msg: string, meta?: Record<string, unknown>) => logger.debug(msg, meta),
  };

  const httpServer = createHttpServer((req, res) => {
    // Only the path is used, so parse against a fixed base rather than the
    // client-supplied Host header. A target that still cannot be parsed (e.g. "//")
    // must answer 400, never throw out of the listener.
    let url: URL;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Bad request' }));
      return;
    }

    // /health is container LIVENESS, not credential-readiness. In gateway
    // mode, credentials arrive per-request via X-UniFi-Api-Key, not at
    // startup. Always 200, no auth, and this handler must not read
    // vendor credentials (doing so would also leak whether UNIFI_API_KEY
    // is set in the process environment).
    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/healthz')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          status: 'ok',
          transport: 'http',
          mode: isGatewayMode ? 'gateway' : 'standalone',
          timestamp: new Date().toISOString(),
        }),
      );
      return;
    }

    // Exactly /mcp: S2S v3 binds the raw request target, so a query string or
    // trailing slash is a 404 before any authentication work.
    if (req.url !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found', endpoints: ['/mcp', '/health', '/healthz'] }));
      return;
    }

    // A configured secret is always enforced, before any credential extraction.
    // Empty s2sSecret is only reachable when MCP_ALLOW_INSECURE_DEV=1; startup
    // refuses otherwise, and handleGatewayRequest refuses without the flag.
    const opts: GatewayOptions = {
      secret: s2sSecret || undefined,
      aud: S2S_AUDIENCE,
      floor: S2S_FLOOR,
      minVersion: Number(process.env.ITSL_S2S_MIN_VERSION ?? String(S2S_FLOOR)),
      requireSignedHeaders: REQUIRE_SIGNED_HEADERS,
      allowUnauthenticated: insecureDev,
      logger: gatewayLogger,
      nonceCache,
      reportLimiter,
      failureLimiter,
    };

    void handleGatewayRequest(req, res, opts, ({ parsedBody }) => {
      // Gateway mode: the key must arrive on every request. Reject explicitly
      // rather than falling through (the factory also refuses to build a
      // server without it; this just gives a clean 401).
      if (isGatewayMode && !headerValue(req.headers[API_KEY_HEADER])) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing credentials. Gateway must inject X-UniFi-Api-Key header.' }));
        return;
      }
      // The body was consumed to verify the signature, so hand the parsed JSON
      // over rather than letting the adapter read the stream again. Cast: the
      // adapter's duck-typed request declares `method?: string`.
      return nodeMcpHandler(req as unknown as Parameters<typeof nodeMcpHandler>[0], res, parsedBody).catch((err) => {
        logger.error('MCP transport error', { error: err instanceof Error ? err.message : String(err) });
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null }));
        }
      });
    });
  });

  httpServer.on('close', () => {
    void mcpHandler.close();
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, host, () => {
      logger.info(`HTTP streaming server listening on ${host}:${port}`);
      resolve();
    });
  });

  return httpServer;
}

// Vitest imports this module to call startHttpTransport. Skip the CLI
// entrypoint there. `node dist/http.js` still starts HTTP or falls through
// to stdio, matching the previous module-load behavior.
if (process.env.VITEST !== 'true') {
  const transport = process.env.MCP_TRANSPORT;
  if (transport === 'http') {
    startHttpTransport().catch((error) => {
      logger.error('Fatal startup error', {
        error: error instanceof Error ? error.message : String(error),
      });
      process.exit(1);
    });
  } else {
    import('./index.js');
  }
}
