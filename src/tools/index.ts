import type { Tool } from '@modelcontextprotocol/server';
import { SITE_TOOLS, handleSiteTool, isSiteTool } from './sites.js';
import { HOST_TOOLS, handleHostTool, isHostTool } from './hosts.js';
import { DEVICE_TOOLS, handleDeviceTool, isDeviceTool } from './devices.js';
import { ISP_METRICS_TOOLS, handleIspMetricsTool, isIspMetricsTool } from './isp-metrics.js';
import { SDWAN_TOOLS, handleSdWanTool, isSdWanTool } from './sdwan.js';
import { errorResult } from './shared.js';
import { wrapToolResult } from '../untrusted-content.js';
import type { UniFiCredentials } from '../types.js';
import type { CallToolResult } from './types.js';

export const ALL_TOOLS: Tool[] = [...SITE_TOOLS, ...HOST_TOOLS, ...DEVICE_TOOLS, ...ISP_METRICS_TOOLS, ...SDWAN_TOOLS];

const KNOWN_TOOLS = new Set(ALL_TOOLS.map((t) => t.name));

async function route(name: string, args: Record<string, unknown>, creds: UniFiCredentials | null): Promise<CallToolResult> {
  if (isSiteTool(name)) return handleSiteTool(name, args, creds);
  if (isHostTool(name)) return handleHostTool(name, args, creds);
  if (isDeviceTool(name)) return handleDeviceTool(name, args, creds);
  if (isIspMetricsTool(name)) return handleIspMetricsTool(name, args, creds);
  if (isSdWanTool(name)) return handleSdWanTool(name, args, creds);
  return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true };
}

/**
 * Runs one tool call and marks the result (success or error) as untrusted
 * data. `creds` is passed explicitly, never read from module or process state
 * here, so a call can only ever use the credentials its own request carried.
 */
export async function dispatchToolCall(
  name: string,
  args: Record<string, unknown>,
  creds: UniFiCredentials | null,
): Promise<CallToolResult> {
  let result: CallToolResult;
  try {
    result = await route(name, args, creds);
  } catch (err) {
    result = errorResult((err as Error).message);
  }
  // An unknown tool name is our own message, not UniFi data.
  return KNOWN_TOOLS.has(name) ? wrapToolResult(name, result) : result;
}
