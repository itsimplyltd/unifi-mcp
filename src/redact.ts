/**
 * Secret stripping for Network Integration API responses.
 *
 * Wi-Fi broadcast objects carry passphrases, SAE passwords, pre-shared keys
 * and RADIUS shared secrets. None of that may reach an AI assistant, so it is
 * removed here, before the result is serialised. Matching is on key NAMES
 * (case-insensitive substring); a removed entry is dropped whole, whether its
 * value was a string, object or array.
 */

/** Broad pattern, applied only inside a broadcast's securityConfiguration. */
export const WIFI_SECURITY_SECRET_KEY = /pass|psk|secret|key|password|sae/i;

/** Defence-in-depth pattern, applied to the whole response of every Network tool. */
export const GENERAL_SECRET_KEY = /passphrase|password|psk|presharedkey|secret|privatekey/i;

/** Deep copy of `value` without any object entry whose key matches `pattern`. */
export function stripKeys(value: unknown, pattern: RegExp): unknown {
  if (Array.isArray(value)) return value.map((v) => stripKeys(v, pattern));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (pattern.test(k)) continue;
      out[k] = stripKeys(v, pattern);
    }
    return out;
  }
  return value;
}

/** Strip secrets from a paged wifi/broadcasts response: broad strip of each item's securityConfiguration. */
export function redactWifiBroadcasts(response: unknown): unknown {
  if (response === null || typeof response !== 'object' || Array.isArray(response)) return response;
  const r = response as Record<string, unknown>;
  if (!Array.isArray(r.data)) return response;
  return {
    ...r,
    data: r.data.map((item) => {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
      const o = item as Record<string, unknown>;
      return 'securityConfiguration' in o
        ? { ...o, securityConfiguration: stripKeys(o.securityConfiguration, WIFI_SECURITY_SECRET_KEY) }
        : o;
    }),
  };
}

/** Defence in depth for every Network tool response. */
export function redactNetworkResponse(response: unknown): unknown {
  return stripKeys(response, GENERAL_SECRET_KEY);
}
