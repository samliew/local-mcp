// @ts-check
import crypto from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getDefaultDataDir } from '../shared/runtime-info.js';
import { promisify } from 'node:util';
import zlib from 'node:zlib';

const gzipAsync = promisify(zlib.gzip);
const gunzipAsync = promisify(zlib.gunzip);
const O_NOFOLLOW = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
const MAX_PERSISTED_INDEX_BYTES = 100 * 1024 * 1024; // 100 MiB safety cap before JSON.parse
/** @type {Promise<typeof import('@orama/orama')> | null} */
let _oramaPromise = null;

/**
 * Lazily imports `@orama/orama` on first semantic index, search, or restore call.
 *
 * @returns {Promise<typeof import('@orama/orama')>}
 */
function loadOrama() {
  if (!_oramaPromise) {
    _oramaPromise = import('@orama/orama');
  }
  return _oramaPromise;
}
import pLimit from 'p-limit';
import { runCpuTask } from '../shared/worker-pool.js';
import { DEFAULT_MAX_INDEXED_FILES } from './mount-watcher.js';
import { checkSecretGuard } from './secret-guard.js';
import { IGNORED_DIRS, inspectSafeChild, loadGitignoreFilter } from './tools/fs-tools.js';

export const DEFAULT_CHUNK_CHARS = 600;
export const DEFAULT_CHUNK_OVERLAP = 100;
export const DEFAULT_MAX_CHUNKS_PER_FILE = 200;
export const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MB
export const DEFAULT_MAX_INDEX_BYTES = 50 * 1024 * 1024; // 50 MB
export const DEFAULT_MAX_EMBEDDED_CHUNKS = 10_000;
export const DEFAULT_WATCH_DEBOUNCE_MS = 350;
export const DEFAULT_PERSIST_DEBOUNCE_MS = 3_000;

const VEC_MAGIC = Buffer.from('LMCPVEC1', 'ascii');

const TEXT_EXTENSIONS = new Set([
  '.md',
  '.markdown',
  '.mdx',
  '.txt',
  '.rst',
  '.adoc',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.xml',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.py',
  '.rb',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.cs',
  '.php',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.bat',
  '.cmd',
  '.sql',
  '.graphql',
  '.gql',
  '.vue',
  '.svelte',
  '.astro',
  '.dockerfile',
  '.tf',
  '.hcl',
  '.lua',
  '.r',
  '.swift',
  '.dart',
  '.scala',
  '.ex',
  '.exs',
  '.erl',
  '.zig',
  '.csv',
  '.tsv',
]);

const DOC_EXTRACT_EXTENSIONS = new Set(['.pdf', '.docx', '.pptx', '.xlsx', '.odt', '.odp', '.ods']);
const MARKDOWN_EXTENSIONS = new Set(['.md', '.markdown', '.mdx']);

const ORAMA_SCHEMA = /** @type {const} */ ({
  id: 'string',
  mount: 'string',
  relPath: 'string',
  ext: 'string',
  startLine: 'number',
  endLine: 'number',
  heading: 'string',
  content: 'string',
  mtimeMs: 'number',
});

/**
 * @typedef {Object} IndexedChunk
 * @property {string} id
 * @property {string} mount
 * @property {string} relPath
 * @property {string} ext
 * @property {number} startLine
 * @property {number} endLine
 * @property {string} heading
 * @property {string} content
 * @property {number} mtimeMs
 */

/**
 * @typedef {Object} MountIndexState
 * @property {string} mountName
 * @property {string} rootPath
 * @property {string} mountHash
 * @property {any} db
 * @property {Map<string, string[]>} fileChunkIds
 * @property {Map<string, IndexedChunk>} docById
 * @property {{ ids: string[], matrix: Float32Array, dims: number } | null} [_packedMatrix]
 * @property {boolean} [_packedDirty]
 * @property {Map<string, number>} fileMtimes
 * @property {Map<string, number>} fileContentBytes
 * @property {Map<string, Float32Array>} vectors
 * @property {number} vectorDims
 * @property {string} embeddingsMode
 * @property {string} embeddingModel
 * @property {number} totalContentBytes
 * @property {boolean} overflowed
 * @property {string | null} lastUpdatedAt
 * @property {boolean} dirty
 * @property {Promise<void> | null} buildPromise
 * @property {number} [_reservedVectors]
 */

/**
 * @param {string} rootPath
 * @returns {string}
 */
export function computeMountHash(rootPath) {
  return crypto.createHash('sha256').update(path.resolve(rootPath)).digest('hex').slice(0, 16);
}

/**
 * Returns true if the file extension is supported for semantic/BM25 indexing.
 *
 * @param {string} relPath
 * @returns {'text' | 'doc' | null}
 */
export function classifyIndexableFile(relPath) {
  const base = path.basename(relPath).toLowerCase();
  if (base === 'dockerfile' || base === 'makefile' || base === 'readme' || base === 'license') {
    return 'text';
  }
  const ext = path.extname(base);
  if (TEXT_EXTENSIONS.has(ext)) return 'text';
  if (DOC_EXTRACT_EXTENSIONS.has(ext)) return 'doc';
  return null;
}

/**
 * Splits Markdown/text or code content into overlapping chunks with line numbers and headings.
 *
 * @param {string} mount
 * @param {string} relPath
 * @param {string} content
 * @param {number} mtimeMs
 * @param {{ targetChars?: number, overlapChars?: number, maxChunks?: number }} [opts]
 * @returns {IndexedChunk[]}
 */
export function chunkFileContent(mount, relPath, content, mtimeMs, opts = {}) {
  const targetChars = Math.max(120, Number(opts.targetChars) || DEFAULT_CHUNK_CHARS);
  const overlapChars = Math.max(
    0,
    Math.min(Math.floor(targetChars / 2), Number(opts.overlapChars) || DEFAULT_CHUNK_OVERLAP)
  );
  const maxChunks = Math.max(1, Math.min(500, Number(opts.maxChunks) || DEFAULT_MAX_CHUNKS_PER_FILE));
  const ext = path.extname(relPath).toLowerCase();
  const isMarkdown = MARKDOWN_EXTENSIONS.has(ext);
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  if (lines.length === 0 || (lines.length === 1 && !lines[0].trim())) {
    return [];
  }

  /** @type {IndexedChunk[]} */
  const chunks = [];
  let currentHeading = '';
  let idx = 0;

  while (idx < lines.length && chunks.length < maxChunks) {
    const startIdx = idx;
    let buf = '';
    let chunkHeading = currentHeading;
    let endIdx = startIdx;

    for (let i = startIdx; i < lines.length; i += 1) {
      const line = lines[i];
      if (isMarkdown) {
        const hm = line.match(/^(#{1,6})\s+(.+)$/);
        if (hm) {
          if (buf.trim().length > 0 && i > startIdx) {
            break;
          }
          currentHeading = hm[2].trim().slice(0, 120);
          chunkHeading = currentHeading;
        }
      }
      const next = buf ? `${buf}\n${line}` : line;
      if (buf.length > 0 && next.length > targetChars) {
        break;
      }
      buf = next;
      endIdx = i;
      if (buf.length >= targetChars) {
        break;
      }
    }

    const trimmed = buf.trim();
    if (trimmed) {
      const chunkNum = chunks.length;
      chunks.push({
        id: `${mount}:${relPath}#${chunkNum}`,
        mount,
        relPath,
        ext: ext || 'none',
        startLine: startIdx + 1,
        endLine: endIdx + 1,
        heading: chunkHeading,
        content: trimmed,
        mtimeMs,
      });
    }

    if (endIdx >= lines.length - 1) break;

    // Advance with line-aligned overlap
    let nextIdx = endIdx + 1;
    if (overlapChars > 0 && endIdx > startIdx) {
      let backChars = 0;
      let backIdx = endIdx;
      while (backIdx > startIdx && backChars < overlapChars) {
        backChars += lines[backIdx].length + 1;
        backIdx -= 1;
      }
      nextIdx = Math.max(startIdx + 1, backIdx + 1);
    }
    idx = nextIdx;
  }

  return chunks;
}

/**
 * Computes cosine similarity between two equal-length Float32Arrays or number arrays.
 *
 * @param {ArrayLike<number>} a
 * @param {ArrayLike<number>} b
 * @returns {number}
 */
export function cosineSimilarity(a, b) {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

/**
 * Returns a unit-normalised Float32Array copy (or zero vector if norm is 0).
 *
 * @param {ArrayLike<number>} vec
 * @returns {Float32Array}
 */
export function normalizeUnitVector(vec) {
  const len = vec.length;
  const out = new Float32Array(len);
  let normSq = 0;
  for (let i = 0; i < len; i += 1) {
    const v = vec[i];
    out[i] = v;
    normSq += v * v;
  }
  if (normSq > 0) {
    const inv = 1 / Math.sqrt(normSq);
    for (let i = 0; i < len; i += 1) {
      out[i] *= inv;
    }
  }
  return out;
}

/**
 * Packs a mount's unit-normalised vectors into a single contiguous Float32Array matrix.
 *
 * @param {MountIndexState} state
 * @returns {{ ids: string[], matrix: Float32Array, dims: number }}
 */
function ensurePackedMatrix(state) {
  if (state._packedMatrix && !state._packedDirty && state._packedMatrix.dims === state.vectorDims) {
    return state._packedMatrix;
  }
  const dims = state.vectorDims;
  const count = state.vectors.size;
  /** @type {string[]} */
  const ids = new Array(count);
  const matrix = new Float32Array(count * dims);
  let idx = 0;
  for (const [id, vec] of state.vectors.entries()) {
    ids[idx] = id;
    const base = idx * dims;
    let normSq = 0;
    for (let j = 0; j < dims; j += 1) {
      const v = vec[j] || 0;
      matrix[base + j] = v;
      normSq += v * v;
    }
    if (normSq > 0 && Math.abs(normSq - 1) > 1e-4) {
      const inv = 1 / Math.sqrt(normSq);
      for (let j = 0; j < dims; j += 1) {
        matrix[base + j] *= inv;
      }
    }
    idx += 1;
  }
  state._packedMatrix = { ids, matrix, dims };
  state._packedDirty = false;
  return state._packedMatrix;
}

const MAX_GLOB_LENGTH = 512;
const MAX_GLOB_WILDCARDS = 32;
const MAX_VECTOR_DIMS = 16_384;
const MAX_VECTOR_SIDECAR_BYTES = 128 * 1024 * 1024; // 128 MiB

/**
 * Compiles a glob pattern (`*`, `**`, `**\/`) into a linear-time case-insensitive matcher
 * without regex backtracking or placeholder injection.
 *
 * @param {string} glob
 * @returns {(filePath: string) => boolean}
 */
function compileGlobMatcher(glob) {
  if (typeof glob !== 'string' || glob.length > MAX_GLOB_LENGTH) {
    throw new Error(`Glob pattern exceeds maximum length (${MAX_GLOB_LENGTH} characters).`);
  }
  const normalized = glob
    .replace(/\\/g, '/')
    .replace(/\*{3,}/g, '**')
    .replace(/(?:\*\*\/)+/g, '**/')
    .toLowerCase();

  /** @type {Array<{ type: 'doublestar_slash' | 'doublestar' | 'star' | 'lit', ch?: string }>} */
  const tokens = [];
  let wildcards = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    if (normalized[i] === '*') {
      wildcards += 1;
      if (wildcards > MAX_GLOB_WILDCARDS) {
        throw new Error(`Glob pattern exceeds maximum wildcard count (${MAX_GLOB_WILDCARDS}).`);
      }
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          tokens.push({ type: 'doublestar_slash' });
          i += 2;
        } else {
          tokens.push({ type: 'doublestar' });
          i += 1;
        }
      } else {
        tokens.push({ type: 'star' });
      }
    } else {
      tokens.push({ type: 'lit', ch: normalized[i] });
    }
  }

  return (filePath) => {
    const str = String(filePath ?? '')
      .replace(/\\/g, '/')
      .toLowerCase();
    const n = str.length;
    /** @type {boolean[]} */
    let dp = new Array(n + 1).fill(false);
    dp[0] = true;

    for (const tok of tokens) {
      /** @type {boolean[]} */
      const next = new Array(n + 1).fill(false);
      if (tok.type === 'doublestar_slash') {
        let active = false;
        for (let i = 0; i <= n; i += 1) {
          if (dp[i]) {
            next[i] = true;
            active = true;
          }
          if (i < n && active && str[i] === '/') {
            next[i + 1] = true;
          }
        }
      } else if (tok.type === 'doublestar') {
        let active = false;
        for (let i = 0; i <= n; i += 1) {
          if (dp[i]) active = true;
          if (active) next[i] = true;
        }
      } else if (tok.type === 'star') {
        let active = false;
        for (let i = 0; i <= n; i += 1) {
          if (dp[i]) active = true;
          if (active) next[i] = true;
          if (i < n && str[i] === '/') active = false;
        }
      } else {
        for (let i = 0; i < n; i += 1) {
          if (dp[i] && str[i] === tok.ch) {
            next[i + 1] = true;
          }
        }
      }
      dp = next;
    }
    return dp[n];
  };
}

/**
 * Serialises float32 embeddings into a compact binary sidecar buffer with a self-validating JSON header.
 *
 * @param {{ embeddingsMode: string, embeddingModel: string, dims: number }} meta
 * @param {Map<string, Float32Array>} vectors
 * @returns {Buffer}
 */
export function serializeVectorSidecar(meta, vectors) {
  const ids = [];
  const rows = [];
  for (const [id, vec] of vectors.entries()) {
    if (vec.length !== meta.dims) continue;
    ids.push(id);
    rows.push(vec);
  }
  const headerJson = Buffer.from(
    JSON.stringify({
      version: 1,
      embeddingsMode: meta.embeddingsMode,
      embeddingModel: meta.embeddingModel,
      dims: meta.dims,
      ids,
    }),
    'utf8'
  );
  const headerLenBuf = Buffer.alloc(4);
  headerLenBuf.writeUInt32BE(headerJson.length, 0);
  const floatBytes = rows.length * meta.dims * 4;
  const dataBuf = Buffer.allocUnsafe(floatBytes);
  for (let i = 0; i < rows.length; i += 1) {
    const src = Buffer.from(rows[i].buffer, rows[i].byteOffset, rows[i].byteLength);
    src.copy(dataBuf, i * meta.dims * 4);
  }
  return Buffer.concat([VEC_MAGIC, headerLenBuf, headerJson, dataBuf]);
}

/**
 * Parses a binary vector sidecar buffer, returning null if corrupt or mismatched with expected model/mode.
 *
 * @param {Buffer} buf
 * @param {{ embeddingsMode: string, embeddingModel: string }} expected
 * @returns {{ dims: number, vectors: Map<string, Float32Array> } | null}
 */
export function parseVectorSidecar(buf, expected) {
  if (!Buffer.isBuffer(buf) || buf.length < VEC_MAGIC.length + 4 || buf.length > MAX_VECTOR_SIDECAR_BYTES) return null;
  if (!buf.subarray(0, VEC_MAGIC.length).equals(VEC_MAGIC)) return null;
  const headerLen = buf.readUInt32BE(VEC_MAGIC.length);
  const headerStart = VEC_MAGIC.length + 4;
  const headerEnd = headerStart + headerLen;
  if (headerEnd > buf.length) return null;
  let header;
  try {
    header = JSON.parse(buf.subarray(headerStart, headerEnd).toString('utf8'));
  } catch {
    return null;
  }
  if (
    !header ||
    header.version !== 1 ||
    header.embeddingsMode !== expected.embeddingsMode ||
    header.embeddingModel !== expected.embeddingModel ||
    !Number.isSafeInteger(header.dims) ||
    header.dims <= 0 ||
    header.dims > MAX_VECTOR_DIMS ||
    !Array.isArray(header.ids)
  ) {
    return null;
  }
  const expectedBytes = header.ids.length * header.dims * 4;
  const dataSlice = buf.subarray(headerEnd);
  if (
    !Number.isSafeInteger(expectedBytes) ||
    expectedBytes < 0 ||
    expectedBytes > MAX_VECTOR_SIDECAR_BYTES ||
    dataSlice.length !== expectedBytes
  ) {
    return null;
  }

  const contiguousBytes = new Uint8Array(expectedBytes);
  dataSlice.copy(contiguousBytes, 0, 0, expectedBytes);
  const contiguous = new Float32Array(contiguousBytes.buffer);
  /** @type {Map<string, Float32Array>} */
  const vectors = new Map();
  for (let i = 0; i < header.ids.length; i += 1) {
    const start = i * header.dims;
    vectors.set(String(header.ids[i]), contiguous.subarray(start, start + header.dims));
  }
  return { dims: header.dims, vectors };
}

/**
 * Reads a persisted cache file safely with `O_RDONLY | O_NOFOLLOW` and a strict size cap.
 *
 * @param {string} filePath
 * @param {number} maxBytes
 * @returns {Promise<Buffer>}
 */
async function readCacheFileNoFollow(filePath, maxBytes) {
  const fh = await fs.open(filePath, fsConstants.O_RDONLY | O_NOFOLLOW);
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > maxBytes) {
      throw new Error(`Cache file exceeds limit or is not a regular file: ${filePath}`);
    }
    return await fh.readFile();
  } finally {
    await fh.close();
  }
}

/**
 * Atomic file write with `O_CREAT | O_EXCL | O_NOFOLLOW`, 0o600 permissions, and error cleanup.
 *
 * @param {string} filePath
 * @param {Buffer | string} data
 */
async function writeFileAtomic(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  /** @type {import('node:fs/promises').FileHandle | undefined} */
  let fh;
  try {
    fh = await fs.open(tmpPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW, 0o600);
    await fh.writeFile(data);
    await fh.close();
    fh = undefined;
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

export class MountSemanticIndex {
  /**
   * @param {{
   *   getMounts: () => import('./mount-manager.js').FolderMount[],
   *   getSecretGuardEnabled: () => boolean,
   *   getSettings?: () => import('../shared/settings-store.js').FolderSemanticSearchSettings,
   *   llmRouter?: import('../shared/llm-providers.js').LlmProviderRouter | null,
   *   cacheDir?: string,
   *   embedder?: ((texts: string[], opts?: { model?: string, signal?: AbortSignal }) => Promise<{ vectors: number[][], dims: number, model?: string }>) | null,
   *   maxIndexedFiles?: number,
   *   maxIndexBytes?: number,
   *   maxEmbeddedChunks?: number,
   *   watchDebounceMs?: number,
   *   persistDebounceMs?: number,
   * }} options
   */
  constructor(options) {
    this._getMounts = options.getMounts;
    this._getSecretGuardEnabled = options.getSecretGuardEnabled;
    this._getSettings =
      options.getSettings ??
      (() => ({
        enabled: true,
        embeddingsMode: 'none',
        embeddingModel: '',
        maxChunksPerFile: DEFAULT_MAX_CHUNKS_PER_FILE,
      }));
    this._llmRouter = options.llmRouter ?? null;
    this._cacheDir = options.cacheDir ?? path.join(getDefaultDataDir(), 'cache', 'folder-index');
    this._injectedEmbedder = options.embedder ?? null;
    this._maxIndexedFiles = options.maxIndexedFiles ?? DEFAULT_MAX_INDEXED_FILES;
    this._maxIndexBytes = options.maxIndexBytes ?? DEFAULT_MAX_INDEX_BYTES;
    this._maxEmbeddedChunks = options.maxEmbeddedChunks ?? DEFAULT_MAX_EMBEDDED_CHUNKS;
    this._watchDebounceMs = options.watchDebounceMs ?? DEFAULT_WATCH_DEBOUNCE_MS;
    this._persistDebounceMs = options.persistDebounceMs ?? DEFAULT_PERSIST_DEBOUNCE_MS;

    /** @type {Map<string, MountIndexState>} */
    this._states = new Map();
    /** @type {Map<string, Promise<MountIndexState>>} */
    this._ensuringPromises = new Map();
    /** @type {Map<string, Promise<MountIndexState>>} */
    this._rebuildingPromises = new Map();
    /** @type {Map<string, Promise<void>>} */
    this._persistChains = new Map();
    /** @type {Map<string, { paths: Map<string, 'create' | 'update' | 'delete'>, gitignoreChanged: boolean, timer: NodeJS.Timeout | null }>} */
    this._pendingUpdates = new Map();
    /** @type {Map<string, NodeJS.Timeout>} */
    this._persistTimers = new Map();
    /** @type {any} */
    this._localPipeline = null;
    this._stopped = false;
  }

  /**
   * Re-enables background watcher handling and persistence after `stop()`.
   */
  start() {
    this._stopped = false;
  }

  /**
   * Handles a change event from MountWatcherManager with coalesced debouncing.
   *
   * @param {{ mountName: string, rootPath: string, unmounted?: boolean, gitignoreChanged?: boolean, events: Array<{ type: 'create' | 'update' | 'delete', relPath: string }> }} change
   */
  handleWatcherChange(change) {
    if (this._stopped) return;
    if (change.unmounted) {
      void this.dropMount(change.mountName, change.rootPath);
      return;
    }
    const existing = this._states.get(change.mountName);
    if (!existing) return;

    let queue = this._pendingUpdates.get(change.mountName);
    if (!queue) {
      queue = { paths: new Map(), gitignoreChanged: false, timer: null };
      this._pendingUpdates.set(change.mountName, queue);
    }
    if (change.gitignoreChanged) {
      queue.gitignoreChanged = true;
    }
    for (const ev of change.events) {
      queue.paths.set(ev.relPath, ev.type);
    }
    if (queue.timer) clearTimeout(queue.timer);
    queue.timer = setTimeout(() => {
      this._pendingUpdates.delete(change.mountName);
      void this._flushPendingUpdates(change.mountName, queue);
    }, this._watchDebounceMs);
    queue.timer.unref?.();
  }

  /**
   * @param {string} mountName
   * @param {{ paths: Map<string, 'create' | 'update' | 'delete'>, gitignoreChanged: boolean }} queue
   */
  async _flushPendingUpdates(mountName, queue) {
    if (this._stopped) return;
    const mount = this._getMounts().find((m) => m.name === mountName);
    const state = this._states.get(mountName);
    if (!mount || !state) return;

    if (queue.gitignoreChanged || queue.paths.size > 100) {
      await this.rebuildMount(mountName).catch(() => {});
      return;
    }

    const sgEnabled = this._getSecretGuardEnabled();
    const gitignore = await loadGitignoreFilter(mount.rootPath);
    if (this._stopped || this._states.get(mountName) !== state) return;
    const settings = this._getSettings();
    let changed = false;

    for (const [relPath, type] of queue.paths.entries()) {
      if (this._stopped || this._states.get(mountName) !== state) return;
      await this._removeFileFromState(state, relPath);
      if (this._stopped || this._states.get(mountName) !== state) return;
      changed = true;
      if (type === 'delete') continue;
      if (checkSecretGuard(relPath, { enabled: sgEnabled }).blocked) continue;
      if (gitignore(relPath, false)) continue;
      if (!classifyIndexableFile(relPath)) continue;

      const absPath = path.join(mount.rootPath, relPath);
      const safe = await inspectSafeChild(mount.rootPath, absPath, sgEnabled);
      if (this._stopped || this._states.get(mountName) !== state) return;
      if (!safe.ok || !safe.isFile) continue;
      if (gitignore(safe.canonicalRel, false)) continue;

      await this._indexSingleFile(state, mount.rootPath, safe.canonicalRel, settings);
      if (this._stopped || this._states.get(mountName) !== state) return;
    }

    if (changed && this._states.get(mountName) === state) {
      state.lastUpdatedAt = new Date().toISOString();
      this._schedulePersist(state);
    }
  }

  /**
   * Coalesces disk snapshot persistence on a slower debounce than in-memory Orama updates.
   *
   * @param {MountIndexState} state
   */
  _schedulePersist(state) {
    state.dirty = true;
    const prev = this._persistTimers.get(state.mountName);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this._persistTimers.delete(state.mountName);
      if (this._stopped || !state.dirty) return;
      state.dirty = false;
      void this._persistState(state).catch(() => {});
    }, this._persistDebounceMs);
    timer.unref?.();
    this._persistTimers.set(state.mountName, timer);
  }

  /**
   * Immediately flushes any pending debounced disk persistence for dirty mounts.
   *
   * @returns {Promise<void>}
   */
  async flushPendingPersistence() {
    for (const timer of this._persistTimers.values()) {
      clearTimeout(timer);
    }
    this._persistTimers.clear();
    /** @type {Promise<void>[]} */
    const tasks = [];
    for (const state of this._states.values()) {
      if (state.dirty) {
        state.dirty = false;
        tasks.push(this._persistState(state).catch(() => {}));
      }
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  /**
   * Drops in-memory index state and deletes persisted snapshot + vector sidecar for an unmounted folder.
   *
   * @param {string} mountName
   * @param {string} [rootPath]
   */
  async dropMount(mountName, rootPath) {
    const pending = this._pendingUpdates.get(mountName);
    if (pending?.timer) clearTimeout(pending.timer);
    this._pendingUpdates.delete(mountName);
    const persistTimer = this._persistTimers.get(mountName);
    if (persistTimer) clearTimeout(persistTimer);
    this._persistTimers.delete(mountName);

    const state = this._states.get(mountName);
    this._states.delete(mountName);

    const hash = state?.mountHash ?? (rootPath ? computeMountHash(rootPath) : null);
    if (hash) {
      await fs.rm(path.join(this._cacheDir, `${hash}.json.gz`), { force: true }).catch(() => {});
      await fs.rm(path.join(this._cacheDir, `${hash}.json`), { force: true }).catch(() => {});
      await fs.rm(path.join(this._cacheDir, `${hash}.vec`), { force: true }).catch(() => {});
    }
  }

  /**
   * Stops background timers cleanly on service shutdown and awaits pending persistence.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    this._stopped = true;
    for (const pending of this._pendingUpdates.values()) {
      if (pending.timer) clearTimeout(pending.timer);
    }
    this._pendingUpdates.clear();
    for (const timer of this._persistTimers.values()) {
      clearTimeout(timer);
    }
    this._persistTimers.clear();
    /** @type {Promise<void>[]} */
    const tasks = [];
    for (const state of this._states.values()) {
      if (state.dirty) {
        state.dirty = false;
        tasks.push(
          this._persistState(state).catch((err) => {
            console.warn(
              `[semantic-index] failed to persist mount "${state.mountName}" during stop: ${
                err instanceof Error ? err.message : String(err)
              }`
            );
          })
        );
      }
    }
    if (tasks.length > 0) {
      /** @type {ReturnType<typeof setTimeout> | undefined} */
      let timer;
      try {
        await Promise.race([
          Promise.allSettled(tasks),
          new Promise((resolve) => {
            timer = setTimeout(() => {
              console.warn('[semantic-index] timed out waiting for persistence flush during stop()');
              resolve(undefined);
            }, 10_000);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
  }

  /**
   * @param {string} mountName
   * @param {AbortSignal} [signal]
   * @returns {Promise<MountIndexState>}
   */
  async ensureMountIndexed(mountName, signal) {
    const mount = this._getMounts().find((m) => m.name === mountName);
    if (!mount) {
      throw new Error(`Unknown mount "${mountName}".`);
    }
    const settings = this._getSettings();
    const existing = this._states.get(mountName);
    if (
      existing &&
      existing.rootPath === mount.rootPath &&
      existing.embeddingsMode === settings.embeddingsMode &&
      existing.embeddingModel === settings.embeddingModel
    ) {
      if (existing.buildPromise) {
        await existing.buildPromise;
      }
      return existing;
    }

    const inFlight = this._ensuringPromises.get(mountName);
    if (inFlight) {
      return inFlight;
    }

    const task = (async () => {
      // Attempt loading persisted snapshot first
      const loaded = await this._loadPersistedState(mount, settings).catch(() => null);
      if (loaded) {
        this._states.set(mountName, loaded);
        return loaded;
      }
      return this.rebuildMount(mountName, { signal });
    })();

    this._ensuringPromises.set(mountName, task);
    try {
      return await task;
    } finally {
      if (this._ensuringPromises.get(mountName) === task) {
        this._ensuringPromises.delete(mountName);
      }
    }
  }

  /**
   * Rebuilds the index for a single mount (or all mounts when mountName is omitted).
   *
   * @param {string | null} [mountName]
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<MountIndexState>}
   */
  async rebuildMount(mountName, opts = {}) {
    const mounts = this._getMounts();
    const mount = mountName ? mounts.find((m) => m.name === mountName) : mounts[0];
    if (!mount) {
      throw new Error(mountName ? `Unknown mount "${mountName}".` : 'No mounted folders configured.');
    }
    if (opts.signal?.aborted) {
      throw new Error('Request cancelled.');
    }

    const inFlight = this._rebuildingPromises.get(mount.name);
    if (inFlight) {
      return inFlight;
    }

    const settings = this._getSettings();
    const buildPromise = (async () => {
      const { create } = await loadOrama();
      const db = await create({ schema: ORAMA_SCHEMA });
      /** @type {MountIndexState} */
      const state = {
        mountName: mount.name,
        rootPath: mount.rootPath,
        mountHash: computeMountHash(mount.rootPath),
        db,
        fileChunkIds: new Map(),
        docById: new Map(),
        _packedMatrix: null,
        _packedDirty: true,
        fileMtimes: new Map(),
        fileContentBytes: new Map(),
        vectors: new Map(),
        vectorDims: 0,
        embeddingsMode: settings.embeddingsMode,
        embeddingModel: settings.embeddingModel,
        totalContentBytes: 0,
        overflowed: false,
        lastUpdatedAt: null,
        dirty: false,
        buildPromise: null,
        _reservedVectors: 0,
      };

      const sgEnabled = this._getSecretGuardEnabled();
      const gitignore = await loadGitignoreFilter(mount.rootPath);
      /** @type {string[]} */
      const filesToIndex = [];

      /** @param {string} dir @param {number} depth */
      const walk = async (dir, depth) => {
        if (opts.signal?.aborted) throw new Error('Request cancelled.');
        if (depth > 20 || filesToIndex.length >= this._maxIndexedFiles) {
          if (filesToIndex.length >= this._maxIndexedFiles) state.overflowed = true;
          return;
        }
        let entries;
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (opts.signal?.aborted) throw new Error('Request cancelled.');
          if (entry.isSymbolicLink()) continue;
          const full = path.join(dir, entry.name);
          const rel = path.relative(mount.rootPath, full).split(path.sep).join('/');
          if (entry.isDirectory()) {
            if (IGNORED_DIRS.has(entry.name)) continue;
            if (checkSecretGuard(rel, { enabled: sgEnabled }).blocked) continue;
            if (gitignore(rel, true)) continue;
            await walk(full, depth + 1);
          } else if (entry.isFile()) {
            if (checkSecretGuard(rel, { enabled: sgEnabled }).blocked) continue;
            if (gitignore(rel, false)) continue;
            if (!classifyIndexableFile(rel)) continue;
            if (filesToIndex.length >= this._maxIndexedFiles) {
              state.overflowed = true;
              return;
            }
            filesToIndex.push(rel);
          }
        }
      };

      await walk(mount.rootPath, 0);

      const limit = pLimit(6);
      await Promise.all(
        filesToIndex.map((rel) =>
          limit(async () => {
            if (opts.signal?.aborted) throw new Error('Request cancelled.');
            if (state.totalContentBytes >= this._maxIndexBytes) {
              state.overflowed = true;
              return;
            }
            await this._indexSingleFile(state, mount.rootPath, rel, settings, opts.signal);
          })
        )
      );

      if (opts.signal?.aborted) {
        throw new Error('Request cancelled.');
      }

      state.lastUpdatedAt = new Date().toISOString();
      this._states.set(mount.name, state);
      await this._persistState(state).catch(() => {});
      return state;
    })();

    this._rebuildingPromises.set(mount.name, buildPromise);
    try {
      return await buildPromise;
    } finally {
      if (this._rebuildingPromises.get(mount.name) === buildPromise) {
        this._rebuildingPromises.delete(mount.name);
      }
    }
  }

  /**
   * Rebuilds all configured mounts and returns status summaries.
   *
   * @param {{ mount?: string, allowedMounts?: string[], signal?: AbortSignal }} [opts]
   */
  async rebuildAll(opts = {}) {
    const allowedSet = Array.isArray(opts.allowedMounts) ? new Set(opts.allowedMounts) : null;
    const allMounts = allowedSet ? this._getMounts().filter((m) => allowedSet.has(m.name)) : this._getMounts();
    const mounts = opts.mount ? allMounts.filter((m) => m.name === opts.mount) : allMounts;
    if (opts.mount && mounts.length === 0) {
      throw new Error(`Unknown mount "${opts.mount}".`);
    }
    for (const m of mounts) {
      await this.rebuildMount(m.name, { signal: opts.signal });
    }
    return this.getStatus(allowedSet ? { allowedMounts: opts.allowedMounts } : undefined);
  }

  /**
   * Executes a keyword, vector, or hybrid search across one or all mounted folders.
   *
   * @param {{
   *   query: string,
   *   mount?: string,
   *   allowedMounts?: string[],
   *   mode?: 'hybrid' | 'keyword' | 'vector',
   *   glob?: string,
   *   ext?: string,
   *   limit?: number,
   *   minScore?: number,
   *   signal?: AbortSignal,
   * }} params
   */
  async search(params) {
    const query = String(params.query || '').trim();
    if (!query) {
      throw new Error('Search query must not be empty.');
    }
    const settings = this._getSettings();
    if (settings.enabled === false) {
      throw new Error('Semantic search is disabled in Local Folder settings.');
    }
    const requestedMode = params.mode || 'hybrid';
    const limit = Math.max(1, Math.min(25, Number(params.limit) || 10));
    const minScore = typeof params.minScore === 'number' && Number.isFinite(params.minScore) ? params.minScore : 0;
    const globMatch = params.glob ? compileGlobMatcher(params.glob) : null;
    const extFilter = params.ext
      ? params.ext.startsWith('.')
        ? params.ext.toLowerCase()
        : `.${params.ext.toLowerCase()}`
      : null;

    const allowedSet = Array.isArray(params.allowedMounts) ? new Set(params.allowedMounts) : null;
    const allMounts = allowedSet ? this._getMounts().filter((m) => allowedSet.has(m.name)) : this._getMounts();
    const targetMounts = params.mount ? allMounts.filter((m) => m.name === params.mount) : allMounts;
    if (params.mount && targetMounts.length === 0) {
      throw new Error(`Unknown mount "${params.mount}".`);
    }
    if (targetMounts.length === 0) {
      return {
        query,
        modeRequested: requestedMode,
        modeUsed: 'keyword',
        embeddingsMode: settings.embeddingsMode,
        results: [],
      };
    }

    /** @type {MountIndexState[]} */
    const states = [];
    for (const m of targetMounts) {
      if (params.signal?.aborted) throw new Error('Request cancelled.');
      states.push(await this.ensureMountIndexed(m.name, params.signal));
    }

    const canVector =
      (requestedMode === 'hybrid' || requestedMode === 'vector') &&
      settings.embeddingsMode !== 'none' &&
      states.some((s) => s.vectors.size > 0 && s.vectorDims > 0);

    /** @type {Float32Array | null} */
    let queryVec = null;
    if (canVector) {
      try {
        const embedded = await this._embedBatch([query], settings, params.signal);
        if (embedded && embedded.vectors.length === 1) {
          queryVec = new Float32Array(embedded.vectors[0]);
        }
      } catch {
        queryVec = null;
      }
    }

    /** @type {'hybrid' | 'keyword' | 'vector'} */
    let modeUsed = requestedMode;
    if (!queryVec && (requestedMode === 'hybrid' || requestedMode === 'vector')) {
      modeUsed = 'keyword';
    }

    /** @type {Map<string, { chunk: IndexedChunk, bm25Rank: number | null, bm25Score: number, vecRank: number | null, vecScore: number }>} */
    const combined = new Map();
    const sgEnabled = this._getSecretGuardEnabled();

    // 1. BM25 keyword search via Orama
    if (modeUsed === 'keyword' || modeUsed === 'hybrid') {
      const { search: oramaSearch } = await loadOrama();
      for (const state of states) {
        const res = await oramaSearch(state.db, {
          term: query,
          properties: ['content', 'heading', 'relPath'],
          limit: Math.max(limit * 4, 40),
        });
        let rank = 1;
        for (const hit of res.hits) {
          const doc = /** @type {IndexedChunk} */ (hit.document);
          if (checkSecretGuard(doc.relPath, { enabled: sgEnabled }).blocked) continue;
          if (globMatch && !globMatch(doc.relPath)) continue;
          if (extFilter && doc.ext !== extFilter) continue;
          const prev = combined.get(doc.id);
          if (!prev) {
            combined.set(doc.id, {
              chunk: doc,
              bm25Rank: rank,
              bm25Score: Number(hit.score) || 0,
              vecRank: null,
              vecScore: 0,
            });
          } else if (prev.bm25Rank === null) {
            prev.bm25Rank = rank;
            prev.bm25Score = Number(hit.score) || 0;
          }
          rank += 1;
        }
      }
    }

    // 2. Vector cosine similarity search (unit-normalised contiguous Float32Array + worker offload)
    if (queryVec && (modeUsed === 'vector' || modeUsed === 'hybrid')) {
      const normQuery = normalizeUnitVector(queryVec);
      const topK = Math.max(limit * 4, 40);
      /** @type {Array<{ id: string, state: MountIndexState, sim: number }>} */
      const scored = [];
      for (const state of states) {
        if (state.vectorDims !== normQuery.length || state.vectors.size === 0) continue;
        const packed = ensurePackedMatrix(state);
        const dims = packed.dims;
        const count = packed.ids.length;
        if (count >= 2000) {
          try {
            const workerRes = /** @type {{ indices: number[], scores: number[] }} */ (
              await runCpuTask('scoreVectors', {
                query: normQuery,
                matrix: packed.matrix,
                dims,
                topK,
              })
            );
            for (let i = 0; i < workerRes.indices.length; i += 1) {
              const id = packed.ids[workerRes.indices[i]];
              if (id) scored.push({ id, state, sim: workerRes.scores[i] });
            }
            continue;
          } catch {
            // Fall back to in-process contiguous dot product if worker pool is unavailable.
          }
        }
        const mat = packed.matrix;
        for (let i = 0; i < count; i += 1) {
          const base = i * dims;
          let dot = 0;
          for (let j = 0; j < dims; j += 1) {
            dot += normQuery[j] * mat[base + j];
          }
          if (dot > 0) {
            scored.push({ id: packed.ids[i], state, sim: dot });
          }
        }
      }
      scored.sort((a, b) => b.sim - a.sim);
      const topVec = scored.slice(0, topK);
      let rank = 1;
      for (const item of topVec) {
        const existing = combined.get(item.id);
        if (existing) {
          existing.vecRank = rank;
          existing.vecScore = item.sim;
          rank += 1;
          continue;
        }
        let doc = item.state.docById.get(item.id);
        if (!doc) {
          const { search: oramaSearch } = await loadOrama();
          const lookup = await oramaSearch(item.state.db, {
            term: item.id,
            properties: ['id'],
            exact: true,
            limit: 1,
          });
          doc = /** @type {IndexedChunk | undefined} */ (lookup.hits[0]?.document);
          if (doc) item.state.docById.set(item.id, doc);
        }
        if (!doc) continue;
        if (checkSecretGuard(doc.relPath, { enabled: sgEnabled }).blocked) continue;
        if (globMatch && !globMatch(doc.relPath)) continue;
        if (extFilter && doc.ext !== extFilter) continue;
        combined.set(doc.id, {
          chunk: doc,
          bm25Rank: null,
          bm25Score: 0,
          vecRank: rank,
          vecScore: item.sim,
        });
        rank += 1;
      }
    }

    // 3. Score fusion (RRF for hybrid, normalized score for single-mode)
    const RRF_K = 60;
    const ranked = Array.from(combined.values())
      .map((entry) => {
        let score = 0;
        if (modeUsed === 'hybrid') {
          if (entry.bm25Rank !== null) score += 1 / (RRF_K + entry.bm25Rank);
          if (entry.vecRank !== null) score += 1 / (RRF_K + entry.vecRank);
        } else if (modeUsed === 'vector') {
          score = entry.vecScore;
        } else {
          score = entry.bm25Score;
        }
        return {
          mount: entry.chunk.mount,
          path: entry.chunk.relPath,
          ext: entry.chunk.ext,
          startLine: entry.chunk.startLine,
          endLine: entry.chunk.endLine,
          heading: entry.chunk.heading || null,
          snippet: entry.chunk.content,
          score: Number(score.toFixed(6)),
          bm25Score: Number(entry.bm25Score.toFixed(4)),
          vectorScore: entry.vecRank !== null ? Number(entry.vecScore.toFixed(4)) : null,
        };
      })
      .filter((r) => r.score >= minScore)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    return {
      query,
      modeRequested: requestedMode,
      modeUsed,
      embeddingsMode: settings.embeddingsMode,
      results: ranked,
    };
  }

  /**
   * Returns per-mount index status summaries.
   *
   * @param {{ allowedMounts?: string[] }} [opts]
   */
  getStatus(opts = {}) {
    const settings = this._getSettings();
    const allowedSet = Array.isArray(opts.allowedMounts) ? new Set(opts.allowedMounts) : null;
    const mounts = allowedSet ? this._getMounts().filter((m) => allowedSet.has(m.name)) : this._getMounts();
    return {
      enabled: settings.enabled !== false,
      embeddingsMode: settings.embeddingsMode,
      embeddingModel: settings.embeddingModel || null,
      mounts: mounts.map((m) => {
        const s = this._states.get(m.name);
        let chunkCount = 0;
        if (s) {
          for (const ids of s.fileChunkIds.values()) chunkCount += ids.length;
        }
        return {
          mount: m.name,
          indexed: Boolean(s),
          fileCount: s ? s.fileChunkIds.size : 0,
          chunkCount,
          embeddedChunks: s ? s.vectors.size : 0,
          vectorDims: s ? s.vectorDims : 0,
          contentBytes: s ? s.totalContentBytes : 0,
          overflowed: s ? s.overflowed : false,
          lastUpdatedAt: s ? s.lastUpdatedAt : null,
        };
      }),
    };
  }

  /**
   * @param {MountIndexState} state
   * @param {string} relPath
   */
  async _removeFileFromState(state, relPath) {
    const oldIds = state.fileChunkIds.get(relPath);
    if (!oldIds || oldIds.length === 0) return;
    try {
      const { removeMultiple } = await loadOrama();
      await removeMultiple(state.db, oldIds);
    } catch {
      /* ignore */
    }
    let fallbackBytes = 0;
    for (const id of oldIds) {
      const existingDoc = state.docById.get(id);
      if (existingDoc && typeof existingDoc.content === 'string') {
        fallbackBytes += Buffer.byteLength(existingDoc.content, 'utf8');
      }
      state.vectors.delete(id);
      state.docById.delete(id);
      state._packedDirty = true;
    }
    const recordedBytes = state.fileContentBytes.get(relPath);
    const removedBytes = typeof recordedBytes === 'number' ? recordedBytes : fallbackBytes;
    if (removedBytes > 0) {
      state.totalContentBytes = Math.max(0, state.totalContentBytes - removedBytes);
      if (state.overflowed && state.totalContentBytes < this._maxIndexBytes) {
        state.overflowed = false;
      }
    }
    state.fileChunkIds.delete(relPath);
    state.fileMtimes.delete(relPath);
    state.fileContentBytes.delete(relPath);
  }

  /**
   * @param {MountIndexState} state
   * @param {string} rootPath
   * @param {string} relPath
   * @param {import('../shared/settings-store.js').FolderSemanticSearchSettings} settings
   * @param {AbortSignal} [signal]
   */
  async _indexSingleFile(state, rootPath, relPath, settings, signal) {
    const kind = classifyIndexableFile(relPath);
    if (!kind) return;
    const absPath = path.join(rootPath, relPath);
    let fh;
    let stat;
    let rawBuf;
    try {
      fh = await fs.open(absPath, fsConstants.O_RDONLY | O_NOFOLLOW);
      stat = await fh.stat();
      if (!stat.isFile() || stat.size === 0 || stat.size > DEFAULT_MAX_FILE_BYTES) {
        return;
      }
      rawBuf = await fh.readFile();
    } catch {
      return;
    } finally {
      if (fh) await fh.close().catch(() => {});
    }

    let text;
    try {
      if (kind === 'doc') {
        const ab = rawBuf.buffer.slice(rawBuf.byteOffset, rawBuf.byteOffset + rawBuf.byteLength);
        const docExt = path.extname(relPath).toLowerCase();
        const extracted = await runCpuTask(
          'extractDocument',
          {
            filePath: absPath,
            buffer: ab,
            ext: docExt,
            kind: docExt === '.pdf' ? 'pdf' : 'office',
            maxChars: 200_000,
          },
          { signal, transferList: [ab] }
        );
        text = typeof extracted?.text === 'string' ? extracted.text : '';
      } else {
        // Skip binary files containing NUL bytes
        if (rawBuf.includes(0)) return;
        text = rawBuf.toString('utf8');
      }
    } catch {
      return;
    }

    const chunks = chunkFileContent(state.mountName, relPath, text, stat.mtimeMs, {
      maxChunks: settings.maxChunksPerFile,
    });
    if (chunks.length === 0) return;

    const addedBytes = chunks.reduce((acc, c) => acc + Buffer.byteLength(c.content, 'utf8'), 0);
    if (state.totalContentBytes + addedBytes > this._maxIndexBytes) {
      state.overflowed = true;
      return;
    }
    state.totalContentBytes += addedBytes;

    try {
      const { insertMultiple } = await loadOrama();
      await insertMultiple(state.db, chunks);
    } catch (err) {
      state.totalContentBytes = Math.max(0, state.totalContentBytes - addedBytes);
      throw err;
    }
    for (let i = 0; i < chunks.length; i += 1) {
      state.docById.set(chunks[i].id, chunks[i]);
    }
    state.fileChunkIds.set(
      relPath,
      chunks.map((c) => c.id)
    );
    state.fileMtimes.set(relPath, stat.mtimeMs);
    state.fileContentBytes.set(relPath, addedBytes);

    // Optional vector embedding generation (capped at maxEmbeddedChunks across concurrency)
    const reserved = state._reservedVectors ?? 0;
    const remaining = this._maxEmbeddedChunks - (state.vectors.size + reserved);
    if (settings.embeddingsMode !== 'none' && remaining > 0) {
      const toEmbed = chunks.slice(0, remaining);
      state._reservedVectors = reserved + toEmbed.length;
      try {
        const res = await this._embedBatch(
          toEmbed.map((c) => (c.heading ? `${c.heading}\n${c.content}` : c.content)),
          settings,
          signal
        );
        if (res && res.vectors.length === toEmbed.length && res.dims > 0) {
          if (state.vectorDims === 0) {
            state.vectorDims = res.dims;
          }
          if (state.vectorDims === res.dims) {
            for (let i = 0; i < toEmbed.length; i += 1) {
              state.vectors.set(toEmbed[i].id, normalizeUnitVector(res.vectors[i]));
              state._packedDirty = true;
            }
          }
        }
      } catch {
        // Graceful fallback to BM25-only for this file
      } finally {
        state._reservedVectors = Math.max(0, (state._reservedVectors ?? 0) - toEmbed.length);
      }
    }
  }

  /**
   * @param {string[]} texts
   * @param {import('../shared/settings-store.js').FolderSemanticSearchSettings} settings
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ vectors: number[][], dims: number } | null>}
   */
  async _embedBatch(texts, settings, signal) {
    if (texts.length === 0 || settings.embeddingsMode === 'none') return null;
    if (this._injectedEmbedder) {
      return this._injectedEmbedder(texts, { model: settings.embeddingModel, signal });
    }
    if (settings.embeddingsMode === 'provider') {
      if (!this._llmRouter) return null;
      const res = await this._llmRouter.embedTexts(texts, {
        model: settings.embeddingModel || undefined,
        signal,
      });
      return { vectors: res.vectors, dims: res.dims };
    }
    if (settings.embeddingsMode === 'local') {
      const extractor = await this._getLocalExtractor(settings.embeddingModel);
      if (!extractor) return null;
      const out = await extractor(texts, { pooling: 'mean', normalize: true });
      const vectors = typeof out?.tolist === 'function' ? out.tolist() : [];
      if (!Array.isArray(vectors) || vectors.length !== texts.length || !Array.isArray(vectors[0])) {
        return null;
      }
      return { vectors, dims: vectors[0].length };
    }
    return null;
  }

  /**
   * Lazy-loads optional `@huggingface/transformers` pipeline cached under ~/.local-mcp/models/.
   *
   * @param {string} [modelName]
   */
  async _getLocalExtractor(modelName) {
    const model = modelName && modelName.trim() ? modelName.trim() : 'Xenova/bge-small-en-v1.5';
    if (this._localPipeline && this._localPipeline.model === model) {
      return this._localPipeline.fn;
    }
    try {
      const modName = '@huggingface/transformers';
      const mod = await import(/* @vite-ignore */ modName);
      if (mod.env) {
        mod.env.cacheDir = path.join(getDefaultDataDir(), 'models');
      }
      const fn = await mod.pipeline('feature-extraction', model);
      this._localPipeline = { model, fn };
      return fn;
    } catch {
      return null;
    }
  }

  /**
   * Persists BM25 Orama JSON snapshot and binary .vec sidecar atomically, serialized per mount.
   *
   * @param {MountIndexState} state
   */
  async _persistState(state) {
    const key = state.mountHash;
    const prev = this._persistChains.get(key) ?? Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(async () => {
        const { save: oramaSave } = await loadOrama();
        const rawOrama = await oramaSave(state.db);
        const snapshot = {
          version: 1,
          mountName: state.mountName,
          rootPath: state.rootPath,
          embeddingsMode: state.embeddingsMode,
          embeddingModel: state.embeddingModel,
          secretGuardEnabled: Boolean(this._getSecretGuardEnabled()),
          totalContentBytes: state.totalContentBytes,
          overflowed: state.overflowed,
          lastUpdatedAt: state.lastUpdatedAt,
          fileChunkIds: Array.from(state.fileChunkIds.entries()),
          fileMtimes: Array.from(state.fileMtimes.entries()),
          fileContentBytes: Array.from(state.fileContentBytes.entries()),
          orama: rawOrama,
        };
        const gzPath = path.join(this._cacheDir, `${state.mountHash}.json.gz`);
        const compressed = /** @type {Buffer} */ (await gzipAsync(Buffer.from(JSON.stringify(snapshot), 'utf8')));
        await writeFileAtomic(gzPath, compressed);
        await fs.rm(path.join(this._cacheDir, `${state.mountHash}.json`), { force: true }).catch(() => {});

        const vecPath = path.join(this._cacheDir, `${state.mountHash}.vec`);
        if (state.vectors.size > 0 && state.vectorDims > 0) {
          const buf = serializeVectorSidecar(
            {
              embeddingsMode: state.embeddingsMode,
              embeddingModel: state.embeddingModel,
              dims: state.vectorDims,
            },
            state.vectors
          );
          await writeFileAtomic(vecPath, buf);
        } else {
          await fs.rm(vecPath, { force: true }).catch(() => {});
        }
      });
    this._persistChains.set(key, run);
    try {
      await run;
    } finally {
      if (this._persistChains.get(key) === run) {
        this._persistChains.delete(key);
      }
    }
  }

  /**
   * Loads persisted BM25 snapshot and validates binary .vec sidecar against active settings.
   *
   * @param {import('./mount-manager.js').FolderMount} mount
   * @param {import('../shared/settings-store.js').FolderSemanticSearchSettings} settings
   * @returns {Promise<MountIndexState | null>}
   */
  async _loadPersistedState(mount, settings) {
    const mountHash = computeMountHash(mount.rootPath);
    const gzPath = path.join(this._cacheDir, `${mountHash}.json.gz`);
    const jsonPath = path.join(this._cacheDir, `${mountHash}.json`);
    let raw;
    try {
      const gzBuf = await readCacheFileNoFollow(gzPath, MAX_PERSISTED_INDEX_BYTES);
      const inflated = /** @type {Buffer} */ (await gunzipAsync(gzBuf, { maxOutputLength: MAX_PERSISTED_INDEX_BYTES }));
      raw = inflated.toString('utf8');
    } catch {
      const jsonBuf = await readCacheFileNoFollow(jsonPath, MAX_PERSISTED_INDEX_BYTES);
      raw = jsonBuf.toString('utf8');
    }
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.version !== 1 || parsed.rootPath !== mount.rootPath || !parsed.orama) {
      return null;
    }
    if (parsed.embeddingsMode !== settings.embeddingsMode || parsed.embeddingModel !== settings.embeddingModel) {
      return null;
    }
    if (this._getSecretGuardEnabled() && parsed.secretGuardEnabled === false) {
      return null;
    }

    const { create, load: oramaLoad } = await loadOrama();
    const db = await create({ schema: ORAMA_SCHEMA });
    await oramaLoad(db, parsed.orama);

    /** @type {Map<string, Float32Array>} */
    let vectors = new Map();
    let vectorDims = 0;
    if (settings.embeddingsMode !== 'none') {
      const vecPath = path.join(this._cacheDir, `${mountHash}.vec`);
      const vecBuf = await readCacheFileNoFollow(vecPath, MAX_VECTOR_SIDECAR_BYTES).catch(() => null);
      if (vecBuf) {
        const parsedVec = parseVectorSidecar(vecBuf, {
          embeddingsMode: settings.embeddingsMode,
          embeddingModel: settings.embeddingModel,
        });
        if (!parsedVec) {
          // Model/dims mismatch -> trigger clean rebuild
          return null;
        }
        vectors = parsedVec.vectors;
        vectorDims = parsedVec.dims;
      }
    }

    return {
      mountName: mount.name,
      rootPath: mount.rootPath,
      mountHash,
      db,
      fileChunkIds: new Map(Array.isArray(parsed.fileChunkIds) ? parsed.fileChunkIds : []),
      docById: new Map(),
      _packedMatrix: null,
      _packedDirty: true,
      fileMtimes: new Map(Array.isArray(parsed.fileMtimes) ? parsed.fileMtimes : []),
      fileContentBytes: new Map(Array.isArray(parsed.fileContentBytes) ? parsed.fileContentBytes : []),
      vectors,
      vectorDims,
      embeddingsMode: settings.embeddingsMode,
      embeddingModel: settings.embeddingModel,
      totalContentBytes: Number(parsed.totalContentBytes) || 0,
      overflowed: Boolean(parsed.overflowed),
      lastUpdatedAt: typeof parsed.lastUpdatedAt === 'string' ? parsed.lastUpdatedAt : null,
      dirty: false,
      buildPromise: null,
    };
  }
}
