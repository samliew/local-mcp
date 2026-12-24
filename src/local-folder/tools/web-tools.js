// @ts-check
import crypto from 'node:crypto';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import TurndownService from 'turndown';
// @ts-expect-error — turndown-plugin-gfm ships no TypeScript declaration file
import turndownPluginGfm from 'turndown-plugin-gfm';
import { z } from 'zod';
import { pinnedFetch } from '../../shared/ssrf-guard.js';
import { LruCache } from '../perf.js';

const FETCH_FRESH_MS = 60_000;

const turndown = new TurndownService({
  headingStyle: 'atx',
  codeBlockStyle: 'fenced',
  bulletListMarker: '-',
});
const gfmPlugin = /** @type {{ gfm?: Parameters<TurndownService['use']>[0] }} */ (
  /** @type {unknown} */ (turndownPluginGfm)
).gfm;
if (typeof gfmPlugin === 'function') {
  turndown.use(gfmPlugin);
}
turndown.remove(['script', 'style', 'noscript', 'template']);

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
 * Extracts clean Markdown (or plain text) from an HTML document using
 * `linkedom`, `@mozilla/readability`, and `turndown`, falling back to `htmlToText`
 * if DOM/article parsing yields no content.
 *
 * @param {string} html
 * @param {{ format?: 'markdown' | 'text' }} [options]
 * @returns {{ title: string | null, text: string }}
 */
export function extractReadableContent(html, options = {}) {
  const format = options.format === 'text' ? 'text' : 'markdown';
  try {
    const cleanedHtml = stripHtmlBlockTag(stripHtmlBlockTag(html, 'script'), 'style');
    const { document } = parseHTML(cleanedHtml);
    const parsed = new Readability(/** @type {Document} */ (/** @type {unknown} */ (document))).parse();
    if (format === 'text') {
      const plain = (parsed?.textContent || htmlToText(cleanedHtml)).replace(/\n{3,}/g, '\n\n').trim();
      return { title: parsed?.title || null, text: plain };
    }
    const targetHtml = parsed?.content || document.body?.innerHTML || cleanedHtml;
    const markdown = turndown
      .turndown(targetHtml)
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (markdown) {
      return { title: parsed?.title || null, text: markdown };
    }
  } catch {
    // Fall back to linear HTML text extraction on malformed documents.
  }
  return { title: null, text: htmlToText(html) };
}

/**
 * Builds the SSRF-protected `fetch_url` tool.
 *
 * @param {{ fetchFn?: typeof pinnedFetch, ttlMs?: number }} [options]
 * @returns {import('./fs-tools.js').FolderToolDefinition[]}
 */
export function createWebTools(options = {}) {
  const doFetch = options.fetchFn ?? pinnedFetch;
  const freshMs = options.ttlMs ?? FETCH_FRESH_MS;
  const etagFetchCache = new LruCache(50);
  return [
    {
      name: 'fetch_url',
      category: 'web',
      requiredScope: 'folder:read',
      description: 'Fetch a public http/https URL with SSRF protection and extract readable Markdown or text.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      zodSchema: z.object({
        url: z.string().min(1),
        format: z.enum(['markdown', 'text', 'raw']).optional(),
        maxChars: z.number().int().min(500).max(64_000).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          format: { type: 'string', enum: ['markdown', 'text', 'raw'] },
          maxChars: { type: 'number' },
        },
        required: ['url'],
      },
      handler: async (args, ctx) => {
        const rawUrl = String(args.url || '').trim();
        const format = args.format === 'text' || args.format === 'raw' ? args.format : 'markdown';
        const maxChars = Math.min(64_000, Math.max(500, Number(args.maxChars) || 16_000));
        let safeUrlKey = rawUrl.replace(/([?#]).*$/, '');
        try {
          const parsedUrl = new URL(rawUrl);
          if (parsedUrl.search) {
            const qHash = crypto.createHash('sha256').update(parsedUrl.search).digest('hex').slice(0, 12);
            safeUrlKey = `${parsedUrl.origin}${parsedUrl.pathname}?h=${qHash}`;
          } else {
            safeUrlKey = `${parsedUrl.origin}${parsedUrl.pathname}`;
          }
        } catch {
          // Keep fragment/query stripped fallback key.
        }
        const cacheKey = `${safeUrlKey}|${format}|${maxChars}`;
        const cached = /** @type {{ at: number, etag?: string, out: Record<string, unknown> } | undefined} */ (
          etagFetchCache.get(cacheKey)
        );
        if (cached && Date.now() - cached.at <= freshMs) {
          return { ...cached.out, cached: true };
        }
        /** @type {Record<string, string>} */
        const headers = { 'user-agent': 'local-mcp-folder/0.5' };
        if (cached?.etag) {
          headers['if-none-match'] = cached.etag;
        }
        const res = await doFetch(rawUrl, {
          maxBytes: 2 * 1024 * 1024,
          timeoutMs: 15_000,
          maxRedirects: 3,
          headers,
          signal: ctx?.signal,
        });
        if (res.status === 304 && cached) {
          const refreshed = { at: Date.now(), etag: res.etag ?? cached.etag, out: cached.out };
          etagFetchCache.set(cacheKey, refreshed);
          return { ...cached.out, cached: true, revalidated: true };
        }
        const bodyStr = res.body.toString('utf8');
        const isHtml = res.contentType.toLowerCase().includes('text/html');
        let title = null;
        let text = bodyStr;
        if (isHtml && format !== 'raw') {
          const extracted = extractReadableContent(bodyStr, { format });
          title = extracted.title;
          text = extracted.text;
        }
        const out = {
          url: res.finalUrl,
          status: res.status,
          contentType: res.contentType,
          ...(title ? { title } : {}),
          format,
          text: text.slice(0, maxChars),
          truncated: text.length > maxChars,
        };
        if (res.status === 200) {
          etagFetchCache.set(cacheKey, { at: Date.now(), etag: res.etag, out });
        }
        return out;
      },
    },
  ];
}
