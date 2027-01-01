// @ts-check
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * @typedef {'pending' | 'executed' | 'cancelled' | 'expired'} AssistantProposalStatus
 */

/**
 * @typedef {object} AssistantProposalRecord
 * @property {string} actionId
 * @property {string} tool
 * @property {string} summary
 * @property {'normal' | 'high'} [risk]
 * @property {boolean} [requiresMaintenance]
 * @property {AssistantProposalStatus} status
 * @property {string} [resultSummary]
 */

/**
 * @typedef {object} AssistantToolStep
 * @property {string} tool
 * @property {string} label
 * @property {boolean} ok
 */

/**
 * @typedef {object} AssistantHistoryEntry
 * @property {string} id
 * @property {'user' | 'assistant'} role
 * @property {string} content
 * @property {string} createdAt
 * @property {string | null} [provider]
 * @property {string | null} [model]
 * @property {'local' | 'cloud' | 'offline' | null} [kind]
 * @property {AssistantToolStep[]} [toolSteps]
 * @property {AssistantProposalRecord[]} [proposals]
 */

const MAX_TURNS = 100;
const MAX_ENTRIES = MAX_TURNS * 2;
const MAX_FILE_BYTES = 512 * 1024;
const HISTORY_VERSION = 1;

/**
 * Persists the Operator Assistant's rolling conversation history to
 * `<dataDir>/assistant-history.json` with `0o600` atomic writes.
 */
export class AssistantHistoryStore {
  /**
   * @param {string} dataDir
   * @param {{ maxEntries?: number, maxBytes?: number }} [opts]
   */
  constructor(dataDir, opts = {}) {
    this._dataDir = dataDir;
    this._filePath = path.join(dataDir, 'assistant-history.json');
    this._maxEntries = Math.max(2, opts.maxEntries ?? MAX_ENTRIES);
    this._maxBytes = Math.max(4096, opts.maxBytes ?? MAX_FILE_BYTES);
    /** @type {AssistantHistoryEntry[]} */
    this._entries = [];
    this._loaded = false;
    /** @type {Promise<void>} */
    this._writeQueue = Promise.resolve();
  }

  /** @returns {string} */
  getFilePath() {
    return this._filePath;
  }

  /**
   * Loads persisted entries from disk (idempotent).
   *
   * @returns {Promise<AssistantHistoryEntry[]>}
   */
  async load() {
    if (this._loaded) return this.getEntries();
    try {
      const raw = await fs.readFile(this._filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.entries)) {
        this._entries = parsed.entries
          .filter(
            (/** @type {any} */ e) =>
              e &&
              typeof e === 'object' &&
              (e.role === 'user' || e.role === 'assistant') &&
              typeof e.content === 'string'
          )
          .slice(-this._maxEntries);
      }
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'ENOENT') {
        this._entries = [];
      }
    }
    this._loaded = true;
    return this.getEntries();
  }

  /**
   * Returns a shallow copy of loaded entries.
   *
   * @returns {AssistantHistoryEntry[]}
   */
  getEntries() {
    return this._entries.map((entry) => ({
      ...entry,
      ...(entry.toolSteps ? { toolSteps: entry.toolSteps.map((s) => ({ ...s })) } : {}),
      ...(entry.proposals ? { proposals: entry.proposals.map((p) => ({ ...p })) } : {}),
    }));
  }

  /**
   * Appends one or more entries, enforces retention caps, and persists atomically.
   *
   * @param {Omit<AssistantHistoryEntry, 'id' | 'createdAt'> & { id?: string, createdAt?: string }} entry
   * @returns {Promise<AssistantHistoryEntry>}
   */
  async append(entry) {
    await this.load();
    /** @type {AssistantHistoryEntry} */
    const record = {
      id: entry.id || crypto.randomBytes(8).toString('hex'),
      role: entry.role,
      content: String(entry.content ?? ''),
      createdAt: entry.createdAt || new Date().toISOString(),
      ...(entry.provider !== undefined ? { provider: entry.provider } : {}),
      ...(entry.model !== undefined ? { model: entry.model } : {}),
      ...(entry.kind !== undefined ? { kind: entry.kind } : {}),
      ...(Array.isArray(entry.toolSteps) && entry.toolSteps.length > 0 ? { toolSteps: entry.toolSteps } : {}),
      ...(Array.isArray(entry.proposals) && entry.proposals.length > 0 ? { proposals: entry.proposals } : {}),
    };
    this._entries.push(record);
    this._prune();
    await this._persist();
    return { ...record };
  }

  /**
   * Updates the status of a proposal stored in history.
   *
   * @param {string} actionId
   * @param {AssistantProposalStatus} status
   * @param {string} [resultSummary]
   * @returns {Promise<boolean>}
   */
  async updateProposalStatus(actionId, status, resultSummary) {
    await this.load();
    let updated = false;
    for (let i = this._entries.length - 1; i >= 0; i--) {
      const proposals = this._entries[i].proposals;
      if (!Array.isArray(proposals)) continue;
      const match = proposals.find((p) => p.actionId === actionId);
      if (match) {
        match.status = status;
        if (resultSummary !== undefined) match.resultSummary = resultSummary;
        updated = true;
        break;
      }
    }
    if (updated) {
      await this._persist();
    }
    return updated;
  }

  /**
   * Clears all persisted conversation history.
   *
   * @returns {Promise<void>}
   */
  async clear() {
    this._entries = [];
    this._loaded = true;
    await this._persist();
  }

  /**
   * Returns recent conversation turns formatted for `LlmProviderRouter` messages.
   *
   * @param {number} [maxTurns=12]
   * @returns {Array<{ role: 'user' | 'assistant', content: string }>}
   */
  getRecentForLlm(maxTurns = 12) {
    const limit = Math.max(2, maxTurns * 2);
    return this._entries.slice(-limit).map((e) => ({
      role: e.role,
      content: e.content.slice(0, 6000),
    }));
  }

  _prune() {
    if (this._entries.length > this._maxEntries) {
      this._entries = this._entries.slice(-this._maxEntries);
    }
    if (this._entries.length <= 2) return;
    // Estimate wrapper + per-entry pretty-printed byte sizes in O(N) instead of re-serializing on every shift.
    const wrapperOverhead = Buffer.byteLength(
      JSON.stringify({ version: HISTORY_VERSION, updatedAt: new Date().toISOString(), entries: [] }, null, 2),
      'utf8'
    );
    const entrySizes = this._entries.map((entry) => {
      const json = JSON.stringify(entry, null, 2);
      const lines = json.split('\n').length;
      // Each entry inside `entries: [ ... ]` is indented by 4 spaces per line plus `,\n`.
      return Buffer.byteLength(json, 'utf8') + lines * 4 + 2;
    });
    let totalBytes = wrapperOverhead + entrySizes.reduce((acc, n) => acc + n, 0);
    let dropCount = 0;
    while (totalBytes > this._maxBytes && this._entries.length - dropCount > 2) {
      totalBytes -= entrySizes[dropCount];
      dropCount += 1;
    }
    if (dropCount > 0) {
      this._entries = this._entries.slice(dropCount);
    }
    // Final exact verification (at most 1-2 shifts if estimate was slightly under).
    while (this._entries.length > 2 && Buffer.byteLength(this._serialize(), 'utf8') > this._maxBytes) {
      this._entries.shift();
    }
  }

  /** @returns {string} */
  _serialize() {
    return JSON.stringify(
      {
        version: HISTORY_VERSION,
        updatedAt: new Date().toISOString(),
        entries: this._entries,
      },
      null,
      2
    );
  }

  /** @returns {Promise<void>} */
  _persist() {
    const snapshot = this._serialize();
    const next = this._writeQueue.then(async () => {
      await fs.mkdir(this._dataDir, { recursive: true, mode: 0o700 });
      const tmpPath = `${this._filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      try {
        await fs.writeFile(tmpPath, snapshot, { encoding: 'utf8', mode: 0o600 });
        await fs.rename(tmpPath, this._filePath);
      } catch (err) {
        await fs.unlink(tmpPath).catch(() => {});
        throw err;
      }
      if (process.platform !== 'win32') {
        await fs.chmod(this._filePath, 0o600).catch(() => {});
      }
    });
    this._writeQueue = next.catch(() => {});
    return next;
  }
}
