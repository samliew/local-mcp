// @ts-check
import { sharedEventBus } from '../shared/internal-event-bus.js';

const DEFAULT_SELF_LOOP_COOLDOWN_MS = 3_000;
const MAX_CONCURRENT_TRIGGERED_RUNS = 3;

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
   *   selfLoopCooldownMs?: number,
   *   maxConcurrentPerWorkflow?: number,
   * }} options
   */
  constructor(options) {
    this._eventBus = options.eventBus ?? sharedEventBus;
    this._getWorkflows = options.getWorkflows;
    this._runWorkflow = options.runWorkflow;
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
   * Marks a path/mount as recently written by a workflow so immediate `file_watch` echoes are suppressed.
   *
   * @param {string} workflowId
   * @param {string} key
   */
  recordOwnOutput(workflowId, key) {
    this._recentOutputs.set(`${workflowId}::${key}`, Date.now() + this._selfLoopCooldownMs);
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
   * Stops listening and clears pending debounce timers.
   */
  stop() {
    this._started = false;
    for (const unsub of this._unsubs) unsub();
    this._unsubs = [];
    for (const timer of this._debounceTimers.values()) clearTimeout(timer);
    this._debounceTimers.clear();
  }

  /**
   * @param {Record<string, unknown>} payload
   */
  _handleFileWatch(payload) {
    const mount = String(payload.mount || '');
    const relPath = String(payload.relPath || payload.path || '');
    const now = Date.now();

    for (const wf of this._getWorkflows()) {
      const trig = wf.triggers?.fileWatch;
      if (!wf.enabled || !trig?.enabled) continue;
      if (trig.mount && trig.mount !== mount) continue;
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
    const connId = String(payload.connectionId || '');
    for (const wf of this._getWorkflows()) {
      const trig = wf.triggers?.connectorWebhook;
      if (!wf.enabled || !trig?.enabled) continue;
      if (trig.connectionId && trig.connectionId !== connId) continue;
      void this._dispatch(wf, 'connector_webhook', payload, Boolean(trig.allowUnattendedWrite));
    }
  }

  /**
   * @param {import('./schema.js').WorkflowDefinition} wf
   * @param {'file_watch' | 'download_complete' | 'connector_webhook'} trigger
   * @param {Record<string, unknown>} inputs
   * @param {boolean} allowUnattendedWrite
   */
  async _dispatch(wf, trigger, inputs, allowUnattendedWrite) {
    const cur = this._inFlightCounts.get(wf.id) ?? 0;
    if (cur >= this._maxConcurrent) return;
    this._inFlightCounts.set(wf.id, cur + 1);
    try {
      await this._runWorkflow(wf, {
        trigger,
        inputs,
        allowUnattendedWrite: allowUnattendedWrite === true,
      });
    } catch {
      // Errors are recorded by the workflow runner
    } finally {
      const next = (this._inFlightCounts.get(wf.id) ?? 1) - 1;
      if (next <= 0) this._inFlightCounts.delete(wf.id);
      else this._inFlightCounts.set(wf.id, next);
    }
  }
}
