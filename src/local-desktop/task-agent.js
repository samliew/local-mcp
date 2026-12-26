// @ts-check
import crypto from 'node:crypto';
import { z } from 'zod';
import { inspectMeshCentralWebCert } from '../../scripts/setup-meshcentral.mjs';
import { FrameDeduplicator } from '../shared/perf.js';
import { zodToToolInputSchema } from '../shared/schemas.js';
import { DEFAULT_MESHCENTRAL_SETTINGS, mergeMeshCentralSettings } from '../shared/settings-store.js';
import { parseJsonFromLlmText, runSingleLlmTurn, sanitizeToolOutputForLlm } from '../shared/task-agent-runner.js';
import { redactMeshCentralLog } from './meshcentral-manager.js';

const WATCH_FRAME_DEDUP = new FrameDeduplicator(16);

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

/**
 * Races a promise against an optional AbortSignal, cleaning up the listener on settle.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal} [signal]
 * @returns {Promise<T>}
 */
function raceAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new Error('Operation aborted.'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('Operation aborted.'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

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
 * Sleeps for `ms` milliseconds, rejecting early if `signal` aborts.
 *
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.reject(new Error('Task aborted by caller.'));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('Task aborted by caller.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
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
        const [captureRes, activeWinRes] = await raceAbort(
          Promise.all([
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
          ]),
          ctx?.signal
        );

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
          const [captureRes, activeWinRes] = await raceAbort(
            Promise.all([
              captureTool.handler(
                { ...(args.screen !== undefined ? { screen: args.screen } : {}), format: 'jpeg' },
                toolCtx
              ),
              activeWinTool ? activeWinTool.handler({}, toolCtx).catch(() => null) : Promise.resolve(null),
            ]),
            ctx?.signal
          );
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

        const [captureRes, activeWinRes] = await raceAbort(
          Promise.all([
            captureTool.handler(
              { ...(args.screen !== undefined ? { screen: args.screen } : {}), format: 'jpeg' },
              toolCtx
            ),
            activeWinTool ? activeWinTool.handler({}, toolCtx).catch(() => null) : Promise.resolve(null),
          ]),
          ctx?.signal
        );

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
        const approvalRes = await requestApproval(
          'desktop_run_task',
          {
            goal: goal.slice(0, 200),
            maxSteps,
            ...(screen ? { screen } : {}),
            ...(approvedElevated ? { elevated: true } : {}),
          },
          {
            grantable: false,
            ...(approvedElevated ? { elevated: true, badge: 'ADMINISTRATOR' } : {}),
          }
        );
        if (!approvalRes?.approved) {
          throw new Error(`Approval denied for "desktop_run_task": ${approvalRes?.reason || 'operator denied'}`);
        }

        const checkLivePolicy = () => {
          if (deps.getReadOnly()) return 'Read-Only mode was enabled.';
          const liveSec =
            typeof getSec === 'function' ? getSec() : /** @type {Record<string, any> | undefined} */ (ctx?.security);
          if (liveSec?.readOnly) return 'Read-Only mode was enabled.';
          if (!liveSec?.allowDesktopInput) return 'Desktop Input Control was disabled.';
          if (!liveSec?.allowScreenCapture) return 'Screen Capture was disabled.';
          if (approvedElevated && liveSec?.allowElevated === false) return 'Elevated Access was disabled.';
          return null;
        };
        const toctouErr = checkLivePolicy();
        if (toctouErr) {
          throw new Error(`Aborted desktop_run_task after approval: ${toctouErr}`);
        }

        const hud = deps.getHudController?.() ?? null;
        hud?.notifyActivity?.();

        /** @type {Array<{ step: number, thought: string, action: Record<string, unknown>, ok: boolean, error?: string }>} */
        const stepLog = [];
        let lastProviderId = '';
        let lastModel = '';

        for (let step = 1; step <= maxSteps; step++) {
          if (ctx?.signal?.aborted) {
            return {
              ok: false,
              status: 'aborted',
              summary: 'Task aborted by caller.',
              stepsExecuted: stepLog.length,
              maxSteps,
              steps: stepLog,
              providerId: lastProviderId,
              model: lastModel,
            };
          }
          if (hud?.getStatus?.().escaped) {
            return {
              ok: false,
              status: 'aborted',
              summary: 'Task aborted by operator ESC kill-switch.',
              stepsExecuted: stepLog.length,
              maxSteps,
              steps: stepLog,
              providerId: lastProviderId,
              model: lastModel,
            };
          }
          const liveErr = checkLivePolicy();
          if (liveErr) {
            return {
              ok: false,
              status: 'policy_revoked',
              summary: `Stopped mid-task: ${liveErr}`,
              stepsExecuted: stepLog.length,
              maxSteps,
              steps: stepLog,
              providerId: lastProviderId,
              model: lastModel,
            };
          }

          const innerCtx = deps.buildContext(ctx?.signal);
          const shot = /** @type {Record<string, any>} */ (
            await raceAbort(
              captureTool.handler({ ...(screen ? { screen } : {}), maxWidth, quality: 75 }, innerCtx),
              ctx?.signal
            )
          );
          const img = shot?.__imageBlock;
          if (!img || typeof img.data !== 'string' || !img.data) {
            throw new Error('screen_capture did not return image data.');
          }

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
              '{"status":"act","thought":"short note","action":{"kind":"mouse","action":"click|double_click|move|scroll","x":0..1000,"y":0..1000,"button":"left|right|middle","deltaY":0}} | ' +
              '{"status":"act","thought":"short note","action":{"kind":"keyboard","action":"type|press|hotkey","text":"...","key":"enter","modifiers":["ctrl"]}} | ' +
              '{"status":"act","thought":"short note","action":{"kind":"wait","ms":500}}. ' +
              'Use normalized_1000 coordinates (0..1000 across the screenshot). Stop immediately with "blocked" if credentials, UAC, or unexpected destructive dialogs appear.',
            userPrompt: `Goal: ${goal}\nStep: ${step}/${maxSteps}\nHistory:\n${historyText}`,
            imageBase64: img.data,
            imageMimeType: img.mimeType || 'image/jpeg',
            preferVision: true,
            timeoutMs: ta.timeoutMs,
            signal: ctx?.signal,
          });
          lastProviderId = resp.providerId;
          lastModel = resp.model;

          const parsed = parseJsonFromLlmText(resp.text);
          if (!parsed || typeof parsed !== 'object') {
            return {
              ok: false,
              status: 'blocked',
              summary: 'Vision model did not return a valid JSON action.',
              stepsExecuted: stepLog.length,
              maxSteps,
              steps: stepLog,
              providerId: lastProviderId,
              model: lastModel,
            };
          }

          if (parsed.status === 'done') {
            return {
              ok: true,
              status: 'completed',
              summary:
                typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim() : 'Completed.',
              stepsExecuted: stepLog.length,
              maxSteps,
              steps: stepLog,
              providerId: lastProviderId,
              model: lastModel,
            };
          }

          if (parsed.status === 'blocked') {
            return {
              ok: false,
              status: 'blocked',
              summary:
                typeof parsed.reason === 'string' && parsed.reason.trim()
                  ? parsed.reason.trim()
                  : 'Task blocked by desktop state.',
              stepsExecuted: stepLog.length,
              maxSteps,
              steps: stepLog,
              providerId: lastProviderId,
              model: lastModel,
            };
          }

          const act = /** @type {Record<string, any> | null} */ (
            parsed.action && typeof parsed.action === 'object' ? parsed.action : null
          );
          const thought = typeof parsed.thought === 'string' ? parsed.thought.trim().slice(0, 200) : '';
          if (!act || typeof act.kind !== 'string') {
            return {
              ok: false,
              status: 'blocked',
              summary: 'Vision model returned an invalid action object.',
              stepsExecuted: stepLog.length,
              maxSteps,
              steps: stepLog,
              providerId: lastProviderId,
              model: lastModel,
            };
          }

          const redactedAction =
            act.kind === 'keyboard' && typeof act.text === 'string'
              ? { ...act, text: `[REDACTED_TYPED_TEXT (${act.text.length} chars)]` }
              : { ...act };

          try {
            hud?.notifyActivity?.();
            if (act.kind === 'wait') {
              const waitMs = Math.min(5000, Math.max(50, Math.floor(Number(act.ms ?? stepDelayMs))));
              await sleepAbortable(waitMs, ctx?.signal);
            } else if (act.kind === 'mouse') {
              const actionName = String(act.action || 'click');
              await adapter.mouse({
                action: /** @type {any} */ (actionName),
                ...(typeof act.x === 'number' ? { x: act.x } : {}),
                ...(typeof act.y === 'number' ? { y: act.y } : {}),
                coordinateSpace: 'normalized_1000',
                ...(typeof act.button === 'string' ? { button: /** @type {any} */ (act.button) } : {}),
                ...(typeof act.deltaY === 'number' ? { delta: act.deltaY } : {}),
              });
            } else if (act.kind === 'keyboard') {
              const actionName = String(act.action || 'type');
              await adapter.keyboard({
                action: /** @type {any} */ (actionName),
                ...(typeof act.text === 'string' ? { text: act.text } : {}),
                ...(typeof act.key === 'string' ? { key: act.key } : {}),
                ...(Array.isArray(act.modifiers) ? { modifiers: act.modifiers.map(String) } : {}),
              });
            } else {
              throw new Error(`Unsupported desktop_run_task action kind: ${act.kind}`);
            }
            stepLog.push({ step, thought, action: redactedAction, ok: true });
            if (act.kind !== 'wait' && step < maxSteps) {
              await sleepAbortable(stepDelayMs, ctx?.signal);
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            stepLog.push({ step, thought, action: redactedAction, ok: false, error: msg });
            if (/kill-switch|ESC|failsafe|takeover|aborted|rate limit/i.test(msg)) {
              return {
                ok: false,
                status: 'aborted',
                summary: `Halted by safety guardrail: ${msg}`,
                stepsExecuted: stepLog.length,
                maxSteps,
                steps: stepLog,
                providerId: lastProviderId,
                model: lastModel,
              };
            }
          }
        }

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
      },
    },
  ];
}
