// @ts-check
import crypto from 'node:crypto';
/**
 * CronScheduler for `Local Automation` backed by `croner`.
 *
 * Security & reliability invariants:
 * - Unattended cron runs containing write steps are blocked by default unless
 *   `schedule.allowUnattendedWrite === true`.
 * - Runs under a narrowly scoped synthetic `authContext` containing strictly
 *   the workflow's declared target step scopes (never `*`).
 * - Immediately skips/aborts if Global Read-Only Mode, Automation Read-Only Mode,
 *   or any target service's Read-Only Mode is active.
 * - Overrun protection (`protect: true`), IANA timezone support (with `croner`
 *   DST spring-forward/fall-back handling), and `lastScheduledSlot` persistence
 *   so daemon restarts within the same minute never double-fire.
 * - Routes failure/completion alerts through `WebhookNotifier`.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getDefaultDataDir } from '../shared/runtime-info.js';
import { Cron } from 'croner';
import { describeCronExpression } from './cron-describe.js';

/**
 * Formats a Date to a minute-granularity UTC slot key (`YYYY-MM-DDTHH:mmZ`)
 * for restart deduplication.
 *
 * @param {Date} date
 * @returns {string}
 */
export function formatScheduledSlot(date) {
  return date.toISOString().slice(0, 16) + 'Z';
}

export class CronScheduler {
  /**
   * @param {{
   *   workflowStore: import('./workflow-store.js').WorkflowStore,
   *   workflowRunner: import('./workflow-runner.js').WorkflowRunner,
   *   dataDir?: string,
   *   statePath?: string,
   *   isReadOnly?: (serviceId?: string) => boolean,
   *   webhookNotifier?: import('../shared/webhook-notifier.js').WebhookNotifier | null,
   *   auditLog?: import('../shared/audit-log.js').AuditLog | null,
   * }} opts
   */
  constructor(opts) {
    this._store = opts.workflowStore;
    this._runner = opts.workflowRunner;
    const baseDataDir = opts.dataDir ?? getDefaultDataDir();
    this._statePath = opts.statePath ?? path.join(baseDataDir, 'automation', 'scheduler-state.json');
    this._isReadOnly = opts.isReadOnly ?? (() => false);
    this._webhookNotifier = opts.webhookNotifier ?? null;
    this._auditLog = opts.auditLog ?? null;
    /** @type {Map<string, Cron>} */
    this._jobs = new Map();
    /** @type {Map<string, string>} */
    this._jobSignatures = new Map();
    /** @type {Set<string>} */
    this._inFlight = new Set();
    /** @type {Record<string, { lastScheduledSlot?: string, lastRunAt?: string, lastStatus?: string, lastError?: string | null }>} */
    this._state = this._loadState();
    this._running = false;
    /** @type {Promise<void> | null} */
    this._savePromise = null;
    this._saveDirty = false;
  }

  /** @returns {Record<string, { lastScheduledSlot?: string, lastRunAt?: string, lastStatus?: string, lastError?: string | null }>} */
  _loadState() {
    try {
      if (fs.existsSync(this._statePath)) {
        const parsed = JSON.parse(fs.readFileSync(this._statePath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed;
        }
      }
    } catch {
      // ignore corrupt state
    }
    return {};
  }

  /**
   * Coalesces concurrent state updates into sequential atomic async temp-file writes (`0o600`).
   *
   * @returns {Promise<void>}
   */
  _saveState() {
    this._saveDirty = true;
    if (this._savePromise) return this._savePromise;
    this._savePromise = (async () => {
      try {
        while (this._saveDirty) {
          this._saveDirty = false;
          try {
            const dir = path.dirname(this._statePath);
            await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
            const tmp = `${this._statePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
            await fsp.writeFile(tmp, JSON.stringify(this._state, null, 2), { encoding: 'utf8', mode: 0o600 });
            await fsp.rename(tmp, this._statePath);
          } catch {
            // best-effort persistence
          }
        }
      } finally {
        this._savePromise = null;
      }
    })();
    return this._savePromise;
  }

  /**
   * Waits for any in-flight async scheduler-state write to finish.
   *
   * @returns {Promise<void>}
   */
  async flushState() {
    if (this._savePromise) {
      await this._savePromise;
    }
  }

  /**
   * Starts the scheduler and syncs all enabled workflow schedules.
   */
  start() {
    this._running = true;
    this.syncSchedules();
  }

  /**
   * Stops all active `croner` jobs cleanly so Node can exit without lingering timers.
   */
  stop() {
    this._running = false;
    for (const job of this._jobs.values()) {
      try {
        job.stop();
      } catch {
        // ignore
      }
    }
    this._jobs.clear();
    this._jobSignatures.clear();
  }

  /**
   * Synchronises active `croner` jobs with the current `WorkflowStore`, diffing by schedule signature
   * so unrelated cron jobs are not torn down and restarted on every edit.
   */
  syncSchedules() {
    if (!this._running) {
      for (const job of this._jobs.values()) {
        try {
          job.stop();
        } catch {
          // ignore
        }
      }
      this._jobs.clear();
      this._jobSignatures.clear();
      return;
    }

    /** @type {Set<string>} */
    const activeIds = new Set();
    for (const wf of this._store.list()) {
      if (!wf.enabled || !wf.schedule || !wf.schedule.enabled) continue;
      activeIds.add(wf.id);
      const sig = JSON.stringify({
        enabled: true,
        cron: wf.schedule.cron,
        timezone: wf.schedule.timezone || 'UTC',
        missedRunPolicy: wf.schedule.missedRunPolicy || 'skip',
      });
      if (this._jobs.has(wf.id) && this._jobSignatures.get(wf.id) === sig) {
        continue;
      }
      const prevJob = this._jobs.get(wf.id);
      if (prevJob) {
        try {
          prevJob.stop();
        } catch {
          // ignore
        }
        this._jobs.delete(wf.id);
        this._jobSignatures.delete(wf.id);
      }
      try {
        const job = new Cron(
          wf.schedule.cron,
          {
            timezone: wf.schedule.timezone || 'UTC',
            protect: true,
          },
          () =>
            this.executeScheduledWorkflow(wf.id, new Date()).then(
              () => undefined,
              (err) => {
                const msg = err instanceof Error ? err.message : String(err);
                this._state[wf.id] = {
                  ...(this._state[wf.id] ?? {}),
                  lastStatus: 'failed',
                  lastError: msg,
                };
                void this._saveState();
              }
            )
        );
        this._jobs.set(wf.id, job);
        this._jobSignatures.set(wf.id, sig);
        if (wf.schedule.missedRunPolicy === 'run_once') {
          const MAX_MISSED_RUN_CATCHUP_MS = 24 * 60 * 60 * 1000;
          const lastRunMs = this._state[wf.id]?.lastRunAt ? Date.parse(String(this._state[wf.id].lastRunAt)) : NaN;
          if (Number.isFinite(lastRunMs)) {
            const nextAfterLast = job.nextRun(new Date(lastRunMs));
            const nowMs = Date.now();
            if (
              nextAfterLast &&
              nextAfterLast.getTime() <= nowMs &&
              nowMs - nextAfterLast.getTime() <= MAX_MISSED_RUN_CATCHUP_MS
            ) {
              void this.executeScheduledWorkflow(wf.id, nextAfterLast).catch((err) => {
                const msg = err instanceof Error ? err.message : String(err);
                this._state[wf.id] = {
                  ...(this._state[wf.id] ?? {}),
                  lastStatus: 'failed',
                  lastError: msg,
                };
                void this._saveState();
              });
            }
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this._state[wf.id] = {
          ...(this._state[wf.id] ?? {}),
          lastStatus: 'invalid_cron',
          lastError: msg,
        };
        void this._saveState();
      }
    }

    for (const [id, job] of this._jobs.entries()) {
      if (!activeIds.has(id)) {
        try {
          job.stop();
        } catch {
          // ignore
        }
        this._jobs.delete(id);
        this._jobSignatures.delete(id);
      }
    }
  }

  /**
   * Executes a scheduled workflow under fail-closed unattended guardrails.
   *
   * @param {string} workflowId
   * @param {Date} [slotDate]
   * @returns {Promise<{ executed: boolean, skippedReason?: string, run?: import('./schema.js').WorkflowRunRecord }>}
   */
  async executeScheduledWorkflow(workflowId, slotDate = new Date()) {
    if (this._inFlight.has(workflowId)) {
      return { executed: false, skippedReason: `Workflow "${workflowId}" already has a scheduled run in flight.` };
    }
    const wf = this._store.get(workflowId);
    if (!wf || !wf.enabled || !wf.schedule || !wf.schedule.enabled) {
      return { executed: false, skippedReason: 'Workflow or schedule is disabled.' };
    }

    const slotKey = formatScheduledSlot(slotDate);
    if (this._state[wf.id]?.lastScheduledSlot === slotKey) {
      return { executed: false, skippedReason: `Duplicate scheduled slot ${slotKey} already executed.` };
    }

    const analysis = this._runner.analyzeWorkflow(wf);
    const hasWrites = analysis.writeSteps.length > 0;

    // Fail-closed unattended write gate
    if (hasWrites && wf.schedule.allowUnattendedWrite !== true) {
      const reason = `Blocked unattended cron run for "${wf.id}": workflow has write steps and allowUnattendedWrite is false.`;
      this._recordSkipped(wf, slotKey, reason);
      return { executed: false, skippedReason: reason };
    }

    // Immediate abort/skip on Global, Automation, or target-service Read-Only Mode when the workflow has write steps
    if (hasWrites) {
      if (this._isReadOnly('automation')) {
        const reason = `Skipped scheduled run for "${wf.id}": Global or Automation Read-Only Mode is active.`;
        this._recordSkipped(wf, slotKey, reason);
        return { executed: false, skippedReason: reason };
      }
      for (const ws of analysis.writeSteps) {
        if (this._isReadOnly(ws.service)) {
          const reason = `Skipped scheduled run for "${wf.id}": target service "${ws.service}" is in Read-Only Mode.`;
          this._recordSkipped(wf, slotKey, reason);
          return { executed: false, skippedReason: reason };
        }
      }
    }

    // Narrowly scoped synthetic authContext: strictly the workflow's declared step scopes (never '*')
    const narrowScopes = analysis.requiredScopes.filter((s) => s !== '*');
    this._inFlight.add(workflowId);
    let run;
    try {
      run = await this._runner.run(wf, {
        trigger: 'cron',
        callerScopes: narrowScopes,
        skipApproval: true,
      });
    } finally {
      this._inFlight.delete(workflowId);
    }

    this._state[wf.id] = {
      ...(this._state[wf.id] ?? {}),
      lastScheduledSlot: slotKey,
      lastRunAt: run.startedAt,
      lastStatus: run.status,
      lastError: run.error,
    };
    await this._saveState();

    const notifyOn = wf.schedule.notifyOn ?? 'failure';
    const shouldNotify =
      notifyOn === 'always' || (notifyOn === 'failure' && (run.status === 'failed' || run.status === 'cancelled'));
    if (shouldNotify && this._webhookNotifier && typeof this._webhookNotifier.notify === 'function') {
      try {
        await this._webhookNotifier.notify(
          'job_completed',
          `Local Automation: ${wf.name} (${run.status})`,
          run.error ? `Run ${run.runId} failed: ${run.error}` : `Run ${run.runId} completed in ${run.durationMs}ms.`,
          `workflow:${wf.id}:${run.runId}`
        );
      } catch {
        // never fail scheduler on webhook alert error
      }
    }

    return { executed: true, run };
  }

  /**
   * @param {import('./schema.js').WorkflowDefinition} wf
   * @param {string} slotKey
   * @param {string} reason
   */
  _recordSkipped(wf, slotKey, reason) {
    this._state[wf.id] = {
      ...(this._state[wf.id] ?? {}),
      lastScheduledSlot: slotKey,
      lastRunAt: new Date().toISOString(),
      lastStatus: 'skipped',
      lastError: reason,
    };
    this._saveState();
    this._auditLog?.record({
      clientIp: '127.0.0.1',
      httpMethod: 'POST',
      transport: 'automation',
      path: '/automation',
      rpcMethod: 'cron/skip',
      toolName: `automation_schedule:${wf.id}`,
      argsSummary: null,
      outcome: 'policy_blocked',
      statusCode: 403,
      durationMs: 0,
      note: reason,
    });
  }

  /**
   * Returns a status snapshot of all workflows that have a schedule configured.
   */
  listSchedules() {
    return this._store
      .list()
      .filter((wf) => Boolean(wf.schedule))
      .map((wf) => {
        const sched = /** @type {import('./schema.js').WorkflowSchedule} */ (wf.schedule);
        const job = this._jobs.get(wf.id);
        let nextRunAt = null;
        try {
          const next = job?.nextRun();
          if (next) nextRunAt = next.toISOString();
        } catch {
          nextRunAt = null;
        }
        const st = this._state[wf.id] ?? {};
        const analysis = this._runner.analyzeWorkflow(wf);
        return {
          workflowId: wf.id,
          workflowName: wf.name,
          workflowEnabled: wf.enabled,
          enabled: sched.enabled,
          cron: sched.cron,
          scheduleHuman: describeCronExpression(sched.cron),
          timezone: sched.timezone,
          missedRunPolicy: sched.missedRunPolicy,
          allowUnattendedWrite: sched.allowUnattendedWrite,
          notifyOn: sched.notifyOn,
          hasWriteSteps: analysis.writeSteps.length > 0,
          nextRunAt,
          lastScheduledSlot: st.lastScheduledSlot ?? null,
          lastRunAt: st.lastRunAt ?? null,
          lastStatus: st.lastStatus ?? null,
          lastError: st.lastError ?? null,
        };
      });
  }
}
