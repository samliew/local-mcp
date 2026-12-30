// @ts-check
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
/** @type {Promise<typeof import('sharp')> | null} */
let _sharpModPromise = null;
async function loadSharp() {
  return (await (_sharpModPromise ??= import('sharp'))).default;
}
import { redactInlineCredentials } from '../shared/audit-log.js';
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
export const DEFAULT_ALLOWED_OUTPUT_ROOTS = () => [path.join(os.homedir(), '.local-mcp', 'output')];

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
/** @type {Map<string, { value: string | null, expiresAt: number }>} */
const realRootCache = new Map();

/**
 * Resolves and TTL-caches `realpath(path.resolve(root))` for allowed output roots.
 *
 * @param {string[]} allowedRoots
 * @returns {Promise<string[]>}
 */
async function resolveCachedRealRoots(allowedRoots) {
  const now = Date.now();
  /** @type {string[]} */
  const realRoots = [];
  await Promise.all(
    allowedRoots.map(async (root) => {
      if (!root || typeof root !== 'string') return;
      const resolved = path.resolve(root);
      const cached = realRootCache.get(resolved);
      if (cached && now < cached.expiresAt) {
        if (cached.value) realRoots.push(cached.value);
        return;
      }
      try {
        const rp = await realpath(resolved);
        realRootCache.set(resolved, { value: rp, expiresAt: now + REAL_ROOT_CACHE_TTL_MS });
        realRoots.push(rp);
      } catch {
        realRootCache.set(resolved, { value: null, expiresAt: now + 5_000 });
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
 * @returns {Promise<string | null>} Updated text, or `null` if unchanged.
 */
export async function inlineSavedSnapshotsInText(text, allowedRoots = DEFAULT_ALLOWED_OUTPUT_ROOTS()) {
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
          if (yaml.length > MAX_INLINE_SNAPSHOT_CHARS) {
            const totalChars = yaml.length;
            const totalBytes = Buffer.byteLength(yaml, 'utf8');
            const omittedChars = totalChars - MAX_INLINE_SNAPSHOT_CHARS;
            yaml = `${yaml.slice(0, MAX_INLINE_SNAPSHOT_CHARS)}\n# ... (truncated: omitted ${omittedChars} chars of ${totalChars} chars / ${totalBytes} bytes; use browser_find to query specific elements in the full page tree)`;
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
 */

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
        const inlined = await inlineSavedSnapshotsInText(origText, allowedRoots);
        const currentText = inlined !== null ? inlined : origText;
        if (inlined !== null) {
          item.text = inlined;
          modified = true;
        }
        if (ctx.toolName === 'browser_network_request') {
          const redacted = redactNetworkRequestText(currentText);
          if (redacted !== currentText) {
            item.text = redacted;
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
