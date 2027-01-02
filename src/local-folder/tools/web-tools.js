// @ts-check
import crypto from 'node:crypto';

import { z } from 'zod';
import { pinnedFetch } from '../../shared/ssrf-guard.js';
import { createSessionNonce, wrapUntrustedContent } from '../../shared/untrusted-content.js';
import { LruCache } from '../perf.js';

const FETCH_FRESH_MS = 60_000;

import { createRequire } from 'node:module';

const _require = createRequire(import.meta.url);
/** @type {{ Readability: typeof import('@mozilla/readability').Readability, parseHTML: typeof import('linkedom').parseHTML, turndown: import('turndown') } | null} */
let _webLibs = null;

function getWebLibs() {
  if (_webLibs) return _webLibs;
  const { Readability } = _require('@mozilla/readability');
  const { parseHTML } = _require('linkedom');
  const TurndownService = _require('turndown');
  const turndownPluginGfm = _require('turndown-plugin-gfm');
  const TdCtor = TurndownService.default ?? TurndownService;
  const td = new TdCtor({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    bulletListMarker: '-',
  });
  const gfmPlugin = /** @type {{ gfm?: Parameters<import('turndown')['use']>[0] }} */ (
    /** @type {unknown} */ (turndownPluginGfm.default ?? turndownPluginGfm)
  ).gfm;
  if (typeof gfmPlugin === 'function') {
    td.use(gfmPlugin);
  }
  td.remove(['script', 'style', 'noscript', 'template']);
  _webLibs = { Readability, parseHTML, turndown: td };
  return _webLibs;
}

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
 * Strips HTML tags and scripts/styles into compact readable text in linear O(N) time.
 *
 * @param {string} html
 * @returns {string}
 */
function htmlToText(html) {
  const withoutScripts = stripHtmlBlockTag(html, 'script');
  const withoutStyles = stripHtmlBlockTag(withoutScripts, 'style');
  let out = '';
  let inTag = false;
  let lastSpace = true;
  for (let i = 0; i < withoutStyles.length; i += 1) {
    const ch = withoutStyles[i];
    if (ch === '<') {
      inTag = true;
      if (!lastSpace) {
        out += ' ';
        lastSpace = true;
      }
      continue;
    }
    if (ch === '>') {
      if (inTag) {
        inTag = false;
        if (!lastSpace) {
          out += ' ';
          lastSpace = true;
        }
        continue;
      }
    }
    if (inTag) continue;
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f') {
      if (!lastSpace) {
        out += ' ';
        lastSpace = true;
      }
    } else {
      out += ch;
      lastSpace = false;
    }
  }
  return out.trim();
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
    const { Readability, parseHTML, turndown } = getWebLibs();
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
        max_chars: z.number().int().min(500).max(64_000).optional(),
      }),
      inputSchema: {
        type: 'object',
        properties: {
          url: { type: 'string' },
          format: { type: 'string', enum: ['markdown', 'text', 'raw'] },
          max_chars: { type: 'number' },
        },
        required: ['url'],
      },
      handler: async (args, ctx) => {
        const rawUrl = String(args.url || '').trim();
        const format = args.format === 'text' || args.format === 'raw' ? args.format : 'markdown';
        const maxChars = Math.min(64_000, Math.max(500, Number(args.max_chars) || 16_000));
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
        const cached =
          /** @type {{ at: number, etag?: string, base: Record<string, unknown>, rawText: string } | undefined} */ (
            etagFetchCache.get(cacheKey)
          );
        const sessionNonce =
          typeof ctx?.sessionNonce === 'string' && ctx.sessionNonce.trim()
            ? ctx.sessionNonce.trim()
            : createSessionNonce();
        /**
         * @param {Record<string, unknown>} base
         * @param {string} rawText
         * @param {Record<string, unknown>} [extra]
         */
        const buildWrappedResponse = (base, rawText, extra = {}) => ({
          ...base,
          text: wrapUntrustedContent(rawText, {
            source: 'fetch_url',
            nonce: sessionNonce,
            url: typeof base.url === 'string' ? base.url : rawUrl,
          }),
          ...extra,
        });
        if (cached && Date.now() - cached.at <= freshMs) {
          return buildWrappedResponse(cached.base, cached.rawText, { cached: true });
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
          const refreshed = {
            at: Date.now(),
            etag: res.etag ?? cached.etag,
            base: cached.base,
            rawText: cached.rawText,
          };
          etagFetchCache.set(cacheKey, refreshed);
          return buildWrappedResponse(cached.base, cached.rawText, { cached: true, revalidated: true });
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
        const rawText = text.slice(0, maxChars);
        const base = {
          url: res.finalUrl,
          status: res.status,
          contentType: res.contentType,
          ...(title ? { title } : {}),
          format,
          truncated: text.length > maxChars,
        };
        if (res.status === 200) {
          etagFetchCache.set(cacheKey, { at: Date.now(), etag: res.etag, base, rawText });
        }
        return buildWrappedResponse(base, rawText);
      },
    },
  ];
}
