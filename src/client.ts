import { UniFiApiError, UniFiAuthError, UniFiForbiddenError, UniFiInputError, UniFiRateLimitError } from './types.js';
import type {
  GetIspMetricsParams,
  IspMetricEntry,
  ListDevicesParams,
  ListHostsParams,
  ListSitesParams,
  PagedResponse,
  QueryIspMetricsParams,
  QueryIspMetricsResult,
  SingleResponse,
  UniFiCredentials,
  UniFiDeviceHostGroup,
  UniFiHost,
  UniFiSdWanConfig,
  UniFiSdWanConfigStatus,
  UniFiSdWanConfigSummary,
  UniFiSite,
} from './types.js';

export const BASE_URL = 'https://api.ui.com';

function buildQuery(params: Record<string, unknown> = {}): URLSearchParams {
  const qs = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const v of value) qs.append(key, String(v));
      continue;
    }
    qs.append(key, String(value));
  }
  return qs;
}

async function request<T>(
  creds: UniFiCredentials,
  method: 'GET' | 'POST',
  path: string,
  options: { query?: Record<string, unknown>; body?: unknown } = {}
): Promise<T> {
  const qs = options.query ? buildQuery(options.query).toString() : '';
  const url = `${BASE_URL}${path}${qs ? `?${qs}` : ''}`;
  const res = await fetch(url, {
    method,
    headers: {
      'X-API-Key': creds.apiKey,
      Accept: 'application/json',
      ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: AbortSignal.timeout(15_000),
  });

  // 401 (invalid/revoked API key) and 429 (rate-limited) are distinct
  // failure modes with distinct remediations - grouping them under one
  // generic auth-error class hides a transient rate limit behind a message
  // that reads like a bad/expired key.
  if (res.status === 401) {
    throw new UniFiAuthError(`UniFi rejected the API key (HTTP 401): ${path}`);
  }
  if (res.status === 429) {
    throw new UniFiRateLimitError(`UniFi rate-limited the request (HTTP 429): ${path}`);
  }
  if (!res.ok) {
    throw new UniFiApiError(`UniFi ${path} failed: HTTP ${res.status}`, res.status);
  }
  return (await res.json()) as T;
}

async function doGet<T>(
  creds: UniFiCredentials,
  path: string,
  query?: Record<string, unknown>
): Promise<T> {
  return request<T>(creds, 'GET', path, { query });
}

async function doPost<T>(creds: UniFiCredentials, path: string, body: unknown): Promise<T> {
  return request<T>(creds, 'POST', path, { body });
}

// ---------------------------------------------------------------------
// Sites
// ---------------------------------------------------------------------

/** GET /v1/sites - all sites (from hosts running the UniFi Network application) visible to this API key's UI.com account. */
export async function listSites(
  creds: UniFiCredentials,
  params: ListSitesParams = {}
): Promise<PagedResponse<UniFiSite>> {
  return doGet(creds, '/v1/sites', { ...params });
}

// ---------------------------------------------------------------------
// Hosts
// ---------------------------------------------------------------------

/** GET /v1/hosts - all hosts (consoles / network servers) associated with this API key's UI.com account. */
export async function listHosts(
  creds: UniFiCredentials,
  params: ListHostsParams = {}
): Promise<PagedResponse<UniFiHost>> {
  return doGet(creds, '/v1/hosts', { ...params });
}

/** GET /v1/hosts/{id} - detailed information about a specific host. */
export async function getHost(creds: UniFiCredentials, id: string): Promise<SingleResponse<UniFiHost>> {
  return doGet(creds, `/v1/hosts/${encodeURIComponent(id)}`);
}

// ---------------------------------------------------------------------
// Devices
// ---------------------------------------------------------------------

/** GET /v1/devices - UniFi devices managed by hosts this API key's account owns or super-admins, grouped by host. */
export async function listDevices(
  creds: UniFiCredentials,
  params: ListDevicesParams = {}
): Promise<PagedResponse<UniFiDeviceHostGroup>> {
  const { hostIds, ...rest } = params;
  return doGet(creds, '/v1/devices', { 'hostIds[]': hostIds, ...rest });
}

// ---------------------------------------------------------------------
// ISP Metrics - WAN/ISP health and traffic. 5-minute intervals are kept for
// at least 24h, 1-hour intervals for at least 30 days.
// ---------------------------------------------------------------------

/** GET /v1/isp-metrics/{type} - ISP metrics for every site linked to this API key's account. */
export async function getIspMetrics(
  creds: UniFiCredentials,
  type: '5m' | '1h',
  params: GetIspMetricsParams = {}
): Promise<SingleResponse<IspMetricEntry[]> & { data: IspMetricEntry[] }> {
  return doGet(creds, `/v1/isp-metrics/${encodeURIComponent(type)}`, { ...params });
}

/** POST /v1/isp-metrics/{type}/query - ISP metrics scoped to specific host/site pairs and time ranges. Read-only despite the verb: a filtered query, not a mutation. */
export async function queryIspMetrics(
  creds: UniFiCredentials,
  type: '5m' | '1h',
  params: QueryIspMetricsParams
): Promise<SingleResponse<QueryIspMetricsResult>> {
  return doPost(creds, `/v1/isp-metrics/${encodeURIComponent(type)}/query`, params);
}

// ---------------------------------------------------------------------
// SD-WAN Configs
// ---------------------------------------------------------------------

/** GET /v1/sd-wan-configs - all SD-WAN configurations associated with this API key's account. */
export async function listSdWanConfigs(
  creds: UniFiCredentials
): Promise<SingleResponse<UniFiSdWanConfigSummary[]> & { data: UniFiSdWanConfigSummary[] }> {
  return doGet(creds, '/v1/sd-wan-configs');
}

/** GET /v1/sd-wan-configs/{id} - full topology (hubs, spokes, routes, settings) for one SD-WAN configuration. */
export async function getSdWanConfig(
  creds: UniFiCredentials,
  id: string
): Promise<SingleResponse<UniFiSdWanConfig>> {
  return doGet(creds, `/v1/sd-wan-configs/${encodeURIComponent(id)}`);
}

/** GET /v1/sd-wan-configs/{id}/status - deployment status (progress, errors, per-hub/spoke WAN health) for one SD-WAN configuration. */
export async function getSdWanConfigStatus(
  creds: UniFiCredentials,
  id: string
): Promise<SingleResponse<UniFiSdWanConfigStatus>> {
  return doGet(creds, `/v1/sd-wan-configs/${encodeURIComponent(id)}/status`);
}

// ---------------------------------------------------------------------
// Network Integration API, via the Site Manager cloud connector.
//
//   GET /v1/connector/consoles/{consoleId}/proxy/network/integration/v1/<resource>
//
// The connector forwards to the console's local API, so this is deliberately
// NOT a generic proxy: only the fixed resources below, only GET, no body, and
// the ids are validated so they cannot change the path. It authenticates with
// the separate Network key, never the Site Manager key.
// ---------------------------------------------------------------------

export const NETWORK_NOT_CONFIGURED =
  'UniFi Network tools are not configured: no Network API key (set UNIFI_NETWORK_API_KEY, or in gateway mode the gateway must send X-UniFi-Network-Api-Key).';

export const NETWORK_RESOURCES = {
  sites: { path: (_s: string) => '/sites', needsSite: false },
  firewallPolicies: { path: (s: string) => `/sites/${s}/firewall/policies`, needsSite: true },
  firewallZones: { path: (s: string) => `/sites/${s}/firewall/zones`, needsSite: true },
  networks: { path: (s: string) => `/sites/${s}/networks`, needsSite: true },
  wifiBroadcasts: { path: (s: string) => `/sites/${s}/wifi/broadcasts`, needsSite: true },
  devices: { path: (s: string) => `/sites/${s}/devices`, needsSite: true },
  aclRules: { path: (s: string) => `/sites/${s}/acl-rules`, needsSite: true },
} as const;

export type NetworkResource = keyof typeof NETWORK_RESOURCES;

const CONSOLE_ID_RE = /^[A-Za-z0-9:_-]{1,128}$/;
const SITE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface NetworkGetParams {
  consoleId: unknown;
  siteId?: unknown;
  offset?: unknown;
  limit?: unknown;
}

function checkPage(name: string, value: unknown, min: number, max: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new UniFiInputError(`${name} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

/**
 * GET one of the fixed Network Integration resources. Method is hard-coded to
 * GET and there is no body parameter. Ids are validated and inserted
 * literally (no percent-encoding), so a ':' in a console id stays a ':'.
 */
export async function networkGet<T = unknown>(
  creds: UniFiCredentials,
  resource: NetworkResource,
  params: NetworkGetParams
): Promise<T> {
  const apiKey = creds.networkApiKey;
  if (!apiKey) throw new UniFiInputError(NETWORK_NOT_CONFIGURED);
  const def = NETWORK_RESOURCES[resource];

  if (typeof params.consoleId !== 'string' || !CONSOLE_ID_RE.test(params.consoleId)) {
    throw new UniFiInputError('consoleId is invalid: use the host id from unifi_list_hosts (letters, digits, ":", "_", "-").');
  }
  let resourcePath: string;
  if (def.needsSite) {
    if (typeof params.siteId !== 'string' || !SITE_ID_RE.test(params.siteId)) {
      throw new UniFiInputError('siteId is invalid: use a site id from unifi_network_list_sites (letters, digits, "_", "-").');
    }
    resourcePath = def.path(params.siteId);
  } else {
    resourcePath = def.path('');
  }
  const offset = checkPage('offset', params.offset, 0, Number.MAX_SAFE_INTEGER);
  const limit = checkPage('limit', params.limit, 1, 200);

  const qs = buildQuery({ offset, limit }).toString();
  const url =
    `${BASE_URL}/v1/connector/consoles/${params.consoleId}/proxy/network/integration/v1${resourcePath}` +
    (qs ? `?${qs}` : '');
  const res = await fetch(url, {
    method: 'GET',
    headers: { 'X-API-Key': apiKey, Accept: 'application/json' },
    signal: AbortSignal.timeout(15_000),
  });

  if (res.status === 401) {
    throw new UniFiAuthError('UniFi rejected the Network API key (HTTP 401). Check that it is a valid, unrevoked key.');
  }
  if (res.status === 403) {
    throw new UniFiForbiddenError(
      'UniFi refused the request (HTTP 403): the Network API key lacks the UniFi Applications (Network) permission for this console or site.'
    );
  }
  if (res.status === 429) {
    throw new UniFiRateLimitError('UniFi rate-limited the request (HTTP 429). Retry shortly.');
  }
  if (!res.ok) {
    throw new UniFiApiError(`UniFi Network request failed: HTTP ${res.status}`, res.status);
  }
  return (await res.json()) as T;
}
