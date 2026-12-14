/**
 * The vendored S2S v3 verifier must stay byte-identical to the canonical copy
 * in itsimplyltd/MCP-Gateway (s2s/s2s-v3.ts) and must pass the shared vectors.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { NonceCache, effectiveMinVersion, parseV3Header, verifyV3 } from '../itsl/s2s-v3.js';

const here = dirname(fileURLToPath(import.meta.url));

// sha256 of MCP-Gateway s2s/s2s-v3.ts. Changing the vendored file means re-vendoring
// the canonical copy and updating this pin, never editing the copy in place.
const CANONICAL_S2S_V3_SHA256 = '3160ee243febcf990c4eb84f514c254a7d9a98592fa1d9b53888f1ad0dde11b0';

/* eslint-disable @typescript-eslint/no-explicit-any */
const vectors = JSON.parse(readFileSync(join(here, 'fixtures', 's2s-v3-vectors.json'), 'utf8'));

function args(c: any, cache: NonceCache) {
  return {
    method: c.method,
    rawTarget: c.rawTarget,
    body: Buffer.from(c.body, 'utf8'),
    rawHeaders: c.rawHeaders,
    secret: c.secretOverride ?? vectors.secret,
    aud: c.aud,
    nowSeconds: c.nowSeconds,
    nonceCache: cache,
    headerRuleMode: c.headerRuleMode,
  };
}

describe('vendored S2S v3 verifier', () => {
  it('is byte-identical to the canonical copy', () => {
    const bytes = readFileSync(join(here, '..', 'itsl', 's2s-v3.ts'));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(CANONICAL_S2S_V3_SHA256);
  });

  for (const c of vectors.positive) {
    it(`positive vector: ${c.name}`, () => {
      expect(parseV3Header(c.header)).not.toBeNull();
      expect(verifyV3(args(c, new NonceCache()))).toEqual({ ok: true, version: 3 });
    });
  }

  for (const c of vectors.negative) {
    it(`negative vector: ${c.name} -> ${c.expect}`, () => {
      const cache = new NonceCache();
      if (c.replayOf) {
        const first = vectors.positive.find((p: any) => p.name === c.replayOf);
        expect(verifyV3(args(first, cache)).ok).toBe(true);
      }
      expect(verifyV3(args(c, cache))).toEqual({ ok: false, reason: c.expect });
    });
  }

  it('a floor of 3 cannot be lowered by the operator switch', () => {
    for (const operator of [1, 2, 3, 0, 4, Number.NaN]) expect(effectiveMinVersion(3, operator)).toBe(3);
  });
});
