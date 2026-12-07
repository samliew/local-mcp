// @ts-check
import { pinnedFetch } from '../../shared/ssrf-guard.js';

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
        const maxChars = Math.min(64_000, Math.max(500, Number(args.maxChars) || 16_000));
        const res = await pinnedFetch(rawUrl, {
          maxBytes: 2 * 1024 * 1024,
          timeoutMs: 15_000,
          maxRedirects: 3,
          headers: { 'user-agent': 'local-mcp-folder/0.5' },
        });
        const bodyStr = res.body.toString('utf8');
        const text = res.contentType.includes('text/html') ? htmlToText(bodyStr) : bodyStr;
        return {
          url: res.finalUrl,
          status: res.status,
          contentType: res.contentType,
          text: text.slice(0, maxChars),
          truncated: text.length > maxChars,
        };
      },
    },
  ];
}
