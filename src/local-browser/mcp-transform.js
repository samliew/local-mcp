// @ts-check
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { getDefaultDataDir } from '../shared/runtime-info.js';
import { diffLines } from 'diff';
import { LRUCache } from 'lru-cache';
/** @type {Promise<typeof import('sharp')> | null} */
let _sharpModPromise = null;
async function loadSharp() {
  return (await (_sharpModPromise ??= import('sharp'))).default;
}
const _require = createRequire(import.meta.url);
/** @type {typeof import('linkedom').parseHTML | null} */
let _parseHtmlFn = null;
function loadParseHtml() {
  if (!_parseHtmlFn) {
    _parseHtmlFn = _require('linkedom').parseHTML;
  }
  return /** @type {typeof import('linkedom').parseHTML} */ (_parseHtmlFn);
}
import { redactInlineCredentials } from '../shared/audit-log.js';
import { buildUntrustedTrustNotice, createSessionNonce, wrapUntrustedContent } from '../shared/untrusted-content.js';
import { rewriteSnapshotWithMonotonicRefs } from './aria-resolver.js';
import { READ_ONLY_ALLOWED_TOOLS } from './policy-engine.js';

/**
 * Allowed raster image MIME types for screenshot optimization and gallery capture (rejects SVG/active content).
 */
export const ALLOWED_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);

/**
 * Default allowed Playwright MCP output root directories for reading saved snapshots, logs, and screenshots.
 *
 * @returns {string[]}
 */
export const DEFAULT_ALLOWED_OUTPUT_ROOTS = () => [path.join(getDefaultDataDir(), 'output')];

const SCREENSHOT_MIME_BY_EXT = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
]);

/**
 * Resolves `rawFilePath` via `fs.realpath` and verifies it resides strictly inside at least one
 * canonicalized root in `allowedRoots`. Blocks symlink escapes and files outside configured output roots.
 *
 * @param {string} rawFilePath
 * @param {string[]} allowedRoots
 * @returns {Promise<string | null>}
 */
const REAL_ROOT_CACHE_TTL_MS = 30_000;
/** @type {LRUCache<string, { value: string | null }>} */
const realRootCache = new LRUCache({
  max: 128,
  ttl: REAL_ROOT_CACHE_TTL_MS,
});

/**
 * Extracts the page URL from a Playwright ARIA snapshot or compacted snapshot text.
 * Accepts both bulleted (`- Page URL: https://...`) and unbulleted (`Page URL: https://...`) lines.
 *
 * @param {string} snapshotText
 * @returns {string}
 */
export function extractSnapshotPageUrl(snapshotText) {
  if (typeof snapshotText !== 'string' || !snapshotText) return '';
  const m = /^\s*(?:-\s*)?Page URL:\s*(\S+)/im.exec(snapshotText);
  return m?.[1] ? m[1].trim() : '';
}

/**
 * Resolves and TTL-caches `realpath(path.resolve(root))` for allowed output roots.
 *
 * @param {string[]} allowedRoots
 * @returns {Promise<string[]>}
 */
async function resolveCachedRealRoots(allowedRoots) {
  /** @type {string[]} */
  const realRoots = [];
  await Promise.all(
    allowedRoots.map(async (root) => {
      if (!root || typeof root !== 'string') return;
      const resolved = path.resolve(root);
      const cached = realRootCache.get(resolved);
      if (cached) {
        if (cached.value) realRoots.push(cached.value);
        return;
      }
      try {
        const rp = await realpath(resolved);
        realRootCache.set(resolved, { value: rp });
        realRoots.push(rp);
      } catch {
        realRootCache.set(resolved, { value: null }, { ttl: 5_000 });
      }
    })
  );
  return realRoots;
}

/**
 * Resolves `rawFilePath` and returns its canonical real path if it is contained within `allowedRoots`.
 *
 * @param {string} rawFilePath
 * @param {string[]} allowedRoots
 * @returns {Promise<string | null>}
 */
export async function resolveSafePathWithinRoots(rawFilePath, allowedRoots) {
  if (!rawFilePath || typeof rawFilePath !== 'string' || rawFilePath.includes('\0')) {
    return null;
  }
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) {
    return null;
  }

  const realRoots = await resolveCachedRealRoots(allowedRoots);
  if (realRoots.length === 0) {
    return null;
  }

  const trimmed = rawFilePath.trim();
  if (!trimmed) return null;

  /** @type {string[]} */
  const candidates = [];
  if (path.isAbsolute(trimmed)) {
    candidates.push(path.resolve(trimmed));
  } else {
    const firstRoot = allowedRoots.find((r) => typeof r === 'string' && r.trim().length > 0);
    if (firstRoot) {
      candidates.push(path.resolve(firstRoot, trimmed));
    }
    const cwdResolved = path.resolve(process.cwd(), trimmed);
    if (!candidates.includes(cwdResolved)) {
      candidates.push(cwdResolved);
    }
  }

  for (const candidatePath of candidates) {
    let realTarget;
    try {
      realTarget = await realpath(candidatePath);
    } catch {
      continue;
    }
    for (const realRoot of realRoots) {
      const rel = path.relative(realRoot, realTarget);
      if (rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))) {
        return realTarget;
      }
    }
  }

  return null;
}

const MAX_INLINE_SNAPSHOT_CHARS = 60_000;
const MAX_INLINE_LOG_CHARS = 6_000;

/**
 * Mutating browser tools that support incremental post-action DOM diffs (`diff_mode`).
 */
export const DIFF_CAPABLE_MUTATING_TOOLS = new Set([
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_select_option',
  'browser_press_key',
  'browser_scroll_capture',
]);

/** @type {Promise<{ h64ToString: (s: string) => string } | null> | null} */
let _xxhashPromise = null;
/** @type {{ h64ToString: (s: string) => string } | null} */
let _xxhashInstance = null;

/**
 * Lazily initializes `xxhash-wasm` once for fast snapshot hashing.
 * Falls back cleanly to SHA-256 hex digest if unavailable or before resolution.
 *
 * @returns {Promise<{ h64ToString: (s: string) => string } | null>}
 */
export async function initSnapshotHasher() {
  if (_xxhashInstance) return _xxhashInstance;
  if (!_xxhashPromise) {
    _xxhashPromise = import('xxhash-wasm')
      .then((m) => (m.default ?? m)())
      .then((inst) => {
        _xxhashInstance = inst;
        return inst;
      })
      .catch(() => {
        _xxhashPromise = null;
        return null;
      });
  }
  return _xxhashPromise;
}

/**
 * Computes a fast content hash for a snapshot string using `xxhash-wasm` when ready
 * (or deterministic SHA-256 prefix synchronously before WASM initialization).
 *
 * @param {string} text
 * @returns {string}
 */
export function hashSnapshotText(text) {
  const s = String(text ?? '');
  if (_xxhashInstance && typeof _xxhashInstance.h64ToString === 'function') {
    return `xx:${_xxhashInstance.h64ToString(s)}`;
  }
  return `sh:${crypto.createHash('sha256').update(s).digest('hex').slice(0, 16)}`;
}

/**
 * @typedef {'auto' | 'full' | 'diff'} SnapshotDiffMode
 */

/**
 * @typedef {Object} SnapshotBaselineEntry
 * @property {string} url
 * @property {string} originPath
 * @property {string} title
 * @property {string} hash
 * @property {string[]} lines
 * @property {number} timestamp
 */

/**
 * Bounded per-`${session_id}:${tab_id}` ARIA snapshot baseline cache backed by `LRUCache`.
 */
export class SnapshotBaselineCache {
  /**
   * @param {{ maxEntries?: number, ttlMs?: number }} [options]
   */
  constructor(options = {}) {
    const max =
      typeof options.maxEntries === 'number' && Number.isInteger(options.maxEntries) && options.maxEntries > 0
        ? options.maxEntries
        : 200;
    const ttl =
      typeof options.ttlMs === 'number' && Number.isFinite(options.ttlMs) && options.ttlMs > 0
        ? options.ttlMs
        : 30 * 60_000;
    /** @type {LRUCache<string, SnapshotBaselineEntry>} */
    this._cache = new LRUCache({ max, ttl });
  }

  /**
   * @param {string} sessionId
   * @param {string | number} [tabId]
   * @returns {string}
   */
  static buildKey(sessionId, tabId = '0') {
    return `${sessionId || 'default'}:${String(tabId ?? '0')}`;
  }

  /**
   * @param {string} key
   * @returns {SnapshotBaselineEntry | null}
   */
  get(key) {
    return this._cache.get(key) ?? null;
  }

  /**
   * @param {string} key
   * @param {SnapshotBaselineEntry} entry
   */
  set(key, entry) {
    this._cache.set(key, entry);
  }

  /**
   * @param {string} key
   */
  delete(key) {
    this._cache.delete(key);
  }

  /**
   * Deletes all cached baselines belonging to a specific session key prefix.
   *
   * @param {string} prefix
   */
  deleteByPrefix(prefix) {
    for (const key of this._cache.keys()) {
      if (
        key === prefix ||
        key.startsWith(`${prefix}:`) ||
        key.startsWith(`${prefix}::`) ||
        key.includes(`::${prefix}:`) ||
        key.endsWith(`::${prefix}`)
      ) {
        this._cache.delete(key);
      }
    }
  }

  get size() {
    return this._cache.size;
  }
}

/**
 * Normalizes a URL to `origin + pathname` for cross-page navigation detection.
 *
 * @param {string} url
 * @returns {string}
 */
function normalizeOriginPath(url) {
  if (!url) return '';
  try {
    const parsed = new URL(url.trim());
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.trim();
  }
}

/**
 * Extracts normalized snapshot body, page URL/title metadata, and event/modal notices
 * from a Playwright MCP response text block.
 *
 * @param {string} text
 * @param {string | null} toolName
 * @returns {{
 *   hasSnapshot: boolean,
 *   url: string,
 *   originPath: string,
 *   title: string,
 *   snapshotBody: string,
 *   lines: string[],
 *   notices: string[],
 *   sections: Array<{ heading: string | null, lines: string[] }>,
 *   snapshotSectionIndex: number,
 *   prefixLines: string[],
 * }}
 */
function extractSnapshotSectionsMeta(text, toolName) {
  const sections = parseMcpSections(text);
  const hasAnySection = sections.some((s) => s.heading !== null);
  let url = '';
  let title = '';
  /** @type {string[]} */
  const notices = [];
  let snapshotSectionIndex = -1;
  /** @type {string[]} */
  let prefixLines = [];
  let snapshotBody = '';

  for (let i = 0; i < sections.length; i += 1) {
    const sec = sections[i];
    if (!sec.heading) continue;
    const hTrim = sec.heading.trim();
    if (/^###\s+page\s*$/i.test(hTrim)) {
      for (const line of sec.lines) {
        const extractedUrl = !url ? extractSnapshotPageUrl(line) : '';
        if (extractedUrl) url = extractedUrl;
        const tm = /^\s*-\s*Page Title:\s*(.*)$/i.exec(line);
        if (tm && !title) title = tm[1].trim();
      }
      continue;
    }
    if (/^###\s+(?:events|modal state)\b/i.test(hTrim)) {
      for (const line of sec.lines) {
        const t = line.trim();
        if (t && !t.startsWith('```')) notices.push(t.slice(0, 120));
      }
      continue;
    }
    if (snapshotSectionIndex === -1 && /^###\s+(?:snapshot|page state)\b/i.test(hTrim)) {
      const lines = sec.lines;
      let p = 0;
      while (p < lines.length && (/^\s*-\s*\[Snapshot\]\([^)]+\)\s*$/i.test(lines[p]) || !lines[p].trim())) {
        p += 1;
      }
      const body = lines.slice(p).join('\n').trim();
      if (body && (/\[ref=[A-Za-z0-9_-]+\]/.test(body) || /^```yaml\b/i.test(body))) {
        snapshotSectionIndex = i;
        prefixLines = lines.slice(0, p);
        snapshotBody = body;
      }
    }
  }

  if (snapshotSectionIndex === -1 && !hasAnySection && toolName === 'browser_snapshot' && text.trim()) {
    snapshotBody = text.trim();
  }

  const lines = snapshotBody
    ? snapshotBody
        .replace(/^```yaml\s*\r?\n?/i, '')
        .replace(/\r?\n?```\s*$/, '')
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter((l) => l.trim().length > 0)
    : [];

  return {
    hasSnapshot: Boolean(snapshotBody),
    url,
    originPath: normalizeOriginPath(url),
    title,
    snapshotBody,
    lines,
    notices: notices.slice(0, 6),
    sections,
    snapshotSectionIndex,
    prefixLines,
  };
}

/**
 * Computes an incremental post-action DOM diff between a stored baseline and a new snapshot.
 * - `full`: always emits the full snapshot and refreshes baseline.
 * - `diff`: emits a structured delta (`urlChanged`, `titleChanged`, `added`, `removed`, `notices`) when a baseline exists.
 * - `auto`: emits delta when origin+path is unchanged and changed lines are `<= 60%` of baseline;
 *   returns compact `"No visible DOM changes"` (<150 chars) when identical; falls back to full otherwise.
 *
 * @param {string} rawText
 * @param {{
 *   toolName: string | null,
 *   diffMode?: SnapshotDiffMode,
 *   cache: SnapshotBaselineCache,
 *   cacheKey: string,
 *   maxAutoChangeRatio?: number,
 * }} options
 * @returns {{
 *   text: string,
 *   mode: 'unchanged' | 'diff' | 'full' | 'none',
 *   charsSaved: number,
 *   delta?: { urlChanged: boolean, titleChanged: boolean, added: string[], removed: string[], notices: string[] },
 * }}
 */
export function computePostActionSnapshotDiff(rawText, options) {
  const { toolName, cache, cacheKey } = options;
  const maxRatio = options.maxAutoChangeRatio ?? 0.6;
  const effectiveMode = options.diffMode ?? (toolName && DIFF_CAPABLE_MUTATING_TOOLS.has(toolName) ? 'auto' : 'full');

  const meta = extractSnapshotSectionsMeta(rawText, toolName);
  if (!meta.hasSnapshot) {
    return { text: rawText, mode: 'none', charsSaved: 0 };
  }

  const hash = hashSnapshotText(meta.lines.join('\n'));
  const baseline = cache.get(cacheKey);
  /** @type {SnapshotBaselineEntry} */
  const nextEntry = {
    url: meta.url || baseline?.url || '',
    originPath: meta.originPath || baseline?.originPath || '',
    title: meta.title || baseline?.title || '',
    hash,
    lines: meta.lines,
    timestamp: Date.now(),
  };

  // Update baseline on every snapshot capture (full, browser_snapshot, or post-action).
  cache.set(cacheKey, nextEntry);

  if (effectiveMode === 'full' || !baseline) {
    return { text: rawText, mode: 'full', charsSaved: 0 };
  }

  const urlChanged = Boolean(baseline.url && meta.url && baseline.url !== meta.url);
  const originPathChanged = Boolean(baseline.originPath && meta.originPath && baseline.originPath !== meta.originPath);
  const titleChanged = Boolean(meta.title && baseline.title !== meta.title);

  // Fast-path: identical hash and unchanged URL/title -> compact response (<150 chars).
  if (baseline.hash === hash && !urlChanged && !titleChanged) {
    const unchangedText = 'No visible DOM changes';
    const replaced = replaceSnapshotSectionBody(meta, unchangedText);
    const charsSaved = Math.max(0, rawText.length - replaced.length);
    return {
      text: replaced,
      mode: 'unchanged',
      charsSaved,
      delta: { urlChanged: false, titleChanged: false, added: [], removed: [], notices: meta.notices },
    };
  }

  // `auto` falls back to full snapshot on cross-page navigation.
  if (effectiveMode === 'auto' && originPathChanged) {
    return { text: rawText, mode: 'full', charsSaved: 0 };
  }

  const parts = diffLines(`${baseline.lines.join('\n')}\n`, `${meta.lines.join('\n')}\n`);
  /** @type {string[]} */
  const added = [];
  /** @type {string[]} */
  const removed = [];
  for (const part of parts) {
    const pLines = part.value.split('\n').filter((l) => l.length > 0);
    if (part.added) added.push(...pLines);
    else if (part.removed) removed.push(...pLines);
  }

  const changeRatio = (added.length + removed.length) / Math.max(1, baseline.lines.length);
  if (effectiveMode === 'auto' && changeRatio > maxRatio) {
    return { text: rawText, mode: 'full', charsSaved: 0 };
  }

  const delta = {
    urlChanged,
    titleChanged,
    added,
    removed,
    notices: meta.notices,
  };
  const deltaLines = [
    `# DOM delta (urlChanged=${urlChanged}, titleChanged=${titleChanged}, +${added.length}/-${removed.length})`,
    ...removed.map((l) => `- ${l}`),
    ...added.map((l) => `+ ${l}`),
    ...(meta.notices.length > 0 ? [`# notices: ${meta.notices.join(' | ')}`] : []),
  ];
  const replaced = replaceSnapshotSectionBody(meta, deltaLines.join('\n'));
  const charsSaved = Math.max(0, rawText.length - replaced.length);
  return {
    text: replaced,
    mode: 'diff',
    charsSaved,
    delta,
  };
}

/**
 * Replaces the snapshot section body (or returns `replacement` directly for sectionless snapshots).
 *
 * @param {ReturnType<typeof extractSnapshotSectionsMeta>} meta
 * @param {string} replacement
 * @returns {string}
 */
function replaceSnapshotSectionBody(meta, replacement) {
  if (meta.snapshotSectionIndex === -1) {
    return replacement;
  }
  /** @type {string[]} */
  const out = [];
  for (let i = 0; i < meta.sections.length; i += 1) {
    const sec = meta.sections[i];
    if (i === meta.snapshotSectionIndex) {
      const prefix = meta.prefixLines.length > 0 ? `${meta.prefixLines.join('\n')}\n` : '';
      out.push(`${sec.heading}\n${prefix}${replacement}`);
    } else if (sec.heading) {
      out.push(sec.lines.length > 0 ? `${sec.heading}\n${sec.lines.join('\n')}` : sec.heading);
    } else if (sec.lines.some((l) => l.trim().length > 0)) {
      out.push(sec.lines.join('\n'));
    }
  }
  return out.join('\n');
}

const LANDMARK_ROLE_MAP = new Map([
  ['nav', 'nav'],
  ['navigation', 'nav'],
  ['main', 'main'],
  ['aside', 'aside'],
  ['complementary', 'aside'],
  ['footer', 'footer'],
  ['contentinfo', 'footer'],
  ['dialog', 'dialog'],
  ['alertdialog', 'dialog'],
]);

/**
 * Extracts a compact structural outline of remaining ARIA landmarks (`nav`, `main`, `aside`,
 * `footer`, `dialog`) and headings (`h1`–`h3`) starting from `startLineIndex` (0-based),
 * annotated with 1-based line numbers and approximate scroll percentage offsets.
 *
 * @param {string[]} allLines
 * @param {number} startLineIndex
 * @param {number} [maxItems]
 * @returns {string[]}
 */
export function buildLandmarkOverflowSummary(allLines, startLineIndex, maxItems = 20) {
  const totalLines = Math.max(1, allLines.length);
  /** @type {string[]} */
  const items = [];
  for (let i = Math.max(0, startLineIndex); i < allLines.length && items.length < maxItems; i += 1) {
    const line = allLines[i];
    const roleMatch = /^\s*-\s*([A-Za-z0-9_-]+)/.exec(line);
    if (!roleMatch) continue;
    const rawRole = roleMatch[1].toLowerCase();
    const quoted = /"((?:\\.|[^"\\])*)"/.exec(line);
    const label = quoted ? quoted[1].replace(/\\"/g, '"').trim().slice(0, 48) : '';
    const lineNum = i + 1;
    const pct = Math.min(100, Math.round((lineNum / totalLines) * 100));

    const landmark = LANDMARK_ROLE_MAP.get(rawRole);
    if (landmark) {
      items.push(`# - L${lineNum} (${pct}%) ${landmark}${label ? ` "${label}"` : ''}`);
      continue;
    }
    if (rawRole === 'heading') {
      const levelMatch = /\[level=([1-3])\]/i.exec(line);
      if (levelMatch) {
        items.push(`# - L${lineNum} (${pct}%) h${levelMatch[1]}${label ? ` "${label}"` : ''}`);
      }
      continue;
    }
    if (/^h[1-3]$/.test(rawRole)) {
      items.push(`# - L${lineNum} (${pct}%) ${rawRole}${label ? ` "${label}"` : ''}`);
    }
  }
  return items;
}

/**
 * Truncates an ARIA snapshot to fit strictly within `maxChars`, appending a compact
 * deterministic outline of remaining landmarks (`nav`, `main`, `aside`, `footer`, `dialog`)
 * and headings (`h1`–`h3`) with line and scroll percentage offsets.
 *
 * @param {string} snapshotText
 * @param {number} [maxChars]
 * @returns {string}
 */
export function truncateSnapshotWithLandmarkSummary(snapshotText, maxChars = MAX_INLINE_SNAPSHOT_CHARS) {
  const full = String(snapshotText ?? '');
  const limit = Math.max(0, Math.floor(maxChars));
  if (full.length <= limit) return full;
  if (limit === 0) return '';

  const totalChars = full.length;
  const totalBytes = Buffer.byteLength(full, 'utf8');
  const allLines = full.split(/\r?\n/);

  /**
   * @param {number} keptChars
   * @param {string[]} summaryItems
   */
  const formatFooter = (keptChars, summaryItems) => {
    const omittedChars = Math.max(0, totalChars - keptChars);
    const header = `\n# ... (truncated: omitted ${omittedChars} chars of ${totalChars} chars / ${totalBytes} bytes; use browser_find to query specific elements in the full page tree)`;
    if (summaryItems.length === 0) return header;
    return `${header}\n# Remaining sections:\n${summaryItems.join('\n')}`;
  };

  // Start with a generous slice to estimate the kept line index and collect remaining outline items.
  const maxFooterBudget = Math.floor(limit * 0.45);
  const initialBodyBudget = Math.max(0, limit - maxFooterBudget);
  const rawCut = full.slice(0, initialBodyBudget);
  const lastNewline = rawCut.lastIndexOf('\n');
  let body = lastNewline > 0 ? rawCut.slice(0, lastNewline) : rawCut;
  const keptLineCount = body ? body.split(/\r?\n/).length : 0;

  let summaryItems = buildLandmarkOverflowSummary(allLines, keptLineCount);
  let footer = formatFooter(body.length, summaryItems);

  // Drop trailing outline items until the footer fits within the remaining budget.
  while (summaryItems.length > 0 && body.length + footer.length > limit) {
    summaryItems = summaryItems.slice(0, -1);
    footer = formatFooter(body.length, summaryItems);
  }

  // If even the bare header overflows, trim body (and finally hard-slice footer if limit is tiny).
  if (body.length + footer.length > limit) {
    const availForBody = Math.max(0, limit - footer.length);
    body = availForBody > 0 ? full.slice(0, availForBody) : '';
    footer = formatFooter(body.length, []);
  }
  const combined = `${body}${footer}`;
  return combined.length <= limit ? combined : combined.slice(0, limit);
}

const VIEWPORT_LANDMARK_RE =
  /^\s*-\s*(?:navigation|banner|main|region|article|dialog|form|search|header|contentinfo|complementary|heading)\b/i;
const VIEWPORT_OFFSCREEN_RE = /(?:\[offscreen\]|\[viewport=false\]|inViewport\s*:\s*false)/i;
const VIEWPORT_Y_BOUND_RE = /\by\s*[:=]\s*(-?\d+(?:\.\d+)?)\b/i;

/**
 * Filters an ARIA accessibility snapshot to nodes intersecting the current viewport
 * while preserving landmark ancestors and monotonic element `[ref=...]` markers.
 *
 * When nodes carry explicit viewport metadata (`inViewport: false`, `[offscreen]`,
 * or `y=<px>` beyond `viewportHeight`), those subtrees are dropped. For plain
 * `@playwright/mcp` YAML trees without bounding coordinates, retains landmark
 * ancestors plus top-of-document nodes up to the viewport budget (`>= 50%` reduction
 * on long scrollable pages).
 *
 * @param {string} snapshotText
 * @param {{ viewportHeight?: number, maxLines?: number, maxChars?: number }} [opts]
 * @returns {string}
 */
export function filterSnapshotToViewport(snapshotText, opts = {}) {
  const full = String(snapshotText ?? '');
  if (!full.trim()) return full;
  const viewportHeight = typeof opts.viewportHeight === 'number' && opts.viewportHeight > 0 ? opts.viewportHeight : 900;
  const maxLines = typeof opts.maxLines === 'number' && opts.maxLines > 0 ? Math.floor(opts.maxLines) : 40;
  const maxChars = typeof opts.maxChars === 'number' && opts.maxChars > 0 ? Math.floor(opts.maxChars) : 4000;

  const lines = full.split(/\r?\n/);
  const hasExplicitBounds = lines.some((l) => VIEWPORT_OFFSCREEN_RE.test(l) || VIEWPORT_Y_BOUND_RE.test(l));

  /** @type {string[]} */
  const kept = [];
  let omitted = 0;
  let skippedIndent = /** @type {number | null} */ (null);
  let charsUsed = 0;
  const lineBudget = hasExplicitBounds
    ? lines.length
    : Math.min(maxLines, Math.max(12, Math.floor(lines.length * 0.35)));

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed) {
      if (kept.length > 0 && kept[kept.length - 1] !== '') kept.push('');
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (skippedIndent !== null) {
      if (indent > skippedIndent) {
        omitted += 1;
        continue;
      }
      skippedIndent = null;
    }

    // Check explicit offscreen markers / y-coordinate bounds
    if (VIEWPORT_OFFSCREEN_RE.test(line)) {
      skippedIndent = indent;
      omitted += 1;
      continue;
    }
    const yMatch = VIEWPORT_Y_BOUND_RE.exec(line);
    if (yMatch && Number(yMatch[1]) > viewportHeight) {
      skippedIndent = indent;
      omitted += 1;
      continue;
    }

    const isLandmark = VIEWPORT_LANDMARK_RE.test(line);
    const isMetaHeader = /^###\s+/.test(trimmed) || /^-\s*Page (?:URL|Title):/i.test(trimmed) || /^```/.test(trimmed);

    if (isMetaHeader) {
      kept.push(line);
      charsUsed += line.length + 1;
      continue;
    }

    if (!hasExplicitBounds && kept.length >= lineBudget && !isLandmark) {
      omitted += 1;
      continue;
    }

    if (!hasExplicitBounds && charsUsed + line.length + 1 > maxChars && !isLandmark) {
      omitted += 1;
      continue;
    }

    if (isLandmark && kept.length >= lineBudget && charsUsed + line.length + 1 > maxChars + 600) {
      omitted += 1;
      continue;
    }

    kept.push(line);
    charsUsed += line.length + 1;
  }

  if (omitted === 0) return full;
  const footer = `\n# [viewport_only: omitted ${omitted} off-viewport line${omitted === 1 ? '' : 's'}; call without viewport_only for full tree]`;
  return `${kept.join('\n').trimEnd()}${footer}`;
}

const SENSITIVE_HEADER_LINE_RE =
  /^(\s*(?:[-*]\s+)?(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-csrf-token|x-xsrf-token|x-session-token|sec-websocket-key)\s*:\s*)(.+)$/gim;
const SENSITIVE_JSON_FIELD_RE =
  /("(?:password|passwd|secret|token|access_?token|refresh_?token|id_?token|api_?key|authorization|cookie|set-cookie|session_?id|csrf_?token)"\s*:\s*)("(?:[^"\\]|\\.)*"|[^\s,}\]]+)/gi;

/**
 * Redacts sensitive headers, cookies, auth tokens, and credential body fields from
 * `browser_network_request` tool responses before returning them to MCP clients.
 *
 * @param {string} text
 * @returns {string}
 */
export function redactNetworkRequestText(text) {
  if (typeof text !== 'string' || !text) return text;
  let out = text.replace(SENSITIVE_HEADER_LINE_RE, '$1[REDACTED]');
  out = out.replace(SENSITIVE_JSON_FIELD_RE, '$1"[REDACTED]"');
  return redactInlineCredentials(out);
}

/**
 * Replaces `- [Snapshot](path.yml)` and `- New console entries: path.log#L...` links in MCP `text`
 * blocks with their inline file contents (strictly within canonicalized `allowedRoots`)
 * so remote MCP clients receive page snapshots and console errors directly.
 *
 * @param {string} text
 * @param {string[]} [allowedRoots]
 * @param {{ maxSnapshotChars?: number }} [options]
 * @returns {Promise<string | null>} Updated text, or `null` if unchanged.
 */
export async function inlineSavedSnapshotsInText(text, allowedRoots = DEFAULT_ALLOWED_OUTPUT_ROOTS(), options = {}) {
  const maxSnapshotChars =
    typeof options.maxSnapshotChars === 'number' &&
    Number.isFinite(options.maxSnapshotChars) &&
    options.maxSnapshotChars > 0
      ? Math.floor(options.maxSnapshotChars)
      : MAX_INLINE_SNAPSHOT_CHARS;
  const hasSnapshot = text.includes('[Snapshot](') && !text.includes('```yaml');
  const hasConsole = text.includes('New console entries:') && !text.includes('```log');
  if (!hasSnapshot && !hasConsole) {
    return null;
  }
  let next = text;
  let changed = false;

  if (hasSnapshot) {
    const re = /(- \[Snapshot\]\(([^)\r\n]+)\))/gi;
    /** @type {Array<{ full: string, filePath: string }>} */
    const matches = [];
    let m;
    while ((m = re.exec(text)) !== null) {
      matches.push({ full: m[1], filePath: m[2].trim() });
    }
    const resolvedSnaps = await Promise.all(
      matches.map(async (item) => {
        const rawExt = path.extname(item.filePath).toLowerCase();
        if (rawExt !== '.yml' && rawExt !== '.yaml') return null;
        const safePath = await resolveSafePathWithinRoots(item.filePath, allowedRoots);
        if (!safePath) return null;
        const ext = path.extname(safePath).toLowerCase();
        if (ext !== '.yml' && ext !== '.yaml') return null;
        try {
          const info = await stat(safePath);
          if (!info.isFile() || info.size === 0 || info.size > 512 * 1024) return null;
          let yaml = (await readFile(safePath, 'utf8')).trim();
          if (!yaml) return null;
          if (yaml.length > maxSnapshotChars) {
            yaml = truncateSnapshotWithLandmarkSummary(yaml, maxSnapshotChars);
          }
          return { full: item.full, yaml };
        } catch {
          return null;
        }
      })
    );
    const seenSnaps = new Set();
    for (const r of resolvedSnaps) {
      if (!r || seenSnaps.has(r.full)) continue;
      seenSnaps.add(r.full);
      next = next.replace(r.full, () => `${r.full}\n\`\`\`yaml\n${r.yaml}\n\`\`\``);
      changed = true;
    }
  }

  if (hasConsole) {
    const logRe = /(- New console entries:\s*([^\r\n#]+)(?:#L\d+(?:-L?\d+)?)?)/gi;
    /** @type {Array<{ full: string, filePath: string }>} */
    const logMatches = [];
    let lm;
    while ((lm = logRe.exec(text)) !== null) {
      logMatches.push({ full: lm[1], filePath: lm[2].trim() });
    }
    const resolvedLogs = await Promise.all(
      logMatches.map(async (item) => {
        const rawExt = path.extname(item.filePath).toLowerCase();
        if (rawExt !== '.log' && rawExt !== '.txt') return null;
        const safePath = await resolveSafePathWithinRoots(item.filePath, allowedRoots);
        if (!safePath) return null;
        const ext = path.extname(safePath).toLowerCase();
        if (ext !== '.log' && ext !== '.txt') return null;
        try {
          const info = await stat(safePath);
          if (!info.isFile() || info.size === 0 || info.size > 256 * 1024) return null;
          const rawLog = (await readFile(safePath, 'utf8')).trim();
          if (!rawLog) return null;
          const lines = rawLog.split(/\r?\n/).slice(-25).join('\n');
          const body =
            lines.length > MAX_INLINE_LOG_CHARS ? `${lines.slice(-MAX_INLINE_LOG_CHARS)}\n# ... (truncated)` : lines;
          return { full: item.full, body };
        } catch {
          return null;
        }
      })
    );
    const seenLogs = new Set();
    for (const r of resolvedLogs) {
      if (!r || seenLogs.has(r.full)) continue;
      seenLogs.add(r.full);
      next = next.replace(r.full, () => `${r.full}\n\`\`\`log\n${r.body}\n\`\`\``);
      changed = true;
    }
  }

  return changed ? next : null;
}

/**
 * When `browser_take_screenshot` is called with a `filename` argument, `@playwright/mcp` saves the
 * file to disk and returns only a markdown link in a `text` block without an inline `image` block.
 * This helper safely reads that saved image (strictly within canonicalized `allowedRoots`)
 * so remote MCP clients receive the optimized base64 image directly.
 *
 * @param {Array<Record<string, unknown>>} content
 * @param {string[]} [allowedRoots]
 * @returns {Promise<{ buffer: Buffer, mimeType: string } | null>}
 */
async function readSavedScreenshotFromText(content, allowedRoots = DEFAULT_ALLOWED_OUTPUT_ROOTS()) {
  for (const block of content) {
    if (!block || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') continue;
    const match = /- \[Screenshot[^\]]*\]\(([^)\r\n]+)\)/i.exec(block.text);
    if (!match?.[1]) continue;
    const rawPath = match[1].trim();
    const rawExt = path.extname(rawPath).toLowerCase();
    if (!SCREENSHOT_MIME_BY_EXT.has(rawExt)) continue;
    const safePath = await resolveSafePathWithinRoots(rawPath, allowedRoots);
    if (!safePath) continue;
    const ext = path.extname(safePath).toLowerCase();
    const mimeType = SCREENSHOT_MIME_BY_EXT.get(ext);
    if (!mimeType) continue;
    try {
      const info = await stat(safePath);
      if (!info.isFile() || info.size === 0 || info.size > 20 * 1024 * 1024) continue;
      const buffer = await readFile(safePath);
      return { buffer, mimeType };
    } catch {
      // Ignore missing or unreadable files.
    }
  }
  return null;
}

/**
 * @typedef {'jpeg' | 'webp' | 'png'} ScreenshotFormat
 */

/**
 * @typedef {Object} ScreenshotOptimizeOptions
 * @property {boolean} enabled
 * @property {ScreenshotFormat} format
 * @property {number} maxWidth
 * @property {number} quality
 */

/**
 * @typedef {Object} ScreenshotMetadata
 * @property {string} id
 * @property {string} serviceId
 * @property {string} timestamp
 * @property {string} toolName
 * @property {string} mimeType
 * @property {number} originalBytes
 * @property {number} optimizedBytes
 * @property {number} savedBytes
 */

/**
 * @typedef {ScreenshotMetadata & { buffer: Buffer }} StoredScreenshot
 */

/**
 * In-memory ring buffer storing the most recent screenshots per service (`browser`, `desktop`)
 * so local dashboards can display live "What the AI Sees" preview galleries independently.
 */
export class ScreenshotGallery extends EventEmitter {
  /**
   * @param {number} [maxItems] Maximum screenshots retained per service.
   */
  constructor(maxItems = 10, maxTotalBytes = 16 * 1024 * 1024) {
    super();
    this.maxItems = maxItems;
    this.maxTotalBytes = maxTotalBytes;
    /** @type {StoredScreenshot[]} */
    this._items = [];
  }

  /**
   * Stores a screenshot and broadcasts a metadata-only `'screenshot'` event for SSE subscribers.
   *
   * @param {{ serviceId?: string, toolName: string, mimeType: string, buffer: Buffer, originalBytes: number, optimizedBytes: number }} item
   * @returns {ScreenshotMetadata}
   */
  add(item) {
    const id = crypto.randomBytes(6).toString('hex');
    const serviceId = typeof item.serviceId === 'string' && item.serviceId ? item.serviceId : 'browser';
    /** @type {StoredScreenshot} */
    const stored = {
      id,
      serviceId,
      timestamp: new Date().toISOString(),
      toolName: item.toolName,
      mimeType: item.mimeType,
      originalBytes: item.originalBytes,
      optimizedBytes: item.optimizedBytes,
      savedBytes: Math.max(0, item.originalBytes - item.optimizedBytes),
      buffer: item.buffer,
    };
    this._items.push(stored);
    // Enforce maxItems independently per service so Browser and Desktop do not evict each other.
    let serviceCount = 0;
    for (const entry of this._items) {
      if (entry.serviceId === serviceId) serviceCount += 1;
    }
    while (serviceCount > this.maxItems) {
      const oldestIdx = this._items.findIndex((entry) => entry.serviceId === serviceId);
      if (oldestIdx === -1) break;
      this._items.splice(oldestIdx, 1);
      serviceCount -= 1;
    }
    // Enforce total byte cap across all retained screenshots.
    let totalBytes = this._items.reduce((sum, e) => sum + (e.buffer?.length ?? 0), 0);
    while (totalBytes > this.maxTotalBytes && this._items.length > 1) {
      const evicted = this._items.shift();
      totalBytes -= evicted?.buffer?.length ?? 0;
    }
    const meta = this._toMeta(stored);
    this.emit('screenshot', meta);
    return meta;
  }

  /**
   * Returns metadata for recent screenshots (newest first), optionally filtered by `serviceId`.
   *
   * @param {string} [serviceId]
   * @returns {ScreenshotMetadata[]}
   */
  list(serviceId) {
    const filtered = serviceId ? this._items.filter((s) => s.serviceId === serviceId) : this._items;
    return filtered
      .slice()
      .reverse()
      .map((s) => this._toMeta(s));
  }

  /**
   * Looks up raw image buffer and MIME type by ID.
   *
   * @param {string} id
   * @returns {StoredScreenshot | null}
   */
  get(id) {
    return this._items.find((s) => s.id === id) ?? null;
  }

  /**
   * Clears stored screenshots (all, or only those matching `serviceId`).
   *
   * @param {string} [serviceId]
   */
  clear(serviceId) {
    if (serviceId) {
      this._items = this._items.filter((s) => s.serviceId !== serviceId);
    } else {
      this._items = [];
    }
    this.emit('cleared', { serviceId: serviceId ?? null });
  }

  /**
   * @param {StoredScreenshot} item
   * @returns {ScreenshotMetadata}
   */
  _toMeta(item) {
    return {
      id: item.id,
      serviceId: item.serviceId,
      timestamp: item.timestamp,
      toolName: item.toolName,
      mimeType: item.mimeType,
      originalBytes: item.originalBytes,
      optimizedBytes: item.optimizedBytes,
      savedBytes: item.savedBytes,
    };
  }
}

/**
 * Optimizes a single raw image buffer via `sharp` (resize to `maxWidth` without enlargement,
 * re-encode as JPEG/WebP/PNG at `quality`). Returns the smaller of original vs optimized.
 *
 * @param {Buffer} inputBuf
 * @param {string} inputMime
 * @param {ScreenshotOptimizeOptions} options
 * @returns {Promise<{ buffer: Buffer, mimeType: string, originalBytes: number, optimizedBytes: number }>}
 */
export async function optimizeScreenshotBuffer(inputBuf, inputMime, options) {
  const originalBytes = inputBuf.length;
  if (!options.enabled || originalBytes === 0) {
    return { buffer: inputBuf, mimeType: inputMime, originalBytes, optimizedBytes: originalBytes };
  }

  try {
    let pipeline = (await loadSharp())(inputBuf, { failOn: 'none' }).resize({
      width: Math.max(320, options.maxWidth),
      withoutEnlargement: true,
    });

    /** @type {string} */
    let outMime = inputMime;
    const quality = Math.min(100, Math.max(20, options.quality));

    if (options.format === 'webp') {
      pipeline = pipeline.webp({ quality });
      outMime = 'image/webp';
    } else if (options.format === 'png') {
      pipeline = pipeline.png({ compressionLevel: 9, palette: true });
      outMime = 'image/png';
    } else {
      pipeline = pipeline.jpeg({ quality, mozjpeg: true });
      outMime = 'image/jpeg';
    }

    const outBuf = await pipeline.toBuffer();
    if (outBuf.length < originalBytes) {
      return {
        buffer: outBuf,
        mimeType: outMime,
        originalBytes,
        optimizedBytes: outBuf.length,
      };
    }
    return { buffer: inputBuf, mimeType: inputMime, originalBytes, optimizedBytes: originalBytes };
  } catch {
    // Never corrupt or drop a screenshot if sharp cannot decode an unusual format.
    return { buffer: inputBuf, mimeType: inputMime, originalBytes, optimizedBytes: originalBytes };
  }
}

/**
 * Default MCP `serverInfo.name` advertised to external AI clients on `initialize`.
 */
export const DEFAULT_MCP_SERVER_NAME = 'Local Browser';

/**
 * Browser MCP tools whose text outputs contain untrusted page-authored content
 * (DOM/ARIA trees, titles, JS dialogs, console logs, network payloads, eval results).
 */
export const UNTRUSTED_BROWSER_TOOLS = new Set([
  'browser_navigate',
  'browser_navigate_back',
  'browser_navigate_forward',
  'browser_snapshot',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_hover',
  'browser_select_option',
  'browser_drag',
  'browser_press_key',
  'browser_evaluate',
  'browser_run_code',
  'browser_console_messages',
  'browser_network_request',
  'browser_network_requests',
  'browser_handle_dialog',
  'browser_find',
  'browser_wait_for',
  'browser_extract',
  'browser_read_article',
  'browser_scroll_capture',
  'browser_tabs',
  'browser_take_screenshot',
]);

const DISPLAY_NONE_RE = /(?:^|;)\s*display\s*:\s*none(?:\s*!important)?\s*(?:;|$)/i;
const VISIBILITY_HIDDEN_RE = /(?:^|;)\s*visibility\s*:\s*(?:hidden|collapse)(?:\s*!important)?\s*(?:;|$)/i;
const VISIBILITY_VISIBLE_RE = /(?:^|;)\s*visibility\s*:\s*visible(?:\s*!important)?\s*(?:;|$)/i;
const OPACITY_ZERO_RE = /(?:^|;)\s*opacity\s*:\s*(?:0+(?:\.0+)?|\.0+)(?:\s*!important)?\s*(?:;|$)/i;
const FONT_SIZE_ZERO_RE =
  /(?:^|;)\s*font-size\s*:\s*0+(?:\.0+)?(?:px|em|rem|pt|pc|in|cm|mm|ex|ch|vw|vh|vmin|vmax|%)?(?:\s*!important)?\s*(?:;|$)/i;
const CLIP_PATH_RE = /(?:^|;)\s*clip-path\s*:\s*([^;]+)/i;
const LEGACY_CLIP_RECT_RE = /(?:^|;)\s*clip\s*:\s*rect\(\s*([^)]+)\)/i;

/**
 * Returns `true` if a CSS `clip-path` or legacy `clip: rect(...)` declaration hides an element off-screen
 * or collapses its rendered area to zero.
 *
 * @param {string} styleText
 * @returns {boolean}
 */
function isClippedOffscreen(styleText) {
  const clipPathMatch = CLIP_PATH_RE.exec(styleText);
  if (clipPathMatch?.[1]) {
    const val = clipPathMatch[1].trim().toLowerCase();
    const insetMatch = /^inset\(\s*([^)]+?)(?:\s+round\s+[^)]+)?\s*\)$/i.exec(val);
    if (insetMatch?.[1]) {
      const parts = insetMatch[1].trim().split(/\s+/);
      const pct = parts.map((p) => {
        const m = /^(-?\d+(?:\.\d+)?)%$/.exec(p);
        return m ? Number(m[1]) : null;
      });
      const top = pct[0] ?? 0;
      const right = pct[1] ?? pct[0] ?? 0;
      const bottom = pct[2] ?? pct[0] ?? 0;
      const left = pct[3] ?? pct[1] ?? pct[0] ?? 0;
      if (top + bottom >= 100 || left + right >= 100 || top >= 100 || right >= 100 || bottom >= 100 || left >= 100) {
        return true;
      }
    }
    if (/^circle\(\s*0+(?:\.0+)?[a-z%]*\b/i.test(val) || /^ellipse\(\s*0+(?:\.0+)?[a-z%]*\b/i.test(val)) {
      return true;
    }
    const polyMatch = /^polygon\(\s*([^)]+)\)$/i.exec(val);
    if (polyMatch?.[1]) {
      const pairs = polyMatch[1]
        .split(',')
        .map((pair) => pair.trim().split(/\s+/))
        .filter((p) => p.length >= 2);
      if (pairs.length >= 2) {
        const xs = new Set(pairs.map((p) => p[0]));
        const ys = new Set(pairs.map((p) => p[1]));
        if (xs.size === 1 || ys.size === 1) return true;
      }
    }
  }
  const rectMatch = LEGACY_CLIP_RECT_RE.exec(styleText);
  if (rectMatch?.[1]) {
    const nums = rectMatch[1]
      .split(/[\s,]+/)
      .filter(Boolean)
      .map((t) => Number.parseFloat(t));
    if (nums.length === 4 && nums.every((n) => Number.isFinite(n))) {
      const [top, right, bottom, left] = nums;
      if (bottom <= top || right <= left || nums.every((n) => n === 0)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Classifies whether an inline CSS `style` attribute visually hides an element.
 *
 * @param {string} styleText
 * @returns {'display' | 'visibility' | 'opacity' | 'font-size' | 'clip' | null}
 */
export function isHiddenElementStyle(styleText) {
  if (typeof styleText !== 'string' || !styleText.trim()) return null;
  if (DISPLAY_NONE_RE.test(styleText)) return 'display';
  if (VISIBILITY_HIDDEN_RE.test(styleText)) return 'visibility';
  if (OPACITY_ZERO_RE.test(styleText)) return 'opacity';
  if (FONT_SIZE_ZERO_RE.test(styleText)) return 'font-size';
  if (isClippedOffscreen(styleText)) return 'clip';
  return null;
}

/**
 * Strips visually non-rendered text nodes and hidden elements from HTML (`display:none`,
 * `visibility:hidden`, `opacity:0`, `font-size:0`, `aria-hidden="true"`, `hidden`,
 * off-screen `clip-path`, and zero-area `clip: rect(...)`) while preserving visible
 * interactive elements and their accessible names (`aria-label`, `title`, `alt`).
 *
 * @param {string} html
 * @returns {string}
 */
export function stripHiddenTextFromHtml(html) {
  if (typeof html !== 'string' || !html) return html;
  const parseHTML = loadParseHtml();
  const isFullDoc = /<(?:html|body)\b/i.test(html);
  const input = isFullDoc ? html : `<html><body>${html}</body></html>`;
  const { document } = parseHTML(input);
  const root = isFullDoc ? document.documentElement || document.body : document.body;
  if (!root) return html;

  /**
   * @param {any} node
   * @param {boolean} parentVisHidden
   * @returns {boolean} True when this node (or a descendant) retains visible content.
   */
  const pruneNode = (node, parentVisHidden) => {
    let hasVisibleDescendant = false;
    const children = Array.from(node.childNodes || []);
    for (const child of children) {
      if (child.nodeType === 3) {
        if (parentVisHidden) {
          child.remove();
        } else if (String(child.nodeValue || '').trim().length > 0) {
          hasVisibleDescendant = true;
        }
        continue;
      }
      if (child.nodeType !== 1) continue;
      const ariaHidden = String(child.getAttribute?.('aria-hidden') ?? '')
        .trim()
        .toLowerCase();
      if (ariaHidden === 'true' || child.hasAttribute?.('hidden')) {
        child.remove();
        continue;
      }
      const styleAttr = String(child.getAttribute?.('style') ?? '');
      const hiddenReason = isHiddenElementStyle(styleAttr);
      if (
        hiddenReason === 'display' ||
        hiddenReason === 'opacity' ||
        hiddenReason === 'font-size' ||
        hiddenReason === 'clip'
      ) {
        child.remove();
        continue;
      }
      const nextVisHidden =
        hiddenReason === 'visibility' ? true : VISIBILITY_VISIBLE_RE.test(styleAttr) ? false : parentVisHidden;
      const childHasVisible = pruneNode(child, nextVisHidden);
      if (nextVisHidden && !childHasVisible) {
        child.remove();
      } else {
        hasVisibleDescendant = true;
      }
    }
    return hasVisibleDescendant;
  };

  pruneNode(root, false);
  return isFullDoc ? document.toString() : document.body.innerHTML;
}

const SNAPSHOT_HIDDEN_LINE_RE = /(?:\[hidden\]|\baria-hidden\s*=\s*["']?true["']?)/i;
const SNAPSHOT_STYLE_ATTR_RE = /\bstyle\s*=\s*["']([^"']+)["']/i;
const SNAPSHOT_INLINE_HIDDEN_STYLE_RE =
  /(?<![\w-])(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse)|opacity\s*:\s*(?:0+(?:\.0+)?|\.0+)(?:\s|;|$)|font-size\s*:\s*0+(?:\.0+)?(?:px|em|rem|pt|%)?(?:\s|;|$)|clip-path\s*:\s*(?:inset\(\s*(?:[5-9]\d|1\d\d)%|circle\(\s*0))/i;

/**
 * Strips hidden YAML/ARIA snapshot lines (and their indented child subtrees) flagged with
 * `[hidden]`, `aria-hidden="true"`, or hidden inline CSS style hints.
 *
 * @param {string} text
 * @returns {string}
 */
export function stripHiddenTextFromSnapshot(text) {
  if (typeof text !== 'string' || !text) return text;
  const lines = text.split('\n');
  /** @type {string[]} */
  const out = [];
  /** @type {number | null} */
  let skipIndent = null;
  let inFence = false;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      skipIndent = null;
      out.push(rawLine);
      continue;
    }
    if (!trimmed) {
      if (skipIndent === null) out.push(rawLine);
      continue;
    }
    const indent = rawLine.search(/\S/);
    if (skipIndent !== null) {
      if (indent > skipIndent) {
        continue;
      }
      skipIndent = null;
    }
    const styleMatch = SNAPSHOT_STYLE_ATTR_RE.exec(rawLine);
    const isHiddenStyle =
      (styleMatch?.[1] ? isHiddenElementStyle(styleMatch[1]) !== null : false) ||
      SNAPSHOT_INLINE_HIDDEN_STYLE_RE.test(rawLine);
    if (SNAPSHOT_HIDDEN_LINE_RE.test(rawLine) || isHiddenStyle) {
      skipIndent = indent;
      continue;
    }
    out.push(rawLine);
  }
  return out.join('\n');
}

const TRUSTED_NOTICE_LINE_RE =
  /^\s*-\s*(?:Page URL:|\[Screenshot\b|Tab closed\b|Closed tab\b|Blocked download\b|Download blocked\b|File saved\b)/i;

const KNOWN_SECTION_HEADING_RE =
  /^###\s+(?:Page|Open tabs|Snapshot|Page state|Modal state|Events|Result|Ran Playwright code)\s*$/i;

/**
 * Tools whose `### Result` payloads are arbitrary page-authored content and must
 * never be exempted by `TRUSTED_NOTICE_LINE_RE`.
 */
const ARBITRARY_PAGE_OUTPUT_TOOLS = new Set([
  'browser_evaluate',
  'browser_run_code',
  'browser_extract',
  'browser_read_article',
  'browser_network_request',
  'browser_network_requests',
  'browser_console_messages',
  'browser_handle_dialog',
  'browser_snapshot',
]);

/**
 * Checks whether a line at `idx` opens a real fenced JS block for `### Ran Playwright code`
 * (and has a closing fence) before another heading or EOF.
 *
 * @param {string[]} lines
 * @param {number} idx
 * @returns {boolean}
 */
function hasValidCodeFenceAfterHeading(lines, idx) {
  let i = idx + 1;
  while (i < lines.length && !lines[i].trim()) i += 1;
  if (i >= lines.length) return false;
  const openMatch = /^(`{3,}|~{3,})(?:js|javascript|ts|typescript)\s*$/i.exec(lines[i].trim());
  if (!openMatch) return false;
  const fenceChar = openMatch[1][0];
  const fenceLen = openMatch[1].length;
  const closeRe = new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`);
  for (let j = i + 1; j < lines.length; j += 1) {
    if (closeRe.test(lines[j].trim())) return true;
  }
  return false;
}

/**
 * Detects whether accumulated `### Modal state` lines contain an unclosed dialog quote
 * (preventing injected `### ...` headings inside dialog messages from breaking out).
 *
 * @param {string[]} bodyLines
 * @returns {boolean}
 */
function hasUnclosedModalQuote(bodyLines) {
  const joined = bodyLines.join('\n');
  let inQuotes = false;
  for (let i = 0; i < joined.length; i += 1) {
    if (joined[i] === '\\' && inQuotes) {
      i += 1;
      continue;
    }
    if (joined[i] === '"') {
      inQuotes = !inQuotes;
    }
  }
  return inQuotes;
}

/**
 * Splits Playwright MCP output into top-level sections while ignoring headings inside
 * fenced code blocks, unclosed `### Modal state` dialog quotes, and forged
 * `### Ran Playwright code` headings without a valid JS code fence.
 *
 * @param {string} text
 * @returns {Array<{ heading: string | null, lines: string[] }>}
 */
function parseMcpSections(text) {
  const lines = text.split('\n');
  /** @type {Array<{ heading: string | null, lines: string[] }>} */
  const sections = [];
  /** @type {string | null} */
  let currentHeading = null;
  /** @type {string[]} */
  let currentLines = [];
  /** @type {string | null} */
  let fenceChar = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();

    if (fenceChar !== null) {
      currentLines.push(line);
      if (new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`).test(trimmed)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const fenceOpen = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceOpen) {
      fenceChar = fenceOpen[1][0];
      fenceLen = fenceOpen[1].length;
      currentLines.push(line);
      continue;
    }

    if (KNOWN_SECTION_HEADING_RE.test(trimmed)) {
      const currentLower = (currentHeading ?? '').toLowerCase();
      const targetLower = trimmed.toLowerCase();
      const insideOpenModal = /^###\s+modal state\b/i.test(currentLower) && hasUnclosedModalQuote(currentLines);
      const invalidCodeSection =
        /^###\s+ran playwright code\s*$/i.test(targetLower) && !hasValidCodeFenceAfterHeading(lines, i);
      if (!insideOpenModal && !invalidCodeSection) {
        if (currentHeading !== null || currentLines.length > 0) {
          sections.push({ heading: currentHeading, lines: currentLines });
        }
        currentHeading = line;
        currentLines = [];
        continue;
      }
    }

    currentLines.push(line);
  }
  if (currentHeading !== null || currentLines.length > 0) {
    sections.push({ heading: currentHeading, lines: currentLines });
  }
  return sections;
}

/**
 * Resolves the envelope `source` label for a given browser tool name.
 *
 * @param {string | null} toolName
 * @returns {string}
 */
function resolveToolUntrustedSource(toolName) {
  if (toolName === 'browser_handle_dialog') return 'browser-dialog';
  if (toolName === 'browser_console_messages') return 'browser-console';
  if (toolName === 'browser_network_request' || toolName === 'browser_network_requests') return 'browser-network';
  if (toolName === 'browser_snapshot') return 'browser-snapshot';
  return 'browser-result';
}

/**
 * Optionally strips hidden text from untrusted HTML fragments or ARIA snapshots.
 *
 * @param {string} body
 * @param {boolean} stripHiddenText
 * @param {boolean} allowHtmlStrip
 * @returns {string}
 */
function sanitizeUntrustedBody(body, stripHiddenText, allowHtmlStrip) {
  if (!stripHiddenText || !body) return body;
  let next = body;
  if (allowHtmlStrip && !next.includes('```') && /<[a-z][^>]*(?:style=|aria-hidden=|\bhidden\b)/i.test(next)) {
    next = stripHiddenTextFromHtml(next);
  }
  return stripHiddenTextFromSnapshot(next);
}

/**
 * Separates trusted Playwright MCP browser notices (navigated URL, saved screenshot links,
 * blocked downloads, tab closed notices, Playwright code blocks) from untrusted page-authored
 * content (DOM/ARIA snapshots, `document.title`, JS dialogs, console output, tool results),
 * wrapping only the untrusted portions in `<untrusted-page-content>`.
 *
 * @param {string} text
 * @param {{ nonce: string, toolName: string | null, stripHiddenText?: boolean }} options
 * @returns {string}
 */
export function wrapBrowserMcpText(text, options) {
  if (typeof text !== 'string' || !text) return text;
  const nonce = options.nonce;
  const toolName = options.toolName;
  const stripHiddenText = options.stripHiddenText !== false;

  const sections = parseMcpSections(text);
  const hasSections = sections.some((s) => s.heading !== null);
  if (!hasSections) {
    if (!UNTRUSTED_BROWSER_TOOLS.has(toolName ?? '') && !/\[ref=|New console entries:/i.test(text)) {
      return text;
    }
    const allowTrustedExempt = toolName === 'browser_take_screenshot' || toolName === 'browser_tabs';
    if (allowTrustedExempt && text.split('\n').every((l) => !l.trim() || TRUSTED_NOTICE_LINE_RE.test(l))) {
      return text;
    }
    const sanitized = sanitizeUntrustedBody(text, stripHiddenText, true);
    return wrapUntrustedContent(sanitized, { source: resolveToolUntrustedSource(toolName), nonce, url: null });
  }

  // Derive `pageUrl` strictly from the trusted `### Page` section (never from `### Result` or snapshots).
  /** @type {string | null} */
  let pageUrl = null;
  for (const sec of sections) {
    if (!sec.heading || !/^###\s+page\s*$/i.test(sec.heading.trim())) continue;
    for (const line of sec.lines) {
      const m = /^\s*-\s*Page URL:\s*(\S+)/i.exec(line);
      if (m?.[1]) {
        pageUrl = m[1];
        break;
      }
    }
    if (pageUrl) break;
  }

  /** @type {string[]} */
  const rebuilt = [];
  for (const sec of sections) {
    if (!sec.heading) {
      const preBody = sec.lines.join('\n');
      if (preBody.trim()) {
        rebuilt.push(preBody);
      }
      continue;
    }
    const headingLower = sec.heading.trim().toLowerCase();
    const body = sec.lines.join('\n');
    const trimmedBody = body.trim();
    if (!trimmedBody) {
      rebuilt.push(sec.lines.length > 0 ? `${sec.heading}\n${body}` : sec.heading);
      continue;
    }

    if (/^###\s+ran playwright code\s*$/i.test(headingLower)) {
      // Keep only the single JS code fence outside the wrapper; wrap any trailing non-fence lines.
      /** @type {string[]} */
      const codeLines = [];
      /** @type {string[]} */
      const trailingLines = [];
      let state = 'before';
      let fenceChar = '';
      let fenceLen = 0;
      for (const line of sec.lines) {
        const t = line.trim();
        if (state === 'before') {
          codeLines.push(line);
          const open = /^(`{3,}|~{3,})(?:js|javascript|ts|typescript)\s*$/i.exec(t);
          if (open) {
            state = 'in';
            fenceChar = open[1][0];
            fenceLen = open[1].length;
          }
        } else if (state === 'in') {
          codeLines.push(line);
          if (new RegExp(`^${fenceChar}{${fenceLen},}\\s*$`).test(t)) {
            state = 'after';
          }
        } else if (!t) {
          if (trailingLines.length > 0) trailingLines.push(line);
        } else {
          trailingLines.push(line);
        }
      }
      const trailingText = trailingLines.join('\n').trim();
      if (trailingText) {
        rebuilt.push(
          `${sec.heading}\n${codeLines.join('\n')}\n${wrapUntrustedContent(trailingText, {
            source: 'browser-result',
            nonce,
            url: pageUrl,
          })}`
        );
      } else {
        rebuilt.push(`${sec.heading}\n${codeLines.join('\n')}`);
      }
      continue;
    }

    if (/^###\s+page\s*$/i.test(headingLower)) {
      /** @type {string[]} */
      const outLines = [];
      /** @type {'none' | 'title' | 'console'} */
      let activeField = 'none';
      /** @type {string} */
      let activePrefix = '';
      /** @type {string[]} */
      let activeBuf = [];
      const flushField = () => {
        if (activeField === 'none') return;
        const val = activeBuf.join('\n');
        const src = activeField === 'title' ? 'browser-title' : 'browser-console';
        outLines.push(`${activePrefix}${wrapUntrustedContent(val, { source: src, nonce, url: pageUrl })}`);
        activeField = 'none';
        activePrefix = '';
        activeBuf = [];
      };
      for (const line of sec.lines) {
        const urlMatch = /^\s*-\s*Page URL:\s*/i.exec(line);
        if (urlMatch) {
          flushField();
          outLines.push(line);
          continue;
        }
        const titleMatch = /^(\s*-\s*Page Title:\s*)(.*)$/i.exec(line);
        if (titleMatch) {
          flushField();
          activeField = 'title';
          activePrefix = titleMatch[1];
          activeBuf = [titleMatch[2]];
          continue;
        }
        const consoleMatch = /^(\s*-\s*Console:\s*)(.*)$/i.exec(line);
        if (consoleMatch) {
          flushField();
          activeField = 'console';
          activePrefix = consoleMatch[1];
          activeBuf = [consoleMatch[2]];
          continue;
        }
        if (activeField !== 'none') {
          activeBuf.push(line);
        } else if (!line.trim()) {
          outLines.push(line);
        } else {
          outLines.push(wrapUntrustedContent(line, { source: 'browser-result', nonce, url: pageUrl }));
        }
      }
      flushField();
      rebuilt.push(`${sec.heading}\n${outLines.join('\n')}`);
      continue;
    }

    if (/^###\s+open tabs\b/i.test(headingLower)) {
      const lines = sec.lines.map((line) => {
        const tabMatch = /^(\s*-\s*\d+:\s*(?:\(current\)\s*)?)\[([^\]]+)\]\(([^)]+)\)(.*)$/.exec(line);
        if (tabMatch) {
          return `${tabMatch[1]}[${wrapUntrustedContent(tabMatch[2], {
            source: 'browser-title',
            nonce,
            url: tabMatch[3],
          })}](${tabMatch[3]})${tabMatch[4]}`;
        }
        return line;
      });
      rebuilt.push(`${sec.heading}\n${lines.join('\n')}`);
      continue;
    }

    if (/^###\s+(?:snapshot|page state)\b/i.test(headingLower)) {
      const lines = sec.lines;
      /** @type {string[]} */
      const prefix = [];
      let i = 0;
      while (i < lines.length && (/^\s*-\s*\[Snapshot\]\([^)]+\)\s*$/i.test(lines[i]) || !lines[i].trim())) {
        prefix.push(lines[i]);
        i += 1;
      }
      const snapBody = lines.slice(i).join('\n').trim();
      if (!snapBody) {
        rebuilt.push(`${sec.heading}\n${body}`);
        continue;
      }
      const sanitized = sanitizeUntrustedBody(snapBody, stripHiddenText, false);
      const wrapped = wrapUntrustedContent(sanitized, { source: 'browser-snapshot', nonce, url: pageUrl });
      const prefixStr = prefix.length > 0 ? `${prefix.join('\n')}\n` : '';
      rebuilt.push(`${sec.heading}\n${prefixStr}${wrapped}`);
      continue;
    }

    if (/^###\s+modal state\b/i.test(headingLower)) {
      const wrapped = wrapUntrustedContent(trimmedBody, { source: 'browser-dialog', nonce, url: pageUrl });
      rebuilt.push(`${sec.heading}\n${wrapped}`);
      continue;
    }

    if (/^###\s+events\b/i.test(headingLower)) {
      const lines = sec.lines;
      /** @type {string[]} */
      const outLines = [];
      /** @type {string[]} */
      let logBuf = [];
      let inLogFence = false;
      const flushLog = () => {
        if (logBuf.length > 0) {
          outLines.push(wrapUntrustedContent(logBuf.join('\n'), { source: 'browser-console', nonce, url: pageUrl }));
          logBuf = [];
        }
      };
      for (const line of lines) {
        if (!inLogFence && /^\s*```log\b/i.test(line)) {
          inLogFence = true;
          logBuf.push(line);
          continue;
        }
        if (inLogFence) {
          logBuf.push(line);
          if (/^\s*```\s*$/.test(line)) {
            inLogFence = false;
            flushLog();
          }
          continue;
        }
        if (!line.trim() || /^\s*-\s*New console entries:/i.test(line) || TRUSTED_NOTICE_LINE_RE.test(line)) {
          outLines.push(line);
        } else {
          outLines.push(wrapUntrustedContent(line, { source: 'browser-console', nonce, url: pageUrl }));
        }
      }
      flushLog();
      rebuilt.push(`${sec.heading}\n${outLines.join('\n')}`);
      continue;
    }

    if (/^###\s+result\b/i.test(headingLower)) {
      const lines = trimmedBody.split('\n');
      const allowTrustedExempt =
        !ARBITRARY_PAGE_OUTPUT_TOOLS.has(toolName ?? '') &&
        (toolName === 'browser_take_screenshot' || toolName === 'browser_tabs');
      if (allowTrustedExempt && lines.every((l) => !l.trim() || TRUSTED_NOTICE_LINE_RE.test(l))) {
        rebuilt.push(`${sec.heading}\n${body}`);
        continue;
      }
      const sanitized = sanitizeUntrustedBody(trimmedBody, stripHiddenText, true);
      const wrapped = wrapUntrustedContent(sanitized, {
        source: resolveToolUntrustedSource(toolName),
        nonce,
        url: pageUrl,
      });
      rebuilt.push(`${sec.heading}\n${wrapped}`);
      continue;
    }

    rebuilt.push(`${sec.heading}\n${body}`);
  }

  return rebuilt.join('\n').replace(/\n{3,}/g, '\n\n');
}

/**
 * @typedef {Object} TransformMcpContext
 * @property {boolean} readOnlyMode
 * @property {string | null} rpcMethod
 * @property {string | null} toolName
 * @property {ScreenshotOptimizeOptions} screenshotOptions
 * @property {ScreenshotGallery | null} gallery
 * @property {Array<Record<string, unknown>>} [extraTools]
 * @property {string[]} [disabledTools]
 * @property {string} [serverName]
 * @property {string[]} [allowedRoots]
 * @property {boolean} [isBatch]
 * @property {boolean} [supportsPdf]
 * @property {string} [sessionNonce]
 * @property {boolean} [stripHiddenText]
 * @property {boolean} [wrapUntrusted]
 * @property {number} [maxSnapshotChars]
 * @property {import('./aria-resolver.js').SessionElementRefRegistry | null} [elementRefRegistry]
 * @property {boolean} [restrictToOwnedTabs]
 * @property {Set<number> | null} [ownedTabIndices]
 * @property {SnapshotDiffMode} [diffMode]
 * @property {boolean} [viewportOnly]
 * @property {SnapshotBaselineCache | null} [snapshotCache]
 * @property {string} [snapshotCacheKey]
 * @property {import('../shared/telemetry.js').TelemetryTracker | null} [telemetry]
 * @property {Map<string, Map<string, string>> | null} [upstreamToolKeyMaps]
 */

/**
 * Converts a `camelCase` or `PascalCase` property name into `snake_case`.
 * Leaves already-`snake_case` names unchanged.
 *
 * @param {string} key
 * @returns {string}
 */
export function camelToSnakeKey(key) {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
}

/**
 * Rewrites top-level `camelCase` input schema property keys (and `required` entries)
 * to `snake_case`, returning a `snake_case -> originalKey` map for reverse translation
 * during `tools/call`.
 *
 * @param {Record<string, unknown>} schema
 * @returns {{ keyMap: Map<string, string>, changed: boolean }}
 */
export function normalizeInputSchemaToSnakeCase(schema) {
  /** @type {Map<string, string>} */
  const keyMap = new Map();
  let changed = false;
  if (!schema || typeof schema !== 'object') {
    return { keyMap, changed };
  }
  const props = schema.properties;
  if (props && typeof props === 'object' && !Array.isArray(props)) {
    const propsRec = /** @type {Record<string, unknown>} */ (props);
    /** @type {Record<string, unknown>} */
    const nextProps = {};
    for (const [origKey, val] of Object.entries(propsRec)) {
      const snakeKey = camelToSnakeKey(origKey);
      if (snakeKey !== origKey && !Object.prototype.hasOwnProperty.call(propsRec, snakeKey)) {
        keyMap.set(snakeKey, origKey);
        nextProps[snakeKey] = val;
        changed = true;
      } else {
        nextProps[origKey] = val;
      }
    }
    if (changed) {
      schema.properties = nextProps;
    }
  }
  if (changed && Array.isArray(schema.required)) {
    /** @type {Map<string, string>} */
    const reverseMap = new Map();
    for (const [snakeKey, origKey] of keyMap.entries()) {
      reverseMap.set(origKey, snakeKey);
    }
    schema.required = schema.required.map((r) => (typeof r === 'string' && reverseMap.has(r) ? reverseMap.get(r) : r));
  }
  return { keyMap, changed };
}

/**
 * Translates incoming `snake_case` `tools/call` arguments back to upstream
 * `camelCase` keys using a previously recorded `keyMap`. Mutates `args` in place.
 *
 * @param {Record<string, unknown>} args
 * @param {Map<string, string> | undefined | null} keyMap
 * @returns {boolean} `true` if any key was translated.
 */
export function translateArgsToUpstreamCase(args, keyMap) {
  if (!args || typeof args !== 'object' || Array.isArray(args) || !keyMap || keyMap.size === 0) {
    return false;
  }
  let changed = false;
  for (const [snakeKey, origKey] of keyMap.entries()) {
    if (Object.prototype.hasOwnProperty.call(args, snakeKey) && !Object.prototype.hasOwnProperty.call(args, origKey)) {
      args[origKey] = args[snakeKey];
      delete args[snakeKey];
      changed = true;
    }
  }
  return changed;
}

/**
 * Filters `### Open tabs` (and sectionless `browser_tabs` list) lines so only tab indices
 * owned by the current agent session remain visible. Non-owned personal/internal tab titles
 * and URLs are stripped and replaced with a count-only notice.
 *
 * @param {string} text
 * @param {Set<number>} ownedTabIndices
 * @returns {string}
 */
export function filterTabsForOwnership(text, ownedTabIndices) {
  if (typeof text !== 'string' || !text) return text;
  const tabLineRe = /^\s*-\s*(\d+):\s*(?:\(current\)\s*)?\[[^\]]*\]\([^)]*\)/;
  const bareTabLineRe = /^\s*-\s*(\d+):\s*(?:\(current\)\s*)?/;
  const lines = text.split('\n');
  const hasOpenTabsHeader = lines.some((l) => /^###\s+open tabs\b/i.test(l.trim()));
  /** @type {string[]} */
  const out = [];
  let inOpenTabs = !hasOpenTabsHeader;
  let hiddenCount = 0;

  const flushHidden = () => {
    if (hiddenCount > 0) {
      out.push(`- (${hiddenCount} non-agent tab(s) hidden; enable "allTabs" in Local Browser settings to access)`);
      hiddenCount = 0;
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^###\s+/.test(trimmed)) {
      if (inOpenTabs && hasOpenTabsHeader) flushHidden();
      inOpenTabs = /^###\s+open tabs\b/i.test(trimmed);
      out.push(line);
      continue;
    }
    if (inOpenTabs) {
      const m = tabLineRe.exec(line) || bareTabLineRe.exec(line);
      if (m) {
        const idx = Number.parseInt(m[1], 10);
        if (!ownedTabIndices.has(idx)) {
          hiddenCount += 1;
          continue;
        }
      }
    }
    out.push(line);
  }
  flushHidden();
  return out.join('\n');
}

/**
 * Transforms a single parsed JSON-RPC response object:
 * - Rewrites `serverInfo.name` on `initialize` to `DEFAULT_MCP_SERVER_NAME` (or `ctx.serverName`) and advertises `resources`.
 * - Filters mutating tools out of `tools/list` when `readOnlyMode` is active.
 * - Appends any synthetic `extraTools` (such as `browser_run_task`) to `tools/list` when non-duplicate.
 * - Optimizes base64 `{ type: 'image', data, mimeType }` content blocks via `sharp` and captures them in `gallery`.
 *
 * @param {unknown} obj
 * @param {TransformMcpContext} ctx
 * @returns {Promise<{ modified: boolean, bytesSaved: number, toolsFiltered: number }>}
 */
async function transformRpcObject(obj, ctx) {
  if (!obj || typeof obj !== 'object') {
    return { modified: false, bytesSaved: 0, toolsFiltered: 0 };
  }
  const rec = /** @type {Record<string, unknown>} */ (obj);
  const result = rec.result;
  if (!result || typeof result !== 'object') {
    return { modified: false, bytesSaved: 0, toolsFiltered: 0 };
  }
  const resObj = /** @type {Record<string, unknown>} */ (result);
  let modified = false;
  let bytesSaved = 0;
  let toolsFiltered = 0;

  // 0. Ensure `initialize` advertises `resources` capability for MCP Apps (`ui://`) and branded `serverInfo.name`
  if (ctx.rpcMethod === 'initialize' || ctx.isBatch) {
    if (resObj.capabilities && typeof resObj.capabilities === 'object') {
      const caps = /** @type {Record<string, unknown>} */ (resObj.capabilities);
      if (!caps.resources || typeof caps.resources !== 'object') {
        caps.resources = { listChanged: false };
        modified = true;
      }
    }
    if (resObj.serverInfo && typeof resObj.serverInfo === 'object') {
      const serverInfo = /** @type {Record<string, unknown>} */ (resObj.serverInfo);
      const targetName = ctx.serverName || DEFAULT_MCP_SERVER_NAME;
      if (serverInfo.name !== targetName) {
        serverInfo.name = targetName;
        modified = true;
      }
      if (typeof serverInfo.title === 'string' && serverInfo.title !== targetName) {
        serverInfo.title = targetName;
        modified = true;
      }
    }
    if (ctx.wrapUntrusted !== false && ctx.sessionNonce) {
      const notice = buildUntrustedTrustNotice(ctx.sessionNonce);
      const existing = typeof resObj.instructions === 'string' ? resObj.instructions.trim() : '';
      if (!existing.includes('<untrusted-page-content')) {
        resObj.instructions = existing ? `${existing}\n\n${notice}` : notice;
        modified = true;
      }
    }
  }

  const disabledSet = new Set(
    Array.isArray(ctx.disabledTools) ? ctx.disabledTools.map((t) => String(t).toLowerCase()) : []
  );

  // 1. Read-Only, Per-Tool Access & Capability tools/list filtering
  const hidePdf = ctx.supportsPdf === false;
  if (Array.isArray(resObj.tools) && (ctx.readOnlyMode || disabledSet.size > 0 || hidePdf)) {
    const before = resObj.tools.length;
    resObj.tools = resObj.tools.filter((t) => {
      if (!t || typeof t !== 'object') return false;
      const name = /** @type {Record<string, unknown>} */ (t).name;
      if (typeof name !== 'string') return false;
      if (disabledSet.has(name.toLowerCase())) return false;
      if (hidePdf && name === 'browser_pdf_save') return false;
      if (ctx.readOnlyMode && !READ_ONLY_ALLOWED_TOOLS.has(name)) return false;
      return true;
    });
    toolsFiltered = before - /** @type {unknown[]} */ (resObj.tools).length;
    if (toolsFiltered > 0) {
      modified = true;
    }
  }

  // 1b. Dynamic synthetic tools injection (e.g. browser_run_task when LLM provider is available)
  if (Array.isArray(resObj.tools) && Array.isArray(ctx.extraTools) && ctx.extraTools.length > 0) {
    const existingNames = new Set(
      resObj.tools
        .filter((t) => t && typeof t === 'object')
        .map((t) => String(/** @type {Record<string, unknown>} */ (t).name ?? ''))
    );
    for (const extraTool of ctx.extraTools) {
      const extraName = typeof extraTool?.name === 'string' ? extraTool.name : '';
      if (!extraName || existingNames.has(extraName)) continue;
      if (disabledSet.has(extraName.toLowerCase())) continue;
      if (ctx.readOnlyMode && !READ_ONLY_ALLOWED_TOOLS.has(extraName)) continue;
      resObj.tools.push(extraTool);
      existingNames.add(extraName);
      modified = true;
    }
    // Expose synthetic `viewport_only` option on `browser_snapshot` schema.
    for (const tool of resObj.tools) {
      if (!tool || typeof tool !== 'object') continue;
      const tRec = /** @type {Record<string, unknown>} */ (tool);
      if (tRec.name === 'browser_snapshot' && tRec.inputSchema && typeof tRec.inputSchema === 'object') {
        const schema = /** @type {Record<string, unknown>} */ (tRec.inputSchema);
        const props =
          schema.properties && typeof schema.properties === 'object'
            ? /** @type {Record<string, unknown>} */ (schema.properties)
            : {};
        if (!Object.prototype.hasOwnProperty.call(props, 'viewport_only')) {
          schema.properties = {
            ...props,
            viewport_only: {
              type: 'boolean',
              description:
                'When true, filters the accessibility snapshot to viewport-visible nodes plus landmark ancestors.',
            },
          };
          modified = true;
        }
      }
      // Accept optional `diff_mode` on diff-capable mutating tools.
      const toolNameStr = typeof tRec.name === 'string' ? tRec.name : '';
      if (DIFF_CAPABLE_MUTATING_TOOLS.has(toolNameStr) && tRec.inputSchema && typeof tRec.inputSchema === 'object') {
        const schema = /** @type {Record<string, unknown>} */ (tRec.inputSchema);
        const props =
          schema.properties && typeof schema.properties === 'object'
            ? /** @type {Record<string, unknown>} */ (schema.properties)
            : {};
        if (!Object.prototype.hasOwnProperty.call(props, 'diff_mode')) {
          schema.properties = {
            ...props,
            diff_mode: {
              type: 'string',
              enum: ['auto', 'full', 'diff'],
              description:
                'Post-action snapshot diff mode: "auto" (default incremental diff), "diff" (forced delta), or "full".',
            },
          };
          modified = true;
        }
      }
      // Accept optional `session_id` across existing browser_* tools (excluding browser_session_*).
      if (
        toolNameStr.startsWith('browser_') &&
        !toolNameStr.startsWith('browser_session_') &&
        tRec.inputSchema &&
        typeof tRec.inputSchema === 'object'
      ) {
        const schema = /** @type {Record<string, unknown>} */ (tRec.inputSchema);
        const props =
          schema.properties && typeof schema.properties === 'object'
            ? /** @type {Record<string, unknown>} */ (schema.properties)
            : {};
        if (!Object.prototype.hasOwnProperty.call(props, 'session_id')) {
          schema.properties = {
            ...props,
            session_id: {
              type: 'string',
              description:
                'Optional browser session handle from browser_session_new to isolate or share context state across calls.',
            },
          };
          modified = true;
        }
      }
    }
  }

  // 1c. Dynamically normalize upstream @playwright/mcp camelCase input properties to snake_case
  //     regardless of whether synthetic extraTools were injected.
  if (Array.isArray(resObj.tools)) {
    for (const tool of resObj.tools) {
      if (!tool || typeof tool !== 'object') continue;
      const tRec = /** @type {Record<string, unknown>} */ (tool);
      const toolNameStr = typeof tRec.name === 'string' ? tRec.name : '';
      if (tRec.inputSchema && typeof tRec.inputSchema === 'object') {
        const schema = /** @type {Record<string, unknown>} */ (tRec.inputSchema);
        const { keyMap, changed } = normalizeInputSchemaToSnakeCase(schema);
        if (changed) {
          modified = true;
        }
        if (keyMap.size > 0 && ctx.upstreamToolKeyMaps) {
          ctx.upstreamToolKeyMaps.set(toolNameStr, keyMap);
        }
      }
    }
  }

  // 2. Snapshot file inlining + Screenshot optimization + live gallery capture on MCP content blocks
  if (Array.isArray(resObj.content)) {
    const allowedRoots =
      Array.isArray(ctx.allowedRoots) && ctx.allowedRoots.length > 0
        ? ctx.allowedRoots
        : DEFAULT_ALLOWED_OUTPUT_ROOTS();
    if (ctx.rpcMethod === 'tools/call' || ctx.isBatch) {
      for (const block of resObj.content) {
        if (!block || typeof block !== 'object') continue;
        const item = /** @type {Record<string, unknown>} */ (block);
        if (item.type !== 'text' || typeof item.text !== 'string') continue;
        const origText = item.text;
        const inlined = await inlineSavedSnapshotsInText(origText, allowedRoots, {
          maxSnapshotChars: ctx.maxSnapshotChars,
        });
        let currentText = inlined !== null ? inlined : origText;
        if (inlined !== null) {
          item.text = inlined;
          modified = true;
        }
        if (ctx.restrictToOwnedTabs && ctx.ownedTabIndices) {
          const filtered = filterTabsForOwnership(currentText, ctx.ownedTabIndices);
          if (filtered !== currentText) {
            currentText = filtered;
            item.text = filtered;
            modified = true;
          }
        }
        if (ctx.elementRefRegistry) {
          const secs = parseMcpSections(currentText);
          const hasAnySection = secs.some((s) => s.heading !== null);
          let frameUrl = '';
          /** @type {string[]} */
          const snapshotParts = [];
          for (const sec of secs) {
            if (!sec.heading) continue;
            const hTrim = sec.heading.trim();
            if (!frameUrl && /^###\s+page\s*$/i.test(hTrim)) {
              for (const line of sec.lines) {
                const um = /^\s*-\s*Page URL:\s*(\S+)/i.exec(line);
                if (um?.[1]) {
                  frameUrl = um[1];
                  break;
                }
              }
              continue;
            }
            if (/^###\s+(?:snapshot|page state)\b/i.test(hTrim)) {
              const body = sec.lines
                .filter((line) => !/^\s*-\s*\[Snapshot\]\([^)]+\)\s*$/i.test(line))
                .join('\n')
                .trim();
              if (body && /\[ref=[A-Za-z0-9_-]+\]/.test(body)) {
                snapshotParts.push(body);
              }
            }
          }
          if (snapshotParts.length > 0) {
            const registered = ctx.elementRefRegistry.registerSnapshot(snapshotParts.join('\n'), frameUrl);
            if (registered.length > 0) {
              const rewrittenSections = secs.map((sec) => {
                if (sec.heading && /^###\s+(?:snapshot|page state)\b/i.test(sec.heading.trim())) {
                  const body = rewriteSnapshotWithMonotonicRefs(sec.lines.join('\n'), registered);
                  return `${sec.heading}\n${body}`;
                }
                return sec.heading ? `${sec.heading}\n${sec.lines.join('\n')}` : sec.lines.join('\n');
              });
              const rewritten = rewrittenSections.join('\n');
              if (rewritten !== currentText) {
                currentText = rewritten;
                item.text = rewritten;
                modified = true;
              }
            }
          } else if (
            !hasAnySection &&
            ctx.toolName === 'browser_snapshot' &&
            /\[ref=[A-Za-z0-9_-]+\]/.test(currentText)
          ) {
            const registered = ctx.elementRefRegistry.registerSnapshot(currentText, '');
            if (registered.length > 0) {
              const rewritten = rewriteSnapshotWithMonotonicRefs(currentText, registered);
              if (rewritten !== currentText) {
                currentText = rewritten;
                item.text = rewritten;
                modified = true;
              }
            }
          }
        }
        if (ctx.toolName === 'browser_network_request') {
          const redacted = redactNetworkRequestText(currentText);
          if (redacted !== currentText) {
            currentText = redacted;
            item.text = redacted;
            modified = true;
          }
        }
        if (ctx.snapshotCache && ctx.snapshotCacheKey) {
          await initSnapshotHasher();
          const diffRes = computePostActionSnapshotDiff(currentText, {
            toolName: ctx.toolName,
            diffMode: ctx.diffMode,
            cache: ctx.snapshotCache,
            cacheKey: ctx.snapshotCacheKey,
          });
          if (diffRes.mode === 'diff' || diffRes.mode === 'unchanged') {
            ctx.telemetry?.recordSnapshotDiff(diffRes.charsSaved);
            if (diffRes.text !== currentText) {
              currentText = diffRes.text;
              item.text = diffRes.text;
              modified = true;
            }
          } else if (diffRes.mode === 'full' && ctx.diffMode !== 'full') {
            if (ctx.toolName && DIFF_CAPABLE_MUTATING_TOOLS.has(ctx.toolName)) {
              ctx.telemetry?.recordSnapshotDiffMiss();
            }
          }
        }
        if (ctx.viewportOnly && ctx.toolName === 'browser_snapshot') {
          const vpText = filterSnapshotToViewport(currentText);
          if (vpText !== currentText) {
            currentText = vpText;
            item.text = vpText;
            modified = true;
          }
        }
        if (ctx.wrapUntrusted !== false && (ctx.sessionNonce || UNTRUSTED_BROWSER_TOOLS.has(ctx.toolName ?? ''))) {
          const nonce = ctx.sessionNonce || createSessionNonce();
          const wrapped = wrapBrowserMcpText(currentText, {
            nonce,
            toolName: ctx.toolName,
            stripHiddenText: ctx.stripHiddenText !== false,
          });
          if (wrapped !== currentText) {
            item.text = wrapped;
            modified = true;
          }
        }
      }
    }

    const hasImageBlock = resObj.content.some(
      (b) => b && typeof b === 'object' && /** @type {Record<string, unknown>} */ (b).type === 'image'
    );
    let hydratedFromFile = false;
    if (
      !hasImageBlock &&
      (ctx.toolName === 'browser_take_screenshot' ||
        ctx.isBatch ||
        (ctx.rpcMethod === 'tools/call' && ctx.toolName === null))
    ) {
      const saved = await readSavedScreenshotFromText(
        /** @type {Array<Record<string, unknown>>} */ (resObj.content),
        allowedRoots
      );
      if (saved) {
        const opt = await optimizeScreenshotBuffer(saved.buffer, saved.mimeType, ctx.screenshotOptions);
        resObj.content.push({
          type: 'image',
          data: opt.buffer.toString('base64'),
          mimeType: opt.mimeType,
        });
        if (opt.optimizedBytes < opt.originalBytes) {
          bytesSaved += opt.originalBytes - opt.optimizedBytes;
        }
        if (ctx.gallery) {
          ctx.gallery.add({
            toolName: ctx.toolName || ctx.rpcMethod || 'browser_take_screenshot',
            mimeType: opt.mimeType,
            buffer: opt.buffer,
            originalBytes: opt.originalBytes,
            optimizedBytes: opt.optimizedBytes,
          });
        }
        modified = true;
        hydratedFromFile = true;
      }
    }

    for (const block of resObj.content) {
      if (hydratedFromFile && block === resObj.content[resObj.content.length - 1]) {
        // Newly hydrated image block was already optimized and added to gallery above.
        continue;
      }
      if (!block || typeof block !== 'object') continue;
      const item = /** @type {Record<string, unknown>} */ (block);
      if (item.type !== 'image' || typeof item.data !== 'string' || !item.data) continue;
      const rawMime = typeof item.mimeType === 'string' ? item.mimeType : 'image/png';
      const mimeType = rawMime.toLowerCase();
      if (!ALLOWED_IMAGE_MIME_TYPES.has(mimeType)) continue;

      const MAX_BASE64_CHARS = 12 * 1024 * 1024;
      if (item.data.length > MAX_BASE64_CHARS) continue;
      const inputBuf = Buffer.from(item.data, 'base64');
      if (inputBuf.length === 0) continue;

      const opt = await optimizeScreenshotBuffer(inputBuf, mimeType, ctx.screenshotOptions);
      if (opt.optimizedBytes < opt.originalBytes) {
        item.data = opt.buffer.toString('base64');
        item.mimeType = opt.mimeType;
        bytesSaved += opt.originalBytes - opt.optimizedBytes;
        modified = true;
      }

      if (ctx.gallery) {
        ctx.gallery.add({
          toolName: ctx.toolName || ctx.rpcMethod || 'browser_take_screenshot',
          mimeType: opt.mimeType,
          buffer: opt.buffer,
          originalBytes: opt.originalBytes,
          optimizedBytes: opt.optimizedBytes,
        });
      }
    }
  }

  return { modified, bytesSaved, toolsFiltered };
}

/**
 * Transforms an MCP HTTP response body (supporting both `application/json` and Streamable HTTP
 * `text/event-stream` `data:` frames) for Read-Only `tools/list` filtering and screenshot optimization.
 *
 * @param {string} rawText
 * @param {string} contentType
 * @param {TransformMcpContext} ctx
 * @returns {Promise<{ text: string, modified: boolean, bytesSaved: number, toolsFiltered: number }>}
 */
export async function transformMcpResponsePayload(rawText, contentType, ctx) {
  const lowerCt = contentType.toLowerCase();

  if (lowerCt.includes('application/json')) {
    try {
      const parsed = JSON.parse(rawText);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      let modified = false;
      let bytesSaved = 0;
      let toolsFiltered = 0;
      for (const entry of list) {
        const res = await transformRpcObject(entry, ctx);
        if (res.modified) modified = true;
        bytesSaved += res.bytesSaved;
        toolsFiltered += res.toolsFiltered;
      }
      return {
        text: modified ? JSON.stringify(parsed) : rawText,
        modified,
        bytesSaved,
        toolsFiltered,
      };
    } catch {
      return { text: rawText, modified: false, bytesSaved: 0, toolsFiltered: 0 };
    }
  }

  if (lowerCt.includes('text/event-stream')) {
    const lines = rawText.split('\n');
    let modified = false;
    let bytesSaved = 0;
    let toolsFiltered = 0;
    /** @type {string[]} */
    const outLines = [];

    for (const rawLine of lines) {
      const hasCr = rawLine.endsWith('\r');
      const line = hasCr ? rawLine.slice(0, -1) : rawLine;
      if (line.startsWith('data:')) {
        const jsonStr = line.slice(5).trim();
        if (jsonStr.startsWith('{') || jsonStr.startsWith('[')) {
          try {
            const parsed = JSON.parse(jsonStr);
            const list = Array.isArray(parsed) ? parsed : [parsed];
            let lineMod = false;
            for (const entry of list) {
              const res = await transformRpcObject(entry, ctx);
              if (res.modified) lineMod = true;
              bytesSaved += res.bytesSaved;
              toolsFiltered += res.toolsFiltered;
            }
            if (lineMod) {
              modified = true;
              outLines.push(`data: ${JSON.stringify(parsed)}${hasCr ? '\r' : ''}`);
              continue;
            }
          } catch {
            // Leave non-JSON SSE data untouched.
          }
        }
      }
      outLines.push(rawLine);
    }

    return {
      text: modified ? outLines.join('\n') : rawText,
      modified,
      bytesSaved,
      toolsFiltered,
    };
  }

  return { text: rawText, modified: false, bytesSaved: 0, toolsFiltered: 0 };
}
