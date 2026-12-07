// @ts-check
import { validateOutboundUrl } from '../../shared/ssrf-guard.js';

/**
 * Strips HTML tags and scripts/styles into compact readable text.
 *
 * @param {string} html
 * @returns {string}
 */
function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Builds the SSRF-protected `fetch_url` tool.
 *
 * @returns {import('./fs-tools.js').FolderToolDefinition[]}
 */
export function createWebTools() {
  return [
    {
      name: 'fetch_url',
      category: 'web',
      requiredScope: 'folder:read',
      description: 'Fetch a public http/https URL with SSRF protection and extract readable text.',
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          maxChars: { type: 'number' },
        },
        required: ['url'],
      },
      handler: async (args) => {
        const rawUrl = String(args.url || '').trim();
        const check = await validateOutboundUrl(rawUrl);
        if (!check.ok) {
          throw new Error(check.reason);
        }
        const maxChars = Math.min(64_000, Math.max(500, Number(args.maxChars) || 16_000));
        const res = await fetch(check.url.toString(), {
          redirect: 'manual',
          headers: { 'user-agent': 'local-mcp-folder/0.5' },
          signal: AbortSignal.timeout(15_000),
        });
        const contentType = res.headers.get('content-type') || '';
        const body = await res.text();
        const text = contentType.includes('text/html') ? htmlToText(body) : body;
        return {
          url: check.url.toString(),
          status: res.status,
          contentType,
          text: text.slice(0, maxChars),
          truncated: text.length > maxChars,
        };
      },
    },
  ];
}
