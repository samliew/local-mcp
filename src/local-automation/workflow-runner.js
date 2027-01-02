// @ts-check
/**
 * @typedef {Object} DispatchToolContext
 * @property {string[]} scopes
 * @property {AbortSignal} [signal]
 * @property {string} workflowRunId
 * @property {string} stepId
 * @property {object | null} [grantToken]
 * @property {string} [trigger]
 * @property {boolean} [isRemoteClient]
 * @property {string} [clientIp]
 */

/** @typedef {(service: string, tool: string, args: Record<string, unknown>, ctx: DispatchToolContext) => Promise<unknown>} DispatchToolFn */
/** @typedef {(serviceId: string, toolName: string) => StepToolDescriptor | null} InspectToolFn */

/**
 * Cross-service DAG WorkflowRunner for `Local Automation`.
 *
 * Security & execution invariants:
 * - Static scope-union preflight before any step executes.
 * - Kahn topological scheduler with `<= 3` parallel branches, max 20 steps,
 *   per-step timeout (default 30s, max 120s), 5 MiB intermediate payload cap,
 *   and 5-minute total run timeout.
 * - Retries (max 2) only allowed for read-only steps.
 * - Single aggregated `ApprovalQueue` prompt for write steps (highlighting
 *   dynamic `{{ steps.* }}` interpolated arguments) backed by an unforgeable
 *   in-process `WeakMap` grant bound to `{ workflowRunId, allowedStepIds, expiresAt }`.
 * - Post-approval TOCTOU Read-Only Mode re-checks before each write step.
 * - Forensic `AuditLog` entries tagged with `workflowRunId` and `trigger`.
 */
import crypto from 'node:crypto';
import pLimit from 'p-limit';
import {
  DEFAULT_STEP_TIMEOUT_MS,
  MAX_AGENT_STEP_TIMEOUT_MS,
  MAX_INTERMEDIATE_PAYLOAD_BYTES,
  MAX_PARALLEL_BRANCHES,
  MAX_STEP_TIMEOUT_MS,
  MAX_WORKFLOW_TIMEOUT_MS,
} from './schema.js';

const NON_INTERACTIVE_TRIGGERS = new Set(['cron', 'webhook', 'file_watch', 'download_complete', 'connector_webhook']);
import {
  collectStepReferences,
  evaluatePredicate,
  hasDynamicPredicateStepReference,
  hasDynamicStepReference,
  interpolateValue,
} from './template-engine.js';

/**
 * Sleeps for `ms` milliseconds, resolving immediately if `signal` aborts.
 *
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function sleepAbortable(ms, signal) {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Unforgeable in-process approval grant store keyed by an opaque symbol/object token.
 * External JSON-RPC callers cannot fabricate or serialize this token.
 * @type {WeakMap<object, { workflowRunId: string, allowedStepIds: Set<string>, expiresAt: number }>}
 */
const WORKFLOW_APPROVAL_GRANTS = new WeakMap();

/**
 * Verifies an in-process workflow approval grant token for a specific step.
 *
 * @param {object | null | undefined} grantToken
 * @param {string} workflowRunId
 * @param {string} stepId
 * @returns {boolean}
 */
export function verifyWorkflowApprovalGrant(grantToken, workflowRunId, stepId) {
  if (!grantToken || typeof grantToken !== 'object') return false;
  const grant = WORKFLOW_APPROVAL_GRANTS.get(grantToken);
  if (!grant) return false;
  if (grant.workflowRunId !== workflowRunId) return false;
  if (Date.now() > grant.expiresAt) return false;
  return grant.allowedStepIds.has(stepId);
}

/**
 * Extracts JSON or text payload from a standard MCP tool result envelope.
 *
 * @param {unknown} raw
 * @returns {unknown}
 */
export function unwrapToolOutput(raw) {
  if (!raw || typeof raw !== 'object') return raw;
  const obj = /** @type {Record<string, unknown>} */ (raw);
  if (obj.structuredContent !== undefined) return obj.structuredContent;
  if (Array.isArray(obj.content) && obj.content.length > 0) {
    const first = obj.content[0];
    if (first && typeof first === 'object' && typeof (/** @type {any} */ (first).text) === 'string') {
      const text = /** @type {string} */ (/** @type {any} */ (first).text);
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }
  }
  return raw;
}

/**
 * Computes topological execution layers via Kahn's algorithm.
 *
 * @param {import('./schema.js').WorkflowStep[]} steps
 * @returns {string[][]}
 */
export function computeDagLayers(steps) {
  /** @type {Map<string, number>} */
  const inDegree = new Map();
  /** @type {Map<string, string[]>} */
  const adj = new Map();
  for (const s of steps) {
    inDegree.set(s.id, s.dependsOn.length);
    adj.set(s.id, []);
  }
  for (const s of steps) {
    for (const dep of s.dependsOn) {
      if (!adj.has(dep)) {
        throw new Error(`Workflow step "${s.id}" depends on unknown step "${dep}".`);
      }
      adj.get(dep)?.push(s.id);
    }
  }
  /** @type {string[][]} */
  const layers = [];
  /** @type {string[]} */
  let current = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) current.push(id);
  }
  let visited = 0;
  while (current.length > 0) {
    layers.push(current);
    visited += current.length;
    /** @type {string[]} */
    const next = [];
    for (const id of current) {
      for (const child of adj.get(id) ?? []) {
        const d = (inDegree.get(child) ?? 1) - 1;
        inDegree.set(child, d);
        if (d === 0) next.push(child);
      }
    }
    current = next;
  }
  if (visited !== steps.length) {
    throw new Error('Workflow DAG contains a cycle and cannot be executed.');
  }
  return layers;
}

/**
 * Checks whether caller scopes satisfy a required scope string.
 *
 * @param {string[] | null | undefined} callerScopes
 * @param {string} requiredScope
 * @returns {boolean}
 */
export function hasScope(callerScopes, requiredScope) {
  if (!Array.isArray(callerScopes)) return false;
  if (callerScopes.includes('*')) return true;
  if (callerScopes.includes(requiredScope)) return true;
  const [svc, level] = requiredScope.split(':');
  if (level === 'read' && callerScopes.includes(`${svc}:write`)) return true;
  return false;
}

/**
 * @typedef {Object} StepToolDescriptor
 * @property {boolean} isReadOnly
 * @property {string} requiredScope
 * @property {boolean} isFederatedUntrusted
 */

export class WorkflowRunner {
  /**
   * @param {{
   *   workflowStore: import('./workflow-store.js').WorkflowStore,
   *   dispatchTool: (
   *     serviceId: string,
   *     toolName: string,
   *     args: Record<string, unknown>,
   *     opts: {
   *       scopes: string[],
   *       signal?: AbortSignal,
   *       workflowRunId: string,
   *       stepId: string,
   *       grantToken?: object | null,
   *       trigger: 'manual' | 'mcp' | 'cron' | 'rest' | 'webhook' | 'file_watch' | 'download_complete' | 'connector_webhook',
   *     }
   *   ) => Promise<unknown>,
   *   inspectTool?: (serviceId: string, toolName: string) => StepToolDescriptor | null,
   *   isReadOnly?: (serviceId?: string) => boolean,
   *   approvalQueue?: import('../shared/approval-queue.js').ApprovalQueue | null,
   *   auditLog?: import('../shared/audit-log.js').AuditLog | null,
   *   maxParallelBranches?: number,
   *   totalTimeoutMs?: number,
   * }} opts
   */
  constructor(opts) {
    this._store = opts.workflowStore;
    this._dispatchTool = opts.dispatchTool;
    this._inspectTool = opts.inspectTool ?? null;
    this._isReadOnly = opts.isReadOnly ?? (() => false);
    this._approvalQueue = opts.approvalQueue ?? null;
    this._auditLog = opts.auditLog ?? null;
    this._maxParallel = Math.max(1, Math.min(MAX_PARALLEL_BRANCHES, opts.maxParallelBranches ?? MAX_PARALLEL_BRANCHES));
    this._totalTimeoutMs = Math.max(
      5000,
      Math.min(MAX_WORKFLOW_TIMEOUT_MS, opts.totalTimeoutMs ?? MAX_WORKFLOW_TIMEOUT_MS)
    );
    /** @type {Map<string, { runId: string, workflowId: string, workflowName: string, trigger: string, startedAt: string, controller: AbortController }>} */
    this._activeRuns = new Map();
  }

  /**
   * Classifies a workflow step's read-only status and required scope.
   * Fail-closed: unknown tools or untrusted federated `mcp_*` tools are treated as write steps.
   *
   * @param {import('./schema.js').WorkflowStep} step
   * @returns {StepToolDescriptor}
   */
  classifyStep(step) {
    if (this._inspectTool) {
      const info = this._inspectTool(step.service, step.tool);
      if (info) {
        if (info.isFederatedUntrusted) {
          return { isReadOnly: false, requiredScope: `${step.service}:write`, isFederatedUntrusted: true };
        }
        return info;
      }
      // Fail-closed: unknown tools or stopped services cannot self-declare readOnlyHint: true
      return {
        isReadOnly: false,
        requiredScope: `${step.service}:write`,
        isFederatedUntrusted: step.tool.startsWith('mcp_'),
      };
    }
    if (step.tool.startsWith('mcp_')) {
      return { isReadOnly: false, requiredScope: `${step.service}:write`, isFederatedUntrusted: true };
    }
    const isReadOnly = step.readOnlyHint === true;
    return {
      isReadOnly,
      requiredScope: `${step.service}:${isReadOnly ? 'read' : 'write'}`,
      isFederatedUntrusted: false,
    };
  }

  /**
   * Computes the static union of scopes required across all steps of a workflow.
   *
   * @param {import('./schema.js').WorkflowDefinition} workflow
   * @returns {{ requiredScopes: string[], writeSteps: Array<{ id: string, service: string, tool: string, hasDynamicArgs: boolean }> }}
   */
  analyzeWorkflow(workflow) {
    /** @type {Set<string>} */
    const scopes = new Set();
    /** @type {Array<{ id: string, service: string, tool: string, hasDynamicArgs: boolean }>} */
    const writeSteps = [];
    for (const step of workflow.steps) {
      const info = this.classifyStep(step);
      scopes.add(info.requiredScope);
      if (!info.isReadOnly) {
        writeSteps.push({
          id: step.id,
          service: step.service,
          tool: step.tool,
          hasDynamicArgs: hasDynamicStepReference(step.args),
        });
      }
    }
    return {
      requiredScopes: Array.from(scopes).sort(),
      writeSteps,
    };
  }

  /**
   * Validates inputs against the workflow's declared `inputs` schema and applies defaults.
   *
   * @param {import('./schema.js').WorkflowDefinition} workflow
   * @param {Record<string, unknown>} rawInputs
   * @returns {Record<string, unknown>}
   */
  resolveInputs(workflow, rawInputs = {}) {
    const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
    /** @type {Record<string, unknown>} */
    const resolved = Object.create(null);
    const defs = workflow.inputs ?? {};
    for (const [key, spec] of Object.entries(defs)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (Object.prototype.hasOwnProperty.call(rawInputs, key) && rawInputs[key] !== undefined) {
        resolved[key] = rawInputs[key];
      } else if (spec.default !== undefined) {
        resolved[key] = spec.default;
      } else if (spec.required) {
        throw new Error(`Missing required workflow input "${key}".`);
      } else {
        continue;
      }
      const val = resolved[key];
      const expected = spec.type ?? 'string';
      const valid =
        expected === 'array'
          ? Array.isArray(val)
          : expected === 'object'
            ? val !== null && typeof val === 'object' && !Array.isArray(val)
            : expected === 'number'
              ? typeof val === 'number' && Number.isFinite(val)
              : typeof val === expected;
      if (!valid) {
        throw new Error(`Workflow input "${key}" must be of type "${expected}".`);
      }
    }
    for (const [key, val] of Object.entries(rawInputs)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      if (!Object.prototype.hasOwnProperty.call(resolved, key)) {
        resolved[key] = val;
      }
    }
    return { ...resolved };
  }

  /**
   * Performs a static dry-run plan without executing any steps.
   *
   * @param {import('./schema.js').WorkflowDefinition} workflow
   * @param {Record<string, unknown>} [rawInputs]
   */
  dryRun(workflow, rawInputs = {}) {
    const inputs = this.resolveInputs(workflow, rawInputs);
    const layers = computeDagLayers(workflow.steps);
    const analysis = this.analyzeWorkflow(workflow);
    const baseCtx = { inputs, steps: {}, trigger: { type: 'dry-run', timestamp: new Date().toISOString() } };
    const stepPreviews = workflow.steps.map((step) => {
      const info = this.classifyStep(step);
      const hasDyn = hasDynamicStepReference(step.args);
      const hasDynWhen = Boolean(step.when && hasDynamicPredicateStepReference(step.when));
      const wouldSkip = step.when ? (hasDynWhen ? null : !evaluatePredicate(step.when, baseCtx)) : false;
      return {
        id: step.id,
        service: step.service,
        tool: step.tool,
        dependsOn: step.dependsOn,
        isReadOnly: info.isReadOnly,
        requiredScope: info.requiredScope,
        when: step.when ?? null,
        wouldSkip,
        onError: step.onError ?? 'fail',
        onErrorStepId: step.onErrorStepId ?? null,
        retries: step.retries ?? 0,
        retryBackoffMs: step.retryBackoffMs ?? 0,
        timeoutMs: step.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS,
        hasDynamicStepArgs: hasDyn,
        previewArgs: hasDyn ? step.args : interpolateValue(step.args, baseCtx),
      };
    });
    return {
      workflowId: workflow.id,
      workflowName: workflow.name,
      inputs,
      layers,
      requiredScopes: analysis.requiredScopes,
      writeStepCount: analysis.writeSteps.length,
      writeSteps: analysis.writeSteps,
      steps: stepPreviews,
    };
  }

  /** @returns {Array<{ runId: string, workflowId: string, workflowName: string, trigger: string, startedAt: string }>} */
  getActiveRuns() {
    return Array.from(this._activeRuns.values()).map((r) => ({
      runId: r.runId,
      workflowId: r.workflowId,
      workflowName: r.workflowName,
      trigger: r.trigger,
      startedAt: r.startedAt,
    }));
  }

  /**
   * Cancels an active workflow run by ID.
   *
   * @param {string} runId
   * @returns {boolean}
   */
  cancelRun(runId) {
    const active = this._activeRuns.get(runId);
    if (!active) return false;
    active.controller.abort(new Error('Workflow run cancelled by operator.'));
    return true;
  }

  /**
   * Cancels all in-flight workflow runs (called during orchestrator shutdown).
   */
  cancelAll() {
    for (const active of this._activeRuns.values()) {
      active.controller.abort(new Error('Local Automation service stopping.'));
    }
    this._activeRuns.clear();
  }

  /**
   * Executes a workflow DAG end-to-end with scope preflight, aggregated approval,
   * bounded parallelism, progress notifications, and forensic audit correlation.
   *
   * @param {import('./schema.js').WorkflowDefinition} workflow
   * @param {{
   *   inputs?: Record<string, unknown>,
   *   trigger?: 'manual' | 'mcp' | 'cron' | 'rest' | 'webhook' | 'file_watch' | 'download_complete' | 'connector_webhook',
   *   triggerMeta?: Record<string, unknown>,
   *   callerScopes?: string[],
   *   signal?: AbortSignal,
   *   onProgress?: (info: { progress: number, total: number, message: string }) => void,
   *   skipApproval?: boolean,
   *   isRemoteClient?: boolean,
   *   clientIp?: string,
   * }} [opts]
   * @returns {Promise<import('./schema.js').WorkflowRunRecord>}
   */
  async run(workflow, opts = {}) {
    const trigger = opts.trigger ?? 'manual';
    const clientIp = typeof opts.clientIp === 'string' && opts.clientIp.trim() ? opts.clientIp.trim() : '127.0.0.1';
    const runId = `wfr_${crypto.randomBytes(8).toString('hex')}`;
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();

    const inputs = this.resolveInputs(workflow, opts.inputs ?? {});
    const analysis = this.analyzeWorkflow(workflow);

    // 1. Static scope-union preflight
    const callerScopes = opts.callerScopes ?? [];
    for (const reqScope of analysis.requiredScopes) {
      if (!hasScope(callerScopes, reqScope)) {
        throw new Error(`Insufficient scope for workflow "${workflow.id}": missing required scope "${reqScope}".`);
      }
    }

    // 1b. Explicitly block agents.agent_run on non-interactive triggers even if allowUnattendedWrite is true.
    if (NON_INTERACTIVE_TRIGGERS.has(trigger)) {
      const blockedAgentStep = workflow.steps.find((s) => s.service === 'agents' && s.tool === 'agent_run');
      if (blockedAgentStep) {
        throw new Error(
          `Blocked workflow "${workflow.id}": step "${blockedAgentStep.id}" (agents.agent_run) cannot run on non-interactive trigger "${trigger}" even when allowUnattendedWrite is true. Trigger this workflow interactively via MCP or the dashboard.`
        );
      }
    }

    // 2. Read-Only preflight for write steps
    if (analysis.writeSteps.length > 0) {
      if (this._isReadOnly('automation')) {
        throw new Error(
          `Blocked workflow "${workflow.id}": Read-Only Mode is active and workflow contains write steps.`
        );
      }
      for (const ws of analysis.writeSteps) {
        if (this._isReadOnly(ws.service)) {
          throw new Error(
            `Blocked workflow "${workflow.id}": target service "${ws.service}" is in Read-Only Mode (step "${ws.id}").`
          );
        }
      }
    }

    // 3. Aggregated ApprovalQueue prompt for interactive runs with write steps
    /** @type {object | null} */
    let grantToken = null;
    if (analysis.writeSteps.length > 0 && !opts.skipApproval) {
      if (!this._approvalQueue) {
        throw new Error(
          `Blocked workflow "${workflow.id}": approval queue is unavailable for interactive workflow with write steps.`
        );
      }
      const dynamicCount = analysis.writeSteps.filter((w) => w.hasDynamicArgs).length;
      const summary = `Workflow "${workflow.name}" (${workflow.id}): ${analysis.writeSteps.length} write step(s)${dynamicCount > 0 ? ` [${dynamicCount} with dynamic {{ steps.* }} args]` : ''}`;
      const decision = await this._approvalQueue.requestApproval({
        toolName: `automation_workflow_run:${workflow.id}`,
        argsSummary: summary.slice(0, 200),
        clientIp,
        timeoutMs: 60_000,
        grantable: false,
        preview: {
          kind: 'structured',
          title: `Approve Workflow: ${workflow.name}`,
          fields: {
            'Workflow ID': workflow.id,
            Trigger: trigger,
            'Write Steps': analysis.writeSteps.map((w) => `${w.id} (${w.service}.${w.tool})`).join(', '),
            ...(dynamicCount > 0
              ? {
                  'Dynamic Args Warning': `${dynamicCount} write step(s) interpolate {{ steps.* }} runtime outputs.`,
                }
              : {}),
          },
        },
        signal: opts.signal,
      });
      if (!decision.approved) {
        throw new Error(`Workflow "${workflow.id}" denied by operator: ${decision.reason || 'denied'}`);
      }
      grantToken = Object.freeze({ runId });
      WORKFLOW_APPROVAL_GRANTS.set(grantToken, {
        workflowRunId: runId,
        allowedStepIds: new Set(analysis.writeSteps.map((w) => w.id)),
        expiresAt: Date.now() + this._totalTimeoutMs,
      });
    } else if (analysis.writeSteps.length > 0 && opts.skipApproval) {
      // Unattended cron/webhook runs that passed allowUnattendedWrite also receive a scoped grant token
      grantToken = Object.freeze({ runId });
      WORKFLOW_APPROVAL_GRANTS.set(grantToken, {
        workflowRunId: runId,
        allowedStepIds: new Set(analysis.writeSteps.map((w) => w.id)),
        expiresAt: Date.now() + this._totalTimeoutMs,
      });
    }

    const runController = new AbortController();
    const totalTimer = setTimeout(() => {
      runController.abort(new Error(`Workflow "${workflow.id}" exceeded ${this._totalTimeoutMs}ms total timeout.`));
    }, this._totalTimeoutMs);

    const onCallerAbort = () => runController.abort(opts.signal?.reason ?? new Error('Caller aborted workflow run.'));
    if (opts.signal) {
      if (opts.signal.aborted) {
        onCallerAbort();
      } else {
        opts.signal.addEventListener('abort', onCallerAbort, { once: true });
      }
    }

    this._activeRuns.set(runId, {
      runId,
      workflowId: workflow.id,
      workflowName: workflow.name,
      trigger,
      startedAt,
      controller: runController,
    });

    /** @type {Record<string, import('./schema.js').WorkflowStepResult>} */
    const stepResults = {};
    /** @type {Record<string, unknown>} */
    const stepContext = {};
    /** @type {import('./schema.js').WorkflowRunRecord} */
    const record = {
      runId,
      workflowId: workflow.id,
      workflowName: workflow.name,
      trigger,
      status: 'running',
      startedAt,
      finishedAt: null,
      durationMs: 0,
      steps: stepResults,
      error: null,
    };
    this._store.recordRun(record);

    const stepMap = new Map(workflow.steps.map((s) => [s.id, s]));
    // Validate DAG structure (acyclic & valid dependencies) before scheduling
    computeDagLayers(workflow.steps);
    const totalSteps = workflow.steps.length;
    let completedSteps = 0;
    let totalPayloadBytes = 0;
    let failedByStep = false;

    /** @param {string} stepId */
    const executeStep = async (stepId) => {
      if (runController.signal.aborted) {
        throw new Error(String(runController.signal.reason?.message ?? runController.signal.reason ?? 'Aborted'));
      }
      const step = stepMap.get(stepId);
      if (!step) return;
      const stepStart = Date.now();
      const info = this.classifyStep(step);
      const evalCtx = {
        inputs,
        steps: stepContext,
        trigger: {
          type: trigger,
          timestamp: startedAt,
          runId,
          ...(opts.triggerMeta ? { meta: opts.triggerMeta } : {}),
        },
      };

      // Evaluate `when` predicate
      const shouldRun = evaluatePredicate(step.when, evalCtx);
      if (!shouldRun) {
        const skippedRes = {
          stepId: step.id,
          service: step.service,
          tool: step.tool,
          ok: false,
          skipped: true,
          durationMs: 0,
          attempts: 0,
        };
        stepResults[step.id] = skippedRes;
        stepContext[step.id] = { ok: false, skipped: true, error: null, output: null };
        completedSteps += 1;
        opts.onProgress?.({ progress: completedSteps, total: totalSteps, message: `Skipped ${step.id}` });
        return;
      }

      // Post-approval TOCTOU Read-Only check before every write step
      if (!info.isReadOnly && (this._isReadOnly('automation') || this._isReadOnly(step.service))) {
        throw new Error(
          `Blocked step "${step.id}" (${step.service}.${step.tool}): Read-Only Mode became active before execution.`
        );
      }

      const maxAttempts = info.isReadOnly ? 1 + (step.retries ?? 0) : 1;
      const baseBackoffMs = Math.max(0, Math.min(30_000, Number(step.retryBackoffMs ?? 0) || 0));
      let attempts = 0;
      /** @type {unknown} */
      let lastErr = null;
      /** @type {unknown} */
      let output = null;
      let succeeded = false;

      /** @param {Record<string, unknown>} stepArgs @param {AbortSignal} signal */
      const invokeOnce = async (stepArgs, signal) => {
        const rawResult = await this._dispatchTool(step.service, step.tool, stepArgs, {
          scopes: callerScopes,
          signal,
          workflowRunId: runId,
          stepId: step.id,
          grantToken: !info.isReadOnly ? grantToken : null,
          trigger,
          ...(opts.isRemoteClient ? { isRemoteClient: true } : {}),
        });
        if (rawResult && typeof rawResult === 'object' && /** @type {any} */ (rawResult).isError === true) {
          const errOutput = unwrapToolOutput(rawResult);
          const errText =
            typeof errOutput === 'string'
              ? errOutput
              : errOutput && typeof errOutput === 'object' && 'error' in errOutput
                ? String(/** @type {any} */ (errOutput).error)
                : JSON.stringify(errOutput ?? 'Tool returned isError=true');
          throw new Error(errText || 'Tool returned isError=true');
        }
        return unwrapToolOutput(rawResult);
      };

      while (attempts < maxAttempts) {
        attempts += 1;
        if (runController.signal.aborted) {
          throw new Error(String(runController.signal.reason?.message ?? 'Workflow cancelled'));
        }
        const stepAbort = new AbortController();
        const onRunAbort = () => stepAbort.abort(runController.signal.reason);
        runController.signal.addEventListener('abort', onRunAbort, { once: true });
        const maxAllowedStepTimeout = step.service === 'agents' ? MAX_AGENT_STEP_TIMEOUT_MS : MAX_STEP_TIMEOUT_MS;
        const stepTimeout = Math.min(maxAllowedStepTimeout, step.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS);
        const stepTimer = setTimeout(() => {
          stepAbort.abort(new Error(`Step "${step.id}" timed out after ${stepTimeout}ms.`));
        }, stepTimeout);

        try {
          if (step.forEach) {
            const rawItems = interpolateValue(step.forEach.items, evalCtx);
            const itemsList = Array.isArray(rawItems)
              ? rawItems
              : rawItems === undefined || rawItems === null
                ? []
                : [rawItems];
            const maxItems = Math.max(1, Math.min(50, step.forEach.maxItems ?? 20));
            const bounded = itemsList.slice(0, maxItems);
            const itemLimit = pLimit(Math.max(1, Math.min(MAX_PARALLEL_BRANCHES, step.forEach.concurrency ?? 1)));
            output = await Promise.all(
              bounded.map((item, index) =>
                itemLimit(async () => {
                  const itemCtx = { ...evalCtx, item, index };
                  const itemArgs = /** @type {Record<string, unknown>} */ (interpolateValue(step.args, itemCtx));
                  return invokeOnce(itemArgs, stepAbort.signal);
                })
              )
            );
          } else {
            const interpolatedArgs = /** @type {Record<string, unknown>} */ (interpolateValue(step.args, evalCtx));
            output = await invokeOnce(interpolatedArgs, stepAbort.signal);
          }
          let serializedBytes;
          try {
            serializedBytes = Buffer.byteLength(JSON.stringify(output ?? null), 'utf8');
          } catch (serErr) {
            const errObj = new Error(
              `Step "${step.id}" output could not be serialized: ${serErr instanceof Error ? serErr.message : String(serErr)}`
            );
            /** @type {any} */ (errObj).nonRetryable = true;
            throw errObj;
          }
          totalPayloadBytes += serializedBytes;
          if (totalPayloadBytes > MAX_INTERMEDIATE_PAYLOAD_BYTES) {
            const capErr = new Error(
              `Workflow "${workflow.id}" exceeded ${Math.round(MAX_INTERMEDIATE_PAYLOAD_BYTES / (1024 * 1024))} MiB intermediate payload cap.`
            );
            /** @type {any} */ (capErr).nonRetryable = true;
            throw capErr;
          }
          succeeded = true;
          break;
        } catch (err) {
          lastErr = err;
          if (/** @type {any} */ (err)?.nonRetryable || runController.signal.aborted) {
            break;
          }
          if (attempts < maxAttempts && baseBackoffMs > 0) {
            const delayMs = Math.min(30_000, baseBackoffMs * 2 ** (attempts - 1));
            await sleepAbortable(delayMs, runController.signal);
          }
        } finally {
          clearTimeout(stepTimer);
          runController.signal.removeEventListener('abort', onRunAbort);
        }
      }

      const durationMs = Date.now() - stepStart;
      const errMsg = lastErr instanceof Error ? lastErr.message : lastErr ? String(lastErr) : undefined;

      if (this._auditLog) {
        this._auditLog.record({
          clientIp,
          httpMethod: 'POST',
          transport: 'automation',
          path: '/automation',
          rpcMethod: 'tools/call',
          toolName: `${step.service}.${step.tool}`,
          outcome: succeeded ? 'allowed' : 'error',
          statusCode: succeeded ? 200 : 500,
          durationMs,
          argsSummary: `workflowRunId=${runId} trigger=${trigger} step=${step.id}`,
          note: errMsg ?? null,
        });
      }

      if (succeeded) {
        stepResults[step.id] = {
          stepId: step.id,
          service: step.service,
          tool: step.tool,
          ok: true,
          skipped: false,
          durationMs,
          attempts,
          output,
        };
        stepContext[step.id] = { ok: true, skipped: false, error: null, output };
        completedSteps += 1;
        opts.onProgress?.({ progress: completedSteps, total: totalSteps, message: `Completed ${step.id}` });
        return;
      }

      // Failed step: propagate to downstream if onError === 'continue' or onErrorStepId is configured, else abort run
      stepResults[step.id] = {
        stepId: step.id,
        service: step.service,
        tool: step.tool,
        ok: false,
        skipped: false,
        durationMs,
        attempts,
        error: errMsg || 'Step failed',
      };
      stepContext[step.id] = { ok: false, skipped: false, error: errMsg || 'Step failed', output: null };
      completedSteps += 1;
      opts.onProgress?.({ progress: completedSteps, total: totalSteps, message: `Failed ${step.id}` });

      if (step.onError !== 'continue' && !step.onErrorStepId) {
        const fatalErr = new Error(`Step "${step.id}" failed: ${errMsg || 'unknown error'}`);
        if (!runController.signal.aborted) {
          failedByStep = true;
          runController.abort(fatalErr);
        }
        throw fatalErr;
      }
    };

    try {
      if (totalSteps > 0) {
        /** @type {Map<string, number>} */
        const inDegree = new Map();
        /** @type {Map<string, string[]>} */
        const dependents = new Map();
        /** @type {Map<string, string[]>} */
        const errorHandlersByStep = new Map();
        /** @type {Set<string>} */
        const errorHandlerTargets = new Set();
        /** @type {Map<string, number>} */
        const remainingErrorSources = new Map();
        /** @type {Set<string>} */
        const errorHandlerTriggered = new Set();
        /** @type {Map<string, Set<string>>} */
        const readersByStep = new Map();
        for (const step of workflow.steps) {
          const deps = Array.isArray(step.dependsOn) ? step.dependsOn : [];
          inDegree.set(step.id, deps.length);
          for (const dep of deps) {
            let list = dependents.get(dep);
            if (!list) {
              list = [];
              dependents.set(dep, list);
            }
            list.push(step.id);
            let readers = readersByStep.get(dep);
            if (!readers) {
              readers = new Set();
              readersByStep.set(dep, readers);
            }
            readers.add(step.id);
          }
          if (step.onErrorStepId && stepMap.has(step.onErrorStepId) && step.onErrorStepId !== step.id) {
            let handlers = errorHandlersByStep.get(step.id);
            if (!handlers) {
              handlers = [];
              errorHandlersByStep.set(step.id, handlers);
            }
            handlers.push(step.onErrorStepId);
            errorHandlerTargets.add(step.onErrorStepId);
            remainingErrorSources.set(step.onErrorStepId, (remainingErrorSources.get(step.onErrorStepId) ?? 0) + 1);
          }
        }
        // Also track explicit `steps.<id>` and `steps["<id>"]` references inside unescaped string leaves so stepContext is never pruned early
        for (const step of workflow.steps) {
          /** @type {Set<string>} */
          const referencedIds = new Set();
          collectStepReferences(step.when, referencedIds);
          collectStepReferences(step.args, referencedIds);
          collectStepReferences(step.forEach, referencedIds);
          for (const refId of referencedIds) {
            if (refId !== step.id && stepMap.has(refId)) {
              let readers = readersByStep.get(refId);
              if (!readers) {
                readers = new Set();
                readersByStep.set(refId, readers);
              }
              readers.add(step.id);
            }
          }
        }
        /** @type {Set<string>} */
        const settledSteps = new Set();
        const pruneSettledStepContexts = (/** @type {string} */ finishedId) => {
          settledSteps.add(finishedId);
          for (const [stepId, readers] of readersByStep.entries()) {
            readers.delete(finishedId);
            if (readers.size === 0 && settledSteps.has(stepId)) {
              delete stepContext[stepId];
              readersByStep.delete(stepId);
            }
          }
          if (stepContext[finishedId] !== undefined && !readersByStep.has(finishedId)) {
            delete stepContext[finishedId];
          }
        };

        const limit = pLimit(this._maxParallel);
        let settledCount = 0;
        let finished = false;
        /** @type {Set<string>} */
        const enqueuedOrSettled = new Set();
        /** @type {() => void} */
        let onSchedulerAbort = () => {};
        await new Promise((resolve, reject) => {
          /** @param {unknown} err */
          const failRun = (err) => {
            if (finished) return;
            finished = true;
            reject(err);
          };

          onSchedulerAbort = () => {
            failRun(runController.signal.reason ?? new Error('Workflow run cancelled.'));
          };
          runController.signal.addEventListener('abort', onSchedulerAbort, { once: true });

          const settleAndCheckDone = () => {
            if (finished) return;
            settledCount += 1;
            if (settledCount >= totalSteps) {
              finished = true;
              resolve(undefined);
            }
          };

          /** @param {string} handlerId */
          const maybeDispatchErrorHandler = (handlerId) => {
            if (finished || enqueuedOrSettled.has(handlerId)) return;
            if ((inDegree.get(handlerId) ?? 0) > 0) return;
            if (errorHandlerTriggered.has(handlerId)) {
              enqueue(handlerId);
              return;
            }
            if ((remainingErrorSources.get(handlerId) ?? 0) === 0) {
              enqueuedOrSettled.add(handlerId);
              const hStep = stepMap.get(handlerId);
              if (hStep) {
                stepResults[handlerId] = {
                  stepId: handlerId,
                  service: hStep.service,
                  tool: hStep.tool,
                  ok: false,
                  skipped: true,
                  durationMs: 0,
                  attempts: 0,
                };
                stepContext[handlerId] = { ok: false, skipped: true, error: null, output: null };
                completedSteps += 1;
                opts.onProgress?.({
                  progress: completedSteps,
                  total: totalSteps,
                  message: `Skipped ${handlerId}`,
                });
              }
              settleStep(handlerId, false);
            }
          };

          /**
           * @param {string} stepId
           * @param {boolean} failed
           */
          const settleStep = (stepId, failed) => {
            if (finished) return;
            settleAndCheckDone();
            pruneSettledStepContexts(stepId);
            if (finished) return;
            for (const handlerId of errorHandlersByStep.get(stepId) ?? []) {
              const rem = Math.max(0, (remainingErrorSources.get(handlerId) ?? 1) - 1);
              remainingErrorSources.set(handlerId, rem);
              if (failed) {
                errorHandlerTriggered.add(handlerId);
              }
              maybeDispatchErrorHandler(handlerId);
            }
            for (const nextId of dependents.get(stepId) ?? []) {
              const nextDeg = Math.max(0, (inDegree.get(nextId) ?? 1) - 1);
              inDegree.set(nextId, nextDeg);
              if (errorHandlerTargets.has(nextId)) {
                maybeDispatchErrorHandler(nextId);
              } else if (nextDeg === 0) {
                enqueue(nextId);
              }
            }
          };

          /** @param {string} stepId */
          const enqueue = (stepId) => {
            if (finished || enqueuedOrSettled.has(stepId)) return;
            enqueuedOrSettled.add(stepId);
            void limit(async () => {
              if (finished) return;
              await executeStep(stepId);
            }).then(
              () => {
                if (finished) return;
                const res = stepResults[stepId];
                const failed = Boolean(res && !res.ok && !res.skipped);
                settleStep(stepId, failed);
              },
              (err) => {
                failRun(err);
              }
            );
          };

          if (runController.signal.aborted) {
            onSchedulerAbort();
            return;
          }

          for (const step of workflow.steps) {
            if (errorHandlerTargets.has(step.id)) continue;
            if ((inDegree.get(step.id) ?? 0) === 0) {
              enqueue(step.id);
            }
          }
        }).finally(() => {
          runController.signal.removeEventListener('abort', onSchedulerAbort);
        });
      }

      record.status = 'completed';
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      record.status = runController.signal.aborted && !failedByStep ? 'cancelled' : 'failed';
      record.error = msg;
    } finally {
      if (grantToken) WORKFLOW_APPROVAL_GRANTS.delete(grantToken);
      clearTimeout(totalTimer);
      if (opts.signal) opts.signal.removeEventListener('abort', onCallerAbort);
      this._activeRuns.delete(runId);
      record.finishedAt = new Date().toISOString();
      record.durationMs = Date.now() - startedMs;
      this._store.recordRun(record);
    }

    return record;
  }
}
