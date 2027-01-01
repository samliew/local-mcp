// @ts-check
/**
 * Atomic file-backed WorkflowStore under `<dataDir>/automation/workflows/`
 * (`0o700` dir, `0o600` YAML/JSON files) plus run-history persistence backed by
 * `AuditStore` (`workflow_runs` table, pruned to last 200 redacted runs).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDefaultDataDir } from '../shared/runtime-info.js';
import { scrubSecretsDeep } from '../shared/audit-log.js';
import {
  WORKFLOW_ID_RE,
  parseWorkflowDocument,
  serializeWorkflowDocument,
  validateWorkflowDefinition,
} from './schema.js';

export const MAX_WORKFLOW_RUN_HISTORY = 200;
const MAX_STORED_STEP_OUTPUT_BYTES = 64 * 1024;

/**
 * Redacts secrets and caps oversized per-step outputs before persisting a run record.
 *
 * @param {import('./schema.js').WorkflowRunRecord} record
 * @returns {import('./schema.js').WorkflowRunRecord}
 */
function sanitizeRunRecordForStorage(record) {
  const scrubbed = /** @type {import('./schema.js').WorkflowRunRecord} */ (
    scrubSecretsDeep(record, null, { redactInline: true })
  );
  if (scrubbed && scrubbed.steps && typeof scrubbed.steps === 'object') {
    for (const stepRec of Object.values(scrubbed.steps)) {
      if (!stepRec || stepRec.output === undefined) continue;
      try {
        const serialized = typeof stepRec.output === 'string' ? stepRec.output : JSON.stringify(stepRec.output);
        if (typeof serialized === 'string' && Buffer.byteLength(serialized, 'utf8') > MAX_STORED_STEP_OUTPUT_BYTES) {
          stepRec.output = `${serialized.slice(0, MAX_STORED_STEP_OUTPUT_BYTES)}… [truncated for storage]`;
        }
      } catch {
        stepRec.output = '[unserializable output]';
      }
    }
  }
  return scrubbed;
}

/**
 * @param {string} p
 * @param {number} mode
 */
function chmodSafe(p, mode) {
  if (process.platform === 'win32') return;
  try {
    fs.chmodSync(p, mode);
  } catch {
    // best-effort on filesystems without POSIX perms
  }
}

export class WorkflowStore {
  /**
   * @param {{
   *   dataDir?: string,
   *   workflowsDir?: string,
   *   auditStore?: import('../shared/audit-store.js').AuditStore | null,
   *   getAuditStore?: () => import('../shared/audit-store.js').AuditStore | null,
   *   onDelete?: (id: string) => void,
   * }} [opts]
   */
  constructor(opts = {}) {
    const baseDataDir = opts.dataDir ?? getDefaultDataDir();
    this._workflowsDir = opts.workflowsDir ?? path.join(baseDataDir, 'automation', 'workflows');
    this._auditStore = opts.auditStore ?? null;
    this._getAuditStore = opts.getAuditStore ?? (() => this._auditStore);
    this._onDelete = opts.onDelete ?? null;
    /** @type {Map<string, import('./schema.js').WorkflowDefinition>} */
    this._workflows = new Map();
    /** @type {import('./schema.js').WorkflowRunRecord[]} */
    this._memoryRuns = [];
    /** @type {Array<{ file: string, error: string }>} */
    this.loadErrors = [];
    this.storageDegraded = false;
    this._loaded = false;
    this._version = 0;
  }

  /** @returns {number} */
  get version() {
    return this._version;
  }

  /** @returns {string} */
  get workflowsDir() {
    return this._workflowsDir;
  }

  /**
   * Ensures the workflows directory exists with 0o700 permissions.
   */
  _ensureDir() {
    if (!fs.existsSync(this._workflowsDir)) {
      fs.mkdirSync(this._workflowsDir, { recursive: true, mode: 0o700 });
    }
    chmodSafe(this._workflowsDir, 0o700);
  }

  /**
   * Loads all valid workflow `.yaml`/`.yml`/`.json` files from disk into memory.
   *
   * @returns {import('./schema.js').WorkflowDefinition[]}
   */
  load() {
    this._workflows.clear();
    this.loadErrors = [];
    if (!fs.existsSync(this._workflowsDir)) {
      this._loaded = true;
      return [];
    }
    const entries = fs.readdirSync(this._workflowsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!/\.(ya?ml|json)$/i.test(entry.name)) continue;
      const fullPath = path.join(this._workflowsDir, entry.name);
      try {
        const raw = fs.readFileSync(fullPath, 'utf8');
        const wf = parseWorkflowDocument(raw);
        this._workflows.set(wf.id, wf);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.loadErrors.push({ file: entry.name, error: msg });
        console.warn(`[local-automation] Failed to load workflow "${entry.name}": ${msg}`);
      }
    }
    this._loaded = true;
    this._version += 1;
    return this.list();
  }

  /** @returns {import('./schema.js').WorkflowDefinition[]} */
  list() {
    if (!this._loaded) this.load();
    return Array.from(this._workflows.values()).sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * @param {string} id
   * @returns {import('./schema.js').WorkflowDefinition | null}
   */
  get(id) {
    if (!this._loaded) this.load();
    return this._workflows.get(String(id || '')) ?? null;
  }

  /**
   * Validates and atomically writes a workflow definition (object or YAML/JSON string).
   *
   * @param {unknown} input
   * @param {{ format?: 'yaml' | 'json' }} [opts]
   * @returns {import('./schema.js').WorkflowDefinition}
   */
  upsert(input, opts = {}) {
    if (!this._loaded) this.load();
    const parsed = typeof input === 'string' ? parseWorkflowDocument(input) : validateWorkflowDefinition(input);
    const now = new Date().toISOString();
    const existing = this._workflows.get(parsed.id);
    /** @type {import('./schema.js').WorkflowDefinition} */
    const saved = {
      ...parsed,
      createdAt: existing?.createdAt ?? parsed.createdAt ?? now,
      updatedAt: now,
    };

    this._ensureDir();
    const format = opts.format === 'json' ? 'json' : 'yaml';
    const ext = format === 'json' ? '.json' : '.yaml';
    const targetPath = path.join(this._workflowsDir, `${saved.id}${ext}`);
    const tmpPath = `${targetPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;

    // Remove alternate extension if format changed
    const altPath = path.join(this._workflowsDir, `${saved.id}${format === 'json' ? '.yaml' : '.json'}`);
    const altYmlPath = path.join(this._workflowsDir, `${saved.id}.yml`);

    const content = serializeWorkflowDocument(saved, format);
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    chmodSafe(tmpPath, 0o600);
    fs.renameSync(tmpPath, targetPath);
    chmodSafe(targetPath, 0o600);

    for (const stale of [altPath, altYmlPath]) {
      if (stale !== targetPath && fs.existsSync(stale)) {
        try {
          fs.unlinkSync(stale);
        } catch {
          // ignore
        }
      }
    }

    this._workflows.set(saved.id, saved);
    this._version += 1;
    return saved;
  }

  /**
   * Deletes a workflow by ID.
   *
   * @param {string} id
   * @returns {boolean}
   */
  delete(id) {
    if (!this._loaded) this.load();
    const cleanId = String(id || '');
    if (!WORKFLOW_ID_RE.test(cleanId)) return false;
    const existed = this._workflows.delete(cleanId);
    for (const ext of ['.yaml', '.yml', '.json']) {
      const p = path.join(this._workflowsDir, `${cleanId}${ext}`);
      if (fs.existsSync(p)) {
        try {
          fs.unlinkSync(p);
        } catch {
          // ignore
        }
      }
    }
    if (existed) {
      this._version += 1;
      try {
        this._onDelete?.(cleanId);
      } catch {
        // Ignore cleanup callback errors.
      }
    }
    return existed;
  }

  /**
   * Toggles a workflow's schedule enabled state (and optionally `allowUnattendedWrite`).
   *
   * @param {string} id
   * @param {{ enabled?: boolean, allowUnattendedWrite?: boolean }} patch
   * @returns {import('./schema.js').WorkflowDefinition}
   */
  updateSchedule(id, patch) {
    const existing = this.get(id);
    if (!existing) {
      throw new Error(`Workflow "${id}" not found.`);
    }
    if (!existing.schedule) {
      throw new Error(`Workflow "${id}" has no schedule configured.`);
    }
    /** @type {import('./schema.js').WorkflowDefinition} */
    const next = {
      ...existing,
      schedule: {
        ...existing.schedule,
        ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
        ...(patch.allowUnattendedWrite !== undefined
          ? { allowUnattendedWrite: Boolean(patch.allowUnattendedWrite) }
          : {}),
      },
    };
    return this.upsert(next);
  }

  /**
   * Persists or updates a workflow run record (pruned to last 200 runs).
   *
   * @param {import('./schema.js').WorkflowRunRecord} record
   */
  recordRun(record) {
    const safeRecord = sanitizeRunRecordForStorage(record);
    const store = this._getAuditStore();
    if (store && typeof store.saveWorkflowRun === 'function') {
      try {
        store.saveWorkflowRun(safeRecord, MAX_WORKFLOW_RUN_HISTORY);
        this.storageDegraded = false;
        return;
      } catch (err) {
        this.storageDegraded = true;
        console.warn(
          `[local-automation] Failed to persist workflow run "${safeRecord.runId}": ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    const idx = this._memoryRuns.findIndex((r) => r.runId === safeRecord.runId);
    if (idx !== -1) {
      this._memoryRuns[idx] = safeRecord;
    } else {
      this._memoryRuns.unshift(safeRecord);
      if (this._memoryRuns.length > MAX_WORKFLOW_RUN_HISTORY) {
        this._memoryRuns.length = MAX_WORKFLOW_RUN_HISTORY;
      }
    }
  }

  /**
   * Lists recent workflow runs, optionally filtered by `workflowId`.
   *
   * @param {{ workflowId?: string, limit?: number }} [opts]
   * @returns {import('./schema.js').WorkflowRunRecord[]}
   */
  listRuns(opts = {}) {
    const limit = Math.max(1, Math.min(MAX_WORKFLOW_RUN_HISTORY, Number(opts.limit) || 50));
    const store = this._getAuditStore();
    if (store && typeof store.listWorkflowRuns === 'function') {
      try {
        return store.listWorkflowRuns({ workflowId: opts.workflowId, limit });
      } catch (err) {
        this.storageDegraded = true;
        console.warn(
          `[local-automation] Failed to list workflow runs from AuditStore: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }
    let rows = this._memoryRuns;
    if (opts.workflowId) {
      rows = rows.filter((r) => r.workflowId === opts.workflowId);
    }
    return rows.slice(0, limit);
  }
}
