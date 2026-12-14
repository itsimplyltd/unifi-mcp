/**
 * TEST HELPER ONLY. A small signer for the gateway's S2S v3 header, written
 * from the contract in src/itsl/s2s-v3.ts (canonical string and header shape)
 * and kept independent of the verifier so the two cannot share a bug.
 *
 *   X-Gateway-S2S: t=<unix s>,n=<32 hex>,sh=<a;b;c>,v3=<64 hex>
 *
 * The signature covers the audience, method, raw target, body hash, and the
 * names plus value hashes of the listed headers.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';

const sha256hex = (v: string | Buffer): string => createHash('sha256').update(v).digest('hex');

export interface SignOptions {
  aud?: string;
  method?: string;
  path?: string;
  body?: string;
  /** Headers to bind into the signature (name -> value). The signer lower-cases names. */
  headers?: Record<string, string>;
  t?: number;
  n?: string;
}

export function signV3(secret: string, o: SignOptions = {}): string {
  const t = o.t ?? Math.floor(Date.now() / 1000);
  const n = o.n ?? randomBytes(16).toString('hex');
  const entries = Object.entries(o.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v.trim()] as const);
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const sh = entries.map(([k]) => k).join(';');
  const lines = [
    'ITSL-S2S-v3',
    `t=${t}`,
    `n=${n}`,
    `aud=${o.aud ?? 'unifi'}`,
    `m=${(o.method ?? 'POST').toUpperCase()}`,
    `p=${o.path ?? '/mcp'}`,
    `b=${sha256hex(Buffer.from(o.body ?? '', 'utf8'))}`,
    `sh=${sh}`,
    ...entries.map(([k, v]) => `${k}:${sha256hex(Buffer.from(v, 'utf8'))}`),
  ];
  const v3 = createHmac('sha256', secret).update(lines.join('\n'), 'utf8').digest('hex');
  return `t=${t},n=${n},sh=${sh},v3=${v3}`;
}

/** The older v1 header (timestamp only). This backend must refuse it. */
export function signV1(secret: string, t: number = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac('sha256', secret).update(`t=${t}`).digest('hex')}`;
}

/**
 * Headers for an MCP POST as the gateway would send them: the API key (and any
 * other x-* header) bound into the signature, plus the X-Gateway-S2S header.
 */
export function gatewayPostHeaders(
  secret: string,
  body: string,
  opts: { apiKey?: string; extra?: Record<string, string>; aud?: string } = {},
): Record<string, string> {
  const signed: Record<string, string> = { ...(opts.extra ?? {}) };
  if (opts.apiKey !== undefined) signed['x-unifi-api-key'] = opts.apiKey;
  return {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    ...signed,
    'x-gateway-s2s': signV3(secret, { body, headers: signed, aud: opts.aud }),
  };
}

/** A Streamable HTTP body: plain JSON or a single-message SSE frame. */
export function parseRpcBody(text: string): any {
  const data = text.split('\n').filter((l) => l.startsWith('data:')).pop();
  return JSON.parse(data ? data.slice('data:'.length).trim() : text);
}
