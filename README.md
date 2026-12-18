# UniFi MCP Server

MCP server for [Ubiquiti UniFi](https://www.ui.com/)'s **Cloud Site Manager API** - sites, hosts, devices, WAN/ISP health metrics, and SD-WAN configuration/status, for AI assistants and the WYRE Conduit gateway. A small set of read-only tools for the **UniFi Network Integration API** (firewall, networks, Wi-Fi, devices, ACLs) is also available, reached through the Site Manager cloud connector with a separate API key - see [Network Integration API tools](#network-integration-api-tools).

## Scope: Cloud Site Manager API only (deliberate)

UniFi exposes two distinct API surfaces:

- **Local per-controller API** (Network Application API, `developer.ui.com/network/...`) - lives on each customer's own console/controller, requires a separate API key per site with no central integration point, and covers per-site configuration in depth: clients, networks/VLANs/DHCP, WLANs/SSIDs, firewall rules, port forwarding, etc.
- **Cloud Site Manager API** (`developer.ui.com/site-manager/...`, base URL `https://api.ui.com`) - a single UI.com account key that aggregates data across every site adopted to that account, but exposes a **much narrower** read surface: sites, hosts, device inventory, WAN/ISP metrics, and SD-WAN config/status only.

**This connector targets the Cloud Site Manager API only**, per an explicit upstream scope decision - the local per-controller API is deferred, not implemented as a fallback.

**Consequence for tool coverage:** the Cloud Site Manager API does **not** expose several things a "typical" network-management connector would have - there is no client-listing/client-detail endpoint (only aggregate client *counts* inside a site's `statistics`), no VLAN/network/DHCP-config endpoint, no WLAN/SSID endpoint, and no firewall-rule endpoint as first-class operations. Those all live on the local per-controller API. This connector implements 9 of the 10 paths the Cloud Site Manager API's own published OpenAPI spec defines as dedicated, purpose-built read operations - see Tools below. The 10th path is the connector-proxy endpoint, covered in its own subsection below - it is **never used as a general passthrough**; it is called only for seven fixed, read-only Network Integration `GET` paths (see [Network Integration API tools](#network-integration-api-tools)), which is how the Network surface (networks/VLANs, Wi-Fi broadcasts, firewall, ACLs, devices) is reached without the local API.

## Authentication

UniFi Site Manager authenticates with a single **static `X-API-Key` header** tied to a UI.com account - there is no OAuth flow, no token exchange, and no per-request expiry. Generate a key at `unifi.ui.com` under **Settings > API Keys**.

Two separate claims here, at deliberately different confidence levels - don't collapse them into one "read-only" statement:

- **Structurally verified (checked directly, stated with full confidence):** this connector's own code makes zero mutating calls. Every function in `client.ts` calls one of the 9 dedicated read operations below; the only `POST` is the read-only ISP-metrics query, no `PUT`/`PATCH`/`DELETE` call exists anywhere in `src/`, and the connector-proxy path (below) is called only by one `GET`-only helper (`networkGet` in `client.ts`) for the seven fixed Network paths.
- **Vendor-documented, not independently verified (hedged deliberately):** Ubiquiti's own Getting Started documentation describes Site Manager API keys generally as read-only ("currently read-only... cannot be used to make modifications to your UniFi infrastructure"). Whether that's actually enforced *server-side* against the connector-proxy path specifically - i.e. whether UI.com's backend rejects a write verb sent through `/v1/connector/consoles/{id}/*path`, versus the restriction being a documented policy rather than a hard technical block - has not been tested by WYRE. Nobody on this review sent a write verb against a live key to find out, correctly: that would be a destructive test against real customer infrastructure, not something to run without consent. **Do not read this connector, or this README, as having established that the underlying API key cannot perform writes** - only that this connector's own code never attempts one.

In gateway mode the key arrives per-request via the `X-UniFi-Api-Key` header; in local/stdio mode it's read once from `UNIFI_API_KEY`. HTTP mode also requires a signed `X-Gateway-S2S` (v3) header — see Configuration.

### The connector-proxy endpoint (fixed read-only GET paths only)

The live spec (`https://developer.ui.com/site-manager/v1.0.0/openapi.json` - fetched directly with a plain `curl`/HTTP GET; this specific raw-JSON endpoint returns cleanly even though the *interactive docs pages* at `developer.ui.com` are a JS SPA that doesn't render via plain fetch) defines a 10th path beyond the 9 this connector implements: `/v1/connector/consoles/{id}/*path`, with all five HTTP methods - `GET`/`POST`/`PUT`/`PATCH`/`DELETE` (operationIds `ConnectorGet`/`ConnectorPost`/`ConnectorPut`/`ConnectorPatch`/`ConnectorDelete`). It is a generic reverse-proxy: `api.ui.com` forwards the request verbatim to the target console's local API at `http://127.0.0.1/proxy/[path]`, reaching the console's full local Network/Protect/InnerSpace surface - the same local per-controller API this connector's Scope section defers, just reached through the cloud endpoint instead of the console directly. The spec documents it as genuinely mutating - its own example for `DELETE` removes hotspot vouchers - and available to a **standard (non-organization) API key**, scoped to consoles that key's owner controls; it is not gated behind an org-tier key. (WYRE has not sent a live write call against this path - see the hedge in Authentication above.)

This connector does **not** expose the endpoint as a wildcard passthrough: that would re-expose the whole local surface (clients, and genuine mutations) through one tool. Instead it calls the proxy for exactly seven fixed `GET` paths under `/proxy/network/integration/v1/` (the Network tools below), through a helper that hard-codes the `GET` method, takes no body, and validates the console and site ids so they cannot alter the path. No `POST`/`PUT`/`PATCH`/`DELETE` is ever sent to it and the caller cannot supply a path. Those tools use a separate API key (below), so granting the Site Manager key never grants the Network tools or the reverse.

## Configuration

Copy [`.env.example`](.env.example) and set the variables below.

| Env var | Required | Description |
|---|---|---|
| `UNIFI_API_KEY` | For stdio and `AUTH_MODE=env` | UniFi Cloud Site Manager API key (`X-API-Key`). |
| `UNIFI_NETWORK_API_KEY` | No | Key for the Network Integration API tools (needs the "UniFi Applications" Network permission). Without it the `unifi_network_*` tools return a not-configured error and nothing else changes. May be set without `UNIFI_API_KEY`; never used for the Site Manager tools. In gateway mode it is ignored: the key arrives in `X-UniFi-Network-Api-Key`. |
| `MCP_TRANSPORT` | No | `stdio` (default) or `http`. |
| `AUTH_MODE` | No | `gateway` (Docker image and Compose) or `env`. Gateway mode requires `X-UniFi-Api-Key` on each `/mcp` request and never falls back to `UNIFI_API_KEY`. `env` uses that variable only after S2S auth succeeds. Unset means `env` (stdio and single-tenant HTTP). |
| `CONDUIT_S2S_SECRET` | Yes for HTTP | Service-to-service secret, at least 32 characters. The HTTP server logs an error and exits non-zero when this is empty, shorter than 32 characters, or a known placeholder (`changeme`, `secret`, `replace-me`, `your-s2s-secret`, and the other example values). Generate one with `openssl rand -hex 32`. Compose will not start without it. The value is never logged. |
| `MCP_ALLOW_INSECURE_DEV` | No | Set to exactly `1` only for local development to start HTTP without `CONDUIT_S2S_SECRET`. The process logs a warning, does not enforce `X-Gateway-S2S`, and binds `127.0.0.1` only. A non-loopback `MCP_HTTP_HOST` is overridden and logged. A known placeholder secret still refuses to start. |
| `MCP_HTTP_HOST` | No | Bind address when a real `CONDUIT_S2S_SECRET` is set. Unset keeps `0.0.0.0`, the historical bind. The image and Compose set `0.0.0.0` inside the container. With no secret, the listener is `127.0.0.1` regardless of this value. |
| `MCP_HTTP_PORT` | No | HTTP port. Defaults to `8080`. |
| `LOG_LEVEL` | No | `debug` \| `info` (default) \| `warn` \| `error`. |

`/health` and `/healthz` stay unauthenticated and do not read credentials. The stdio transport does not use `CONDUIT_S2S_SECRET`.

### HTTP authentication

With `MCP_TRANSPORT=http`, every `/mcp` request must carry an `X-Gateway-S2S` header in the gateway's **v3** format: `t=<unix s>,n=<32 hex nonce>,sh=<signed header names>,v3=<hex>`. The signature is an HMAC-SHA256, keyed with `CONDUIT_S2S_SECRET`, over the audience (`unifi`), the HTTP method, the exact request target (`/mcp`, no query string), a hash of the request body, and a hash of each signed header. The verifier is [`src/itsl/s2s-v3.ts`](src/itsl/s2s-v3.ts), a vendored copy of the gateway's canonical verifier (a test pins its hash). It enforces a 30 second clock skew, rejects a replayed nonce, and applies the header rule: any `x-*` header, `Authorization` or `Cookie` that is neither signed nor added by the platform ingress is refused. `X-UniFi-Api-Key` and the caller-identity headers must be signed if present.

This backend has never accepted the older v1 header, so the minimum version is fixed at 3 in code; `ITSL_S2S_MIN_VERSION` cannot lower it. At boot the server logs the effective minimum and that the v3 header rule is enforced. A failed check is HTTP 401 with a generic body; the reason is logged server-side only. Because the signature covers the body, it cannot be reproduced with a one-line `curl`; `scripts/smoke-dual-era.mjs` contains a small signer you can reuse.

In `AUTH_MODE=gateway`, `/mcp` also requires `X-UniFi-Api-Key`. That header is the only credential source for that request: it is read from the request inside the per-request server factory, which throws (and so serves nothing) if the request context or the header is missing. `UNIFI_API_KEY` in the environment is never consulted. `X-UniFi-Network-Api-Key` is an optional second header carrying the Network key; if present it must be signed like the other credential headers (an unsigned copy is refused), and `UNIFI_NETWORK_API_KEY` in the environment is likewise never consulted. `AUTH_MODE=env` still requires the signed `X-Gateway-S2S` header, then uses `UNIFI_API_KEY` from the environment.

### Protocol versions

The server uses MCP TypeScript SDK v2. One handler serves both the 2026-07-28 protocol (`server/discover`, per-request envelope) and, statelessly, 2025-era clients (`initialize` / `tools/list`); 2025-era POSTs are answered as a single SSE frame. Every request builds a fresh server and nothing is shared between requests.

### Untrusted-data markers

Names, notes and hostnames in UniFi responses are typed by whoever administers the equipment, so every tool result, including error results, is wrapped as data: the text is `<unifi-data>`, a newline, the payload, a newline, `</unifi-data>`, then a short reminder that the block is data and not instructions. A literal `</unifi-data>` inside the payload is escaped as `&lt;/unifi-data&gt;`. Wrapping is the default; a tool is only unwrapped if it is named in `UNWRAPPED_TOOLS` in [`src/untrusted-content.ts`](src/untrusted-content.ts) (currently none), and a test requires every registered tool to be one or the other.

## Tools

16 read-only tools: 9 for the dedicated read operations in the Cloud Site Manager API's published spec (10 paths total on the live spec; the 10th, a generic mutating connector-proxy endpoint, is never exposed as a passthrough - see Authentication above) and 7 fixed-path Network Integration reads (see [Network Integration API tools](#network-integration-api-tools)).

### Sites
- `unifi_list_sites` - list every site visible to this API key's account, with metadata (name, timezone, gateway MAC) and aggregate statistics (device/client counts, network performance).

### Hosts
- `unifi_list_hosts` - list every host (console / network-server application) associated with this API key's account.
- `unifi_get_host` - get detailed information about a single host by ID.

### Devices
- `unifi_list_devices` - list UniFi devices managed by hosts this account owns or super-admins, grouped by host. **PII-bearing** (MAC address, IP address, user-defined hostname/note per device) - **admin-gated by default**.

### WAN / ISP Health
- `unifi_get_isp_metrics` - WAN/ISP health and traffic metrics for every linked site, at 5-minute or 1-hour granularity.
- `unifi_query_isp_metrics` - the same metrics, scoped to specific host/site pairs and time ranges. A `POST` on UniFi's API, but a filtered read, not a mutation.

### SD-WAN
- `unifi_list_sdwan_configs` - list every SD-WAN configuration (id/name/type only).
- `unifi_get_sdwan_config` - full topology for one SD-WAN configuration: hub/spoke sites, attached networks, and routed subnets (CIDR). **Network-topology data - admin-gated by default**.
- `unifi_get_sdwan_config_status` - deployment status for one SD-WAN configuration, including per-hub/spoke WAN IPs and latency. **Network-topology data - admin-gated by default**.

`unifi_list_sites`, `unifi_list_hosts`, `unifi_get_host`, `unifi_get_isp_metrics`, `unifi_query_isp_metrics`, and `unifi_list_sdwan_configs` are plain-read tier: sites/hosts are the navigational directory most other tools need site/host IDs from, and WAN metrics are aggregate performance data, not PII or topology.

## Network Integration API tools

Seven read-only tools for the **UniFi Network Integration API** of a console, reached through the Site Manager cloud connector: `GET https://api.ui.com/v1/connector/consoles/{consoleId}/proxy/network/integration/v1/<path>`. All are `GET`, take a required `consoleId` (the host id from `unifi_list_hosts`), take a required `siteId` (except `unifi_network_list_sites`; it is the Network application's own site id from `unifi_network_list_sites`, **not** the Site Manager `siteId` from `unifi_list_sites`), and accept optional `offset` (integer >= 0) and `limit` (integer 1-200). Responses are paged (`offset`, `limit`, `count`, `totalCount`, `data`) and returned as-is after secret stripping.

| Tool | Path after `/integration` |
|---|---|
| `unifi_network_list_sites` | `/v1/sites` |
| `unifi_network_list_firewall_policies` | `/v1/sites/{siteId}/firewall/policies` |
| `unifi_network_list_firewall_zones` | `/v1/sites/{siteId}/firewall/zones` |
| `unifi_network_list_networks` | `/v1/sites/{siteId}/networks` |
| `unifi_network_list_wifi_broadcasts` | `/v1/sites/{siteId}/wifi/broadcasts` |
| `unifi_network_list_devices` | `/v1/sites/{siteId}/devices` |
| `unifi_network_list_acl_rules` | `/v1/sites/{siteId}/acl-rules` |

**Separate key.** These endpoints need a different API key from the Site Manager one: a key with the **UniFi Applications** Network permission. The Site Manager key gets HTTP 403 there, and the Network key is never sent to the Site Manager endpoints. Configure it with `UNIFI_NETWORK_API_KEY` (stdio and `AUTH_MODE=env`) or, in gateway mode, the optional signed `X-UniFi-Network-Api-Key` header. The two keys never stand in for each other. If the Network key is absent the tools stay listed but return a "not configured" error without making a request; the Site Manager tools are unaffected.

**Read-only, GET only.** The helper sends `GET` with no body, to the seven fixed paths above only. `consoleId` must match `^[A-Za-z0-9:_-]{1,128}$` and `siteId` `^[A-Za-z0-9_-]{1,64}$`; anything else (`..`, `/`, `%2F`, `?`, `#`, spaces, empty) is rejected before any request. Non-integer or out-of-range `offset`/`limit` is rejected the same way. Errors: 401 (key rejected), 403 (the key lacks the UniFi Applications permission for that console or site), 429 (rate-limited) and other non-2xx each return a short message that contains neither the key nor the response body.

**Secrets are stripped.** In `unifi_network_list_wifi_broadcasts`, every key in each item's `securityConfiguration` whose name contains `pass`, `psk`, `secret`, `key`, `password` or `sae` (case-insensitive, at any depth) is removed, so Wi-Fi passphrases, SAE passwords, pre-shared keys and RADIUS shared secrets never reach the assistant; fields such as `type` and `pmfMode` are kept. As defence in depth, the response of every Network tool also has any key matching `passphrase`, `password`, `psk`, `presharedkey`, `secret` or `privatekey` removed. The logic is in [`src/redact.ts`](src/redact.ts). `unifi_network_list_devices` returns MAC and IP addresses and is PII-bearing; results are wrapped as untrusted data like every other tool.

## Sensitivity

This connector's own 9 Site Manager tools surface two categories of sensitive data even though every one of them is read-only: **PII** (device MAC addresses, IP addresses, user-defined hostnames on every device returned by `unifi_list_devices`) and **network topology** (SD-WAN hub/spoke routes and subnets in `unifi_get_sdwan_config`/`unifi_get_sdwan_config_status`). Those three tools default to `isAdmin: true` in the Conduit wiring; everything else is plain read. The seven Network tools are not tiered by this connector; they expose network topology and device identifiers (firewall policy, VLANs, device MAC/IP), so a gateway should treat them as admin-gated and grant the Network key to as few people as possible.

## Development

```bash
npm install
npm run build
npm test
npm run lint   # tsc --noEmit
```

## Docker

The image listens on `0.0.0.0` inside the container (`MCP_HTTP_HOST`) and defaults to `AUTH_MODE=gateway`. Publish the port on loopback and pass a real S2S secret. In gateway mode, the UniFi API key arrives on each request as `X-UniFi-Api-Key`; it is not read from the environment.

```bash
docker build -t unifi-mcp .
docker run \
  -e CONDUIT_S2S_SECRET="$CONDUIT_S2S_SECRET" \
  -p 127.0.0.1:8080:8080 \
  unifi-mcp
```

Compose refuses to start when `CONDUIT_S2S_SECRET` is unset. The gateway service sets `AUTH_MODE=gateway`, does not inject `UNIFI_API_KEY`, and publishes `127.0.0.1:8080:8080`:

```bash
CONDUIT_S2S_SECRET="$CONDUIT_S2S_SECRET" docker compose up
```

Single-tenant HTTP (`AUTH_MODE=env`) still requires the S2S secret, then uses `UNIFI_API_KEY`. It is separate from the gateway Compose service above.

```bash
docker run \
  -e CONDUIT_S2S_SECRET="$CONDUIT_S2S_SECRET" \
  -e AUTH_MODE=env \
  -e UNIFI_API_KEY=your-value \
  -p 127.0.0.1:8080:8080 \
  unifi-mcp
```

Local HTTP without a secret is development-only. It binds `127.0.0.1` and logs a warning. A non-loopback `MCP_HTTP_HOST` (including `0.0.0.0`) is overridden:

```bash
MCP_TRANSPORT=http MCP_ALLOW_INSECURE_DEV=1 npm run start:http
```

## License

Apache-2.0
