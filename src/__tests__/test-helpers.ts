import type { CallToolResult } from '../tools/types.js';

/** Extracts the text of the first content block, failing loudly if it isn't text. */
export function textOf(result: CallToolResult): string {
  const block = result.content?.[0];
  if (!block || block.type !== 'text') {
    throw new Error(`Expected a text content block, got: ${JSON.stringify(block)}`);
  }
  return block.text;
}

/** Builds a Response whose body is JSON, matching UniFi's response shape. */
export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** Removes the untrusted-data wrapper from a tool result's text, returning the payload. */
export function stripWrapper(text: string): string {
  const open = /^<unifi-data[^>\n]*>\n/.exec(text);
  if (!open) throw new Error(`Result text is not wrapped: ${text.slice(0, 60)}`);
  const end = text.indexOf('\n</unifi-data>');
  if (end === -1) throw new Error('Result text has no closing data tag');
  return text.slice(open[0].length, end);
}
