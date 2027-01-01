// @ts-check
import { redactInlineCredentials } from './audit-log.js';
import { redactToken } from './keyring-store.js';

/**
 * @typedef {import('./llm-providers.js').LlmProviderRouter} LlmProviderRouter
 * @typedef {import('./llm-providers.js').LlmToolSpec} LlmToolSpec
 * @typedef {import('./llm-providers.js').LlmMessage} LlmMessage
 */

const MAX_CONVERSATION_MESSAGES = 24;
const MAX_TOOL_OUTPUT_CHARS = 12_000;

/**
 * Truncates and redacts a string before sending it to an LLM.
 *
 * @param {unknown} value
 * @param {number} [maxChars=12000]
 * @param {string | string[]} [activeSecrets]
 * @returns {string}
 */
export function sanitizeToolOutputForLlm(value, maxChars = MAX_TOOL_OUTPUT_CHARS, activeSecrets) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value ?? null, null, 2);
  const redacted = redactInlineCredentials(redactToken(raw, activeSecrets));
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, maxChars)}\n...[truncated ${redacted.length - maxChars} chars]`;
}

/**
 * Extracts a JSON object from an LLM response (handling optional ```json fences).
 *
 * @param {string} text
 * @returns {Record<string, unknown> | null}
 */
export function parseJsonFromLlmText(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return null;
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed;
  try {
    const parsed = JSON.parse(candidate);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? /** @type {Record<string, unknown>} */ (parsed)
      : null;
  } catch {
    const firstBrace = candidate.indexOf('{');
    const lastBrace = candidate.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        const parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? /** @type {Record<string, unknown>} */ (parsed)
          : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Creates a combined AbortController that aborts on either `timeoutMs` or `callerSignal`.
 *
 * @param {number} timeoutMs
 * @param {AbortSignal} [callerSignal]
 * @returns {{ signal: AbortSignal, isTimedOut: () => boolean, cleanup: () => void }}
 */
export function createDeadlineController(timeoutMs, callerSignal) {
  const ac = new AbortController();
  let timedOut = false;
  /** @type {() => void} */
  const onCallerAbort = () => {
    clearTimeout(timer);
    ac.abort(callerSignal?.reason ?? new Error('Task aborted by caller.'));
  };
  const timer = setTimeout(
    () => {
      timedOut = true;
      callerSignal?.removeEventListener('abort', onCallerAbort);
      ac.abort(new Error(`Task exceeded time budget (${Math.round(timeoutMs / 1000)}s).`));
    },
    Math.max(50, timeoutMs)
  );

  if (callerSignal) {
    if (callerSignal.aborted) onCallerAbort();
    else callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  return {
    signal: ac.signal,
    isTimedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    },
  };
}

/**
 * Executes a single-turn LLM completion (with optional vision image) for a sub-service.
 *
 * @param {{
 *   llmRouter: LlmProviderRouter,
 *   telemetry?: import('./telemetry.js').TelemetryTracker | null,
 *   serviceId: string,
 *   systemPrompt: string,
 *   userPrompt: string,
 *   imageBase64?: string,
 *   imageMimeType?: string,
 *   preferVision?: boolean,
 *   temperature?: number,
 *   maxTokens?: number,
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 * }} opts
 * @returns {Promise<{ text: string, providerId: string, providerName: string, kind: 'local' | 'cloud', model: string, latencyMs: number }>}
 */
export async function runSingleLlmTurn(opts) {
  const deadline = createDeadlineController(opts.timeoutMs ?? 60_000, opts.signal);
  try {
    /** @type {LlmMessage} */
    const userMsg = {
      role: 'user',
      content: opts.userPrompt,
      ...(opts.imageBase64 ? { imageBase64: opts.imageBase64, imageMimeType: opts.imageMimeType || 'image/jpeg' } : {}),
    };
    const resp = await opts.llmRouter.completeWithFallback(
      {
        systemPrompt: opts.systemPrompt,
        messages: [userMsg],
        temperature: opts.temperature ?? 0.1,
        maxTokens: opts.maxTokens ?? 1024,
        preferVision: Boolean(opts.preferVision || opts.imageBase64),
      },
      deadline.signal,
      { serviceId: opts.serviceId }
    );
    if (resp.usage) opts.telemetry?.recordLlmUsage?.(resp.usage);
    return {
      text: resp.text,
      providerId: resp.providerId,
      providerName: resp.providerName,
      kind: resp.kind,
      model: resp.model,
      latencyMs: resp.latencyMs,
    };
  } catch (err) {
    if (deadline.isTimedOut()) {
      throw new Error(`Task exceeded time budget (${Math.round((opts.timeoutMs ?? 60_000) / 1000)}s).`);
    }
    throw err;
  } finally {
    deadline.cleanup();
  }
}

/**
 * Executes a bounded multi-step LLM tool-calling loop for a sub-service.
 *
 * @param {{
 *   llmRouter: LlmProviderRouter,
 *   telemetry?: import('./telemetry.js').TelemetryTracker | null,
 *   serviceId: string,
 *   systemPrompt: string,
 *   userPrompt: string,
 *   tools: LlmToolSpec[],
 *   executeTool: (name: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>,
 *   maxSteps?: number,
 *   timeoutMs?: number,
 *   preferVision?: boolean,
 *   signal?: AbortSignal,
 *   history?: LlmMessage[],
 *   onProgress?: (event: { step: number, tool: string, phase: 'start' | 'end', ok?: boolean, error?: string }) => void,
 * }} opts
 * @returns {Promise<{
 *   summary: string,
 *   steps: number,
 *   toolCalls: Array<{ step: number, tool: string, ok: boolean, error?: string }>,
 *   providerId: string | null,
 *   model: string | null,
 *   kind: 'local' | 'cloud' | null,
 * }>}
 */
export async function runLlmToolLoop(opts) {
  const maxSteps = Math.max(1, Math.min(30, opts.maxSteps ?? 15));
  const timeoutMs = opts.timeoutMs ?? 120_000;
  const deadline = createDeadlineController(timeoutMs, opts.signal);

  /** @type {LlmMessage[]} */
  const conversation = [
    ...(Array.isArray(opts.history) ? opts.history : []),
    { role: 'user', content: opts.userPrompt },
  ];
  /** @type {Array<{ step: number, tool: string, ok: boolean, error?: string }>} */
  const trace = [];
  /** @type {string | null} */
  let lastProviderId = null;
  /** @type {string | null} */
  let lastModel = null;
  /** @type {'local' | 'cloud' | null} */
  let lastKind = null;
  let steps = 0;

  try {
    for (let step = 1; step <= maxSteps; step++) {
      if (deadline.signal.aborted) {
        throw new Error(
          deadline.isTimedOut()
            ? `Task exceeded time budget (${Math.round(timeoutMs / 1000)}s).`
            : 'Task aborted by caller.'
        );
      }
      steps = step;

      if (conversation.length > MAX_CONVERSATION_MESSAGES) {
        let removeCount = conversation.length - MAX_CONVERSATION_MESSAGES;
        while (1 + removeCount < conversation.length && conversation[1 + removeCount]?.role === 'tool') {
          removeCount += 1;
        }
        if (removeCount > 0) {
          conversation.splice(1, Math.min(removeCount, conversation.length - 1));
        }
      }

      const resp = await opts.llmRouter.completeWithFallback(
        {
          systemPrompt: opts.systemPrompt,
          messages: conversation,
          tools: opts.tools,
          temperature: 0.1,
          maxTokens: 1024,
          preferVision: Boolean(opts.preferVision),
        },
        deadline.signal,
        { serviceId: opts.serviceId }
      );
      if (resp.usage) opts.telemetry?.recordLlmUsage?.(resp.usage);
      lastProviderId = resp.providerId;
      lastModel = resp.model;
      lastKind = resp.kind;

      if (!resp.toolCalls || resp.toolCalls.length === 0) {
        return {
          summary: resp.text.trim() || 'Task completed.',
          steps,
          toolCalls: trace,
          providerId: lastProviderId,
          model: lastModel,
          kind: lastKind,
        };
      }

      conversation.push({
        role: 'assistant',
        content: resp.text || '',
        toolCalls: resp.toolCalls,
      });

      for (const tc of resp.toolCalls) {
        if (deadline.signal.aborted) {
          throw new Error(
            deadline.isTimedOut()
              ? `Task exceeded time budget (${Math.round(timeoutMs / 1000)}s).`
              : 'Task aborted by caller.'
          );
        }
        opts.onProgress?.({ step, tool: tc.name, phase: 'start' });
        let toolOutput = '';
        try {
          const rawOut = await opts.executeTool(tc.name, tc.arguments ?? {}, deadline.signal);
          toolOutput = sanitizeToolOutputForLlm(rawOut);
          trace.push({ step, tool: tc.name, ok: true });
          opts.onProgress?.({ step, tool: tc.name, phase: 'end', ok: true });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          toolOutput = sanitizeToolOutputForLlm({ error: msg });
          trace.push({ step, tool: tc.name, ok: false, error: msg });
          opts.onProgress?.({ step, tool: tc.name, phase: 'end', ok: false, error: msg });
        }
        conversation.push({
          role: 'tool',
          toolCallId: tc.id,
          toolName: tc.name,
          content: toolOutput,
        });
      }
    }

    return {
      summary: `Reached maxSteps (${maxSteps}) before final answer. Executed ${trace.length} tool call(s).`,
      steps,
      toolCalls: trace,
      providerId: lastProviderId,
      model: lastModel,
      kind: lastKind,
    };
  } catch (err) {
    if (deadline.isTimedOut()) {
      throw new Error(`Task exceeded time budget (${Math.round(timeoutMs / 1000)}s).`);
    }
    throw err;
  } finally {
    deadline.cleanup();
  }
}

/**
 * Executes an approval-gated operation with optional pre-flight policy check, fail-closed
 * approval verification, and mandatory post-approval TOCTOU re-check before returning.
 *
 * @param {{
 *   ctx?: { requestApproval?: (toolName: string, summary: string | null, opts?: Record<string, unknown>) => Promise<{ approved?: boolean, reason?: string, grantId?: string }> } | null,
 *   toolName: string,
 *   summary: string | null,
 *   scopeKey?: string,
 *   grantable?: boolean,
 *   maxGrantTtlMs?: number,
 *   preview?: import('./approval-queue.js').ApprovalPreview | null,
 *   preCheck?: () => Promise<void> | void,
 *   postCheck?: (decision: { approved: true, reason?: string, grantId?: string }) => Promise<void> | void,
 *   signal?: AbortSignal,
 * }} opts
 * @returns {Promise<{ approved: true, reason?: string, grantId?: string }>}
 */
export async function withApprovalGuard(opts) {
  if (opts.preCheck) {
    await opts.preCheck();
  }
  if (typeof opts.ctx?.requestApproval !== 'function') {
    throw new Error(`Approval required for "${opts.toolName}", but requestApproval is unavailable (fail closed).`);
  }
  if (opts.signal?.aborted) {
    const reason = opts.signal.reason;
    throw reason instanceof Error && reason.name !== 'AbortError' ? reason : new Error('Task aborted by caller.');
  }
  /** @type {Record<string, unknown>} */
  const reqOpts = {};
  if (opts.scopeKey !== undefined) reqOpts.scopeKey = opts.scopeKey;
  if (opts.grantable !== undefined) reqOpts.grantable = opts.grantable;
  if (opts.maxGrantTtlMs !== undefined) reqOpts.maxGrantTtlMs = opts.maxGrantTtlMs;
  if (opts.preview !== undefined) reqOpts.preview = opts.preview;
  if (opts.signal !== undefined) reqOpts.signal = opts.signal;

  const decision = await opts.ctx.requestApproval(opts.toolName, opts.summary, reqOpts);
  if (!decision?.approved) {
    throw new Error(decision?.reason || `Operator denied approval for "${opts.toolName}".`);
  }
  const approvedDecision = /** @type {{ approved: true, reason?: string, grantId?: string }} */ (decision);
  if (opts.postCheck) {
    await opts.postCheck(approvedDecision);
  }
  return approvedDecision;
}

/**
 * Normalizes a `checkAbort` hook return value into an optional abort reason string.
 *
 * @param {unknown} result
 * @returns {string | null}
 */
function parseAbortResult(result) {
  if (!result) return null;
  if (typeof result === 'string') return result;
  if (typeof result === 'object' && result !== null && /** @type {{ aborted?: unknown }} */ (result).aborted) {
    const reason = /** @type {{ reason?: unknown }} */ (result).reason;
    return typeof reason === 'string' && reason.trim() ? reason.trim() : 'Task aborted.';
  }
  return 'Task aborted.';
}

/**
 * Normalizes a `checkLivePolicy` hook return value into an optional block reason string.
 *
 * @param {unknown} result
 * @returns {string | null}
 */
function parsePolicyResult(result) {
  if (result === false) return 'Blocked by live policy.';
  if (
    typeof result === 'object' &&
    result !== null &&
    /** @type {{ allowed?: unknown }} */ (result).allowed === false
  ) {
    const reason = /** @type {{ reason?: unknown }} */ (result).reason;
    return typeof reason === 'string' && reason.trim() ? reason.trim() : 'Blocked by live policy.';
  }
  return null;
}

/**
 * @typedef {Object} VisionActionStepRecord
 * @property {number} step
 * @property {boolean} ok
 * @property {'observe' | 'decide' | 'validate' | 'execute' | 'terminal'} stage
 * @property {Record<string, unknown> | null} action
 * @property {unknown} [result]
 * @property {string} [error]
 */

/**
 * @typedef {Object} VisionActionLoopResult
 * @property {'done' | 'failed' | 'aborted' | 'timed_out' | 'max_steps' | 'max_failures' | 'policy_blocked'} status
 * @property {boolean} completed
 * @property {number} steps
 * @property {string} summary
 * @property {string | null} reason
 * @property {VisionActionStepRecord[]} history
 * @property {number} consecutiveFailures
 */

/**
 * Executes a bounded observe -> LLM -> validate -> execute loop under a single shared deadline.
 * Checks `checkAbort()` and `checkLivePolicy()` before every `observe` AND before every `executeAction`.
 *
 * @param {{
 *   maxSteps: number,
 *   timeoutMs: number,
 *   signal?: AbortSignal,
 *   maxConsecutiveFailures?: number,
 *   checkLivePolicy?: (stage: 'observe' | 'execute', signal: AbortSignal) => Promise<boolean | { allowed: boolean, reason?: string } | void> | boolean | { allowed: boolean, reason?: string } | void,
 *   checkAbort?: (signal: AbortSignal) => Promise<boolean | string | { aborted: boolean, reason?: string } | void> | boolean | string | { aborted: boolean, reason?: string } | void,
 *   observe: (ctx: { step: number, maxSteps: number, signal: AbortSignal, history: VisionActionStepRecord[] }) => Promise<unknown>,
 *   decideAction: (ctx: { step: number, maxSteps: number, observation: unknown, signal: AbortSignal, history: VisionActionStepRecord[] }) => Promise<unknown>,
 *   validateAction: (raw: unknown) => Record<string, unknown> | { ok: true, action: Record<string, unknown> } | { ok: false, error?: string } | null | undefined,
 *   executeAction: (action: Record<string, unknown>, ctx: { step: number, maxSteps: number, observation: unknown, signal: AbortSignal, history: VisionActionStepRecord[] }) => Promise<unknown>,
 *   onStep?: (record: VisionActionStepRecord) => Promise<void> | void,
 *   onProgress?: (info: { step: number, maxSteps: number, status: VisionActionLoopResult['status'] | 'running', action?: Record<string, unknown> | null, observation?: unknown }) => Promise<void> | void,
 * }} opts
 * @returns {Promise<VisionActionLoopResult>}
 */
export async function runVisionActionLoop(opts) {
  const maxSteps = Math.max(1, Math.floor(opts.maxSteps || 1));
  const timeoutMs = Math.max(50, opts.timeoutMs || 120_000);
  const maxConsecutiveFailures = Math.max(1, Math.floor(opts.maxConsecutiveFailures ?? 3));
  const deadline = createDeadlineController(timeoutMs, opts.signal);
  /** @type {VisionActionStepRecord[]} */
  const history = [];
  let consecutiveFailures = 0;
  let lastStep = 0;

  /**
   * @param {VisionActionLoopResult['status']} status
   * @param {number} steps
   * @param {string} summary
   * @param {string | null} reason
   * @returns {VisionActionLoopResult}
   */
  const buildResult = (status, steps, summary, reason) => ({
    status,
    completed: status === 'done',
    steps,
    summary,
    reason,
    history,
    consecutiveFailures,
  });

  /**
   * Checks shared deadline and caller abort/policy guards before `stage`.
   *
   * @param {'observe' | 'execute'} stage
   * @param {number} steps
   * @returns {Promise<VisionActionLoopResult | null>}
   */
  const runGuards = async (stage, steps) => {
    if (deadline.signal.aborted) {
      if (deadline.isTimedOut()) {
        const msg = `Task exceeded time budget (${Math.round(timeoutMs / 1000)}s).`;
        return buildResult('timed_out', steps, msg, msg);
      }
      const rawReason = deadline.signal.reason;
      const msg =
        rawReason instanceof Error && rawReason.name !== 'AbortError' ? rawReason.message : 'Task aborted by caller.';
      return buildResult('aborted', steps, msg, msg);
    }
    if (opts.checkAbort) {
      try {
        const abortReason = parseAbortResult(await opts.checkAbort(deadline.signal));
        if (abortReason) {
          return buildResult('aborted', steps, abortReason, abortReason);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return buildResult('aborted', steps, msg, msg);
      }
    }
    if (opts.checkLivePolicy) {
      try {
        const policyReason = parsePolicyResult(await opts.checkLivePolicy(stage, deadline.signal));
        if (policyReason) {
          return buildResult('policy_blocked', steps, policyReason, policyReason);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return buildResult('policy_blocked', steps, msg, msg);
      }
    }
    return null;
  };

  /**
   * @param {number} step
   * @param {VisionActionStepRecord['stage']} stage
   * @param {Record<string, unknown> | null} action
   * @param {string} error
   * @returns {Promise<VisionActionLoopResult | null>}
   */
  const recordFailure = async (step, stage, action, error) => {
    consecutiveFailures += 1;
    /** @type {VisionActionStepRecord} */
    const rec = { step, ok: false, stage, action, error };
    history.push(rec);
    await opts.onStep?.(rec);
    if (consecutiveFailures >= maxConsecutiveFailures) {
      const msg = `Stopped after ${consecutiveFailures} consecutive failure(s): ${error}`;
      return buildResult('max_failures', step, msg, error);
    }
    return null;
  };

  try {
    for (let step = 1; step <= maxSteps; step++) {
      const observeGuard = await runGuards('observe', lastStep);
      if (observeGuard) return observeGuard;
      lastStep = step;

      /** @type {unknown} */
      let observation;
      try {
        observation = await opts.observe({ step, maxSteps, signal: deadline.signal, history });
      } catch (err) {
        const postErrGuard = await runGuards('observe', step);
        if (postErrGuard) return postErrGuard;
        const msg = err instanceof Error ? err.message : String(err);
        const failRes = await recordFailure(step, 'observe', null, msg);
        if (failRes) return failRes;
        continue;
      }

      if (deadline.signal.aborted) {
        const guard = await runGuards('observe', step);
        if (guard) return guard;
      }

      /** @type {unknown} */
      let rawAction;
      try {
        rawAction = await opts.decideAction({ step, maxSteps, observation, signal: deadline.signal, history });
      } catch (err) {
        const postErrGuard = await runGuards('observe', step);
        if (postErrGuard) return postErrGuard;
        const msg = err instanceof Error ? err.message : String(err);
        const failRes = await recordFailure(step, 'decide', null, msg);
        if (failRes) return failRes;
        continue;
      }

      if (deadline.signal.aborted) {
        const guard = await runGuards('execute', step);
        if (guard) return guard;
      }

      /** @type {Record<string, unknown> | null} */
      let validatedAction = null;
      /** @type {string | null} */
      let validationError = null;
      try {
        const checked = opts.validateAction(rawAction);
        if (!checked || typeof checked !== 'object' || Array.isArray(checked)) {
          validationError = 'Invalid action returned by model.';
        } else if ('ok' in checked && checked.ok === false) {
          validationError =
            typeof checked.error === 'string' && checked.error.trim()
              ? checked.error.trim()
              : 'Action validation failed.';
        } else if ('ok' in checked && checked.ok === true && checked.action && typeof checked.action === 'object') {
          validatedAction = /** @type {Record<string, unknown>} */ (checked.action);
        } else {
          validatedAction = /** @type {Record<string, unknown>} */ (checked);
        }
      } catch (err) {
        validationError = err instanceof Error ? err.message : String(err);
      }

      if (validationError || !validatedAction) {
        const failRes = await recordFailure(step, 'validate', null, validationError || 'Invalid action.');
        if (failRes) return failRes;
        continue;
      }

      const actionKind =
        typeof validatedAction.type === 'string'
          ? validatedAction.type
          : typeof validatedAction.action === 'string'
            ? validatedAction.action
            : '';

      if (actionKind === 'done') {
        const summary =
          typeof validatedAction.summary === 'string' && validatedAction.summary.trim()
            ? validatedAction.summary.trim()
            : typeof validatedAction.reason === 'string' && validatedAction.reason.trim()
              ? validatedAction.reason.trim()
              : 'Task completed.';
        /** @type {VisionActionStepRecord} */
        const rec = { step, ok: true, stage: 'terminal', action: validatedAction };
        history.push(rec);
        await opts.onStep?.(rec);
        await opts.onProgress?.({ step, maxSteps, status: 'done', action: validatedAction, observation });
        return buildResult('done', step, summary, null);
      }

      if (actionKind === 'fail') {
        const reason =
          typeof validatedAction.reason === 'string' && validatedAction.reason.trim()
            ? validatedAction.reason.trim()
            : typeof validatedAction.error === 'string' && validatedAction.error.trim()
              ? validatedAction.error.trim()
              : typeof validatedAction.summary === 'string' && validatedAction.summary.trim()
                ? validatedAction.summary.trim()
                : 'Task failed.';
        /** @type {VisionActionStepRecord} */
        const rec = { step, ok: false, stage: 'terminal', action: validatedAction, error: reason };
        history.push(rec);
        await opts.onStep?.(rec);
        await opts.onProgress?.({ step, maxSteps, status: 'failed', action: validatedAction, observation });
        return buildResult('failed', step, reason, reason);
      }

      const executeGuard = await runGuards('execute', step);
      if (executeGuard) return executeGuard;

      try {
        const execResult = await opts.executeAction(validatedAction, {
          step,
          maxSteps,
          observation,
          signal: deadline.signal,
          history,
        });
        if (
          execResult &&
          typeof execResult === 'object' &&
          !Array.isArray(execResult) &&
          /** @type {{ ok?: unknown }} */ (execResult).ok === false
        ) {
          const errMsg = String(
            /** @type {{ error?: unknown }} */ (execResult).error || 'Action execution returned ok: false.'
          );
          const failRes = await recordFailure(step, 'execute', validatedAction, errMsg);
          if (failRes) return failRes;
          continue;
        }
        consecutiveFailures = 0;
        /** @type {VisionActionStepRecord} */
        const rec = { step, ok: true, stage: 'execute', action: validatedAction, result: execResult };
        history.push(rec);
        await opts.onStep?.(rec);
        await opts.onProgress?.({ step, maxSteps, status: 'running', action: validatedAction, observation });
      } catch (err) {
        const postErrGuard = await runGuards('execute', step);
        if (postErrGuard) return postErrGuard;
        const msg = err instanceof Error ? err.message : String(err);
        const failRes = await recordFailure(step, 'execute', validatedAction, msg);
        if (failRes) return failRes;
      }
    }

    return buildResult(
      'max_steps',
      lastStep,
      `Reached maxSteps (${maxSteps}) before completion.`,
      `Reached maxSteps (${maxSteps}).`
    );
  } finally {
    deadline.cleanup();
  }
}
