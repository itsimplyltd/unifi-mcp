import type { Tool } from '@modelcontextprotocol/server';
import { NETWORK_NOT_CONFIGURED, networkGet, type NetworkResource } from '../client.js';
import { redactNetworkResponse, redactWifiBroadcasts } from '../redact.js';
import type { UniFiCredentials } from '../types.js';
import type { CallToolResult } from './types.js';
import { errorResult, textResult } from './shared.js';

const PAGING_NOTE =
  'Paged: pass offset (>= 0) and limit (1-200); the response carries offset, limit, count and totalCount, so keep paging until offset + count reaches totalCount.';
const IDS_NOTE =
  'consoleId is the host id from unifi_list_hosts (not a Site Manager siteId); siteId comes from unifi_network_list_sites (the Network application\'s own site id, NOT the Site Manager siteId from unifi_list_sites).';
const KEY_NOTE = 'Read-only (GET). Uses the separate UniFi Network API key (UniFi Applications permission), not the Site Manager key.';

const CONSOLE_ID_PROP = {
  type: 'string',
  description: 'Console (host) id from unifi_list_hosts.',
} as const;
const SITE_ID_PROP = {
  type: 'string',
  description: 'Network site id from unifi_network_list_sites (not the Site Manager siteId).',
} as const;
const OFFSET_PROP = { type: 'integer', minimum: 0, description: 'Number of items to skip (default 0).' } as const;
const LIMIT_PROP = { type: 'integer', minimum: 1, maximum: 200, description: 'Items per page (1-200).' } as const;

interface NetworkToolDef {
  name: string;
  resource: NetworkResource;
  needsSite: boolean;
  summary: string;
}

const DEFS: NetworkToolDef[] = [
  { name: 'unifi_network_list_sites', resource: 'sites', needsSite: false, summary: 'List the sites of one console\'s UniFi Network application (site id, name, internal reference).' },
  { name: 'unifi_network_list_firewall_policies', resource: 'firewallPolicies', needsSite: true, summary: 'List the firewall policies of one Network site (name, action, source/destination zones and matching, ordering).' },
  { name: 'unifi_network_list_firewall_zones', resource: 'firewallZones', needsSite: true, summary: 'List the firewall zones of one Network site and the networks assigned to each.' },
  { name: 'unifi_network_list_networks', resource: 'networks', needsSite: true, summary: 'List the networks / VLANs of one Network site (name, VLAN id, management type, DHCP and enabled state).' },
  { name: 'unifi_network_list_wifi_broadcasts', resource: 'wifiBroadcasts', needsSite: true, summary: 'List the Wi-Fi broadcasts (SSIDs) of one Network site: name, enabled state, network, security type and settings. Wi-Fi passphrases, passwords, pre-shared keys and RADIUS secrets are removed from the result.' },
  { name: 'unifi_network_list_devices', resource: 'devices', needsSite: true, summary: 'List the adopted devices of one Network site (name, model, MAC and IP address, state, firmware, features). PII-bearing (MAC and IP addresses).' },
  { name: 'unifi_network_list_acl_rules', resource: 'aclRules', needsSite: true, summary: 'List the access-control (ACL) rules of one Network site.' },
];

export const NETWORK_TOOLS: Tool[] = DEFS.map((d) => ({
  name: d.name,
  description: `${d.summary} ${KEY_NOTE} ${PAGING_NOTE} ${IDS_NOTE}`,
  inputSchema: {
    type: 'object',
    properties: {
      consoleId: CONSOLE_ID_PROP,
      ...(d.needsSite ? { siteId: SITE_ID_PROP } : {}),
      offset: OFFSET_PROP,
      limit: LIMIT_PROP,
    },
    required: d.needsSite ? ['consoleId', 'siteId'] : ['consoleId'],
  },
}));

const BY_NAME = new Map(DEFS.map((d) => [d.name, d]));
export function isNetworkTool(name: string): boolean {
  return BY_NAME.has(name);
}

export async function handleNetworkTool(
  name: string,
  args: Record<string, unknown>,
  creds: UniFiCredentials | null
): Promise<CallToolResult> {
  const def = BY_NAME.get(name);
  if (!def) return errorResult(`Unknown tool: ${name}`);
  // No fallback to the Site Manager key: a missing Network key is an error.
  if (!creds?.networkApiKey) return errorResult(NETWORK_NOT_CONFIGURED);

  try {
    const raw = await networkGet(creds, def.resource, {
      consoleId: args.consoleId,
      siteId: args.siteId,
      offset: args.offset,
      limit: args.limit,
    });
    const scrubbed = def.resource === 'wifiBroadcasts' ? redactWifiBroadcasts(raw) : raw;
    return textResult(redactNetworkResponse(scrubbed));
  } catch (err) {
    return errorResult((err as Error).message);
  }
}
