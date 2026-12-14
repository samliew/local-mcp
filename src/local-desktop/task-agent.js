// @ts-check
import { FrameDeduplicator } from '../shared/perf.js';
import { parseJsonFromLlmText, runSingleLlmTurn, sanitizeToolOutputForLlm } from '../shared/task-agent-runner.js';

const WATCH_FRAME_DEDUP = new FrameDeduplicator(16);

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
 * Creates `desktop_analyze_screen`, `desktop_watch_screen`, and `clipboard_transform` tools.
 *
 * @param {{
 *   getLlmRouter: () => import('../shared/llm-providers.js').LlmProviderRouter | null,
 *   getTaskAgentSettings: () => import('../shared/settings-store.js').TaskAgentSettings,
 *   getReadOnly: () => boolean,
 *   getDisabledTools?: () => Set<string>,
 *   getToolsMap: () => Map<string, import('../shared/mcp-service-base.js').McpToolEntry>,
 *   buildContext: (signal?: AbortSignal) => Record<string, unknown>,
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
      inputSchema: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'What to inspect, read, or verify on the screen.' },
          screen: { type: 'string', description: 'Optional display ID from screen_displays.' },
          maxWidth: { type: 'number', description: 'Optional screenshot max width (320-3840).' },
          quality: { type: 'number', description: 'Optional JPEG quality (20-100).' },
        },
        required: ['question'],
      },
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
        const [captureRes, activeWinRes] = await Promise.all([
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

        const img = /** @type {{ data?: string, mimeType?: string } | undefined} */ (
          /** @type {Record<string, unknown>} */ (captureRes)?.__imageBlock
        );
        if (!img?.data) throw new Error('screen_capture did not return image data.');

        const activeWindowText = activeWinRes ? `\nActive window: ${sanitizeToolOutputForLlm(activeWinRes, 1000)}` : '';
        const resp = await runSingleLlmTurn({
          llmRouter,
          serviceId: 'desktop',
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
      inputSchema: {
        type: 'object',
        properties: {
          condition: { type: 'string', description: 'Visual condition to wait for (e.g. "installer finished").' },
          screen: { type: 'string', description: 'Optional display ID.' },
          timeoutMs: { type: 'integer', minimum: 1500, maximum: 600000, description: 'Watch timeout in ms.' },
          intervalMs: { type: 'integer', minimum: 1500, maximum: 30000, description: 'Capture interval in ms.' },
        },
        required: ['condition'],
      },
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
        const watchKey = `desktop:${String(args.screen ?? 'default')}:${startedAt}`;

        while (Date.now() - startedAt < maxWait) {
          const toolCtx = deps.buildContext(ctx?.signal);
          const [captureRes, activeWinRes] = await Promise.all([
            captureTool.handler(
              { ...(args.screen !== undefined ? { screen: args.screen } : {}), format: 'jpeg' },
              toolCtx
            ),
            activeWinTool ? activeWinTool.handler({}, toolCtx).catch(() => null) : Promise.resolve(null),
          ]);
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
      inputSchema: {
        type: 'object',
        properties: {
          instruction: { type: 'string', description: 'Transformation instruction (e.g. "Convert CSV to JSON").' },
          writeBack: {
            type: 'boolean',
            description: 'Write the transformed result back to the clipboard when not Read-Only (default: false).',
          },
        },
        required: ['instruction'],
      },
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
        const clipRes = await readTool.handler({}, toolCtx);
        const clipText = String(/** @type {Record<string, unknown>} */ (clipRes)?.text ?? '');

        const resp = await runSingleLlmTurn({
          llmRouter,
          serviceId: 'desktop',
          systemPrompt:
            'You transform clipboard text according to the user instruction. Output ONLY the transformed text with no extra commentary.',
          userPrompt: `Instruction: ${instruction}\n\nClipboard text:\n${sanitizeToolOutputForLlm(clipText, 12000)}`,
          timeoutMs: ta.timeoutMs,
          signal: ctx?.signal,
        });

        const resultText = resp.text;
        let wroteBack = false;
        if (writeBack) {
          if (!writeTool) throw new Error('clipboard_write tool is not registered.');
          await writeTool.handler({ text: resultText }, toolCtx);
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
  ];
}
