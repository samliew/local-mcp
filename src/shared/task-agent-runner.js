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
function createDeadlineController(timeoutMs, callerSignal) {
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(
    () => {
      timedOut = true;
      ac.abort(new Error(`Task exceeded time budget (${Math.round(timeoutMs / 1000)}s).`));
    },
    Math.max(50, timeoutMs)
  );

  const onCallerAbort = () => {
    ac.abort(callerSignal?.reason ?? new Error('Task aborted by caller.'));
  };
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
  const conversation = [{ role: 'user', content: opts.userPrompt }];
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
        let toolOutput = '';
        try {
          const rawOut = await opts.executeTool(tc.name, tc.arguments ?? {}, deadline.signal);
          toolOutput = sanitizeToolOutputForLlm(rawOut);
          trace.push({ step, tool: tc.name, ok: true });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          toolOutput = sanitizeToolOutputForLlm({ error: msg });
          trace.push({ step, tool: tc.name, ok: false, error: msg });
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
