// @ts-check
import crypto from 'node:crypto';
import { redactInlineCredentials } from '../shared/audit-log.js';
import { redactToken } from '../shared/keyring-store.js';
import { buildMinimalSubprocessEnv } from '../shared/subprocess-env.js';
import { runStreamingSubprocess } from '../shared/subprocess-runner.js';

/**
 * @typedef {'queued' | 'running' | 'completed' | 'failed' | 'cancelled'} AgentRunStatus
 */

/**
 * @typedef {Object} AgentRunRecord
 * @property {string} run_id
 * @property {string} profile
 * @property {string} adapter
 * @property {AgentRunStatus} status
 * @property {string} prompt
 * @property {string} cwd
 * @property {boolean} read_only
 * @property {string} started_at
 * @property {string | null} finished_at
 * @property {number | null} exit_code
 * @property {string} summary
 * @property {string} stdout
 * @property {string} stderr
 * @property {string | null} error
 */

/**
 * @typedef {Object} AgentAdapter
 * @property {string} id
 * @property {string} label
 * @property {readonly string[]} extraEnvAllowlist
 * @property {() => Promise<{ available: boolean, bin: string | null, reason?: string }>} detect
 * @property {(opts: { profile: import('./profiles.js').AgentProfile, prompt: string, cwd: string, readOnly: boolean }) => { bin: string, args: string[], cwd: string, stdin?: string, cleanup?: () => void }} buildCommand
 * @property {(stdout: string, stderr: string, exitCode: number) => { summary: string, output: string, ok: boolean }} parseOutput
 */

const DEFAULT_MAX_CONCURRENT_RUNS = 4;
const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024;
const DEFAULT_MAX_RUN_HISTORY = 200;

/**
 * Builds a minimal subprocess environment augmented strictly with the adapter's
 * explicit env allowlist (never passing raw `process.env`).
 *
 * @param {readonly string[]} allowlist
 * @returns {NodeJS.ProcessEnv}
 */
export function buildAdapterEnv(allowlist) {
  /** @type {Record<string, string>} */
  const extra = {};
  for (const key of allowlist) {
    const val = process.env[key];
    if (typeof val === 'string' && val.length > 0) {
      extra[key] = val;
    }
  }
  return buildMinimalSubprocessEnv(extra);
}

/**
 * Manages bounded local subagent subprocess lifecycles (`queued`, `running`,
 * `completed`, `failed`, `cancelled`) with cancellation, timeouts, byte caps,
 * `processRegistry` tracking, and optional `AuditStore` persistence.
 */
export class AgentDaemon {
  /**
   * @param {{
   *   adapters: AgentAdapter[],
   *   auditStore?: {
   *     saveAgentRun?: (record: AgentRunRecord) => void,
   *     getAgentRun?: (runId: string) => AgentRunRecord | null,
   *     listAgentRuns?: (opts?: { limit?: number, status?: string }) => AgentRunRecord[],
   *   } | null,
   *   getActiveTokens?: () => string[],
   *   maxConcurrent?: number,
   *   maxOutputBytes?: number,
   * }} options
   */
  constructor(options) {
    /** @type {Map<string, AgentAdapter>} */
    this._adapters = new Map();
    for (const adapter of options.adapters ?? []) {
      this._adapters.set(adapter.id, adapter);
    }
    this._auditStore = options.auditStore ?? null;
    this._getActiveTokens = options.getActiveTokens ?? (() => []);
    this._maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_RUNS);
    this._maxOutputBytes = Math.max(4096, options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
    /** @type {Map<string, AgentRunRecord>} */
    this._runs = new Map();
    /** @type {Map<string, { abort: AbortController, promise: Promise<AgentRunRecord> }>} */
    this._active = new Map();
  }

  /**
   * Lists registered CLI adapters and their local availability.
   *
   * @returns {Promise<Array<{ id: string, label: string, available: boolean, bin: string | null, reason?: string }>>}
   */
  async listAdapters() {
    const out = [];
    for (const adapter of this._adapters.values()) {
      const det = await adapter.detect().catch((err) => ({
        available: false,
        bin: null,
        reason: err instanceof Error ? err.message : String(err),
      }));
      out.push({ id: adapter.id, label: adapter.label, ...det });
    }
    return out;
  }

  /**
   * Persists a run snapshot to memory (bounded FIFO) and optional `AuditStore`.
   *
   * @param {AgentRunRecord} record
   */
  /** @param {string} text */
  _scrub(text) {
    const tokens = this._getActiveTokens();
    return redactToken(redactInlineCredentials(String(text ?? '')), tokens);
  }

  /** @param {any} record */
  _persist(record) {
    record.prompt = this._scrub(record.prompt);
    record.summary = this._scrub(record.summary);
    record.stdout = this._scrub(record.stdout);
    record.stderr = this._scrub(record.stderr);
    if (record.error !== null) record.error = this._scrub(record.error);
    this._runs.set(record.run_id, record);
    if (this._runs.size > DEFAULT_MAX_RUN_HISTORY) {
      for (const key of this._runs.keys()) {
        if (!this._active.has(key)) {
          this._runs.delete(key);
          if (this._runs.size <= DEFAULT_MAX_RUN_HISTORY) break;
        }
      }
    }
    try {
      this._auditStore?.saveAgentRun?.({ ...record });
    } catch {
      // Never break runtime state if audit DB persistence fails.
    }
  }

  /**
   * Starts a bounded subagent run and returns its initial `AgentRunRecord`.
   *
   * @param {{
   *   profile: import('./profiles.js').AgentProfile,
   *   prompt: string,
   *   cwd: string,
   *   readOnly: boolean,
   * }} params
   * @returns {AgentRunRecord}
   */
  startRun(params) {
    if (this._active.size >= this._maxConcurrent) {
      throw new Error(`Maximum concurrent agent runs reached (${this._maxConcurrent}). Wait or cancel an active run.`);
    }
    const adapter = this._adapters.get(params.profile.adapter);
    if (!adapter) {
      throw new Error(`Unknown agent adapter "${params.profile.adapter}".`);
    }

    const runId = `ag_${crypto.randomBytes(6).toString('hex')}`;
    const cmdSpec = adapter.buildCommand({
      profile: params.profile,
      prompt: params.prompt,
      cwd: params.cwd,
      readOnly: params.readOnly,
    });
    const env = buildAdapterEnv(adapter.extraEnvAllowlist);
    const timeoutMs = Math.max(5_000, Math.min(900_000, params.profile.max_duration_sec * 1000));
    const abort = new AbortController();

    /** @type {AgentRunRecord} */
    const record = {
      run_id: runId,
      profile: params.profile.name,
      adapter: adapter.id,
      status: 'running',
      prompt: params.prompt.slice(0, 2000),
      cwd: cmdSpec.cwd,
      read_only: params.readOnly,
      started_at: new Date().toISOString(),
      finished_at: null,
      exit_code: null,
      summary: '',
      stdout: '',
      stderr: '',
      error: null,
    };
    this._persist(record);

    /** @type {{ abort: AbortController, promise: Promise<AgentRunRecord> }} */
    const activeEntry = { abort, promise: Promise.resolve(record) };
    this._active.set(runId, activeEntry);

    let runPromise;
    try {
      runPromise = runStreamingSubprocess(cmdSpec.bin, cmdSpec.args, {
        cwd: cmdSpec.cwd,
        env,
        ...(cmdSpec.stdin !== undefined ? { stdin: cmdSpec.stdin } : {}),
        timeoutMs,
        maxOutputBytes: this._maxOutputBytes,
        signal: abort.signal,
      })
        .then((res) => {
          const wasCancelled = abort.signal.aborted;
          const stdout = res.stdoutTail ?? '';
          const stderr = res.stderrTail ?? '';
          const parsed = adapter.parseOutput(stdout, stderr, res.exitCode ?? 1);
          record.stdout = stdout;
          record.stderr = stderr;
          record.exit_code = res.exitCode ?? null;
          record.finished_at = new Date().toISOString();
          if (wasCancelled) {
            record.status = 'cancelled';
            record.summary = 'Run cancelled.';
            record.error = 'Cancelled by operator or Kill Switch.';
          } else if (parsed.ok) {
            record.status = 'completed';
            record.summary = parsed.summary;
          } else {
            record.status = 'failed';
            record.summary = parsed.summary;
            record.error = `Exited with code ${res.exitCode}.`;
          }
          this._persist(record);
          return { ...record };
        })
        .catch((err) => {
          const wasCancelled = abort.signal.aborted;
          record.finished_at = new Date().toISOString();
          record.status = wasCancelled ? 'cancelled' : 'failed';
          record.error = err instanceof Error ? err.message : String(err);
          record.summary = wasCancelled ? 'Run cancelled.' : record.error.slice(0, 400);
          this._persist(record);
          return { ...record };
        })
        .finally(() => {
          this._active.delete(runId);
          try {
            cmdSpec.cleanup?.();
          } catch {
            // Ignore temp cleanup errors.
          }
        });
    } catch (err) {
      this._active.delete(runId);
      try {
        cmdSpec.cleanup?.();
      } catch {
        // Ignore temp cleanup errors.
      }
      throw err;
    }

    activeEntry.promise = runPromise;
    return { ...record };
  }

  /**
   * Returns a run record from memory or persisted `AuditStore`.
   *
   * @param {string} runId
   * @returns {AgentRunRecord | null}
   */
  getRun(runId) {
    const id = String(runId ?? '').trim();
    const mem = this._runs.get(id);
    if (mem) return { ...mem };
    try {
      const persisted = this._auditStore?.getAgentRun?.(id) ?? null;
      return persisted ? { ...persisted } : null;
    } catch {
      return null;
    }
  }

  /**
   * Lists recent agent runs.
   *
   * @param {{ limit?: number, status?: string }} [opts]
   * @returns {AgentRunRecord[]}
   */
  listRuns(opts = {}) {
    const limit = Math.max(1, Math.min(100, opts.limit ?? 25));
    const status = opts.status ? String(opts.status).trim() : '';
    const items = Array.from(this._runs.values()).filter((r) => !status || r.status === status);
    items.sort((a, b) => (a.started_at < b.started_at ? 1 : -1));
    return items.slice(0, limit).map((r) => ({ ...r }));
  }

  /**
   * Waits for a run to finish (up to `timeoutSec` seconds).
   *
   * @param {string} runId
   * @param {number} [timeoutSec]
   * @returns {Promise<AgentRunRecord>}
   */
  async waitRun(runId, timeoutSec = 60) {
    const id = String(runId ?? '').trim();
    const active = this._active.get(id);
    if (!active) {
      const existing = this.getRun(id);
      if (!existing) throw new Error(`Unknown agent run "${id}".`);
      return existing;
    }
    const waitMs = Math.max(50, Math.min(900_000, timeoutSec * 1000));
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;
    try {
      const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), waitMs);
      });
      const winner = await Promise.race([active.promise, timeoutPromise]);
      if (winner) return /** @type {AgentRunRecord} */ (winner);
      return (
        this.getRun(id) ?? {
          run_id: id,
          profile: '',
          adapter: '',
          status: 'running',
          prompt: '',
          cwd: '',
          read_only: true,
          started_at: new Date().toISOString(),
          finished_at: null,
          exit_code: null,
          summary: '',
          stdout: '',
          stderr: '',
          error: null,
        }
      );
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  }

  /**
   * Cancels a single active run and terminates its process tree.
   *
   * @param {string} runId
   * @returns {Promise<{ ok: boolean, run_id: string, status: string }>}
   */
  async cancelRun(runId) {
    const id = String(runId ?? '').trim();
    const active = this._active.get(id);
    if (!active) {
      const existing = this.getRun(id);
      if (!existing) throw new Error(`Unknown agent run "${id}".`);
      return { ok: true, run_id: id, status: existing.status };
    }
    active.abort.abort();
    await active.promise.catch(() => {});
    const after = this.getRun(id);
    return { ok: true, run_id: id, status: after?.status ?? 'cancelled' };
  }

  /**
   * Immediately terminates all active subagent runs (invoked by Kill Switch `503` and shutdown).
   *
   * @returns {Promise<{ cancelled: number }>}
   */
  async cancelAll() {
    const ids = Array.from(this._active.keys());
    await Promise.allSettled(ids.map((id) => this.cancelRun(id)));
    return { cancelled: ids.length };
  }
}
