import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dispatchToolCall } from '../tools/index.js';
import { redactNetworkResponse, redactWifiBroadcasts, stripKeys, WIFI_SECURITY_SECRET_KEY } from '../redact.js';
import { jsonResponse, stripWrapper, textOf } from './test-helpers.js';

const SECRETS = [
  'wpa2-passphrase-S3CRET-1',
  'sae-password-S3CRET-2',
  'psk-one-S3CRET-3',
  'psk-two-S3CRET-4',
  'radius-shared-S3CRET-5',
  'general-leak-S3CRET-6',
  'private-key-S3CRET-7',
];

const broadcasts = {
  offset: 0,
  limit: 25,
  count: 4,
  totalCount: 4,
  data: [
    {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'Office WPA2',
      enabled: true,
      securityConfiguration: { type: 'WPA2_PERSONAL', passphrase: SECRETS[0], pmfMode: 'OPTIONAL' },
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Office WPA3',
      enabled: true,
      securityConfiguration: { type: 'WPA3_PERSONAL', saePassword: SECRETS[1], pmfMode: 'REQUIRED' },
    },
    {
      id: '33333333-3333-4333-8333-333333333333',
      name: 'PPSK',
      enabled: false,
      securityConfiguration: {
        type: 'WPA2_PERSONAL',
        privatePreSharedKeys: [
          { networkId: 'n1', presharedKey: SECRETS[2] },
          { networkId: 'n2', presharedKey: SECRETS[3] },
        ],
      },
    },
    {
      id: '44444444-4444-4444-8444-444444444444',
      name: 'Corp',
      enabled: true,
      securityConfiguration: {
        type: 'WPA2_ENTERPRISE',
        pmfMode: 'OPTIONAL',
        radiusConfiguration: { profileId: 'rp1', sharedSecret: SECRETS[4], port: 1812 },
      },
      extra: { note: 'kept', apiToken: 'x', wifiPassword: SECRETS[5] },
    },
  ],
};

describe('redact module', () => {
  it('stripKeys removes matching entries whether the value is a string, object or array', () => {
    const out = stripKeys({ a: 1, passkey: { x: 1 }, nested: { psk: ['a'], keep: [{ secretThing: 1, ok: 2 }] } }, WIFI_SECURITY_SECRET_KEY);
    expect(out).toEqual({ a: 1, nested: { keep: [{ ok: 2 }] } });
  });

  it('wifi redaction removes every secret and keeps type, pmfMode and non-secret RADIUS fields', () => {
    const out = redactWifiBroadcasts(broadcasts) as typeof broadcasts;
    const text = JSON.stringify(out);
    for (const s of SECRETS.slice(0, 5)) expect(text).not.toContain(s);
    expect(out.data[0].securityConfiguration).toEqual({ type: 'WPA2_PERSONAL', pmfMode: 'OPTIONAL' });
    expect(out.data[1].securityConfiguration).toEqual({ type: 'WPA3_PERSONAL', pmfMode: 'REQUIRED' });
    expect(out.data[2].securityConfiguration).toEqual({ type: 'WPA2_PERSONAL' });
    expect(out.data[3].securityConfiguration).toEqual({
      type: 'WPA2_ENTERPRISE',
      pmfMode: 'OPTIONAL',
      radiusConfiguration: { profileId: 'rp1', port: 1812 },
    });
    expect(out.data[0].name).toBe('Office WPA2');
  });

  it('does not mutate its input', () => {
    const before = JSON.stringify(broadcasts);
    redactWifiBroadcasts(broadcasts);
    redactNetworkResponse(broadcasts);
    expect(JSON.stringify(broadcasts)).toBe(before);
  });

  it('general redaction strips password/passphrase/psk/presharedkey/secret/privatekey names, any case', () => {
    const out = redactNetworkResponse({
      Password: 1,
      PassPhrase: 1,
      wpaPSK: 1,
      presharedKey: 1,
      clientSecret: 1,
      PrivateKey: 1,
      name: 'kept',
      keyboard: 'kept',
    });
    expect(out).toEqual({ name: 'kept', keyboard: 'kept' });
  });
});

describe('secret stripping through dispatchToolCall', () => {
  const fetchMock = vi.fn();
  const creds = { apiKey: 'sm-key', networkApiKey: 'net-key' };
  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('unifi_network_list_wifi_broadcasts: no secret appears anywhere in the final wrapped text', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(broadcasts));
    const result = await dispatchToolCall(
      'unifi_network_list_wifi_broadcasts',
      { consoleId: 'console-1', siteId: 'site-1' },
      creds,
    );
    const full = textOf(result);
    expect(result.isError).toBeUndefined();
    expect(full.startsWith('<unifi-data>\n')).toBe(true);
    for (const s of SECRETS.slice(0, 6)) expect(full).not.toContain(s);

    const body = JSON.parse(stripWrapper(full));
    // paging fields survive
    expect(body).toMatchObject({ offset: 0, limit: 25, count: 4, totalCount: 4 });
    // non-secret fields survive
    expect(body.data.map((b: { securityConfiguration: { type: string } }) => b.securityConfiguration.type)).toEqual([
      'WPA2_PERSONAL',
      'WPA3_PERSONAL',
      'WPA2_PERSONAL',
      'WPA2_ENTERPRISE',
    ]);
    expect(body.data[3].extra).toEqual({ note: 'kept', apiToken: 'x' });
    expect(body.data[3].securityConfiguration.radiusConfiguration).toEqual({ profileId: 'rp1', port: 1812 });
  });

  it.each([
    ['unifi_network_list_sites', { consoleId: 'c1' }],
    ['unifi_network_list_firewall_policies', { consoleId: 'c1', siteId: 's1' }],
    ['unifi_network_list_firewall_zones', { consoleId: 'c1', siteId: 's1' }],
    ['unifi_network_list_networks', { consoleId: 'c1', siteId: 's1' }],
    ['unifi_network_list_devices', { consoleId: 'c1', siteId: 's1' }],
    ['unifi_network_list_acl_rules', { consoleId: 'c1', siteId: 's1' }],
  ])('%s: whole-response defence in depth strips secret-named keys', async (tool, args) => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        offset: 0,
        limit: 25,
        count: 1,
        totalCount: 1,
        data: [{ id: 'x', name: 'kept', deep: { adminPassword: SECRETS[5], privateKey: SECRETS[6] } }],
      }),
    );
    const result = await dispatchToolCall(tool, args, creds);
    const full = textOf(result);
    expect(full).not.toContain(SECRETS[5]);
    expect(full).not.toContain(SECRETS[6]);
    const body = JSON.parse(stripWrapper(full));
    expect(body).toMatchObject({ offset: 0, limit: 25, count: 1, totalCount: 1 });
    expect(body.data[0]).toEqual({ id: 'x', name: 'kept', deep: {} });
  });
});
