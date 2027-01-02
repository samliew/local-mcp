// @ts-check
import path from 'node:path';
import pLimit from 'p-limit';
import { sharedEventBus } from '../shared/internal-event-bus.js';

const DEFAULT_SELF_LOOP_COOLDOWN_MS = 3_000;
const MAX_CONCURRENT_TRIGGERED_RUNS = 3;
const MAX_RECENT_OUTPUTS = 512;

/**
 * Manages event-driven `Local Automation` workflow triggers (`file_watch`, `download_complete`,
 * `connector_webhook`) with debouncing, self-loop suppression, concurrency caps, and fail-closed
 * unattended write enforcement.
 */
export class AutomationEventTriggerManager {
  /**
   * @param {{
   *   eventBus?: import('../shared/internal-event-bus.js').InternalEventBus,
   *   getWorkflows: () => import('./schema.js').WorkflowDefinition[],
   *   runWorkflow: (wf: import('./schema.js').WorkflowDefinition, opts: { trigger: 'file_watch' | 'download_complete' | 'connector_webhook', inputs: Record<string, unknown>, allowUnattendedWrite: boolean }) => Promise<unknown>,
   *   isReadOnly?: () => boolean,
   *   maxWebhookRetries?: number,
   *   selfLoopCooldownMs?: number,
   *   maxConcurrentPerWorkflow?: number,
   * }} options
   */
  constructor(options) {
    this._eventBus = options.eventBus ?? sharedEventBus;
    this._getWorkflows = options.getWorkflows;
    this._runWorkflow = options.runWorkflow;
    this._isReadOnly = options.isReadOnly ?? (() => false);
    this._maxWebhookRetries = Math.max(1, Math.floor(Number(options.maxWebhookRetries) || 3));
    this._selfLoopCooldownMs = options.selfLoopCooldownMs ?? DEFAULT_SELF_LOOP_COOLDOWN_MS;
    this._maxConcurrent = Math.min(MAX_CONCURRENT_TRIGGERED_RUNS, Math.max(1, options.maxConcurrentPerWorkflow ?? 1));

    /** @type {Array<() => void>} */
    this._unsubs = [];
    /** @type {Map<string, ReturnType<typeof setTimeout>>} */
    this._debounceTimers = new Map();
    /** @type {Map<string, number>} */
    this._inFlightCounts = new Map();
    /** @type {Map<string, number>} */
    this._recentOutputs = new Map();
    this._started = false;
  }

  /**
   * Opportunistically prunes expired entries from `_recentOutputs` and enforces a hard size cap.
   *
   * @param {number} [now]
   */
  _pruneRecentOutputs(now = Date.now()) {
    for (const [k, exp] of this._recentOutputs.entries()) {
      if (exp <= now) this._recentOutputs.delete(k);
    }
    while (this._recentOutputs.size > MAX_RECENT_OUTPUTS) {
      const oldest = this._recentOutputs.keys().next().value;
      if (oldest === undefined) break;
      this._recentOutputs.delete(oldest);
    }
  }

  /**
   * Marks a path/mount as recently written by a workflow so immediate `file_watch` echoes are suppressed.
   *
   * @param {string} workflowId
   * @param {string} key
   */
  recordOwnOutput(workflowId, key) {
    const now = Date.now();
    this._pruneRecentOutputs(now);
    this._recentOutputs.set(`${workflowId}::${key}`, now + this._selfLoopCooldownMs);
  }

  /**
   * Starts listening to the shared internal event bus.
   */
  start() {
    if (this._started) return;
    this._started = true;
    this._unsubs.push(
      this._eventBus.subscribe('file_watch', (evt) => this._handleFileWatch(evt.payload)),
      this._eventBus.subscribe('download_complete', (evt) => this._handleDownload('completed', evt.payload)),
      this._eventBus.subscribe('download_failed', (evt) => this._handleDownload('failed', evt.payload)),
      this._eventBus.subscribe('connector_webhook', (evt) => this._handleConnectorWebhook(evt.payload))
    );
  }

  /**
   * Stops listening and clears pending debounce timers and self-loop tracking state.
   */
  stop() {
    this._started = false;
    for (const unsub of this._unsubs) unsub();
    this._unsubs = [];
    for (const timer of this._debounceTimers.values()) clearTimeout(timer);
    this._debounceTimers.clear();
    this._recentOutputs.clear();
  }

  /**
   * @param {Record<string, unknown>} payload
   */
  _handleFileWatch(payload) {
    if (this._isReadOnly()) return;
    const mount = String(payload.mount || '');
    const relPath = String(payload.relPath || payload.path || '');
    const normalizedRelPath = relPath.replace(/\\/g, '/');
    const eventType = typeof payload.eventType === 'string' ? payload.eventType : '';
    const now = Date.now();
    if (this._recentOutputs.size > 0) this._pruneRecentOutputs(now);

    for (const wf of this._getWorkflows()) {
      const trig = wf.triggers?.fileWatch;
      if (!wf.enabled || !trig?.enabled) continue;
      if (trig.mount && trig.mount !== mount) continue;
      if (Array.isArray(trig.events) && trig.events.length > 0 && eventType) {
        if (!trig.events.includes(/** @type {'add' | 'change' | 'unlink'} */ (eventType))) continue;
      }
      if (trig.glob && trig.glob !== '**/*' && typeof path.matchesGlob === 'function') {
        const pattern = String(trig.glob).replace(/\\/g, '/');
        if (!path.matchesGlob(normalizedRelPath, pattern)) continue;
      }
      const loopKey = `${wf.id}::${mount}:${relPath}`;
      const suppressUntil = this._recentOutputs.get(loopKey) ?? 0;
      if (suppressUntil > now) continue;

      const timerKey = `fw:${wf.id}`;
      const prev = this._debounceTimers.get(timerKey);
      if (prev) clearTimeout(prev);
      const debounceMs = Math.max(50, Math.min(60_000, Number(trig.debounceMs) || 500));
      const timer = setTimeout(() => {
        this._debounceTimers.delete(timerKey);
        void this._dispatch(wf, 'file_watch', payload, Boolean(trig.allowUnattendedWrite));
      }, debounceMs);
      timer.unref?.();
      this._debounceTimers.set(timerKey, timer);
    }
  }

  /**
   * @param {'completed' | 'failed'} status
   * @param {Record<string, unknown>} payload
   */
  _handleDownload(status, payload) {
    if (this._isReadOnly()) return;
    for (const wf of this._getWorkflows()) {
      const trig = wf.triggers?.downloadComplete;
      if (!wf.enabled || !trig?.enabled) continue;
      if (trig.status && trig.status !== status) continue;
      void this._dispatch(wf, 'download_complete', { ...payload, status }, Boolean(trig.allowUnattendedWrite));
    }
  }

  /**
   * @param {Record<string, unknown>} payload
   */
  _handleConnectorWebhook(payload) {
    // Hold dispatch while Read-Only mode is active so pending events can be replayed later.
    if (this._isReadOnly()) return;
    const connId = String(payload.connectionId || '');
    const eventType = String(payload.eventType || '');
    const eventId = typeof payload.eventId === 'string' ? payload.eventId : '';
    const matched = [];
    for (const wf of this._getWorkflows()) {
      const trig = wf.triggers?.connectorWebhook;
      if (!wf.enabled || !trig?.enabled) continue;
      if (trig.connectionId && trig.connectionId !== connId) continue;
      if (trig.eventType && trig.eventType !== eventType) continue;
      matched.push({ wf, allowUnattendedWrite: Boolean(trig.allowUnattendedWrite) });
    }
    if (matched.length === 0) return;

    void (async () => {
      const limit = pLimit(MAX_CONCURRENT_TRIGGERED_RUNS);
      const settled = await Promise.allSettled(
        matched.map((item) =>
          limit(() => this._dispatchWithOutcome(item.wf, 'connector_webhook', payload, item.allowUnattendedWrite))
        )
      );
      /** @type {string[]} */
      const errors = [];
      let ranAny = false;
      let skippedDueToConcurrency = false;
      let allCompleted = true;
      for (let i = 0; i < settled.length; i += 1) {
        const entry = settled[i];
        if (entry.status === 'rejected') {
          ranAny = true;
          allCompleted = false;
          errors.push(entry.reason instanceof Error ? entry.reason.message : String(entry.reason));
          continue;
        }
        const res = entry.value;
        if (res.skippedDueToConcurrency) {
          skippedDueToConcurrency = true;
          allCompleted = false;
          errors.push(`Workflow "${matched[i].wf.id}" skipped due to concurrency limit.`);
          continue;
        }
        ranAny = true;
        if (!res.ok) {
          allCompleted = false;
          errors.push(res.error || `Workflow "${matched[i].wf.id}" failed.`);
        }
      }
      if (!eventId) return;
      if (!ranAny && skippedDueToConcurrency) return;
      if (allCompleted && ranAny && errors.length === 0) {
        this._eventBus.publish('connector_webhook_result', {
          eventId,
          connectionId: connId,
          ok: true,
        });
      } else {
        this._eventBus.publish('connector_webhook_result', {
          eventId,
          connectionId: connId,
          ok: false,
          error: errors.join('; ').slice(0, 1000) || 'One or more workflows did not complete.',
          maxRetries: this._maxWebhookRetries,
        });
      }
    })();
  }

  /**
   * @param {import('./schema.js').WorkflowDefinition} wf
   * @param {'file_watch' | 'download_complete' | 'connector_webhook'} trigger
   * @param {Record<string, unknown>} inputs
   * @param {boolean} allowUnattendedWrite
   */
  async _dispatch(wf, trigger, inputs, allowUnattendedWrite) {
    await this._dispatchWithOutcome(wf, trigger, inputs, allowUnattendedWrite);
  }

  /**
   * @param {import('./schema.js').WorkflowDefinition} wf
   * @param {'file_watch' | 'download_complete' | 'connector_webhook'} trigger
   * @param {Record<string, unknown>} inputs
   * @param {boolean} allowUnattendedWrite
   * @returns {Promise<{ ok: boolean, skippedDueToConcurrency?: boolean, error?: string }>}
   */
  async _dispatchWithOutcome(wf, trigger, inputs, allowUnattendedWrite) {
    const cur = this._inFlightCounts.get(wf.id) ?? 0;
    if (cur >= this._maxConcurrent) return { ok: false, skippedDueToConcurrency: true };
    this._inFlightCounts.set(wf.id, cur + 1);
    try {
      const res = /** @type {any} */ (
        await this._runWorkflow(wf, {
          trigger,
          inputs,
          allowUnattendedWrite: allowUnattendedWrite === true,
        })
      );
      if (res && typeof res === 'object' && 'status' in res && res.status !== 'completed') {
        return {
          ok: false,
          error: String(res.error || `Workflow ended with status "${String(res.status)}".`),
        };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    } finally {
      const next = (this._inFlightCounts.get(wf.id) ?? 1) - 1;
      if (next <= 0) this._inFlightCounts.delete(wf.id);
      else this._inFlightCounts.set(wf.id, next);
    }
  }
}
