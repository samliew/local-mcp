// @ts-check
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { READ_ONLY_ALLOWED_TOOLS } from './policy-engine.js';

const SCREENSHOT_MIME_BY_EXT = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
]);

/**
 * Checks whether `targetPath` resolves strictly inside one of `allowedRoots`.
 *
 * @param {string} targetPath
 * @param {string[]} allowedRoots
 * @returns {boolean}
 */
function isWithinAllowedRoots(targetPath, allowedRoots) {
  const resolvedTarget = path.resolve(targetPath);
  for (const root of allowedRoots) {
    const resolvedRoot = path.resolve(root);
    const rel = path.relative(resolvedRoot, resolvedTarget);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      return true;
    }
  }
  return false;
}

const MAX_INLINE_SNAPSHOT_CHARS = 60_000;
const MAX_INLINE_LOG_CHARS = 6_000;

/**
 * Replaces `- [Snapshot](path.yml)` and `- New console entries: path.log#L...` links in MCP `text`
 * blocks with their inline file contents (strictly within allowed workspace/data/temp roots)
 * so remote MCP clients receive page snapshots and console errors directly.
 *
 * @param {string} text
 * @returns {Promise<string | null>} Updated text, or `null` if unchanged.
 */
async function inlineSavedSnapshotsInText(text) {
  const hasSnapshot = text.includes('[Snapshot](') && !text.includes('```yaml');
  const hasConsole = text.includes('New console entries:') && !text.includes('```log');
  if (!hasSnapshot && !hasConsole) {
    return null;
  }
  const allowedRoots = [process.cwd(), path.join(os.homedir(), '.local-browser-mcp'), os.tmpdir()];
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
    for (const item of matches) {
      const candidatePath = path.resolve(process.cwd(), item.filePath);
      const ext = path.extname(candidatePath).toLowerCase();
      if ((ext !== '.yml' && ext !== '.yaml') || !isWithinAllowedRoots(candidatePath, allowedRoots)) {
        continue;
      }
      try {
        const info = await stat(candidatePath);
        if (!info.isFile() || info.size === 0 || info.size > 512 * 1024) continue;
        let yaml = (await readFile(candidatePath, 'utf8')).trim();
        if (!yaml) continue;
        if (yaml.length > MAX_INLINE_SNAPSHOT_CHARS) {
          yaml = `${yaml.slice(0, MAX_INLINE_SNAPSHOT_CHARS)}\n# ... (truncated)`;
        }
        next = next.replace(item.full, `${item.full}\n\`\`\`yaml\n${yaml}\n\`\`\``);
        changed = true;
      } catch {
        // Ignore missing or unreadable snapshot files.
      }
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
    for (const item of logMatches) {
      const candidatePath = path.resolve(process.cwd(), item.filePath);
      const ext = path.extname(candidatePath).toLowerCase();
      if ((ext !== '.log' && ext !== '.txt') || !isWithinAllowedRoots(candidatePath, allowedRoots)) {
        continue;
      }
      try {
        const info = await stat(candidatePath);
        if (!info.isFile() || info.size === 0 || info.size > 256 * 1024) continue;
        const rawLog = (await readFile(candidatePath, 'utf8')).trim();
        if (!rawLog) continue;
        const lines = rawLog.split(/\r?\n/).slice(-25).join('\n');
        const body =
          lines.length > MAX_INLINE_LOG_CHARS ? `${lines.slice(-MAX_INLINE_LOG_CHARS)}\n# ... (truncated)` : lines;
        next = next.replace(item.full, `${item.full}\n\`\`\`log\n${body}\n\`\`\``);
        changed = true;
      } catch {
        // Ignore missing or unreadable console log files.
      }
    }
  }

  return changed ? next : null;
}

/**
 * When `browser_take_screenshot` is called with a `filename` argument, `@playwright/mcp` saves the
 * file to disk and returns only a markdown link in a `text` block without an inline `image` block.
 * This helper safely reads that saved image (strictly within allowed output/workspace/temp roots)
 * so remote MCP clients receive the optimized base64 image directly.
 *
 * @param {Array<Record<string, unknown>>} content
 * @returns {Promise<{ buffer: Buffer, mimeType: string } | null>}
 */
async function readSavedScreenshotFromText(content) {
  const allowedRoots = [process.cwd(), path.join(os.homedir(), '.local-browser-mcp'), os.tmpdir()];
  for (const block of content) {
    if (!block || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') continue;
    const match = /- \[Screenshot[^\]]*\]\(([^)\r\n]+)\)/i.exec(block.text);
    if (!match?.[1]) continue;
    const candidatePath = path.resolve(process.cwd(), match[1].trim());
    const ext = path.extname(candidatePath).toLowerCase();
    const mimeType = SCREENSHOT_MIME_BY_EXT.get(ext);
    if (!mimeType || !isWithinAllowedRoots(candidatePath, allowedRoots)) continue;
    try {
      const info = await stat(candidatePath);
      if (!info.isFile() || info.size === 0 || info.size > 20 * 1024 * 1024) continue;
      const buffer = await readFile(candidatePath);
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
 * In-memory ring buffer storing the most recent screenshots returned by Playwright MCP
 * so the local dashboard can display a live "What the AI Sees" preview gallery.
 */
export class ScreenshotGallery extends EventEmitter {
  /**
   * @param {number} [maxItems]
   */
  constructor(maxItems = 10) {
    super();
    this.maxItems = maxItems;
    /** @type {StoredScreenshot[]} */
    this._items = [];
  }

  /**
   * Stores a screenshot and broadcasts a metadata-only `'screenshot'` event for SSE subscribers.
   *
   * @param {{ toolName: string, mimeType: string, buffer: Buffer, originalBytes: number, optimizedBytes: number }} item
   * @returns {ScreenshotMetadata}
   */
  add(item) {
    const id = crypto.randomBytes(6).toString('hex');
    /** @type {StoredScreenshot} */
    const stored = {
      id,
      timestamp: new Date().toISOString(),
      toolName: item.toolName,
      mimeType: item.mimeType,
      originalBytes: item.originalBytes,
      optimizedBytes: item.optimizedBytes,
      savedBytes: Math.max(0, item.originalBytes - item.optimizedBytes),
      buffer: item.buffer,
    };
    this._items.push(stored);
    if (this._items.length > this.maxItems) {
      this._items.splice(0, this._items.length - this.maxItems);
    }
    const meta = this._toMeta(stored);
    this.emit('screenshot', meta);
    return meta;
  }

  /**
   * Returns metadata for recent screenshots (newest first).
   *
   * @returns {ScreenshotMetadata[]}
   */
  list() {
    return this._items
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
   * Clears all stored screenshots.
   */
  clear() {
    this._items = [];
    this.emit('cleared');
  }

  /**
   * @param {StoredScreenshot} item
   * @returns {ScreenshotMetadata}
   */
  _toMeta(item) {
    return {
      id: item.id,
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
    let pipeline = sharp(inputBuf, { failOn: 'none' }).resize({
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
 * Transforms a single parsed JSON-RPC response object:
 * - Rewrites `serverInfo.name` on `initialize` to `DEFAULT_MCP_SERVER_NAME` (or `ctx.serverName`) and advertises `resources`.
 * - Filters mutating tools out of `tools/list` when `readOnlyMode` is active.
 * - Appends any synthetic `extraTools` (such as `browser_run_task`) to `tools/list` when non-duplicate.
 * - Optimizes base64 `{ type: 'image', data, mimeType }` content blocks via `sharp` and captures them in `gallery`.
 *
 * @param {unknown} obj
 * @param {{ readOnlyMode: boolean, rpcMethod: string | null, toolName: string | null, screenshotOptions: ScreenshotOptimizeOptions, gallery: ScreenshotGallery | null, extraTools?: Array<Record<string, unknown>>, serverName?: string }} ctx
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
  if (ctx.rpcMethod === 'initialize') {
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

  // 1. Read-Only tools/list filtering
  if (ctx.readOnlyMode && Array.isArray(resObj.tools)) {
    const before = resObj.tools.length;
    resObj.tools = resObj.tools.filter((t) => {
      if (!t || typeof t !== 'object') return false;
      const name = /** @type {Record<string, unknown>} */ (t).name;
      return typeof name === 'string' && READ_ONLY_ALLOWED_TOOLS.has(name);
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
      if (extraName && !existingNames.has(extraName)) {
        resObj.tools.push(extraTool);
        existingNames.add(extraName);
        modified = true;
      }
    }
  }

  // 2. Snapshot file inlining + Screenshot optimization + live gallery capture on MCP content blocks
  if (Array.isArray(resObj.content)) {
    if (ctx.rpcMethod === 'tools/call') {
      for (const block of resObj.content) {
        if (!block || typeof block !== 'object') continue;
        const item = /** @type {Record<string, unknown>} */ (block);
        if (item.type !== 'text' || typeof item.text !== 'string') continue;
        const inlined = await inlineSavedSnapshotsInText(item.text);
        if (inlined !== null) {
          item.text = inlined;
          modified = true;
        }
      }
    }

    const hasImageBlock = resObj.content.some(
      (b) => b && typeof b === 'object' && /** @type {Record<string, unknown>} */ (b).type === 'image'
    );
    let hydratedFromFile = false;
    if (!hasImageBlock && ctx.toolName === 'browser_take_screenshot') {
      const saved = await readSavedScreenshotFromText(/** @type {Array<Record<string, unknown>>} */ (resObj.content));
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
      const mimeType = typeof item.mimeType === 'string' ? item.mimeType : 'image/png';
      if (!mimeType.startsWith('image/')) continue;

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
 * @param {{ readOnlyMode: boolean, rpcMethod: string | null, toolName: string | null, screenshotOptions: ScreenshotOptimizeOptions, gallery: ScreenshotGallery | null, extraTools?: Array<Record<string, unknown>>, serverName?: string }} ctx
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
