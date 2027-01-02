// @ts-check
import { z } from 'zod';
import { actOnUiElement, invalidateUiTreeCache, queryOsUiTree, resolveUiElementRef } from './ui-tree.js';
import { createSessionNonce, wrapUntrustedContent } from '../shared/untrusted-content.js';
import { sleepAbortable } from '../shared/mcp-service-base.js';
import { zodToToolInputSchema } from '../shared/schemas.js';
import { MAX_SCROLL_NOTCHES, MAX_TYPE_CHARS, MAX_TYPE_DELAY_MS, validateBatchSteps } from './input-adapter.js';

const MAX_BATCH_STEPS = 25;
const MAX_WAIT_MS = 5_000;
const MAX_BATCH_DURATION_MS = 30_000;
export const DESKTOP_INPUT_MAX_GRANT_TTL_MS = 300_000;

const boundsSchema = z.object({
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
});

const displayBoundsSchema = z.object({
  left: z.number().finite(),
  top: z.number().finite(),
  width: z.number().finite().positive(),
  height: z.number().finite().positive(),
});

const desktopCursorPositionSchema = z.object({});

const desktopActElementSchema = z
  .object({
    snapshot_id: z.string().min(1).max(128),
    element_id: z.string().min(1).max(64),
    action: z.enum(['invoke', 'set_value', 'focus']),
    value: z.string().max(2_000).optional(),
    post_tree: z.boolean().default(false),
  })
  .strict();

const desktopHudSchema = z
  .object({
    action: z.enum(['start', 'done', 'hide', 'status']),
  })
  .strict();

const desktopMouseSchema = z.object({
  action: z.enum(['move', 'click', 'double_click', 'down', 'up', 'drag', 'scroll']),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  to_x: z.number().finite().optional(),
  to_y: z.number().finite().optional(),
  button: z.enum(['left', 'right', 'middle']).optional(),
  coordinate_space: z.enum(['screen', 'display', 'normalized', 'normalized_1000', 'image']).optional(),
  display_bounds: displayBoundsSchema.optional(),
  expected_bounds: boundsSchema.optional(),
  steps: z.number().int().min(1).max(50).optional(),
  delta_y: z.number().int().min(-MAX_SCROLL_NOTCHES).max(MAX_SCROLL_NOTCHES).optional(),
  delta_x: z.number().int().min(-MAX_SCROLL_NOTCHES).max(MAX_SCROLL_NOTCHES).optional(),
});

const desktopKeyboardSchema = z.object({
  action: z.enum(['type', 'press', 'hotkey', 'down', 'up']),
  text: z.string().max(MAX_TYPE_CHARS).optional(),
  delay_ms: z.number().int().min(0).max(MAX_TYPE_DELAY_MS).optional(),
  key: z.string().min(1).max(32).optional(),
  modifiers: z
    .array(z.enum(['ctrl', 'control', 'alt', 'shift', 'meta', 'win', 'super', 'cmd']))
    .max(4)
    .optional(),
  x: z.number().finite().optional(),
  y: z.number().finite().optional(),
  coordinate_space: z.enum(['screen', 'display', 'normalized', 'normalized_1000', 'image']).optional(),
  display_bounds: displayBoundsSchema.optional(),
  clear_first: z.boolean().optional(),
  submit: z.boolean().optional(),
  input_method: z.enum(['auto', 'keystrokes', 'paste']).optional(),
  preserve_clipboard: z.boolean().optional(),
});

const desktopWaitSchema = z
  .object({
    seconds: z.number().finite().min(0.1).max(30).default(1),
    return_screenshot: z.boolean().default(true),
    display_index: z.number().int().min(0).optional(),
    monitor: z.string().min(1).max(64).optional(),
  })
  .strict();

const batchStepSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('mouse'),
    action: z.enum(['move', 'click', 'double_click', 'down', 'up', 'drag', 'scroll']),
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
    toX: z.number().finite().optional(),
    toY: z.number().finite().optional(),
    button: z.enum(['left', 'right', 'middle']).optional(),
    coordinateSpace: z.enum(['screen', 'display', 'normalized', 'normalized_1000', 'image']).optional(),
    displayBounds: displayBoundsSchema.optional(),
    expectedBounds: boundsSchema.optional(),
    steps: z.number().int().min(1).max(50).optional(),
    deltaY: z.number().int().min(-MAX_SCROLL_NOTCHES).max(MAX_SCROLL_NOTCHES).optional(),
    deltaX: z.number().int().min(-MAX_SCROLL_NOTCHES).max(MAX_SCROLL_NOTCHES).optional(),
  }),
  z.object({
    kind: z.literal('keyboard'),
    action: z.enum(['type', 'press', 'hotkey', 'down', 'up']),
    text: z.string().max(MAX_TYPE_CHARS).optional(),
    delayMs: z.number().int().min(0).max(MAX_TYPE_DELAY_MS).optional(),
    key: z.string().min(1).max(32).optional(),
    modifiers: z
      .array(z.enum(['ctrl', 'control', 'alt', 'shift', 'meta', 'win', 'super', 'cmd']))
      .max(4)
      .optional(),
    x: z.number().finite().optional(),
    y: z.number().finite().optional(),
    coordinate_space: z.enum(['screen', 'display', 'normalized', 'normalized_1000', 'image']).optional(),
    coordinateSpace: z.enum(['screen', 'display', 'normalized', 'normalized_1000', 'image']).optional(),
    display_bounds: displayBoundsSchema.optional(),
    displayBounds: displayBoundsSchema.optional(),
    clear_first: z.boolean().optional(),
    clearFirst: z.boolean().optional(),
    submit: z.boolean().optional(),
    input_method: z.enum(['auto', 'keystrokes', 'paste']).optional(),
    inputMethod: z.enum(['auto', 'keystrokes', 'paste']).optional(),
    preserve_clipboard: z.boolean().optional(),
    preserveClipboard: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('wait'),
    ms: z.number().int().min(1).max(MAX_WAIT_MS),
  }),
]);

const postScreenshotSchema = z.union([
  z.boolean(),
  z.object({
    screen: z.string().min(1).max(64).optional(),
    format: z.enum(['jpeg', 'png']).optional(),
    maxWidth: z.number().finite().min(320).max(3840).optional(),
    quality: z.number().finite().min(20).max(100).optional(),
    drawCursor: z.boolean().optional(),
    showGrid: z.boolean().optional(),
    skipUnchanged: z.boolean().optional(),
    activeWindowOnly: z.boolean().optional(),
  }),
]);

const desktopInputBatchSchema = z.object({
  steps: z.array(batchStepSchema).min(1).max(MAX_BATCH_STEPS),
  stop_on_error: z.boolean().optional(),
  post_screenshot: postScreenshotSchema.optional(),
});

/**
 * Derives the canonical action class for scoped desktop input approvals.
 *
 * @param {string} toolName
 * @param {Record<string, unknown>} args
 * @returns {string}
 */
function resolveDesktopActionClass(toolName, args) {
  if (toolName === 'desktop_input_batch') return 'batch';
  const raw = String(args?.action ?? '')
    .trim()
    .toLowerCase();
  if (/^[a-z0-9_]+$/.test(raw)) return raw;
  return 'unknown';
}

/**
 * Orders safe, compact metadata before long/redacted fields so the 200-char approval summary
 * always preserves step count, action class, hotkeys/keys, redacted char count, and target screen.
 *
 * @param {string} toolName
 * @param {Record<string, unknown>} args
 * @param {string} actionClass
 * @returns {Record<string, unknown>}
 */
function buildDesktopApprovalArgs(toolName, args, actionClass) {
  if (toolName === 'desktop_input_batch') {
    const steps = Array.isArray(args.steps) ? args.steps : [];
    /** @type {string[]} */
    const shortcuts = [];
    let typedChars = 0;
    for (const rawStep of steps) {
      if (!rawStep || typeof rawStep !== 'object') continue;
      const step = /** @type {Record<string, unknown>} */ (rawStep);
      if (step.kind === 'keyboard') {
        if (step.action === 'type' && typeof step.text === 'string') {
          typedChars += step.text.length;
        } else if (step.action === 'hotkey' && step.key) {
          const mods = Array.isArray(step.modifiers) ? step.modifiers.map(String) : [];
          shortcuts.push([...mods, String(step.key)].join('+'));
        } else if ((step.action === 'press' || step.action === 'down' || step.action === 'up') && step.key) {
          shortcuts.push(String(step.key));
        }
      }
    }
    const postShot =
      args.post_screenshot && typeof args.post_screenshot === 'object'
        ? /** @type {Record<string, unknown>} */ (args.post_screenshot)
        : null;
    const targetScreen = typeof postShot?.screen === 'string' && postShot.screen ? postShot.screen : undefined;
    /** @type {Record<string, unknown>} */
    const ordered = {
      actionClass,
      stepCount: steps.length,
    };
    if (shortcuts.length > 0) ordered.shortcuts = shortcuts;
    if (typedChars > 0) ordered.typedChars = typedChars;
    if (targetScreen) ordered.targetScreen = targetScreen;
    if (args.stop_on_error !== undefined) ordered.stop_on_error = args.stop_on_error;
    if (args.post_screenshot !== undefined) ordered.post_screenshot = args.post_screenshot;
    ordered.steps = args.steps;
    return ordered;
  }

  if (toolName === 'desktop_keyboard') {
    /** @type {Record<string, unknown>} */
    const ordered = { actionClass };
    if (args.action === 'type' && typeof args.text === 'string') {
      ordered.charCount = args.text.length;
    } else if (args.key !== undefined) {
      const mods = Array.isArray(args.modifiers) ? args.modifiers.map(String) : [];
      ordered.shortcut = mods.length > 0 ? [...mods, String(args.key)].join('+') : String(args.key);
    }
    if (Array.isArray(args.modifiers) && args.modifiers.length > 0) {
      ordered.modifiers = args.modifiers;
    }
    if (args.key !== undefined) ordered.key = args.key;
    if (args.delay_ms !== undefined) ordered.delay_ms = args.delay_ms;
    if (args.text !== undefined) ordered.text = args.text;
    return ordered;
  }

  if (toolName === 'desktop_mouse') {
    /** @type {Record<string, unknown>} */
    const ordered = { actionClass };
    if (args.button !== undefined) ordered.button = args.button;
    if (args.coordinate_space !== undefined) ordered.coordinate_space = args.coordinate_space;
    if (args.x !== undefined) ordered.x = args.x;
    if (args.y !== undefined) ordered.y = args.y;
    if (args.to_x !== undefined) ordered.to_x = args.to_x;
    if (args.to_y !== undefined) ordered.to_y = args.to_y;
    if (args.delta_y !== undefined) ordered.delta_y = args.delta_y;
    if (args.display_bounds !== undefined) ordered.display_bounds = args.display_bounds;
    if (args.expected_bounds !== undefined) ordered.expected_bounds = args.expected_bounds;
    if (args.steps !== undefined) ordered.steps = args.steps;
    return ordered;
  }

  if (toolName === 'desktop_act_element') {
    /** @type {Record<string, unknown>} */
    const ordered = {
      actionClass: `element:${String(args.action || 'invoke')}`,
      snapshot_id: args.snapshot_id,
      element_id: args.element_id,
      action: args.action,
    };
    if (typeof args.elementName === 'string') ordered.elementName = args.elementName;
    if (typeof args.role === 'string') ordered.role = args.role;
    if (args.isPassword === true) {
      ordered.warning = 'PASSWORD/SECURE FIELD — explicit operator approval required.';
    }
    if (typeof args.value === 'string') {
      ordered.valueLength = args.value.length;
    }
    return ordered;
  }

  return args;
}

/**
 * Enforces `allowDesktopInput`, optional `ApprovalQueue`, and post-approval TOCTOU re-checks
 * before dispatching any mutating OS desktop input.
 *
 * @param {string} toolName
 * @param {Record<string, unknown>} args
 * @param {Record<string, any>} ctx
 * @param {boolean} isElevated
 * @param {import('./input-adapter.js').DesktopInputAdapter | null} [adapter]
 */
async function enforceDesktopInputGate(toolName, args, ctx, isElevated, adapter = null) {
  const secBefore = ctx.getDesktopSecurity();
  if (secBefore.readOnly) {
    throw new Error(`Tool "${toolName}" is blocked: Local Desktop is in Read-Only mode.`);
  }
  if (!secBefore.allowDesktopInput) {
    throw new Error('Desktop input is disabled in Local Desktop settings (allowDesktopInput is OFF).');
  }

  const requiresExplicitPasswordApproval =
    toolName === 'desktop_act_element' &&
    args.isPassword === true &&
    (args.action === 'set_value' || args.action === 'invoke');

  if (ctx.approvalRequired !== false || requiresExplicitPasswordApproval) {
    if (typeof ctx.requestApproval !== 'function') {
      if (requiresExplicitPasswordApproval) {
        const err = /** @type {Error & { code?: string }} */ (
          new Error(
            'PASSWORD_ELEMENT_BLOCKED: Refusing action on password/secure field without explicit operator approval.'
          )
        );
        err.code = 'PASSWORD_ELEMENT_BLOCKED';
        throw err;
      }
      throw new Error(`Tool "${toolName}" requires operator approval, but approval queue is unavailable.`);
    }
    const actionClass = resolveDesktopActionClass(toolName, args);
    const approvalArgs = buildDesktopApprovalArgs(toolName, args, actionClass);
    const badge = requiresExplicitPasswordApproval
      ? isElevated
        ? 'ADMINISTRATOR · PASSWORD'
        : 'PASSWORD'
      : isElevated
        ? 'ADMINISTRATOR'
        : undefined;
    const decision = await ctx.requestApproval(toolName, approvalArgs, {
      elevated: isElevated,
      badge,
      grantable: !isElevated && !requiresExplicitPasswordApproval,
      scopeKey: `desktop:${toolName}:${actionClass}`,
      maxGrantTtlMs: DESKTOP_INPUT_MAX_GRANT_TTL_MS,
    });
    if (!decision?.approved) {
      throw new Error(`Approval denied for "${toolName}": ${decision?.reason ?? 'Denied'}`);
    }
  }

  // Post-approval TOCTOU re-check
  const secAfter = ctx.getDesktopSecurity();
  if (secAfter.readOnly) {
    throw new Error(`Tool "${toolName}" is blocked: Read-Only mode was enabled while awaiting approval.`);
  }
  if (!secAfter.allowDesktopInput) {
    throw new Error(`Tool "${toolName}" is blocked: Desktop input was disabled while awaiting approval.`);
  }
  if (isElevated && secAfter.allowElevated === false) {
    throw new Error(`Tool "${toolName}" is blocked: Elevated Access was disabled while awaiting approval.`);
  }
  if (!isElevated && adapter?.isElevated) {
    throw new Error(`Tool "${toolName}" is blocked: Desktop input became elevated after non-elevated approval.`);
  }
}

/**
 * Creates the native desktop mouse & keyboard MCP tools for `LocalDesktopService`.
 *
 * @param {{
 *   getAdapter: () => import('./input-adapter.js').DesktopInputAdapter,
 *   getHudController?: () => import('./hud-overlay.js').DesktopHudController | null,
 *   actOnElement?: typeof actOnUiElement,
 *   queryUiTree?: typeof queryOsUiTree,
 *   captureScreen?: (args: Record<string, unknown>, ctx: Record<string, any>) => Promise<Record<string, any>>,
 * }} options
 * @returns {import('../shared/mcp-service-base.js').McpToolEntry[]}
 */
export function createDesktopInputTools(options) {
  const getAdapter = options.getAdapter;
  const getHudController = options.getHudController ?? (() => null);
  const actOnElementFn = options.actOnElement ?? actOnUiElement;
  const queryUiTreeFn = options.queryUiTree ?? queryOsUiTree;
  const captureScreen = options.captureScreen;

  return [
    {
      name: 'desktop_cursor_position',
      category: 'read',
      requiredScope: 'desktop:read',
      readOnlyAllowed: true,
      description:
        'Read the live OS cursor coordinates, virtual desktop bounds, active input backend, and elevation state.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: desktopCursorPositionSchema,
      inputSchema: zodToToolInputSchema(desktopCursorPositionSchema),
      outputSchema: {
        type: 'object',
        properties: {
          x: { type: 'integer' },
          y: { type: 'integer' },
          virtualBounds: { type: 'object' },
          backend: { type: 'string' },
          elevated: { type: 'boolean' },
        },
        required: ['x', 'y', 'virtualBounds', 'backend', 'elevated'],
      },
      handler: async () => {
        return getAdapter().getCursorPosition();
      },
    },
    {
      name: 'desktop_mouse',
      category: 'write',
      requiredScope: 'desktop:write',
      description:
        'Control the native OS mouse cursor (move, click, double_click, down, up, drag, scroll) with screen, display, or normalized coordinates.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      zodSchema: desktopMouseSchema,
      inputSchema: zodToToolInputSchema(desktopMouseSchema),
      handler: async (args, ctx) => {
        const adapter = getAdapter();
        const approvedElevated = adapter.isElevated;
        await enforceDesktopInputGate('desktop_mouse', args, ctx, approvedElevated, adapter);
        invalidateUiTreeCache();
        const res = /** @type {Record<string, any>} */ (
          await adapter.mouse({
            allowElevated: approvedElevated,
            action: /** @type {any} */ (args.action),
            x: typeof args.x === 'number' ? args.x : undefined,
            y: typeof args.y === 'number' ? args.y : undefined,
            toX: typeof args.to_x === 'number' ? args.to_x : undefined,
            toY: typeof args.to_y === 'number' ? args.to_y : undefined,
            button: /** @type {any} */ (args.button),
            coordinateSpace: /** @type {any} */ (args.coordinate_space),
            displayBounds: /** @type {any} */ (args.display_bounds),
            expectedBounds: /** @type {any} */ (args.expected_bounds),
            steps: typeof args.steps === 'number' ? args.steps : undefined,
            deltaX: typeof args.delta_x === 'number' ? args.delta_x : undefined,
            deltaY: typeof args.delta_y === 'number' ? args.delta_y : undefined,
            signal: ctx?.signal,
          })
        );
        if (res?.resumedAfterUserPause && typeof captureScreen === 'function') {
          try {
            const shot = await captureScreen({}, ctx);
            if (shot && typeof shot === 'object') {
              if (shot.__imageBlock) res.__imageBlock = shot.__imageBlock;
              const { __imageBlock: _omit, ...meta } = shot;
              res.postScreenshot = meta;
            }
          } catch (err) {
            res.postScreenshotError = err instanceof Error ? err.message : String(err);
          }
        }
        return res;
      },
    },
    {
      name: 'desktop_keyboard',
      category: 'write',
      requiredScope: 'desktop:write',
      description:
        'Inject native OS keyboard input (type Unicode text, press/down/up keys, or invoke hotkeys while blocking Win+L and Ctrl+Alt+Del).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      zodSchema: desktopKeyboardSchema,
      inputSchema: zodToToolInputSchema(desktopKeyboardSchema),
      handler: async (args, ctx) => {
        const adapter = getAdapter();
        const approvedElevated = adapter.isElevated;
        await enforceDesktopInputGate('desktop_keyboard', args, ctx, approvedElevated, adapter);
        invalidateUiTreeCache();
        return adapter.keyboard({
          allowElevated: approvedElevated,
          action: /** @type {any} */ (args.action),
          text: typeof args.text === 'string' ? args.text : undefined,
          delayMs: typeof args.delay_ms === 'number' ? args.delay_ms : undefined,
          key: typeof args.key === 'string' ? args.key : undefined,
          modifiers: Array.isArray(args.modifiers) ? args.modifiers.map(String) : undefined,
          x: typeof args.x === 'number' ? args.x : undefined,
          y: typeof args.y === 'number' ? args.y : undefined,
          coordinateSpace: /** @type {any} */ (args.coordinate_space),
          displayBounds: /** @type {any} */ (args.display_bounds),
          clearFirst: args.clear_first === true,
          submit: args.submit === true,
          inputMethod: /** @type {any} */ (args.input_method),
          preserveClipboard: typeof args.preserve_clipboard === 'boolean' ? args.preserve_clipboard : undefined,
          signal: ctx?.signal,
        });
      },
    },
    {
      name: 'desktop_input_batch',
      category: 'write',
      requiredScope: 'desktop:write',
      description:
        'Run up to 25 sequential mouse, keyboard, and wait steps under a single batched approval with physical takeover detection and per-step error capture.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      zodSchema: desktopInputBatchSchema,
      inputSchema: zodToToolInputSchema(desktopInputBatchSchema),
      handler: async (args, ctx) => {
        const adapter = getAdapter();
        const steps = Array.isArray(args.steps) ? args.steps : [];
        const stopOnError = args.stop_on_error !== false;
        const approvedElevated = adapter.isElevated;

        // Pre-flight validation BEFORE operator approval so invalid/blocked batches never prompt.
        const safetyCfg = adapter.getSafetyConfig();
        validateBatchSteps(steps, {
          blockAltF4: safetyCfg.blockAltF4,
          hasCaptureViewport: Boolean(adapter.getLastCaptureViewport()),
        });

        await enforceDesktopInputGate('desktop_input_batch', args, ctx, approvedElevated, adapter);

        const startedAt = Date.now();
        /** @type {Array<{ index: number, kind: string, ok: boolean, result?: unknown, error?: string }>} */
        const results = [];
        /** @type {{ x: number, y: number } | null} */
        let lastExpectedPos = null;
        let resumedAfterUserPause = false;
        let totalPausedMs = 0;

        invalidateUiTreeCache();
        await adapter.runBatch(
          async (batchApi) => {
            for (let i = 0; i < steps.length; i += 1) {
              if (ctx?.signal?.aborted) {
                results.push({ index: i, kind: String(steps[i]?.kind ?? ''), ok: false, error: 'Batch aborted.' });
                break;
              }
              if (Date.now() - startedAt > MAX_BATCH_DURATION_MS) {
                results.push({
                  index: i,
                  kind: String(steps[i]?.kind ?? ''),
                  ok: false,
                  error: `Batch exceeded maximum duration of ${MAX_BATCH_DURATION_MS} ms.`,
                });
                break;
              }
              const liveSec = ctx?.getDesktopSecurity?.();
              if (
                liveSec?.readOnly ||
                liveSec?.allowDesktopInput === false ||
                (!approvedElevated && adapter.isElevated) ||
                (approvedElevated && liveSec?.allowElevated === false)
              ) {
                results.push({
                  index: i,
                  kind: String(steps[i]?.kind ?? ''),
                  ok: false,
                  error: 'Batch halted: Local Desktop security policy revoked input permission mid-batch.',
                });
                break;
              }
              const step = steps[i];
              try {
                if (lastExpectedPos) {
                  const takeoverRes = await batchApi.checkTakeover(lastExpectedPos.x, lastExpectedPos.y, ctx?.signal);
                  if (takeoverRes?.resumedAfterUserPause) {
                    resumedAfterUserPause = true;
                    totalPausedMs += takeoverRes.pausedMs ?? 0;
                  }
                }
                if (step.kind === 'wait') {
                  const ms = Math.min(MAX_WAIT_MS, Math.max(1, Math.trunc(step.ms)));
                  const waitEnd = Date.now() + ms;
                  while (Date.now() < waitEnd) {
                    if (ctx?.signal?.aborted) throw new Error('Wait step aborted.');
                    await batchApi.checkEscapeKillSwitch();
                    const chunk = Math.min(25, Math.max(1, waitEnd - Date.now()));
                    await sleepAbortable(chunk, ctx?.signal);
                  }
                  results.push({ index: i, kind: 'wait', ok: true, result: { waitedMs: ms } });
                } else if (step.kind === 'mouse') {
                  const res = await batchApi.mouse({ ...step, signal: ctx?.signal });
                  if (typeof res.x === 'number' && typeof res.y === 'number') {
                    lastExpectedPos = { x: res.x, y: res.y };
                  } else {
                    const dragTo = /** @type {{ x?: number, y?: number } | undefined} */ (
                      /** @type {Record<string, unknown>} */ (res)?.to
                    );
                    if (dragTo && typeof dragTo.x === 'number' && typeof dragTo.y === 'number') {
                      lastExpectedPos = { x: dragTo.x, y: dragTo.y };
                    }
                  }
                  results.push({ index: i, kind: 'mouse', ok: true, result: res });
                } else if (step.kind === 'keyboard') {
                  const res = await batchApi.keyboard({
                    ...step,
                    delayMs: step.delay_ms ?? step.delayMs,
                    coordinateSpace: step.coordinate_space ?? step.coordinateSpace,
                    displayBounds: step.display_bounds ?? step.displayBounds,
                    clearFirst: step.clear_first === true || step.clearFirst === true,
                    submit: step.submit === true,
                    inputMethod: step.input_method ?? step.inputMethod,
                    preserveClipboard:
                      typeof step.preserve_clipboard === 'boolean' ? step.preserve_clipboard : step.preserveClipboard,
                    signal: ctx?.signal,
                  });
                  results.push({ index: i, kind: 'keyboard', ok: true, result: res });
                }
              } catch (err) {
                const errMsg = err instanceof Error ? err.message : String(err);
                results.push({
                  index: i,
                  kind: String(step?.kind ?? ''),
                  ok: false,
                  error: errMsg,
                });
                const isKillSwitch =
                  /PHYSICAL_TAKEOVER|USER_TOOK_OVER|KILL_SWITCH|USER_ESCAPED|FAILSAFE_CORNER|RATE_LIMIT_EXCEEDED|corner|aborted/i.test(
                    errMsg
                  );
                if (stopOnError || isKillSwitch) break;
              }
            }
          },
          { allowElevated: approvedElevated }
        );

        const completed = results.filter((r) => r.ok).length;
        const failed = results.length - completed;
        /** @type {Record<string, unknown>} */
        const payload = {
          ok: failed === 0 && results.length === steps.length,
          totalSteps: steps.length,
          completed,
          failed,
          elevated: adapter.isElevated,
          ...(resumedAfterUserPause ? { resumedAfterUserPause: true, pausedMs: totalPausedMs } : {}),
          results,
        };

        if ((args.post_screenshot || resumedAfterUserPause) && typeof captureScreen === 'function') {
          try {
            const shotArgs =
              typeof args.post_screenshot === 'object'
                ? { skip_unchanged: true, ...args.post_screenshot }
                : { skip_unchanged: true, draw_cursor: true };
            const shot = await captureScreen(shotArgs, ctx);
            if (shot && typeof shot === 'object') {
              if (shot.__imageBlock) {
                payload.__imageBlock = shot.__imageBlock;
              }
              const { __imageBlock: _omit, ...meta } = shot;
              payload.postScreenshot = meta;
            }
          } catch (err) {
            payload.postScreenshotError = err instanceof Error ? err.message : String(err);
          }
        }

        return payload;
      },
    },
    {
      name: 'desktop_hud',
      category: 'read',
      requiredScope: 'desktop:read',
      readOnlyAllowed: true,
      description: 'Control or inspect the Local Desktop co-driving HUD overlay (start, done, hide, status).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: desktopHudSchema,
      inputSchema: zodToToolInputSchema(desktopHudSchema),
      outputSchema: {
        type: 'object',
        properties: {
          state: { type: 'string' },
          supported: { type: 'boolean' },
          platform: { type: 'string' },
          enabled: { type: 'boolean' },
          visible: { type: 'boolean' },
          pausedSecondsRemaining: { type: ['integer', 'null'] },
          escaped: { type: 'boolean' },
        },
        required: ['state', 'supported', 'platform', 'enabled', 'visible', 'escaped'],
      },
      handler: async (args) => {
        const hud = getHudController();
        if (!hud) {
          return {
            state: 'idle',
            supported: false,
            platform: process.platform,
            enabled: false,
            visible: false,
            pausedSecondsRemaining: null,
            escaped: false,
          };
        }
        const action = String(args.action);
        if (action === 'start') {
          hud.resetEscape();
          hud.setState('active');
        } else if (action === 'done') {
          hud.setState('done');
        } else if (action === 'hide') {
          hud.setState('idle');
        }
        const st = hud.getStatus();
        return {
          state: st.state,
          supported: st.supported,
          platform: process.platform,
          enabled: st.enabled,
          visible: st.active,
          pausedSecondsRemaining: st.pausedSecondsRemaining,
          escaped: st.escaped,
        };
      },
    },
    {
      name: 'desktop_act_element',
      category: 'write',
      requiredScope: 'desktop:write',
      readOnlyAllowed: false,
      description:
        'Act on a UI element by snapshot_id and element_id (invoke, set_value, focus) without moving the mouse.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
      zodSchema: desktopActElementSchema,
      inputSchema: zodToToolInputSchema(desktopActElementSchema),
      outputSchema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          backend: { type: 'string' },
          action: { type: 'string' },
          elementId: { type: 'string' },
          elementName: { type: 'string' },
          role: { type: 'string' },
          isPassword: { type: 'boolean' },
          valueLength: { type: 'integer' },
          postTree: { type: 'object' },
          postTreeText: { type: 'string' },
        },
        required: ['ok', 'backend', 'action', 'elementId', 'elementName', 'role'],
      },
      handler: async (args, ctx) => {
        const snapshotId = String(args.snapshot_id);
        const elementId = String(args.element_id);
        const action = /** @type {'invoke' | 'set_value' | 'focus'} */ (args.action);
        const value = typeof args.value === 'string' ? args.value : undefined;
        if (action === 'set_value' && typeof value !== 'string') {
          throw new Error('value is required when action is "set_value".');
        }
        const adapter = getAdapter();
        const { ref } = resolveUiElementRef(snapshotId, elementId);
        await enforceDesktopInputGate(
          'desktop_act_element',
          {
            snapshot_id: snapshotId,
            element_id: elementId,
            action,
            elementName: ref.name,
            role: ref.role,
            isPassword: ref.isPassword,
            ...(typeof value === 'string' ? { value } : {}),
          },
          ctx,
          adapter.isElevated,
          adapter
        );

        const result = await actOnElementFn({
          snapshotId,
          elementId,
          action,
          value,
          allowPasswordAction: true,
          signal: ctx?.signal,
        });

        /** @type {Record<string, unknown>} */
        const payload = { ...result };
        if (args.post_tree === true) {
          const postTree = await queryUiTreeFn({ includeBounds: true, signal: ctx?.signal, useCache: false });
          payload.postTree = postTree;
          const nonce = createSessionNonce();
          payload.postTreeText = wrapUntrustedContent(JSON.stringify(postTree.nodes ?? []), {
            nonce,
            source: 'desktop-ui-tree',
          });
        }
        return payload;
      },
    },
    {
      name: 'desktop_wait',
      category: 'read',
      requiredScope: 'desktop:read',
      readOnlyAllowed: true,
      description:
        'Wait for a bounded duration in ESC-interruptible slices and optionally capture a deduplicated screenshot.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      zodSchema: desktopWaitSchema,
      inputSchema: zodToToolInputSchema(desktopWaitSchema),
      outputSchema: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          waitedMs: { type: 'integer' },
          interrupted: { type: 'boolean' },
          reason: { type: 'string' },
          unchanged: { type: 'boolean' },
          screenshot: { type: 'object' },
        },
        required: ['ok', 'waitedMs', 'interrupted'],
      },
      handler: async (args, ctx) => {
        const adapter = getAdapter();
        const totalMs = Math.round(Math.min(30, Math.max(0.1, Number(args.seconds ?? 1))) * 1000);
        const sliceMs = 200;
        const startedAt = Date.now();
        let interrupted = false;
        /** @type {string | undefined} */
        let reason;

        while (Date.now() - startedAt < totalMs) {
          if (ctx?.signal?.aborted) {
            interrupted = true;
            reason = 'aborted';
            break;
          }
          try {
            await adapter.checkEscapeKillSwitch();
          } catch (err) {
            interrupted = true;
            reason = err instanceof Error ? err.message : String(err);
            break;
          }
          const hudStatus = getHudController()?.getStatus?.();
          if (hudStatus?.state === 'paused') {
            interrupted = true;
            reason = 'USER_PAUSED';
            break;
          }
          const remaining = totalMs - (Date.now() - startedAt);
          if (remaining <= 0) break;
          try {
            await sleepAbortable(Math.min(sliceMs, remaining), ctx?.signal);
          } catch {
            interrupted = true;
            reason = 'aborted';
            break;
          }
        }

        const waitedMs = Date.now() - startedAt;
        /** @type {Record<string, unknown>} */
        const payload = {
          ok: !interrupted,
          waitedMs,
          interrupted,
          ...(reason ? { reason } : {}),
        };

        if (!interrupted && args.return_screenshot !== false && typeof captureScreen === 'function') {
          try {
            /** @type {Record<string, unknown>} */
            const shotArgs = { skip_unchanged: true };
            if (typeof args.display_index === 'number') shotArgs.display_index = args.display_index;
            if (typeof args.monitor === 'string' && args.monitor) shotArgs.monitor = args.monitor;
            const shot = await captureScreen(shotArgs, ctx);
            if (shot && typeof shot === 'object') {
              if (shot.__imageBlock) {
                payload.__imageBlock = shot.__imageBlock;
              }
              const { __imageBlock: _omit, ...meta } = shot;
              payload.screenshot = meta;
              if (meta.unchanged === true) payload.unchanged = true;
            }
          } catch (err) {
            payload.screenshotError = err instanceof Error ? err.message : String(err);
          }
        }

        return payload;
      },
    },
  ];
}
