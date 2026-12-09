// @ts-check
import { pinnedFetch } from '../../shared/ssrf-guard.js';

/**
 * Linear-time removal of `<tagName ...>...</tagName>` blocks without backtracking ReDoS.
 *
 * @param {string} html
 * @param {string} tagName
 * @returns {string}
 */
function stripHtmlBlockTag(html, tagName) {
  const lower = html.toLowerCase();
  const openToken = `<${tagName}`;
  const closeToken = `</${tagName}>`;
  let out = '';
  let cursor = 0;
  while (cursor < html.length) {
    const start = lower.indexOf(openToken, cursor);
    if (start === -1) {
      out += html.slice(cursor);
      break;
    }
    const nextChar = lower[start + openToken.length] || '';
    if (nextChar && !/[\s>/]/.test(nextChar)) {
      out += html.slice(cursor, start + openToken.length);
      cursor = start + openToken.length;
      continue;
    }
    out += html.slice(cursor, start) + ' ';
    const end = lower.indexOf(closeToken, start + openToken.length);
    if (end === -1) {
      break;
    }
    cursor = end + closeToken.length;
  }
  return out;
}

/**
 * Strips HTML tags and scripts/styles into compact readable text.
 *
 * @param {string} html
 * @returns {string}
 */
function htmlToText(html) {
  const withoutScripts = stripHtmlBlockTag(html, 'script');
  const withoutStyles = stripHtmlBlockTag(withoutScripts, 'style');
  return withoutStyles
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
        const text = res.contentType.toLowerCase().includes('text/html') ? htmlToText(bodyStr) : bodyStr;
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
