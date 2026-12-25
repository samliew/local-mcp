// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createAutomationTools } from '../../src/local-automation/tools.js';
import {
  BROWSER_APP_GET_SCREENSHOT_TOOL,
  BROWSER_APP_GET_STATE_TOOL,
  BROWSER_BATCH_STEPS_TOOL,
  BROWSER_EXTRACT_TOOL,
  BROWSER_INSPECT_PAGE_TOOL,
  BROWSER_OPEN_MONITOR_TOOL,
  BROWSER_RUN_TASK_TOOL,
  BROWSER_SCROLL_CAPTURE_TOOL,
} from '../../src/local-browser/browser-agent.js';
import { createMcpFederationTools } from '../../src/local-connector/mcp-federation-tools.js';
import { createConnectorTaskAgentTools } from '../../src/local-connector/task-agent.js';
import { createConnectorTools } from '../../src/local-connector/tools.js';
import { createDbTools } from '../../src/local-db/tools.js';
import { createDesktopInputTools } from '../../src/local-desktop/input-tools.js';
import { createRemoteDesktopTools } from '../../src/local-desktop/remote-desktop-tools.js';
import { createDesktopTaskAgentTools } from '../../src/local-desktop/task-agent.js';
import { createDesktopTools } from '../../src/local-desktop/tools.js';
import { createDownloadTaskAgentTools } from '../../src/local-download/task-agent.js';
import { createDownloadTools } from '../../src/local-download/tools.js';
import { createFolderTaskAgentTools } from '../../src/local-folder/task-agent.js';
import { createBatchTools } from '../../src/local-folder/tools/batch-tools.js';
import { createAstTools } from '../../src/local-folder/tools/code-intel.js';
import { createDataTools } from '../../src/local-folder/tools/data-tools.js';
import { createDocTools } from '../../src/local-folder/tools/doc-tools.js';
import { createFsTools } from '../../src/local-folder/tools/fs-tools.js';
import { createGitTools } from '../../src/local-folder/tools/git-tools.js';
import { createPdfTools } from '../../src/local-folder/tools/pdf-tools.js';
import { createPresetAndShellTools } from '../../src/local-folder/tools/preset-shell-tools.js';
import { createSemanticSearchTools } from '../../src/local-folder/tools/search-tools.js';
import { createWebTools } from '../../src/local-folder/tools/web-tools.js';
import { createTerminalTaskAgentTools } from '../../src/local-terminal/task-agent.js';
import { createTerminalTools } from '../../src/local-terminal/tools.js';
import { McpServiceBase } from '../../src/shared/mcp-service-base.js';
import { ServiceRegistry } from '../../src/shared/service-plugin.js';
import { DEFAULT_DOWNLOAD_SETTINGS, DEFAULT_MESHCENTRAL_SETTINGS } from '../../src/shared/settings-store.js';
import { UnifiedMcpGateway } from '../../src/shared/unified-mcp.js';

const HINT_KEYS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];

/**
 * Asserts that a tool object defines all four MCP annotation hints as explicit booleans.
 *
 * @param {{ name?: unknown, annotations?: Record<string, unknown> }} tool
 */
function assertAllFourHints(tool) {
  const name = String(tool.name ?? '<unnamed>');
  assert.ok(tool.annotations && typeof tool.annotations === 'object', `${name} is missing annotations`);
  for (const key of HINT_KEYS) {
    assert.equal(
      typeof tool.annotations[key],
      'boolean',
      `${name}.annotations.${key} must be an explicit boolean (got ${typeof tool.annotations[key]})`
    );
  }
}

describe('MCP tool annotations', () => {
  it('every tool across all 8 services and synthetic browser tools defines all four explicit boolean hints', () => {
    const noopTaskDeps = {
      getLlmRouter: () => null,
      getTaskAgentSettings: () => ({
        enabled: true,
        fallbackEnabled: true,
        maxSteps: 10,
        timeoutMs: 30_000,
        llmTimeoutMs: 15_000,
        visionFallback: false,
        localFallbackOrder: [],
        cloudFallbackOrder: [],
      }),
      getReadOnly: () => false,
      getToolsMap: () => new Map(),
      buildContext: () => ({}),
    };
    const stubDeps = /** @type {any} */ (new Proxy({}, { get: () => () => null }));

    const allTools = [
      // Local Browser synthetic & MCP App tools
      BROWSER_RUN_TASK_TOOL,
      BROWSER_BATCH_STEPS_TOOL,
      BROWSER_INSPECT_PAGE_TOOL,
      BROWSER_EXTRACT_TOOL,
      BROWSER_SCROLL_CAPTURE_TOOL,
      BROWSER_OPEN_MONITOR_TOOL,
      BROWSER_APP_GET_STATE_TOOL,
      BROWSER_APP_GET_SCREENSHOT_TOOL,

      // Local Folder tools (including data, pdf, and semantic search)
      ...createFsTools(),
      ...createBatchTools(),
      ...createAstTools(),
      ...createDataTools(),
      ...createDocTools(),
      ...createGitTools(),
      ...createPdfTools(),
      ...createPresetAndShellTools({ getPresets: () => [] }).tools,
      ...createSemanticSearchTools(stubDeps),
      ...createWebTools(),
      ...createFolderTaskAgentTools(noopTaskDeps),

      // Local Terminal tools
      ...createTerminalTools(),
      ...createTerminalTaskAgentTools(noopTaskDeps),

      // Local Desktop tools (including input and remote desktop)
      ...createDesktopTools(),
      ...createDesktopInputTools(stubDeps),
      ...createRemoteDesktopTools({
        getManager: () => null,
        getClient: () => null,
        getSettings: () => ({ ...DEFAULT_MESHCENTRAL_SETTINGS }),
      }),
      ...createDesktopTaskAgentTools(noopTaskDeps),

      // Local Download tools
      ...createDownloadTools({
        getManager: () => null,
        getIpcClient: () => /** @type {any} */ (null),
        getCliClient: () => /** @type {any} */ ({}),
        getSettings: () => ({ ...DEFAULT_DOWNLOAD_SETTINGS }),
      }),
      ...createDownloadTaskAgentTools(noopTaskDeps),

      // Local Connector tools (REST/OAuth, MCP federation, and task agent)
      ...createConnectorTools(stubDeps),
      ...createMcpFederationTools(stubDeps),
      ...createConnectorTaskAgentTools(noopTaskDeps),

      // Local DB tools
      ...createDbTools(stubDeps),

      // Local Automation tools
      ...createAutomationTools(stubDeps),
    ];

    assert.ok(allTools.length >= 120, `Expected at least 120 tools across all 8 services, got ${allTools.length}`);
    for (const tool of allTools) {
      assertAllFourHints(tool);
    }
  });

  it('McpServiceBase.listActiveTools() and UnifiedMcpGateway dynamic meta tools emit all four hints', async () => {
    const svc = new McpServiceBase({
      id: 'sample',
      name: 'Sample',
      description: 'Sample service',
      routePrefix: '/sample',
      scopes: ['sample:read'],
    });
    svc.registerTool({
      name: 'sample_read',
      category: 'read',
      requiredScope: 'sample:read',
      description: 'Read sample data',
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      inputSchema: { type: 'object', properties: {} },
      handler: async () => ({ ok: true }),
    });

    const activeTools = svc.listActiveTools(['sample:read']);
    assert.equal(activeTools.length, 1);
    assertAllFourHints(activeTools[0]);

    const registry = new ServiceRegistry();
    registry.register(svc);
    const gateway = new UnifiedMcpGateway({ registry });
    const unifiedReply = await gateway._dispatchRpc(
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { method: 'token', scopes: ['sample:read'], dynamicTools: true },
      '127.0.0.1',
      'POST',
      '/mcp',
      {}
    );
    const unifiedTools =
      /** @type {{ result?: { tools?: Array<{ name?: string, annotations?: Record<string, unknown> }> } }} */ (
        unifiedReply
      )?.result?.tools;
    assert.ok(Array.isArray(unifiedTools));
    const searchTool = unifiedTools.find((t) => t.name === 'tools_search');
    const enableTool = unifiedTools.find((t) => t.name === 'tools_enable');
    assert.ok(searchTool, 'tools_search should be listed');
    assert.ok(enableTool, 'tools_enable should be listed');
    assertAllFourHints(searchTool);
    assertAllFourHints(enableTool);
  });
});
