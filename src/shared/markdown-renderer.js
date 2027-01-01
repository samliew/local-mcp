// @ts-check
import { renderTableWrapHtml } from './dashboard-icons.js';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { escapeHtml } from './audit-formatter.js';

/**
 * @typedef {Object} MarkdownHeading
 * @property {number} level - Heading level 1..6.
 * @property {string} text - Plain heading text (inline Markdown stripped).
 * @property {string} id - Unique GitHub-compatible anchor slug.
 */

/**
 * @typedef {Object} RenderedMarkdown
 * @property {string} html
 * @property {MarkdownHeading[]} headings
 */

/**
 * @typedef {Object} MarkdownRenderOptions
 * @property {string} [repoBaseUrl] - Optional GitHub repository base URL used to rewrite relative repo file/folder links.
 * @property {string} [repoBranch] - Optional Git branch/ref for rewritten GitHub links (default `'main'`).
 */

/** @type {Map<string, { mtimeMs: number, html: string, headings: MarkdownHeading[] }>} */
const readmeCache = new Map();

/**
 * Strips inline Markdown syntax from heading text so anchor slugs and TOC labels
 * match GitHub's plain-text heading rendering.
 *
 * @param {string} raw
 * @returns {string}
 */
function stripInlineMarkdown(raw) {
  return String(raw ?? '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(~~)(.*?)\1/g, '$2')
    .replace(/(?<!\\)\*([^*]+)\*/g, '$1')
    .replace(/(?<![A-Za-z0-9_])_([^_]+)_(?![A-Za-z0-9_])/g, '$1')
    .replace(/\\([\\`*_{}[\]()#+\-.!])/g, '$1')
    .trim();
}

/**
 * Generates a GitHub-compatible heading anchor slug.
 * When `seen` is provided, duplicate slugs receive `-1`, `-2`, … suffixes.
 *
 * @param {string} text
 * @param {Map<string, number>} [seen]
 * @returns {string}
 */
export function slugifyHeading(text, seen) {
  const plain = stripInlineMarkdown(text);
  const base =
    plain
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s-]/gu, '')
      .replace(/\s/g, '-') || 'section';

  if (!seen) return base;
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? base : `${base}-${count}`;
}

/**
 * Validates that a Markdown link href is safe to emit in `<a href="...">`.
 * Allows `http:`, `https:`, `#anchor`, and relative paths; blocks `javascript:`,
 * `data:`, `vbscript:`, and other dangerous URI schemes.
 *
 * @param {string} rawHref
 * @returns {string | null}
 */
function sanitizeHref(rawHref) {
  const trimmed = String(rawHref ?? '').trim();
  if (!trimmed) return null;
  // Strip ASCII control chars & whitespace when checking scheme to prevent bypasses
  const compact = trimmed.replace(/[\u0000-\u0020]+/g, '');
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(compact)) {
    if (!/^https?:/i.test(compact)) return null;
  }
  if (compact.startsWith('//')) return null;
  return trimmed;
}

/**
 * Rewrites relative repository file/folder links (e.g. `spec/architecture.md`, `spec/`, `LICENCE`)
 * to GitHub `blob`/`tree` URLs when `options.repoBaseUrl` is configured.
 * Leaves `#anchors`, absolute `http(s):` URLs, and root-relative `/...` dashboard links untouched.
 *
 * @param {string} safeHref
 * @param {MarkdownRenderOptions} [options]
 * @returns {string}
 */
function resolveRelativeHref(safeHref, options) {
  const repoBase = typeof options?.repoBaseUrl === 'string' ? options.repoBaseUrl.trim().replace(/\/+$/, '') : '';
  if (!repoBase) return safeHref;
  if (/^(?:https?:\/\/|#|\/)/i.test(safeHref)) return safeHref;

  const parts = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(safeHref);
  const rawPath = parts?.[1] ?? safeHref;
  const query = parts?.[2] ?? '';
  const hash = parts?.[3] ?? '';
  const isDir = rawPath.endsWith('/');
  const normalized = path.posix.normalize(rawPath).replace(/^\/+/, '').replace(/\/+$/, '');
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    return safeHref;
  }

  const branch = encodeURIComponent(
    (typeof options?.repoBranch === 'string' ? options.repoBranch.trim() : '') || 'main'
  );
  const kind = isDir ? 'tree' : 'blob';
  return `${repoBase}/${kind}/${branch}/${normalized}${query}${hash}`;
}

/**
 * Renders inline Markdown (code spans, links, bold, italic, strikethrough) from
 * raw unescaped text into XSS-safe HTML.
 *
 * @param {string} rawText
 * @param {MarkdownRenderOptions} [options]
 * @returns {string}
 */
function renderInline(rawText, options) {
  const escaped = escapeHtml(rawText);
  /** @type {string[]} */
  const placeholders = [];
  /** @param {string} html */
  const stash = (html) => {
    const idx = placeholders.length;
    placeholders.push(html);
    return `\u0000PH${idx}\u0000`;
  };

  // 1. Protect inline code spans first so inner punctuation is never formatted
  let out = escaped.replace(/`([^`\n]+)`/g, (_m, code) => stash(`<code>${code}</code>`));

  // 2. Images: ![alt](src) — handle standalone images and images nested inside links
  out = out.replace(/!\[([^\]]*)\]\(([^)\s]+(?:\s+"[^"]*")?)\)/g, (_m, alt, rawTarget) => {
    const srcPart = String(rawTarget).replace(/\s+&quot;[^&]*&quot;$/, '');
    const unescapedSrc = srcPart.replace(/&amp;/g, '&');
    const safeSrc = sanitizeHref(unescapedSrc);
    if (!safeSrc) {
      return alt;
    }
    const resolvedSrc = resolveRelativeHref(safeSrc, options);
    return stash(`<img src="${escapeHtml(resolvedSrc)}" alt="${alt}" loading="lazy" />`);
  });

  // 3. Links: [label](href) — href was HTML-escaped, decode &amp; before scheme check
  out = out.replace(/\[([^\]]+)\]\(([^)\s]+(?:\s+"[^"]*")?)\)/g, (_m, label, rawTarget) => {
    const hrefPart = String(rawTarget).replace(/\s+&quot;[^&]*&quot;$/, '');
    const unescapedHref = hrefPart.replace(/&amp;/g, '&');
    const safeHref = sanitizeHref(unescapedHref);
    if (!safeHref) {
      return label;
    }
    const resolvedHref = resolveRelativeHref(safeHref, options);
    const isExternal = /^https?:\/\//i.test(resolvedHref);
    const attrs = isExternal ? ' target="_blank" rel="noopener noreferrer"' : '';
    return stash(`<a href="${escapeHtml(resolvedHref)}"${attrs}>${renderInlineNoLinks(label)}</a>`);
  });

  // 4. Bold, strikethrough, italic
  out = formatEmphasis(out);

  // 5. Restore stashed HTML tokens (iterate in reverse to handle nested stashes if any)
  for (let i = placeholders.length - 1; i >= 0; i -= 1) {
    out = out.replaceAll(`\u0000PH${i}\u0000`, placeholders[i]);
  }
  return out;
}

/**
 * Formats emphasis/code inside link labels without nesting `<a>` tags.
 *
 * @param {string} escapedLabel
 * @returns {string}
 */
function renderInlineNoLinks(escapedLabel) {
  /** @type {string[]} */
  const tokens = [];
  let out = escapedLabel.replace(/`([^`\n]+)`/g, (_m, code) => {
    const idx = tokens.length;
    tokens.push(`<code>${code}</code>`);
    return `\u0000LK${idx}\u0000`;
  });
  out = formatEmphasis(out);
  for (let i = tokens.length - 1; i >= 0; i -= 1) {
    out = out.replaceAll(`\u0000LK${i}\u0000`, tokens[i]);
  }
  return out;
}

/**
 * Applies bold, strikethrough, and italic transforms to HTML-escaped text.
 *
 * @param {string} text
 * @returns {string}
 */
function formatEmphasis(text) {
  return text
    .replace(/\*\*([^*]+?)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+?)__/g, '<strong>$1</strong>')
    .replace(/~~([^~]+?)~~/g, '<del>$1</del>')
    .replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, '<em>$1</em>')
    .replace(/(?<![A-Za-z0-9_])_([^_\n]+?)_(?![A-Za-z0-9_])/g, '<em>$1</em>');
}

/**
 * Splits a GFM table row into trimmed cell strings, respecting escaped pipes.
 *
 * @param {string} line
 * @returns {string[]}
 */
function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1);
  /** @type {string[]} */
  const cells = [];
  let cur = '';
  let inCode = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '`') {
      inCode = !inCode;
      cur += ch;
    } else if (ch === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i += 1;
    } else if (ch === '|' && !inCode) {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

/**
 * Checks whether a line is a valid GFM table alignment separator row.
 *
 * @param {string} line
 * @returns {Array<'left' | 'center' | 'right' | null> | null}
 */
function parseTableSeparator(line) {
  if (!line || !line.includes('-')) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  /** @type {Array<'left' | 'center' | 'right' | null>} */
  const aligns = [];
  for (const cell of cells) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    if (cell.startsWith(':') && cell.endsWith(':')) aligns.push('center');
    else if (cell.endsWith(':')) aligns.push('right');
    else if (cell.startsWith(':')) aligns.push('left');
    else aligns.push(null);
  }
  return aligns;
}

/**
 * Renders a fenced code block with language badge and Copy button wrapper.
 *
 * @param {string} lang
 * @param {string} code
 * @returns {string}
 */
function renderCodeBlock(lang, code) {
  const cleanLang = String(lang ?? '').trim();
  const label = cleanLang || 'text';
  return (
    `<div class="md-code-block">` +
    `<div class="md-code-head">` +
    `<span class="md-code-lang mono">${escapeHtml(label)}</span>` +
    `<button type="button" class="btn md-copy-btn" data-md-copy>Copy</button>` +
    `</div>` +
    `<pre class="snippet md-pre"><code>${escapeHtml(code)}</code></pre>` +
    `</div>`
  );
}

/**
 * Checks if a line starts a new block-level element (used to terminate paragraphs).
 *
 * @param {string[]} lines
 * @param {number} idx
 * @returns {boolean}
 */
function isBlockStart(lines, idx) {
  const line = lines[idx];
  if (line === undefined) return true;
  if (/^\s*$/.test(line)) return true;
  if (/^\s*(`{3,}|~{3,})/.test(line)) return true;
  if (/^#{1,6}\s+/.test(line)) return true;
  if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) return true;
  if (/^\s*>\s?/.test(line)) return true;
  if (/^\s*[-*+]\s+/.test(line)) return true;
  if (/^\s*\d+\.\s+/.test(line)) return true;
  if (line.includes('|') && idx + 1 < lines.length && parseTableSeparator(lines[idx + 1]) !== null) {
    return true;
  }
  return false;
}

/**
 * Parses GFM Markdown into XSS-safe HTML and extracts heading metadata for TOC generation.
 *
 * @param {string} markdown
 * @param {MarkdownRenderOptions} [options]
 * @returns {RenderedMarkdown}
 */
export function renderMarkdownToHtml(markdown, options) {
  const normalized = String(markdown ?? '').replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  /** @type {MarkdownHeading[]} */
  const headings = [];
  /** @type {Map<string, number>} */
  const seenSlugs = new Map();
  /** @type {string[]} */
  const blocks = [];

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    // Blank line
    if (/^\s*$/.test(line)) {
      i += 1;
      continue;
    }

    // Fenced code block (``` or ~~~)
    const fenceMatch = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1][0];
      const fenceLen = fenceMatch[1].length;
      const lang = fenceMatch[2].trim();
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      /** @type {string[]} */
      const codeLines = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // consume closing fence
      blocks.push(renderCodeBlock(lang, codeLines.join('\n')));
      continue;
    }

    // ATX Headings (# .. ######)
    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const rawTitle = headingMatch[2].trim();
      const plainText = stripInlineMarkdown(rawTitle);
      const id = slugifyHeading(plainText, seenSlugs);
      headings.push({ level, text: plainText, id });
      blocks.push(`<h${level} id="${escapeHtml(id)}">${renderInline(rawTitle, options)}</h${level}>`);
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      blocks.push('<hr />');
      i += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      /** @type {string[]} */
      const quoteLines = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      const inner = renderMarkdownToHtml(quoteLines.join('\n'), options).html;
      blocks.push(`<blockquote>${inner}</blockquote>`);
      continue;
    }

    // GFM Pipe Table
    if (line.includes('|') && i + 1 < lines.length) {
      const aligns = parseTableSeparator(lines[i + 1]);
      if (aligns !== null) {
        const headerCells = splitTableRow(line);
        i += 2;
        /** @type {string[][]} */
        const bodyRows = [];
        while (i < lines.length && lines[i].includes('|') && !/^\s*$/.test(lines[i])) {
          bodyRows.push(splitTableRow(lines[i]));
          i += 1;
        }
        const thHtml = headerCells
          .map((cell, colIdx) => {
            const align = aligns[colIdx];
            const cls = align ? ` style="text-align:${align}"` : '';
            return `<th${cls}>${renderInline(cell, options)}</th>`;
          })
          .join('');
        const tbodyHtml = bodyRows
          .map((row) => {
            const tds = headerCells
              .map((_h, colIdx) => {
                const align = aligns[colIdx];
                const cls = align ? ` style="text-align:${align}"` : '';
                return `<td${cls}>${renderInline(row[colIdx] ?? '', options)}</td>`;
              })
              .join('');
            return `<tr>${tds}</tr>`;
          })
          .join('');
        blocks.push(
          renderTableWrapHtml({
            label: 'Data table',
            tableHtml: `<table aria-label="Data table"><thead><tr>${thHtml}</tr></thead><tbody>${tbodyHtml}</tbody></table>`,
          })
        );
        continue;
      }
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      /** @type {string[]} */
      const items = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) {
        const itemText = lines[i].replace(/^\s*[-*+]\s+/, '');
        items.push(`<li>${renderInline(itemText, options)}</li>`);
        i += 1;
      }
      blocks.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      /** @type {string[]} */
      const items = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const itemText = lines[i].replace(/^\s*\d+\.\s+/, '');
        items.push(`<li>${renderInline(itemText, options)}</li>`);
        i += 1;
      }
      blocks.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // Paragraph (collect consecutive non-block lines)
    /** @type {string[]} */
    const paraLines = [];
    while (i < lines.length && !isBlockStart(lines, i)) {
      paraLines.push(lines[i].trim());
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push(`<p>${renderInline(paraLines.join(' '), options)}</p>`);
    } else {
      // Safety advance if an unexpected line wasn't consumed
      blocks.push(`<p>${renderInline(line.trim(), options)}</p>`);
      i += 1;
    }
  }

  return {
    html: blocks.join('\n'),
    headings,
  };
}

/**
 * Reads and renders a Markdown file (e.g. `README.md`), caching the parsed HTML
 * and headings in memory keyed by resolved path, options, and `mtimeMs`.
 *
 * @param {string} readmePath
 * @param {MarkdownRenderOptions} [options]
 * @returns {Promise<RenderedMarkdown>}
 */
export async function loadReadmeHtml(readmePath, options) {
  const absPath = path.resolve(readmePath);
  const cacheKey = `${absPath}|${options?.repoBaseUrl ?? ''}|${options?.repoBranch ?? ''}`;
  try {
    const info = await stat(absPath);
    const cached = readmeCache.get(cacheKey);
    if (cached && cached.mtimeMs === info.mtimeMs) {
      return { html: cached.html, headings: cached.headings };
    }
    const raw = await readFile(absPath, 'utf8');
    const rendered = renderMarkdownToHtml(raw, options);
    readmeCache.set(cacheKey, {
      mtimeMs: info.mtimeMs,
      html: rendered.html,
      headings: rendered.headings,
    });
    return rendered;
  } catch {
    return {
      html: '<p class="muted">Documentation file (<code>README.md</code>) could not be loaded.</p>',
      headings: [],
    };
  }
}

/**
 * Clears the in-memory README render cache (primarily for unit tests).
 */
export function clearReadmeCache() {
  readmeCache.clear();
}
