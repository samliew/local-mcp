// @ts-check
import { McpServiceBase } from '../shared/mcp-service-base.js';
import { createDesktopTaskAgentTools } from './task-agent.js';
import { createDesktopTools } from './tools.js';
import { DEFAULT_TASK_AGENT_SETTINGS } from '../shared/settings-store.js';

/**
 * `Local Desktop` MCP service implementing {@link import('../shared/service-plugin.js').McpServicePlugin}.
 *
 * Exposes clipboard access (`clipboardy`), display/screenshot capture (`screenshot-desktop` + `sharp`),
 * and active-window inspection over `/desktop/mcp`.
 */
export class LocalDesktopService extends McpServiceBase {
  /**
   * @param {{
   *   enabled?: boolean,
   *   trayEnabled?: boolean,
   *   readOnly?: boolean,
   *   allowScreenCapture?: boolean,
   *   allowClipboardWrite?: boolean,
   *   maxImageWidth?: number,
   *   imageQuality?: number,
   *   disabledTools?: string[],
   *   auditLog?: import('../shared/audit-log.js').AuditLog | null,
   *   approvalQueue?: import('../shared/approval-queue.js').ApprovalQueue | null,
   *   approvalTimeoutMs?: number,
   *   screenshotGallery?: import('../local-browser/mcp-transform.js').ScreenshotGallery | null,
   *   llmRouter?: import('../shared/llm-providers.js').LlmProviderRouter | null,
   *   getTaskAgentSettings?: () => import('../shared/settings-store.js').TaskAgentSettings,
   *   isGlobalReadOnly?: () => boolean,
   *   providers?: Parameters<typeof createDesktopTools>[0],
   * }} [options]
   */
  constructor(options = {}) {
    super({
      id: 'desktop',
      name: 'Local Desktop',
      description: 'System clipboard, sharp-optimized screen capture, and active window inspection.',
      routePrefix: '/desktop',
      dashboardPath: '/desktop',
      scopes: ['desktop:read', 'desktop:write'],
      enabled: options.enabled ?? true,
      trayEnabled: options.trayEnabled ?? true,
      readOnly: options.readOnly ?? false,
      isGlobalReadOnly: options.isGlobalReadOnly,
      auditLog: options.auditLog ?? null,
      approvalQueue: options.approvalQueue ?? null,
      llmRouter: options.llmRouter ?? null,
    });
    this._getTaskAgentSettings = options.getTaskAgentSettings ?? (() => DEFAULT_TASK_AGENT_SETTINGS);

    this.allowScreenCapture = options.allowScreenCapture ?? true;
    this.allowClipboardWrite = options.allowClipboardWrite ?? false;
    this.approvalTimeoutMs = options.approvalTimeoutMs ?? 60_000;
    this._screenshotGallery = options.screenshotGallery ?? null;
    this.maxImageWidth = options.maxImageWidth ?? 1280;
    this.imageQuality = options.imageQuality ?? 80;
    this.disabledTools = new Set(options.disabledTools ?? []);
    this.state = /** @type {'stopped'} */ ('stopped');

    this._telemetry = {
      totalRequests: 0,
      clipboardReads: 0,
      clipboardWrites: 0,
      screenshotsCaptured: 0,
    };

    for (const t of [
      ...createDesktopTools(options.providers),
      ...createDesktopTaskAgentTools({
        getLlmRouter: () => this._llmRouter,
        getTaskAgentSettings: () => this._getTaskAgentSettings(),
        getReadOnly: () => this.readOnly || this._isGlobalReadOnly(),
        getDisabledTools: () => this.disabledTools,
        getToolsMap: () => this._tools,
        buildContext: (signal) => this._buildToolContext({ signal }),
      }),
    ]) {
      this.registerTool(t);
    }
  }

  /** @returns {import('../shared/service-plugin.js').ServiceHealthStatus} */
  getStatus() {
    return {
      ...super.getStatus(),
      details: {
        readOnly: this.readOnly || this._isGlobalReadOnly(),
        allowScreenCapture: this.allowScreenCapture,
        allowClipboardWrite: this.allowClipboardWrite,
        maxImageWidth: this.maxImageWidth,
        imageQuality: this.imageQuality,
      },
    };
  }

  /** @returns {{ totalRequests: number, clipboardReads: number, clipboardWrites: number, screenshotsCaptured: number, sampleCount: number, p50Ms: number, p95Ms: number, topTools: Array<{ tool: string, count: number }> }} */
  getTelemetry() {
    const snap = this._telemetryTracker.getSnapshot();
    return {
      ...this._telemetry,
      sampleCount: snap.sampleCount,
      p50Ms: snap.p50Ms,
      p95Ms: snap.p95Ms,
      topTools: snap.topTools,
    };
  }

  /**
   * @param {{ signal?: AbortSignal, progress?: (progress: number, total?: number, message?: string) => void }} runtime
   * @returns {Record<string, unknown>}
   */
  _buildToolContext(runtime) {
    return {
      ...super._buildToolContext(runtime),
      getDesktopSecurity: () => ({
        readOnly: this.readOnly || this._isGlobalReadOnly(),
        allowScreenCapture: this.allowScreenCapture,
        allowClipboardWrite: this.allowClipboardWrite,
        maxImageWidth: this.maxImageWidth,
        imageQuality: this.imageQuality,
      }),
      recordScreenshot: this._screenshotGallery
        ? (
            /** @type {{ toolName: string, mimeType: string, buffer: Buffer, originalBytes: number, optimizedBytes: number }} */ item
          ) => {
            this._screenshotGallery?.add({ ...item, serviceId: 'desktop' });
          }
        : undefined,
      requestApproval: this._approvalQueue
        ? async (/** @type {string} */ toolName, /** @type {Record<string, unknown>} */ args) => {
            if (!this._approvalQueue) return { approved: true };
            return this._approvalQueue.requestApproval({
              toolName,
              argsSummary: JSON.stringify(args).slice(0, 200),
              clientIp: 'mcp',
              timeoutMs: this.approvalTimeoutMs,
              signal: runtime.signal,
            });
          }
        : undefined,
    };
  }

  /**
   * @param {import('../shared/mcp-service-base.js').McpToolEntry} tool
   */
  _onToolExecuted(tool) {
    this._telemetry.totalRequests += 1;
    if (tool.name === 'clipboard_read') this._telemetry.clipboardReads += 1;
    if (tool.name === 'clipboard_write') this._telemetry.clipboardWrites += 1;
    if (tool.name === 'screen_capture') this._telemetry.screenshotsCaptured += 1;
  }

  /**
   * Formats tool output, emitting a native MCP `image` block alongside `structuredContent` for `screen_capture`.
   *
   * @param {unknown} result
   * @returns {Record<string, unknown>}
   */
  _formatToolResult(result) {
    if (result && typeof result === 'object' && '__imageBlock' in result) {
      const { __imageBlock, ...rest } =
        /** @type {{ __imageBlock: { data: string, mimeType: string } } & Record<string, unknown>} */ (result);
      return {
        content: [
          { type: 'image', data: __imageBlock.data, mimeType: __imageBlock.mimeType },
          { type: 'text', text: JSON.stringify(rest) },
        ],
        structuredContent: rest,
        isError: false,
      };
    }
    return super._formatToolResult(result);
  }
}
