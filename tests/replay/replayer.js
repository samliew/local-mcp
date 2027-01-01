// @ts-check
import { readFile } from 'node:fs/promises';
import { runLlmToolLoop } from '../../src/shared/task-agent-runner.js';
import { normalizeForReplay, parseJsonl } from './recorder.js';

/**
 * @typedef {import('./recorder.js').NormalizeOptions} NormalizeOptions
 * @typedef {import('./recorder.js').ReplayEntry} ReplayEntry
 * @typedef {import('./recorder.js').TaskAgentLlmTurnEntry} TaskAgentLlmTurnEntry
 * @typedef {import('./recorder.js').TaskAgentToolCallEntry} TaskAgentToolCallEntry
 * @typedef {import('./recorder.js').TaskAgentSummaryEntry} TaskAgentSummaryEntry
 *
 * @typedef {{
 *   path: string,
 *   expected: unknown,
 *   actual: unknown,
 * }} ReplayMismatch
 *
 * @typedef {{
 *   ok: boolean,
 *   total: number,
 *   passed: number,
 *   mismatches: ReplayMismatch[],
 * }} McpReplayReport
 */

/**
 * Loads and parses a JSONL replay recording from disk.
 *
 * @param {string} filePath
 * @returns {Promise<ReplayEntry[]>}
 */
export async function loadRecording(filePath) {
  const raw = await readFile(filePath, 'utf8');
  return parseJsonl(raw);
}

/**
 * Recursively compares two normalized JSON-compatible values and collects mismatches.
 *
 * @param {unknown} expected
 * @param {unknown} actual
 * @param {string} [fieldPath='$']
 * @param {ReplayMismatch[]} [out=[]]
 * @returns {ReplayMismatch[]}
 */
export function diffNormalized(expected, actual, fieldPath = '$', out = []) {
  if (Object.is(expected, actual)) return out;

  if (
    expected === null ||
    actual === null ||
    typeof expected !== 'object' ||
    typeof actual !== 'object' ||
    Array.isArray(expected) !== Array.isArray(actual)
  ) {
    out.push({ path: fieldPath, expected, actual });
    return out;
  }

  if (Array.isArray(expected) && Array.isArray(actual)) {
    const maxLen = Math.max(expected.length, actual.length);
    for (let i = 0; i < maxLen; i += 1) {
      if (i >= expected.length) {
        out.push({ path: `${fieldPath}[${i}]`, expected: undefined, actual: actual[i] });
      } else if (i >= actual.length) {
        out.push({ path: `${fieldPath}[${i}]`, expected: expected[i], actual: undefined });
      } else {
        diffNormalized(expected[i], actual[i], `${fieldPath}[${i}]`, out);
      }
    }
    return out;
  }

  const expObj = /** @type {Record<string, unknown>} */ (expected);
  const actObj = /** @type {Record<string, unknown>} */ (actual);
  const keys = new Set([...Object.keys(expObj), ...Object.keys(actObj)]);
  for (const key of [...keys].sort()) {
    diffNormalized(expObj[key], actObj[key], `${fieldPath}.${key}`, out);
  }
  return out;
}

/**
 * Replays recorded MCP JSON-RPC exchanges and notifications against a handler function,
 * normalizing volatile fields before comparison.
 *
 * @param {ReplayEntry[]} entries
 * @param {(request: Record<string, unknown>) => Promise<Record<string, unknown> | null>} handler
 * @param {{ normalizeOpts?: NormalizeOptions }} [opts]
 * @returns {Promise<McpReplayReport>}
 */
export async function replayMcpSession(entries, handler, opts = {}) {
  const normalizeOpts = opts.normalizeOpts ?? {};
  /** @type {ReplayMismatch[]} */
  const mismatches = [];
  let total = 0;
  let passed = 0;

  for (const entry of entries) {
    if (entry.kind === 'mcp_notification') {
      total += 1;
      const resp = await handler(entry.notification);
      if (resp !== null) {
        mismatches.push({
          path: `seq[${entry.seq}].notification`,
          expected: null,
          actual: normalizeForReplay(resp, normalizeOpts),
        });
      } else {
        passed += 1;
      }
      continue;
    }

    if (entry.kind !== 'mcp_exchange') continue;
    total += 1;
    const actualRaw = await handler(entry.request);
    const expectedNorm = normalizeForReplay(entry.response, normalizeOpts);
    const actualNorm = normalizeForReplay(actualRaw, normalizeOpts);
    const diffs = diffNormalized(expectedNorm, actualNorm, `seq[${entry.seq}].response`);
    if (diffs.length === 0) {
      passed += 1;
    } else {
      mismatches.push(...diffs);
    }
  }

  return {
    ok: mismatches.length === 0,
    total,
    passed,
    mismatches,
  };
}

/**
 * Creates a deterministic mock `LlmProviderRouter` backed by recorded `task_agent_llm_turn`
 * entries. Runs at zero LLM token cost and tracks any request/service mismatches.
 *
 * @param {ReplayEntry[]} entries
 * @param {{ normalizeOpts?: NormalizeOptions, verifyServiceId?: boolean, verifyTools?: boolean }} [opts]
 * @returns {{
 *   completeWithFallback: (req: any, signal?: AbortSignal, callOpts?: any) => Promise<any>,
 *   getMismatches: () => ReplayMismatch[],
 *   getConsumedCount: () => number,
 *   getRemainingCount: () => number,
 * }}
 */
export function createReplayLlmRouter(entries, opts = {}) {
  const normalizeOpts = opts.normalizeOpts ?? {};
  const verifyServiceId = opts.verifyServiceId ?? true;
  const verifyTools = opts.verifyTools ?? false;
  const turns = /** @type {TaskAgentLlmTurnEntry[]} */ (
    entries.filter((entry) => entry.kind === 'task_agent_llm_turn')
  );
  /** @type {ReplayMismatch[]} */
  const mismatches = [];
  let cursor = 0;

  return {
    completeWithFallback: async (req, _signal, callOpts) => {
      if (cursor >= turns.length) {
        throw new Error(`Replay LLM router exhausted after ${turns.length} recorded turn(s).`);
      }
      const turn = turns[cursor];
      cursor += 1;

      if (verifyServiceId && turn.serviceId !== 'unknown') {
        const actualService = typeof callOpts?.serviceId === 'string' ? callOpts.serviceId : 'unknown';
        if (actualService !== turn.serviceId) {
          mismatches.push({
            path: `turn[${cursor}].serviceId`,
            expected: turn.serviceId,
            actual: actualService,
          });
        }
      }

      if (verifyTools) {
        const expectedTools = normalizeForReplay(turn.request.tools ?? [], normalizeOpts);
        const actualTools = normalizeForReplay(req?.tools ?? [], normalizeOpts);
        mismatches.push(...diffNormalized(expectedTools, actualTools, `turn[${cursor}].request.tools`));
      }

      return structuredClone(turn.response);
    },
    getMismatches: () => [...mismatches],
    getConsumedCount: () => cursor,
    getRemainingCount: () => turns.length - cursor,
  };
}

/**
 * Replays a recorded `*_run_task` Task Agent loop through `runLlmToolLoop` at zero LLM
 * token cost. Defaults `executeTool` to returning the recorded tool outputs so replays
 * have zero external side effects.
 *
 * @param {ReplayEntry[]} entries
 * @param {{
 *   serviceId?: string,
 *   systemPrompt?: string,
 *   userPrompt?: string,
 *   tools?: Array<{ name: string, description: string, parameters: Record<string, unknown> }>,
 *   maxSteps?: number,
 *   timeoutMs?: number,
 *   executeTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>,
 *   normalizeOpts?: NormalizeOptions,
 * }} [opts]
 * @returns {Promise<{
 *   ok: boolean,
 *   result: Awaited<ReturnType<typeof runLlmToolLoop>>,
 *   mismatches: ReplayMismatch[],
 *   routerMismatches: ReplayMismatch[],
 * }>}
 */
export async function replayTaskAgentRun(entries, opts = {}) {
  const normalizeOpts = opts.normalizeOpts ?? {};
  const router = createReplayLlmRouter(entries, { normalizeOpts });
  const recordedCalls = /** @type {TaskAgentToolCallEntry[]} */ (
    entries.filter((entry) => entry.kind === 'task_agent_tool_call')
  );
  const summaryEntry = /** @type {TaskAgentSummaryEntry | undefined} */ (
    entries.find((entry) => entry.kind === 'task_agent_summary')
  );
  const firstTurn = /** @type {TaskAgentLlmTurnEntry | undefined} */ (
    entries.find((entry) => entry.kind === 'task_agent_llm_turn')
  );

  /** @type {ReplayMismatch[]} */
  const mismatches = [];
  let toolCursor = 0;

  const executeTool =
    opts.executeTool ??
    (async (name, args) => {
      if (toolCursor >= recordedCalls.length) {
        throw new Error(`Replay tool executor exhausted after ${recordedCalls.length} recorded call(s).`);
      }
      const recorded = recordedCalls[toolCursor];
      toolCursor += 1;
      if (recorded.name !== name) {
        mismatches.push({
          path: `toolCall[${toolCursor}].name`,
          expected: recorded.name,
          actual: name,
        });
      }
      const argDiffs = diffNormalized(
        normalizeForReplay(recorded.arguments, normalizeOpts),
        normalizeForReplay(args, normalizeOpts),
        `toolCall[${toolCursor}].arguments`
      );
      mismatches.push(...argDiffs);
      if (!recorded.ok) {
        throw new Error(recorded.error || `Recorded tool error for ${name}`);
      }
      return structuredClone(recorded.result);
    });

  const result = await runLlmToolLoop({
    llmRouter: /** @type {any} */ (router),
    serviceId: opts.serviceId ?? firstTurn?.serviceId ?? 'folder',
    systemPrompt: opts.systemPrompt ?? 'replay system prompt',
    userPrompt: opts.userPrompt ?? 'replay user prompt',
    tools: opts.tools ?? [],
    executeTool,
    maxSteps: opts.maxSteps ?? 10,
    timeoutMs: opts.timeoutMs ?? 5000,
  });

  const routerMismatches = router.getMismatches();
  mismatches.push(...routerMismatches);

  if (router.getRemainingCount() > 0) {
    mismatches.push({
      path: 'llmTurns.remaining',
      expected: 0,
      actual: router.getRemainingCount(),
    });
  }

  if (summaryEntry) {
    if (result.summary !== summaryEntry.summary) {
      mismatches.push({
        path: 'summary.text',
        expected: summaryEntry.summary,
        actual: result.summary,
      });
    }
    if (result.steps !== summaryEntry.steps) {
      mismatches.push({
        path: 'summary.steps',
        expected: summaryEntry.steps,
        actual: result.steps,
      });
    }
    if (result.toolCalls.length !== summaryEntry.toolCallsCount) {
      mismatches.push({
        path: 'summary.toolCallsCount',
        expected: summaryEntry.toolCallsCount,
        actual: result.toolCalls.length,
      });
    }
  }

  return {
    ok: mismatches.length === 0,
    result,
    mismatches,
    routerMismatches,
  };
}
