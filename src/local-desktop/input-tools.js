// @ts-check
import { z } from 'zod';
import { zodToToolInputSchema } from '../shared/schemas.js';
import { MAX_SCROLL_NOTCHES, MAX_TYPE_CHARS, MAX_TYPE_DELAY_MS, validateBatchSteps } from './input-adapter.js';

const MAX_BATCH_STEPS = 25;
const MAX_WAIT_MS = 5_000;
const MAX_BATCH_DURATION_MS = 30_000;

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

const desktopMouseSchema = z.object({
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
});

const desktopKeyboardSchema = z.object({
  action: z.enum(['type', 'press', 'hotkey', 'down', 'up']),
  text: z.string().max(MAX_TYPE_CHARS).optional(),
  delayMs: z.number().int().min(0).max(MAX_TYPE_DELAY_MS).optional(),
  key: z.string().min(1).max(32).optional(),
  modifiers: z
    .array(z.enum(['ctrl', 'control', 'alt', 'shift', 'meta', 'win', 'super', 'cmd']))
    .max(4)
    .optional(),
});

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
  stopOnError: z.boolean().optional(),
  postScreenshot: postScreenshotSchema.optional(),
});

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

  if (ctx.approvalRequired !== false) {
    if (typeof ctx.requestApproval !== 'function') {
      throw new Error(`Tool "${toolName}" requires operator approval, but approval queue is unavailable.`);
    }
    const decision = await ctx.requestApproval(toolName, args, {
      elevated: isElevated,
      badge: isElevated ? 'ADMINISTRATOR' : undefined,
      grantable: !isElevated,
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
 *   captureScreen?: (args: Record<string, unknown>, ctx: Record<string, any>) => Promise<Record<string, any>>,
 * }} options
 * @returns {import('../shared/mcp-service-base.js').McpToolEntry[]}
 */
export function createDesktopInputTools(options) {
  const getAdapter = options.getAdapter;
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
        return adapter.mouse({
          allowElevated: approvedElevated,
          action: /** @type {any} */ (args.action),
          x: typeof args.x === 'number' ? args.x : undefined,
          y: typeof args.y === 'number' ? args.y : undefined,
          toX: typeof args.toX === 'number' ? args.toX : undefined,
          toY: typeof args.toY === 'number' ? args.toY : undefined,
          button: /** @type {any} */ (args.button),
          coordinateSpace: /** @type {any} */ (args.coordinateSpace),
          displayBounds: /** @type {any} */ (args.displayBounds),
          expectedBounds: /** @type {any} */ (args.expectedBounds),
          steps: typeof args.steps === 'number' ? args.steps : undefined,
          deltaY: typeof args.deltaY === 'number' ? args.deltaY : undefined,
          signal: ctx?.signal,
        });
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
        return adapter.keyboard({
          allowElevated: approvedElevated,
          action: /** @type {any} */ (args.action),
          text: typeof args.text === 'string' ? args.text : undefined,
          delayMs: typeof args.delayMs === 'number' ? args.delayMs : undefined,
          key: typeof args.key === 'string' ? args.key : undefined,
          modifiers: Array.isArray(args.modifiers) ? args.modifiers.map(String) : undefined,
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
        const stopOnError = args.stopOnError !== false;
        const approvedElevated = adapter.isElevated;
        await enforceDesktopInputGate('desktop_input_batch', args, ctx, approvedElevated, adapter);

        // Pre-flight validation before step 0 runs so invalid later steps never cause partial side effects.
        const safetyCfg = adapter.getSafetyConfig();
        validateBatchSteps(steps, {
          blockAltF4: safetyCfg.blockAltF4,
          hasCaptureViewport: Boolean(adapter.getLastCaptureViewport()),
        });

        const startedAt = Date.now();
        /** @type {Array<{ index: number, kind: string, ok: boolean, result?: unknown, error?: string }>} */
        const results = [];
        /** @type {{ x: number, y: number } | null} */
        let lastExpectedPos = null;

        await adapter.runBatch(async (batchApi) => {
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
                await batchApi.checkTakeover(lastExpectedPos.x, lastExpectedPos.y);
              }
              if (step.kind === 'wait') {
                const ms = Math.min(MAX_WAIT_MS, Math.max(1, Math.trunc(step.ms)));
                const waitEnd = Date.now() + ms;
                while (Date.now() < waitEnd) {
                  if (ctx?.signal?.aborted) throw new Error('Wait step aborted.');
                  await batchApi.checkEscapeKillSwitch();
                  const chunk = Math.min(25, Math.max(1, waitEnd - Date.now()));
                  await new Promise((resolve, reject) => {
                    const timer = setTimeout(() => {
                      ctx?.signal?.removeEventListener('abort', onAbort);
                      resolve(undefined);
                    }, chunk);
                    const onAbort = () => {
                      clearTimeout(timer);
                      reject(new Error('Wait step aborted.'));
                    };
                    ctx?.signal?.addEventListener('abort', onAbort, { once: true });
                  });
                }
                results.push({ index: i, kind: 'wait', ok: true, result: { waitedMs: ms } });
              } else if (step.kind === 'mouse') {
                const res = await batchApi.mouse({ ...step, signal: ctx?.signal });
                if (typeof res.x === 'number' && typeof res.y === 'number') {
                  lastExpectedPos = { x: res.x, y: res.y };
                } else if (res.to && typeof res.to.x === 'number' && typeof res.to.y === 'number') {
                  lastExpectedPos = { x: res.to.x, y: res.to.y };
                }
                results.push({ index: i, kind: 'mouse', ok: true, result: res });
              } else if (step.kind === 'keyboard') {
                const res = await batchApi.keyboard({ ...step, signal: ctx?.signal });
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
                /PHYSICAL_TAKEOVER|KILL_SWITCH|USER_ESCAPED|FAILSAFE_CORNER|RATE_LIMIT_EXCEEDED|corner|aborted/i.test(
                  errMsg
                );
              if (stopOnError || isKillSwitch) break;
            }
          }
        });

        const completed = results.filter((r) => r.ok).length;
        const failed = results.length - completed;
        /** @type {Record<string, unknown>} */
        const payload = {
          ok: failed === 0 && results.length === steps.length,
          totalSteps: steps.length,
          completed,
          failed,
          elevated: adapter.isElevated,
          results,
        };

        if (args.postScreenshot && typeof captureScreen === 'function') {
          try {
            const shotArgs =
              typeof args.postScreenshot === 'object'
                ? { skipUnchanged: true, ...args.postScreenshot }
                : { skipUnchanged: true, drawCursor: true };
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
  ];
}
