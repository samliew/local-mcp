// @ts-check
import crypto from 'node:crypto';

export const DEFAULT_OFFLOAD_THRESHOLD_BYTES = 64 * 1024;
export const DEFAULT_OFFLOAD_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_OFFLOAD_MAX_ENTRIES = 64;
export const DEFAULT_OFFLOAD_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

/**
 * @typedef {Object} OffloadedResourceEntry
 * @property {string} id
 * @property {string} uri
 * @property {string} name
 * @property {string} mimeType
 * @property {string} content
 * @property {number} sizeBytes
 * @property {string} [ownerKey]
 * @property {number} createdAt
 * @property {number} expiresAt
 */

/**
 * Bounded, TTL-evicted in-memory artifact store for offloading oversized MCP tool
 * outputs into `resource_link` blocks instead of flooding LLM context windows.
 */
export class ResourceOffloadStore {
  /**
   * @param {{
   *   thresholdBytes?: number,
   *   ttlMs?: number,
   *   maxEntries?: number,
   *   maxTotalBytes?: number,
   *   scheme?: string,
   * }} [options]
   */
  constructor(options = {}) {
    this.thresholdBytes = Math.max(1024, Number(options.thresholdBytes ?? DEFAULT_OFFLOAD_THRESHOLD_BYTES));
    this.ttlMs = Math.max(1000, Number(options.ttlMs ?? DEFAULT_OFFLOAD_TTL_MS));
    this.maxEntries = Math.max(1, Number(options.maxEntries ?? DEFAULT_OFFLOAD_MAX_ENTRIES));
    this.maxTotalBytes = Math.max(4096, Number(options.maxTotalBytes ?? DEFAULT_OFFLOAD_MAX_TOTAL_BYTES));
    this.scheme = String(options.scheme || 'lmcp-artifact');
    /** @type {Map<string, OffloadedResourceEntry>} */
    this._entries = new Map();
    this._totalBytes = 0;
  }

  /**
   * Evicts expired entries and enforces entry/byte bounds.
   *
   * @param {number} [now]
   */
  prune(now = Date.now()) {
    for (const [id, entry] of this._entries.entries()) {
      if (entry.expiresAt <= now) {
        this._entries.delete(id);
        this._totalBytes = Math.max(0, this._totalBytes - entry.sizeBytes);
      }
    }
    while (this._entries.size > this.maxEntries || this._totalBytes > this.maxTotalBytes) {
      const oldestKey = this._entries.keys().next().value;
      if (!oldestKey) break;
      const oldest = this._entries.get(oldestKey);
      this._entries.delete(oldestKey);
      if (oldest) this._totalBytes = Math.max(0, this._totalBytes - oldest.sizeBytes);
    }
  }

  /**
   * Checks whether `text` exceeds the offload threshold; if so, stores it and returns
   * an MCP `resource_link` content block plus a compact text preview.
   *
   * @param {{
   *   name: string,
   *   text: string,
   *   mimeType?: string,
   *   ownerKey?: string,
   *   previewChars?: number,
   *   now?: number,
   * }} input
   * @returns {{ offloaded: false } | {
   *   offloaded: true,
   *   entry: OffloadedResourceEntry,
   *   resourceLink: { type: 'resource_link', uri: string, name: string, mimeType: string, size: number },
   *   previewText: string,
   * }}
   */
  maybeOffload(input) {
    const text = String(input.text ?? '');
    const sizeBytes = Buffer.byteLength(text, 'utf8');
    if (sizeBytes <= this.thresholdBytes) {
      return { offloaded: false };
    }
    const now = typeof input.now === 'number' ? input.now : Date.now();
    this.prune(now);

    const id = crypto.randomBytes(12).toString('hex');
    const safeName = String(input.name || 'output.txt').replace(/[^a-zA-Z0-9._-]/g, '_');
    const mimeType = String(input.mimeType || 'text/plain');
    const uri = `${this.scheme}://${id}/${safeName}`;
    /** @type {OffloadedResourceEntry} */
    const entry = {
      id,
      uri,
      name: safeName,
      mimeType,
      content: text,
      sizeBytes,
      ...(input.ownerKey ? { ownerKey: String(input.ownerKey) } : {}),
      createdAt: now,
      expiresAt: now + this.ttlMs,
    };
    this._entries.set(id, entry);
    this._totalBytes += sizeBytes;
    this.prune(now);

    const previewChars = Math.max(128, Math.min(4096, Number(input.previewChars ?? 1024)));
    const previewText = `${text.slice(0, previewChars)}\n\n[Output truncated (${sizeBytes} bytes). Full content offloaded to ${uri}.]`;
    return {
      offloaded: true,
      entry,
      resourceLink: {
        type: 'resource_link',
        uri,
        name: safeName,
        mimeType,
        size: sizeBytes,
      },
      previewText,
    };
  }

  /**
   * Reads a slice of an offloaded artifact by URI or ID, verifying optional caller ownership.
   *
   * @param {string} idOrUri
   * @param {{ ownerKey?: string, offset?: number, maxChars?: number, now?: number }} [options]
   * @returns {{ uri: string, name: string, mimeType: string, sizeBytes: number, offset: number, content: string, hasMore: boolean } | null}
   */
  read(idOrUri, options = {}) {
    const now = typeof options.now === 'number' ? options.now : Date.now();
    this.prune(now);
    const id = String(idOrUri || '').includes('://')
      ? String(idOrUri).split('://')[1]?.split('/')[0] || ''
      : String(idOrUri || '');
    const entry = this._entries.get(id);
    if (!entry) return null;
    if (entry.ownerKey && options.ownerKey && entry.ownerKey !== options.ownerKey) {
      return null;
    }
    const offset = Math.max(0, Number(options.offset ?? 0));
    const maxChars = Math.max(256, Math.min(262_144, Number(options.maxChars ?? 32_768)));
    const slice = entry.content.slice(offset, offset + maxChars);
    return {
      uri: entry.uri,
      name: entry.name,
      mimeType: entry.mimeType,
      sizeBytes: entry.sizeBytes,
      offset,
      content: slice,
      hasMore: offset + slice.length < entry.content.length,
    };
  }

  /** Clears all offloaded entries on shutdown. */
  close() {
    this._entries.clear();
    this._totalBytes = 0;
  }

  get size() {
    this.prune();
    return this._entries.size;
  }
}
