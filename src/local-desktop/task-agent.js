// @ts-check
import crypto from 'node:crypto';
import { z } from 'zod';
import { inspectMeshCentralWebCert } from '../../scripts/setup-meshcentral.mjs';
import { formatApprovalArgsSummary } from '../shared/audit-log.js';
import { raceAbort, sleepAbortable } from '../shared/mcp-service-base.js';
import { FrameDeduplicator } from '../shared/perf.js';
import { zodToToolInputSchema } from '../shared/schemas.js';
import { DEFAULT_MESHCENTRAL_SETTINGS, mergeMeshCentralSettings } from '../shared/settings-store.js';
import {
  createDeadlineController,
  parseJsonFromLlmText,
  runSingleLlmTurn,
  runVisionActionLoop,
  sanitizeToolOutputForLlm,
} from '../shared/task-agent-runner.js';
import { redactMeshCentralLog } from './meshcentral-manager.js';

const WATCH_FRAME_DEDUP = new FrameDeduplicator(16);
const SAFETY_GUARDRAIL_ERR_RE =
  /kill-switch|\bESC\b|USER_ESCAPED|failsafe|takeover|aborted|RATE_LIMIT_EXCEEDED|rate limit/i;

const DesktopMouseActionSchema = z
  .object({
    kind: z.literal('mouse'),
    action: z.enum(['click', 'double_click', 'right_click', 'move', 'scroll']),
    x: z.number().finite().min(0).max(1000).optional(),
    y: z.number().finite().min(0).max(1000).optional(),
    button: z.enum(['left', 'right', 'middle']).optional(),
    deltaY: z.number().finite().min(-100).max(100).optional(),
  })
  .strict();

const DesktopKeyboardActionSchema = z
  .object({
    kind: z.literal('keyboard'),
    action: z.enum(['type', 'press', 'hotkey']),
    text: z.string().max(2000).optional(),
    key: z.string().trim().min(1).max(64).optional(),
    modifiers: z.array(z.string().trim().min(1).max(32)).max(4).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (val.action === 'type' && typeof val.text !== 'string') {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'text is required for keyboard type action.' });
    }
    if ((val.action === 'press' || val.action === 'hotkey') && !val.key) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'key is required for keyboard press/hotkey action.' });
    }
  });

const DesktopWaitActionSchema = z
  .object({
    kind: z.literal('wait'),
    ms: z.number().finite().min(50).max(5000).optional(),
  })
  .strict();

const DesktopVisionActionSchema = z.discriminatedUnion('kind', [
  DesktopMouseActionSchema,
  DesktopKeyboardActionSchema,
  DesktopWaitActionSchema,
]);

const DesktopLlmResponseSchema = z.discriminatedUnion('status', [
  z
    .object({
      status: z.literal('done'),
      summary: z.string().max(2000).optional(),
    })
    .strict(),
  z
    .object({
      status: z.literal('blocked'),
      reason: z.string().max(2000).optional(),
    })
    .strict(),
  z
    .object({
      status: z.literal('fail'),
      reason: z.string().max(2000).optional(),
      summary: z.string().max(2000).optional(),
    })
    .strict(),
  z
    .object({
      status: z.literal('act'),
      thought: z.string().max(500).optional(),
      action: DesktopVisionActionSchema,
    })
    .strict(),
]);

const RunDesktopTaskArgsSchema = z
  .object({
    goal: z
      .string()
      .trim()
      .min(1)
      .max(1000)
      .describe('Goal to accomplish on the desktop using visual screenshots and mouse/keyboard input.'),
    screen: z.string().trim().min(1).max(64).describe('Optional display ID from screen_displays.').optional(),
    maxSteps: z
      .number()
      .int()
      .min(1)
      .max(25)
      .describe('Maximum observe-act steps before stopping (default: 10, max: 25).')
      .optional(),
    stepDelayMs: z
      .number()
      .int()
      .min(100)
      .max(5000)
      .describe('Delay in ms after each action before taking the next screenshot (default: 400).')
      .optional(),
    maxWidth: z
      .number()
      .finite()
      .min(640)
      .max(1920)
      .describe('Screenshot max width sent to the vision model (default: 1280).')
      .optional(),
  })
  .strict();

const AnalyzeScreenArgsSchema = z.object({
  question: z.string().trim().min(1).describe('What to inspect, read, or verify on the screen.'),
  screen: z.string().trim().min(1).max(64).describe('Optional display ID from screen_displays.').optional(),
  maxWidth: z.number().finite().min(320).max(3840).describe('Optional screenshot max width (320-3840).').optional(),
  quality: z.number().finite().min(20).max(100).describe('Optional JPEG quality (20-100).').optional(),
});

const WatchScreenArgsSchema = z.object({
  condition: z.string().trim().min(1).describe('Visual condition to wait for (e.g. "installer finished").'),
  screen: z.string().trim().min(1).max(64).describe('Optional display ID.').optional(),
  timeoutMs: z.number().int().min(1500).max(600_000).describe('Watch timeout in ms.').optional(),
  intervalMs: z.number().int().min(1500).max(30_000).describe('Capture interval in ms.').optional(),
});

const ClipboardTransformArgsSchema = z.object({
  instruction: z.string().trim().min(1).describe('Transformation instruction (e.g. "Convert CSV to JSON").'),
  writeBack: z
    .boolean()
    .describe('Write the transformed result back to the clipboard when not Read-Only (default: false).')
    .optional(),
});

const GuidedHandoffArgsSchema = z
  .object({
    context: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .describe('Optional hint about what the agent was attempting when blocked.')
      .optional(),
    screen: z.string().trim().min(1).max(64).describe('Optional display ID from screen_displays.').optional(),
    durationMinutes: z
      .number()
      .int()
      .min(5)
      .max(60)
      .describe('Short-lived handoff duration in minutes (5–60, default: 15).')
      .optional(),
    interactive: z.boolean().describe('Allow mouse/keyboard control (default: true; false = view-only).').optional(),
    fileSharing: z
      .boolean()
      .describe('Allow file transfer alongside desktop (default: false for least privilege).')
      .optional(),
  })
  .strict();

const DiagnoseArgsSchema = z
  .object({
    question: z
      .string()
      .trim()
      .min(1)
      .max(300)
      .describe(
        'Optional focus question (default: "Diagnose MeshCentral health, agent connectivity, and TLS status.").'
      )
      .optional(),
  })
  .strict();

/**
 * Extracts explicit physical display bounds from a `screen_capture` result viewport
 * (falling back to `displayBounds` when present, or `undefined` to let the adapter fall back).
 *
 * @param {Record<string, any> | null | undefined} shot
 * @returns {{ left: number, top: number, width: number, height: number } | undefined}
 */
function extractCaptureDisplayBounds(shot) {
  const vp = shot?.viewport;
  if (
    vp &&
    Number.isFinite(vp.physicalLeft) &&
    Number.isFinite(vp.physicalTop) &&
    Number.isFinite(vp.physicalWidth) &&
    Number.isFinite(vp.physicalHeight) &&
    vp.physicalWidth > 0 &&
    vp.physicalHeight > 0
  ) {
    return {
      left: vp.physicalLeft,
      top: vp.physicalTop,
      width: vp.physicalWidth,
      height: vp.physicalHeight,
    };
  }
  const db = shot?.displayBounds;
  if (
    db &&
    Number.isFinite(db.left) &&
    Number.isFinite(db.top) &&
    Number.isFinite(db.width) &&
    Number.isFinite(db.height) &&
    db.width > 0 &&
    db.height > 0
  ) {
    return { left: db.left, top: db.top, width: db.width, height: db.height };
  }
  return undefined;
}

/**
 * Creates `desktop_analyze_screen`, `desktop_watch_screen`, `clipboard_transform`,
 * `remote_desktop_guided_handoff`, and `remote_desktop_diagnose` Task Agent tools.
 *
 * @param {{
 *   getLlmRouter: () => import('../shared/llm-providers.js').LlmProviderRouter | null,
 *   getTaskAgentSettings: () => import('../shared/settings-store.js').TaskAgentSettings,
 *   getReadOnly: () => boolean,
 *   getDisabledTools?: () => Set<string>,
 *   getToolsMap: () => Map<string, import('../shared/mcp-service-base.js').McpToolEntry>,
 *   buildContext: (signal?: AbortSignal) => Record<string, unknown>,
 *   getMeshCentralManager?: () => import('./meshcentral-manager.js').MeshCentralManager | null,
 *   getMeshCtrlClient?: () => import('./meshctrl-client.js').MeshCtrlClient | null,
 *   getMeshCentralSettings?: () => import('../shared/settings-store.js').MeshCentralSettings,
 *   getTelemetry?: () => import('../shared/telemetry.js').TelemetryTracker | null,
 *   getInputAdapter?: () => import('./input-adapter.js').DesktopInputAdapter | null,
 *   getHudController?: () => import('./hud-overlay.js').DesktopHudController | null,
 * }} deps
 * @returns {import('../shared/mcp-service-base.js').McpToolEntry[]}
 */
export function createDesktopTaskAgentTools(deps) {
  return [
    {
      name: 'desktop_analyze_screen',
      category: 'read',
      requiredScope: 'desktop:read',
      isTaskAgentTool: true,
      description:
        'Captures a compressed display screenshot and uses a vision-capable Task Agent LLM to answer a question or extract text/UI state without returning raw image bytes.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: zodToToolInputSchema(AnalyzeScreenArgsSchema),
      zodSchema: AnalyzeScreenArgsSchema,
      handler: async (args, ctx) => {
        const llmRouter = deps.getLlmRouter();
        if (!llmRouter) throw new Error('Task Agent LLM router is not configured.');
        const question = typeof args.question === 'string' ? args.question.trim() : '';
        if (!question) throw new Error('question is required.');

        const ta = deps.getTaskAgentSettings();
        const disabled = deps.getDisabledTools?.();
        if (disabled?.has('screen_capture')) {
          throw new Error('Tool "screen_capture" is disabled in Desktop settings.');
        }
        const toolsMap = deps.getToolsMap();
        const captureTool = toolsMap.get('screen_capture');
        const activeWinTool = disabled?.has('active_window') ? null : toolsMap.get('active_window');
        if (!captureTool) throw new Error('screen_capture tool is not registered.');

        const toolCtx = deps.buildContext(ctx?.signal);
        const analyzeCapture = Promise.all([
          captureTool.handler(
            {
              ...(args.screen !== undefined ? { screen: args.screen } : {}),
              format: 'jpeg',
              ...(args.maxWidth !== undefined ? { maxWidth: args.maxWidth } : {}),
              ...(args.quality !== undefined ? { quality: args.quality } : {}),
            },
            toolCtx
          ),
          activeWinTool ? activeWinTool.handler({}, toolCtx).catch(() => null) : Promise.resolve(null),
        ]);
        const [captureRes, activeWinRes] = await (ctx?.signal ? raceAbort(analyzeCapture, ctx.signal) : analyzeCapture);

        const img = /** @type {{ data?: string, mimeType?: string } | undefined} */ (
          /** @type {Record<string, unknown>} */ (captureRes)?.__imageBlock
        );
        if (!img?.data) throw new Error('screen_capture did not return image data.');

        const activeWindowText = activeWinRes ? `\nActive window: ${sanitizeToolOutputForLlm(activeWinRes, 1000)}` : '';
        const resp = await runSingleLlmTurn({
          llmRouter,
          serviceId: 'desktop',
          telemetry: deps.getTelemetry?.() ?? null,
          systemPrompt:
            'You analyze desktop screenshots for an MCP client. Be concise, factual, and quote visible UI text/errors accurately.',
          userPrompt: `${question}${activeWindowText}`,
          imageBase64: img.data,
          imageMimeType: img.mimeType || 'image/jpeg',
          preferVision: true,
          timeoutMs: ta.timeoutMs,
          signal: ctx?.signal,
        });

        return {
          answer: resp.text.trim(),
          activeWindow: activeWinRes,
          providerId: resp.providerId,
          model: resp.model,
        };
      },
    },
    {
      name: 'desktop_watch_screen',
      category: 'read',
      requiredScope: 'desktop:read',
      isTaskAgentTool: true,
      description:
        'Periodically captures the screen and uses a vision-capable Task Agent LLM to wait until a visual condition occurs or timeout expires.',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      inputSchema: zodToToolInputSchema(WatchScreenArgsSchema),
      zodSchema: WatchScreenArgsSchema,
      handler: async (args, ctx) => {
        const llmRouter = deps.getLlmRouter();
        if (!llmRouter) throw new Error('Task Agent LLM router is not configured.');
        const condition = typeof args.condition === 'string' ? args.condition.trim() : '';
        if (!condition) throw new Error('condition is required.');

        const ta = deps.getTaskAgentSettings();
        const disabled = deps.getDisabledTools?.();
        if (disabled?.has('screen_capture')) {
          throw new Error('Tool "screen_capture" is disabled in Desktop settings.');
        }
        const toolsMap = deps.getToolsMap();
        const captureTool = toolsMap.get('screen_capture');
        const activeWinTool = disabled?.has('active_window') ? null : toolsMap.get('active_window');
        if (!captureTool) throw new Error('screen_capture tool is not registered.');

        const rawMaxWait = Number(args.timeoutMs ?? ta.timeoutMs);
        const maxWait = Math.min(ta.timeoutMs, Math.max(1500, Number.isFinite(rawMaxWait) ? rawMaxWait : ta.timeoutMs));
        const rawInterval = Number(args.intervalMs ?? 3000);
        const intervalMs = Math.max(1500, Math.min(30_000, Number.isFinite(rawInterval) ? rawInterval : 3000));
        const startedAt = Date.now();
        let lastObservation = '';
        let lastActiveWin = null;
        const watchKey = `desktop:${String(args.screen ?? 'default')}:${startedAt}:${crypto.randomUUID()}`;

        while (Date.now() - startedAt < maxWait) {
          const toolCtx = deps.buildContext(ctx?.signal);
          const watchCapture = Promise.all([
            captureTool.handler(
              { ...(args.screen !== undefined ? { screen: args.screen } : {}), format: 'jpeg' },
              toolCtx
            ),
            activeWinTool ? activeWinTool.handler({}, toolCtx).catch(() => null) : Promise.resolve(null),
          ]);
          const [captureRes, activeWinRes] = await (ctx?.signal ? raceAbort(watchCapture, ctx.signal) : watchCapture);
          lastActiveWin = activeWinRes;
          const img = /** @type {{ data?: string, mimeType?: string } | undefined} */ (
            /** @type {Record<string, unknown>} */ (captureRes)?.__imageBlock
          );
          if (!img?.data) throw new Error('screen_capture did not return image data.');
          if (!WATCH_FRAME_DEDUP.check(watchKey, img.data).changed) {
            await sleepAbortable(Math.min(intervalMs, Math.max(0, maxWait - (Date.now() - startedAt))), ctx?.signal);
            continue;
          }

          const resp = await runSingleLlmTurn({
            llmRouter,
            serviceId: 'desktop',
            telemetry: deps.getTelemetry?.() ?? null,
            systemPrompt:
              'You watch desktop screenshots for a condition. Respond with JSON only: {"matched": boolean, "observation": string}.',
            userPrompt: `Condition: ${condition}`,
            imageBase64: img.data,
            imageMimeType: img.mimeType || 'image/jpeg',
            preferVision: true,
            timeoutMs: Math.min(ta.llmTimeoutMs, Math.max(1500, maxWait - (Date.now() - startedAt))),
            signal: ctx?.signal,
          });
          const parsed = parseJsonFromLlmText(resp.text);
          if (parsed) {
            lastObservation = String(parsed.observation || '');
            if (parsed.matched === true) {
              return {
                matched: true,
                elapsedMs: Date.now() - startedAt,
                observation: lastObservation,
                activeWindow: lastActiveWin,
                providerId: resp.providerId,
                model: resp.model,
              };
            }
          } else {
            lastObservation = resp.text.trim();
          }

          if (Date.now() - startedAt + intervalMs >= maxWait) break;
          await sleepAbortable(intervalMs, ctx?.signal);
        }

        return {
          matched: false,
          elapsedMs: Date.now() - startedAt,
          observation: lastObservation || `Condition "${condition}" not observed before timeout.`,
          activeWindow: lastActiveWin,
          providerId: null,
          model: null,
        };
      },
    },
    {
      name: 'clipboard_transform',
      category: 'read',
      requiredScope: 'desktop:read',
      isTaskAgentTool: true,
      description:
        'Reads the system clipboard, transforms/formats/redacts it using the Task Agent LLM, and optionally writes the result back (when writeBack=true and not Read-Only).',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      inputSchema: zodToToolInputSchema(ClipboardTransformArgsSchema),
      zodSchema: ClipboardTransformArgsSchema,
      handler: async (args, ctx) => {
        const llmRouter = deps.getLlmRouter();
        if (!llmRouter) throw new Error('Task Agent LLM router is not configured.');
        const instruction = typeof args.instruction === 'string' ? args.instruction.trim() : '';
        if (!instruction) throw new Error('instruction is required.');

        const disabled = deps.getDisabledTools?.();
        if (disabled?.has('clipboard_read')) {
          throw new Error('Tool "clipboard_read" is disabled in Desktop settings.');
        }
        const writeBack = Boolean(args.writeBack);
        if (writeBack) {
          if (deps.getReadOnly()) {
            throw new Error('clipboard_transform with writeBack=true is blocked in Read-Only mode.');
          }
          const callerScopes = Array.isArray(/** @type {{ scopes?: string[] }} */ (ctx)?.scopes)
            ? /** @type {{ scopes?: string[] }} */ (ctx).scopes
            : null;
          if (callerScopes && !callerScopes.includes('desktop:write')) {
            throw new Error('Insufficient scope: "clipboard_transform" with writeBack=true requires "desktop:write".');
          }
          if (disabled?.has('clipboard_write')) {
            throw new Error('Tool "clipboard_write" is disabled in Desktop settings.');
          }
        }

        const ta = deps.getTaskAgentSettings();
        const toolsMap = deps.getToolsMap();
        const readTool = toolsMap.get('clipboard_read');
        const writeTool = toolsMap.get('clipboard_write');
        if (!readTool) throw new Error('clipboard_read tool is not registered.');

        const toolCtx = deps.buildContext(ctx?.signal);
        if (writeBack) {
          const sec = /** @type {{ getDesktopSecurity?: () => { allowClipboardWrite?: boolean } }} */ (
            toolCtx
          ).getDesktopSecurity?.();
          if (sec && sec.allowClipboardWrite === false) {
            throw new Error('Clipboard writes are disabled in Local Desktop settings.');
          }
        }
        const clipRun = readTool.handler({}, toolCtx);
        const clipRes = await (ctx?.signal ? raceAbort(clipRun, ctx.signal) : clipRun);
        const clipText = String(/** @type {Record<string, unknown>} */ (clipRes)?.text ?? '');

        const resp = await runSingleLlmTurn({
          llmRouter,
          serviceId: 'desktop',
          telemetry: deps.getTelemetry?.() ?? null,
          systemPrompt:
            'You transform clipboard text according to the user instruction. Output ONLY the transformed text with no extra commentary.',
          userPrompt: `Instruction: ${instruction}\n\nClipboard text:\n${sanitizeToolOutputForLlm(clipText, 12000)}`,
          timeoutMs: ta.timeoutMs,
          signal: ctx?.signal,
        });

        const resultText = resp.text;
        let wroteBack = false;
        if (writeBack) {
          if (deps.getReadOnly()) {
            throw new Error('clipboard_transform with writeBack=true is blocked: Read-Only mode was enabled.');
          }
          if (deps.getDisabledTools?.().has('clipboard_write')) {
            throw new Error('Tool "clipboard_write" was disabled in Desktop settings.');
          }
          const latestSec = /** @type {{ getDesktopSecurity?: () => { allowClipboardWrite?: boolean } }} */ (
            toolCtx
          ).getDesktopSecurity?.();
          if (latestSec && latestSec.allowClipboardWrite === false) {
            throw new Error('Clipboard writes were disabled in Local Desktop settings.');
          }
          if (!writeTool) throw new Error('clipboard_write tool is not registered.');
          const writeRun = writeTool.handler({ text: resultText }, toolCtx);
          await (ctx?.signal ? raceAbort(writeRun, ctx.signal) : writeRun);
          wroteBack = true;
        }

        return {
          result: resultText,
          wroteBack,
          providerId: resp.providerId,
          model: resp.model,
        };
      },
    },
    {
      name: 'remote_desktop_guided_handoff',
      category: 'write',
      requiredScope: 'desktop:write',
      isTaskAgentTool: true,
      description:
        'Captures the desktop screen, uses a vision-capable Task Agent LLM to summarize the visible blocker, requests operator approval with that summary, displays a desktop toast, and mints a short-lived remote desktop share link (requires an active Task Agent LLM provider).',
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
      zodSchema: GuidedHandoffArgsSchema,
      inputSchema: zodToToolInputSchema(GuidedHandoffArgsSchema),
      handler: async (args, ctx) => {
        if (deps.getReadOnly()) {
          throw new Error('Tool "remote_desktop_guided_handoff" is blocked in Read-Only mode.');
        }
        const callerScopes = Array.isArray(/** @type {{ scopes?: string[] }} */ (ctx)?.scopes)
          ? /** @type {{ scopes?: string[] }} */ (ctx).scopes
          : null;
        if (callerScopes && !callerScopes.includes('desktop:write')) {
          throw new Error('Insufficient scope: "remote_desktop_guided_handoff" requires "desktop:write".');
        }
        const requestApproval =
          /** @type {{ requestApproval?: (t: string, a: Record<string, unknown>) => Promise<{ approved: boolean, reason?: string }> }} */ (
            ctx
          )?.requestApproval;
        if (!requestApproval) {
          throw new Error(
            'Operator approval queue is required for "remote_desktop_guided_handoff" but is unavailable.'
          );
        }
        const llmRouter = deps.getLlmRouter();
        if (!llmRouter) throw new Error('Task Agent LLM router is not configured.');

        const disabled = deps.getDisabledTools?.();
        if (disabled?.has('screen_capture')) {
          throw new Error('Tool "screen_capture" is disabled in Desktop settings.');
        }
        const toolsMap = deps.getToolsMap();
        const captureTool = toolsMap.get('screen_capture');
        const activeWinTool = disabled?.has('active_window') ? null : toolsMap.get('active_window');
        if (!captureTool) throw new Error('screen_capture tool is not registered.');

        const manager = deps.getMeshCentralManager?.() ?? null;
        if (manager) {
          const snap = manager.getSnapshot();
          if (!snap.enabled) {
            throw new Error('MeshCentral Remote Desktop is disabled in Local Desktop settings.');
          }
          if (snap.state !== 'running') {
            const detail = snap.lastError ? ` (${snap.lastError})` : '';
            throw new Error(`MeshCentral Remote Desktop is not running (state: ${snap.state})${detail}.`);
          }
        }
        const client = deps.getMeshCtrlClient?.() ?? null;
        if (!client) {
          throw new Error('MeshCentral client is not configured on Local Desktop.');
        }
        const toolCtx = deps.buildContext(ctx?.signal);
        const sec = /** @type {{ getDesktopSecurity?: () => { allowScreenCapture?: boolean } }} */ (
          toolCtx
        ).getDesktopSecurity?.();
        if (sec && sec.allowScreenCapture === false) {
          throw new Error('Screen capture is disabled in Local Desktop settings.');
        }

        // Verify this host's MeshAgent is online before capturing screen / invoking LLM
        const localNode = await client.resolveLocalHostNode({ requireOnline: true, signal: ctx?.signal });

        const rawDuration = args.durationMinutes !== undefined ? Number(args.durationMinutes) : 15;
        if (!Number.isInteger(rawDuration) || rawDuration < 5 || rawDuration > 60) {
          throw new Error('durationMinutes must be an integer between 5 and 60.');
        }
        const interactive = typeof args.interactive === 'boolean' ? args.interactive : true;
        const fileSharing = typeof args.fileSharing === 'boolean' ? args.fileSharing : false;
        const userContext = typeof args.context === 'string' ? args.context.trim().slice(0, 300) : '';

        const handoffCapture = Promise.all([
          captureTool.handler(
            { ...(args.screen !== undefined ? { screen: args.screen } : {}), format: 'jpeg' },
            toolCtx
          ),
          activeWinTool ? activeWinTool.handler({}, toolCtx).catch(() => null) : Promise.resolve(null),
        ]);
        const [captureRes, activeWinRes] = await (ctx?.signal ? raceAbort(handoffCapture, ctx.signal) : handoffCapture);

        const img = /** @type {{ data?: string, mimeType?: string } | undefined} */ (
          /** @type {Record<string, unknown>} */ (captureRes)?.__imageBlock
        );
        if (!img?.data) throw new Error('screen_capture did not return image data.');

        const ta = deps.getTaskAgentSettings();
        const activeWindowText = activeWinRes ? `\nActive window: ${sanitizeToolOutputForLlm(activeWinRes, 1000)}` : '';
        const resp = await runSingleLlmTurn({
          llmRouter,
          serviceId: 'desktop',
          telemetry: deps.getTelemetry?.() ?? null,
          systemPrompt:
            'You analyze desktop screenshots to prepare a concise human handoff. Respond with JSON only: {"blocker": string, "suggestedAction": string}. Keep each field to 1-2 short factual sentences.',
          userPrompt: `${userContext ? `Agent context: ${userContext}\n` : ''}Identify what is currently blocking progress on screen and what action the human operator should take.${activeWindowText}`,
          imageBase64: img.data,
          imageMimeType: img.mimeType || 'image/jpeg',
          preferVision: true,
          timeoutMs: ta.timeoutMs,
          signal: ctx?.signal,
        });

        const parsed = parseJsonFromLlmText(resp.text);
        const summary = String(parsed?.blocker || resp.text || 'Human intervention requested on desktop.')
          .trim()
          .slice(0, 260);
        const suggestedAction = String(
          parsed?.suggestedAction || 'Review the active window and complete the required prompt.'
        )
          .trim()
          .slice(0, 260);

        const decision = await /** @type {any} */ (requestApproval)(
          'remote_desktop_guided_handoff',
          {
            durationMinutes: rawDuration,
            interactive,
            fileSharing,
            summary: summary.slice(0, 70),
            suggestedAction: suggestedAction.slice(0, 60),
          },
          { grantable: false }
        );
        if (!decision.approved) {
          throw new Error(decision.reason || 'Approval denied by operator.');
        }

        if (deps.getReadOnly()) {
          throw new Error('Tool "remote_desktop_guided_handoff" is blocked: Read-Only mode was enabled.');
        }
        if (deps.getDisabledTools?.()?.has('remote_desktop_guided_handoff')) {
          throw new Error('Tool "remote_desktop_guided_handoff" was disabled while awaiting approval.');
        }
        const latestManager = deps.getMeshCentralManager?.() ?? null;
        if (latestManager) {
          const latestSnap = latestManager.getSnapshot();
          if (!latestSnap.enabled) {
            throw new Error('MeshCentral Remote Desktop is disabled in Local Desktop settings.');
          }
          if (latestSnap.state !== 'running') {
            const detail = latestSnap.lastError ? ` (${latestSnap.lastError})` : '';
            throw new Error(`MeshCentral Remote Desktop is not running (state: ${latestSnap.state})${detail}.`);
          }
        }

        let toastSent = false;
        const rawToastMsg = `${summary}${suggestedAction ? ` — ${suggestedAction}` : ''}`.slice(0, 500);
        const safeToastMsg = rawToastMsg.replace(/^-+\s*/, '') || 'Human intervention requested on desktop.';
        await client
          .sendToast({
            nodeId: localNode.nodeId,
            title: 'Guided Handoff Requested',
            message: safeToastMsg,
            signal: ctx?.signal,
          })
          .then(() => {
            toastSent = true;
          })
          .catch((err) => {
            if (ctx?.signal?.aborted) throw err;
            toastSent = false;
          });

        const mcSettings = mergeMeshCentralSettings(deps.getMeshCentralSettings?.(), DEFAULT_MESHCENTRAL_SETTINGS);
        const share = await client.createShare({
          nodeId: localNode.nodeId,
          guestName: 'Local MCP Guided Handoff',
          durationMinutes: rawDuration,
          interactive,
          fileSharing,
          type: fileSharing ? 'desktop,files' : 'desktop',
          consent: mcSettings.consentMode,
          signal: ctx?.signal,
        });

        return {
          summary,
          suggestedAction,
          shareId: share.shareId,
          url: share.url,
          expiresAt: share.expiresAt,
          nodeId: share.nodeId,
          toastSent,
          activeWindow: activeWinRes,
          providerId: resp.providerId,
          model: resp.model,
        };
      },
    },
    {
      name: 'remote_desktop_diagnose',
      category: 'read',
      requiredScope: 'desktop:read',
      isTaskAgentTool: true,
      description:
        'Gathers MeshCentral status, TLS certificate info, device enrollment, recent events, and redacted process logs, then uses the Task Agent LLM to diagnose issues and recommend fixes (requires an active Task Agent LLM provider).',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      zodSchema: DiagnoseArgsSchema,
      inputSchema: zodToToolInputSchema(DiagnoseArgsSchema),
      handler: async (args, ctx) => {
        const llmRouter = deps.getLlmRouter();
        if (!llmRouter) throw new Error('Task Agent LLM router is not configured.');

        const question =
          typeof args.question === 'string' && args.question.trim()
            ? args.question.trim().slice(0, 300)
            : 'Diagnose MeshCentral health, agent connectivity, and TLS status.';

        const manager = deps.getMeshCentralManager?.() ?? null;
        const client = deps.getMeshCtrlClient?.() ?? null;
        const snap = manager?.getSnapshot() ?? null;
        const keyFile = manager ? manager.getPaths().loginKeyFile : '';
        const tls = manager ? inspectMeshCentralWebCert(manager.getPaths()) : null;
        const recentLogs = manager
          ? manager
              .getLogs()
              .slice(-40)
              .map((e) => ({
                timestamp: e.timestamp,
                stream: e.stream,
                text: redactMeshCentralLog(e.text, keyFile ? [keyFile] : []),
              }))
          : [];

        const state = snap ? snap.state : client ? 'running' : 'stopped';
        /** @type {Array<Record<string, unknown>>} */
        let localDevicesSummary = [];
        let foreignDeviceCount = 0;
        /** @type {Array<Record<string, unknown>>} */
        let events = [];

        if (client && state === 'running') {
          const devList = await client.listDevices({ signal: ctx?.signal }).catch((err) => {
            if (ctx?.signal?.aborted) throw err;
            return [];
          });
          const localList = devList.filter((d) => d.isLocalHost);
          foreignDeviceCount = devList.length - localList.length;
          localDevicesSummary = localList.map((d) => ({
            nodeId: d.nodeId,
            name: d.name,
            host: d.host,
            os: d.os,
            online: d.online,
            isLocalHost: true,
          }));
          const preferredLocal = localList.find((d) => d.online) ?? localList[0];
          if (preferredLocal) {
            const evtRes = await client
              .listEvents({ nodeId: preferredLocal.nodeId, limit: 15, signal: ctx?.signal })
              .catch((err) => {
                if (ctx?.signal?.aborted) throw err;
                return { nodeId: preferredLocal.nodeId, events: [] };
              });
            events = evtRes.events;
          }
        }

        const agentOnline =
          localDevicesSummary.length > 0
            ? localDevicesSummary.some((d) => Boolean(d.online))
            : Boolean(snap?.agentOnline);
        const tlsTrusted = Boolean(tls?.trusted);

        const diagnosticBundle = {
          snapshot: snap
            ? {
                state: snap.state,
                enabled: snap.enabled,
                port: snap.port,
                lanOnly: snap.lanOnly,
                externalHost: snap.externalHost,
                restartCount: snap.restartCount,
                localNodeId: snap.localNodeId,
                agentEnrolled: snap.agentEnrolled,
                agentOnline: snap.agentOnline,
                lastError: snap.lastError ? redactMeshCentralLog(snap.lastError, keyFile ? [keyFile] : []) : null,
              }
            : { state },
          tls,
          devices: localDevicesSummary,
          foreignDeviceCount,
          events,
          recentLogs,
        };

        const scrubbedJson = redactMeshCentralLog(JSON.stringify(diagnosticBundle), keyFile ? [keyFile] : []);
        const ta = deps.getTaskAgentSettings();
        const resp = await runSingleLlmTurn({
          llmRouter,
          serviceId: 'desktop',
          telemetry: deps.getTelemetry?.() ?? null,
          systemPrompt:
            'You diagnose local MeshCentral remote desktop issues for an operator. Respond with JSON only: {"healthy": boolean, "summary": string, "probableCause": string | null, "recommendedSteps": string[]}. Base conclusions strictly on the provided diagnostics.',
          userPrompt: `Question: ${question}\n\nDiagnostics:\n${sanitizeToolOutputForLlm(scrubbedJson, 12_000)}`,
          timeoutMs: ta.timeoutMs,
          signal: ctx?.signal,
        });

        const parsed = parseJsonFromLlmText(resp.text);
        const healthy = typeof parsed?.healthy === 'boolean' ? parsed.healthy : state === 'running' && agentOnline;
        const summary =
          typeof parsed?.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim() : resp.text.trim();
        const probableCause =
          typeof parsed?.probableCause === 'string' && parsed.probableCause.trim() ? parsed.probableCause.trim() : null;
        const recommendedSteps = Array.isArray(parsed?.recommendedSteps)
          ? parsed.recommendedSteps.map((s) => String(s)).filter(Boolean)
          : [];

        return {
          healthy,
          summary,
          probableCause,
          recommendedSteps,
          state,
          agentOnline,
          tlsTrusted,
          providerId: resp.providerId,
          model: resp.model,
        };
      },
    },
    {
      name: 'desktop_run_task',
      category: 'write',
      requiredScope: 'desktop:write',
      readOnlyAllowed: false,
      isTaskAgentTool: true,
      description:
        'Runs an autonomous vision-action loop (screenshot -> vision LLM -> mouse/keyboard) to complete a desktop goal. Requires Desktop Input Control, Screen Capture, Read-Only OFF, and upfront operator approval.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      zodSchema: RunDesktopTaskArgsSchema,
      inputSchema: zodToToolInputSchema(RunDesktopTaskArgsSchema),
      handler: async (args, ctx) => {
        const ta = deps.getTaskAgentSettings();
        if (!ta.enabled) {
          throw new Error('Desktop Task Agent is disabled in Settings.');
        }
        const llmRouter = deps.getLlmRouter();
        if (!llmRouter || !(await llmRouter.hasAvailableProvider())) {
          throw new Error('No active Task Agent LLM provider configured.');
        }
        if (deps.getReadOnly()) {
          throw new Error('Local Desktop is in Read-Only mode; desktop_run_task is blocked.');
        }
        const getSec = /** @type {(() => Record<string, any>) | undefined} */ (
          /** @type {any} */ (ctx)?.getDesktopSecurity
        );
        const sec =
          typeof getSec === 'function' ? getSec() : /** @type {Record<string, any> | undefined} */ (ctx?.security);
        if (!sec?.allowDesktopInput) {
          throw new Error('Desktop Input Control is disabled. Enable it on the Local Desktop dashboard first.');
        }
        if (!sec?.allowScreenCapture) {
          throw new Error('Screen Capture is disabled. Enable it on the Local Desktop dashboard first.');
        }
        const disabled = deps.getDisabledTools?.() ?? new Set();
        if (disabled.has('desktop_run_task')) {
          throw new Error('desktop_run_task is disabled in Per-Tool Access.');
        }
        if (disabled.has('screen_capture')) {
          throw new Error('screen_capture is disabled in Per-Tool Access.');
        }
        const captureTool = deps.getToolsMap().get('screen_capture');
        const adapter = deps.getInputAdapter?.() ?? null;
        if (!captureTool || !adapter) {
          throw new Error('Desktop capture or input adapter is unavailable.');
        }

        const goal = String(args.goal || '').trim();
        const maxSteps = Math.min(25, Math.max(1, Math.floor(Number(args.maxSteps ?? 10))));
        const stepDelayMs = Math.min(5000, Math.max(100, Math.floor(Number(args.stepDelayMs ?? 400))));
        const maxWidth = Math.min(1920, Math.max(640, Math.floor(Number(args.maxWidth ?? 1280))));
        const screen = typeof args.screen === 'string' && args.screen.trim() ? args.screen.trim() : undefined;

        const elevatedHelper = /** @type {any} */ (ctx)?.elevatedHelper;
        const approvedElevated = Boolean(sec.allowElevated && elevatedHelper?.getStatus?.()?.active);
        const requestApproval = /** @type {any} */ (ctx)?.requestApproval;
        if (typeof requestApproval !== 'function') {
          throw new Error('Approval queue is required for desktop_run_task.');
        }
        const approvalSummary = formatApprovalArgsSummary(
          {
            maxSteps,
            ...(screen ? { screen } : {}),
            ...(approvedElevated ? { elevated: true } : {}),
            goal,
          },
          { priorityKeys: ['maxSteps', 'screen', 'elevated'], maxLen: 200 }
        );
        const approvalRes = await requestApproval('desktop_run_task', approvalSummary, {
          grantable: false,
          ...(ctx?.signal ? { signal: ctx.signal } : {}),
          ...(approvedElevated ? { elevated: true, badge: 'ADMINISTRATOR' } : {}),
        });
        if (!approvalRes?.approved) {
          throw new Error(`Approval denied for "desktop_run_task": ${approvalRes?.reason || 'operator denied'}`);
        }

        const checkLivePolicy = () => {
          if (deps.getReadOnly()) return 'Read-Only mode was enabled.';
          const liveTa = deps.getTaskAgentSettings();
          if (!liveTa?.enabled) return 'Desktop Task Agent was disabled.';
          const liveDisabled = deps.getDisabledTools?.() ?? new Set();
          if (liveDisabled.has('desktop_run_task')) return 'desktop_run_task was disabled in Per-Tool Access.';
          if (liveDisabled.has('screen_capture')) return 'screen_capture was disabled in Per-Tool Access.';
          const liveSec =
            typeof getSec === 'function' ? getSec() : /** @type {Record<string, any> | undefined} */ (ctx?.security);
          if (liveSec?.readOnly) return 'Read-Only mode was enabled.';
          if (!liveSec?.allowDesktopInput) return 'Desktop Input Control was disabled.';
          if (!liveSec?.allowScreenCapture) return 'Screen Capture was disabled.';
          if (approvedElevated && liveSec?.allowElevated === false) return 'Elevated Access was disabled.';
          if (!approvedElevated && adapter.isElevated) {
            return 'Input adapter became elevated after non-elevated approval.';
          }
          return null;
        };
        const toctouErr = checkLivePolicy();
        if (toctouErr) {
          throw new Error(`Aborted desktop_run_task after approval: ${toctouErr}`);
        }

        const totalTimeoutMs = Math.max(50, Number(ta.timeoutMs) || 120_000);
        const perTurnTimeoutMs = Math.max(50, Math.min(totalTimeoutMs, Number(ta.llmTimeoutMs) || totalTimeoutMs));
        const deadline = createDeadlineController(totalTimeoutMs, ctx?.signal);
        const hud = deps.getHudController?.() ?? null;

        /** @type {Array<{ step: number, thought: string, action: Record<string, unknown>, ok: boolean, error?: string }>} */
        const stepLog = [];
        let lastProviderId = '';
        let lastModel = '';
        /** @type {string | null} */
        let safetyHaltReason = null;
        /** @type {'blocked' | 'failed'} */
        let terminalFailureStatus = 'failed';

        try {
          // Clear stale ESC state ONLY once at the start of a newly approved user turn.
          hud?.resetEscape?.();

          // Verify live ESC kill-switch state before starting/notifying the HUD.
          try {
            await adapter.checkEscapeKillSwitch?.();
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return {
              ok: false,
              status: 'aborted',
              summary: `Halted by safety guardrail: ${msg}`,
              stepsExecuted: 0,
              maxSteps,
              steps: stepLog,
              providerId: lastProviderId,
              model: lastModel,
            };
          }

          if (hud?.isEscaped?.() || hud?.getStatus?.().escaped) {
            return {
              ok: false,
              status: 'aborted',
              summary: 'Task aborted by operator ESC kill-switch.',
              stepsExecuted: 0,
              maxSteps,
              steps: stepLog,
              providerId: lastProviderId,
              model: lastModel,
            };
          }

          // Pass virtual desktop bounds (when available) to the HUD overlay worker.
          /** @type {{ left: number, top: number, width: number, height: number } | undefined} */
          let initialHudBounds;
          try {
            const pos = await adapter.getCursorPosition?.();
            const vb = pos?.virtualBounds;
            if (vb && Number.isFinite(vb.width) && Number.isFinite(vb.height) && vb.width > 0 && vb.height > 0) {
              initialHudBounds = vb;
            }
          } catch {
            // Fall back to HUD controller/worker virtual screen lookup.
          }
          hud?.start?.(initialHudBounds);

          const loopRes = await runVisionActionLoop({
            maxSteps,
            timeoutMs: totalTimeoutMs,
            signal: deadline.signal,
            maxConsecutiveFailures: 3,
            checkAbort: () => {
              if (safetyHaltReason) return safetyHaltReason;
              if (hud?.isEscaped?.() || hud?.getStatus?.().escaped) {
                return 'Task aborted by operator ESC kill-switch.';
              }
              return undefined;
            },
            checkLivePolicy: () => {
              const reason = checkLivePolicy();
              return reason ? { allowed: false, reason } : { allowed: true };
            },
            observe: async ({ signal }) => {
              const innerCtx = deps.buildContext(signal);
              const shot = /** @type {Record<string, any>} */ (
                await raceAbort(
                  captureTool.handler({ ...(screen ? { screen } : {}), maxWidth, quality: 75 }, innerCtx),
                  signal
                )
              );
              const img = shot?.__imageBlock;
              if (!img || typeof img.data !== 'string' || !img.data) {
                throw new Error('screen_capture did not return image data.');
              }
              return {
                shot,
                img,
                explicitDisplayBounds: extractCaptureDisplayBounds(shot),
              };
            },
            decideAction: async ({ step, maxSteps: limit, observation, signal }) => {
              const obs = /** @type {{ img: { data: string, mimeType?: string } }} */ (observation);
              const historyText =
                stepLog.length === 0
                  ? 'No prior steps.'
                  : stepLog
                      .slice(-8)
                      .map(
                        (s) =>
                          `Step ${s.step}: ${s.thought || 'action'} -> ${JSON.stringify(s.action)} (${s.ok ? 'ok' : `error: ${s.error || 'failed'}`})`
                      )
                      .join('\n');

              const resp = await runSingleLlmTurn({
                llmRouter,
                serviceId: 'desktop',
                telemetry: deps.getTelemetry?.() ?? null,
                systemPrompt:
                  'You control a local desktop via screenshots and mouse/keyboard input. Respond with JSON ONLY matching one of: ' +
                  '{"status":"done","summary":"..."} | ' +
                  '{"status":"blocked","reason":"..."} | ' +
                  '{"status":"fail","reason":"..."} | ' +
                  '{"status":"act","thought":"short note","action":{"kind":"mouse","action":"click|double_click|right_click|move|scroll","x":0..1000,"y":0..1000,"button":"left|right|middle","deltaY":0}} | ' +
                  '{"status":"act","thought":"short note","action":{"kind":"keyboard","action":"type|press|hotkey","text":"...","key":"enter","modifiers":["ctrl"]}} | ' +
                  '{"status":"act","thought":"short note","action":{"kind":"wait","ms":500}}. ' +
                  'Use normalized_1000 coordinates (0..1000 across the screenshot). Stop immediately with "blocked" if credentials, UAC, or unexpected destructive dialogs appear.',
                userPrompt: `Goal: ${goal}\nStep: ${step}/${limit}\nHistory:\n${historyText}`,
                imageBase64: obs.img.data,
                imageMimeType: obs.img.mimeType || 'image/jpeg',
                preferVision: true,
                timeoutMs: perTurnTimeoutMs,
                signal,
              });
              lastProviderId = resp.providerId;
              lastModel = resp.model;
              return parseJsonFromLlmText(resp.text);
            },
            validateAction: (raw) => {
              if (!raw || typeof raw !== 'object') {
                return { ok: false, error: 'Vision model did not return a valid JSON action.' };
              }
              const parsed = DesktopLlmResponseSchema.safeParse(raw);
              if (!parsed.success) {
                const detail = parsed.error.issues
                  .map((i) => `${i.path.join('.') || 'response'}: ${i.message}`)
                  .join('; ');
                return { ok: false, error: `Vision model returned an invalid action: ${detail}` };
              }
              const data = parsed.data;
              if (data.status === 'done') {
                return {
                  ok: true,
                  action: {
                    type: 'done',
                    summary: data.summary?.trim() || 'Completed.',
                  },
                };
              }
              if (data.status === 'blocked' || data.status === 'fail') {
                terminalFailureStatus = data.status === 'blocked' ? 'blocked' : 'failed';
                const reason =
                  data.reason?.trim() ||
                  (data.status === 'fail' ? data.summary?.trim() : '') ||
                  'Task blocked by desktop state.';
                return {
                  ok: true,
                  action: { type: 'fail', reason },
                };
              }
              return {
                ok: true,
                action: {
                  type: 'act',
                  thought: (data.thought ?? '').trim().slice(0, 200),
                  action: data.action,
                },
              };
            },
            executeAction: async (validated, { step, maxSteps: limit, observation, signal }) => {
              const obs =
                /** @type {{ explicitDisplayBounds?: { left: number, top: number, width: number, height: number } }} */ (
                  observation
                );
              const act = /** @type {z.infer<typeof DesktopVisionActionSchema>} */ (validated.action);
              const thought = typeof validated.thought === 'string' ? validated.thought : '';
              const redactedAction =
                act.kind === 'keyboard' && typeof act.text === 'string'
                  ? { ...act, text: `[REDACTED_TYPED_TEXT (${act.text.length} chars)]` }
                  : { ...act };

              let stepPushed = false;
              try {
                // Always verify ESC kill-switch BEFORE pulsing the HUD overlay.
                await adapter.checkEscapeKillSwitch?.();
                if (hud?.isEscaped?.() || hud?.getStatus?.().escaped) {
                  throw new Error('USER_ESCAPED: Escape kill-switch pressed; automation halted.');
                }
                hud?.notifyActivity?.();

                if (act.kind === 'wait') {
                  const waitMs = Math.min(5000, Math.max(50, Math.floor(Number(act.ms ?? stepDelayMs))));
                  await sleepAbortable(waitMs, signal);
                } else if (act.kind === 'mouse') {
                  const mouseAction = act.action === 'right_click' ? 'click' : act.action;
                  const mouseButton = act.action === 'right_click' ? 'right' : act.button;
                  await adapter.mouse({
                    action: mouseAction,
                    ...(typeof act.x === 'number' ? { x: act.x } : {}),
                    ...(typeof act.y === 'number' ? { y: act.y } : {}),
                    coordinateSpace: 'normalized_1000',
                    ...(obs.explicitDisplayBounds ? { displayBounds: obs.explicitDisplayBounds } : {}),
                    ...(mouseButton ? { button: mouseButton } : {}),
                    ...(typeof act.deltaY === 'number' ? { deltaY: act.deltaY } : {}),
                    allowElevated: approvedElevated,
                    signal,
                  });
                } else if (act.kind === 'keyboard') {
                  await adapter.keyboard({
                    action: act.action,
                    ...(typeof act.text === 'string' ? { text: act.text } : {}),
                    ...(typeof act.key === 'string' ? { key: act.key } : {}),
                    ...(Array.isArray(act.modifiers) ? { modifiers: act.modifiers.map(String) } : {}),
                    allowElevated: approvedElevated,
                    signal,
                  });
                }

                stepLog.push({ step, thought, action: redactedAction, ok: true });
                stepPushed = true;
                if (act.kind !== 'wait' && step < limit) {
                  await sleepAbortable(stepDelayMs, signal);
                }
                return { ok: true };
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                if (!stepPushed) {
                  stepLog.push({ step, thought, action: redactedAction, ok: false, error: msg });
                }
                if (SAFETY_GUARDRAIL_ERR_RE.test(msg)) {
                  safetyHaltReason = `Halted by safety guardrail: ${msg}`;
                }
                throw err;
              }
            },
          });

          if (loopRes.status === 'done') {
            return {
              ok: true,
              status: 'completed',
              summary: loopRes.summary,
              stepsExecuted: stepLog.length,
              maxSteps,
              steps: stepLog,
              providerId: lastProviderId,
              model: lastModel,
            };
          }
          if (loopRes.status === 'policy_blocked') {
            return {
              ok: false,
              status: 'policy_revoked',
              summary: `Stopped mid-task: ${loopRes.reason || loopRes.summary}`,
              stepsExecuted: stepLog.length,
              maxSteps,
              steps: stepLog,
              providerId: lastProviderId,
              model: lastModel,
            };
          }
          if (loopRes.status === 'max_steps') {
            return {
              ok: false,
              status: 'max_steps_reached',
              summary: `Reached maximum step limit (${maxSteps}) before completing the goal.`,
              stepsExecuted: stepLog.length,
              maxSteps,
              steps: stepLog,
              providerId: lastProviderId,
              model: lastModel,
            };
          }
          if (loopRes.status === 'timed_out' || (loopRes.status === 'aborted' && deadline.isTimedOut())) {
            return {
              ok: false,
              status: 'timed_out',
              summary: `Task exceeded time budget (${Math.round(totalTimeoutMs / 1000)}s).`,
              stepsExecuted: stepLog.length,
              maxSteps,
              steps: stepLog,
              providerId: lastProviderId,
              model: lastModel,
            };
          }
          if (loopRes.status === 'failed') {
            return {
              ok: false,
              status: terminalFailureStatus,
              summary: loopRes.summary,
              stepsExecuted: stepLog.length,
              maxSteps,
              steps: stepLog,
              providerId: lastProviderId,
              model: lastModel,
            };
          }
          return {
            ok: false,
            status: loopRes.status,
            summary: loopRes.summary,
            stepsExecuted: stepLog.length,
            maxSteps,
            steps: stepLog,
            providerId: lastProviderId,
            model: lastModel,
          };
        } finally {
          deadline.cleanup();
        }
      },
    },
  ];
}
