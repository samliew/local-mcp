// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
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
import { createRemoteDesktopTools } from '../../src/local-desktop/remote-desktop-tools.js';
import { createDesktopTaskAgentTools } from '../../src/local-desktop/task-agent.js';
import { createDesktopTools } from '../../src/local-desktop/tools.js';
import { createDownloadTaskAgentTools } from '../../src/local-download/task-agent.js';
import { createDownloadTools } from '../../src/local-download/tools.js';
import { createFolderTaskAgentTools } from '../../src/local-folder/task-agent.js';
import { createBatchTools } from '../../src/local-folder/tools/batch-tools.js';
import { createAstTools } from '../../src/local-folder/tools/code-intel.js';
import { createDocTools } from '../../src/local-folder/tools/doc-tools.js';
import { createFsTools } from '../../src/local-folder/tools/fs-tools.js';
import { createGitTools } from '../../src/local-folder/tools/git-tools.js';
import { createPresetShellTools } from '../../src/local-folder/tools/preset-shell-tools.js';
import { createWebTools } from '../../src/local-folder/tools/web-tools.js';
import { createTerminalTaskAgentTools } from '../../src/local-terminal/task-agent.js';
import { createTerminalTools } from '../../src/local-terminal/tools.js';
import { McpServiceBase } from '../../src/shared/mcp-service-base.js';
import { ServiceRegistry } from '../../src/shared/service-plugin.js';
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
  it('every tool across all services and synthetic browser tools defines all four explicit boolean hints', () => {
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

      // Local Folder tools
      ...createFsTools(),
      ...createBatchTools(),
      ...createAstTools(),
      ...createDocTools(),
      ...createGitTools(),
      ...createPresetShellTools({ getPresets: () => [] }).tools,
      ...createWebTools(),
      ...createFolderTaskAgentTools(noopTaskDeps),

      // Local Terminal tools
      ...createTerminalTools(),
      ...createTerminalTaskAgentTools(noopTaskDeps),

      // Local Desktop tools
      ...createDesktopTools(),
      ...createRemoteDesktopTools({
        getManager: () => null,
        getClient: () => null,
        getSettings: () => ({}),
      }),
      ...createDesktopTaskAgentTools(noopTaskDeps),

      // Local Download tools
      ...createDownloadTools({
        getManager: () => null,
        getIpcClient: () => null,
        getCliClient: () => ({}),
        getSettings: () => ({}),
        getDownloadDir: () => '',
        getReadOnly: () => false,
      }),
      ...createDownloadTaskAgentTools(noopTaskDeps),
    ];

    assert.ok(allTools.length >= 70, `Expected at least 70 tools, got ${allTools.length}`);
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

    const rpcReply = await svc.handleRpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { scopes: ['sample:read'] }
    );
    const listedTools = /** @type {{ result?: { tools?: Array<{ name?: string, annotations?: Record<string, unknown> }> } }} */ (
      rpcReply
    )?.result?.tools;
    assert.ok(Array.isArray(listedTools) && listedTools.length === 1);
    assertAllFourHints(listedTools[0]);

    const registry = new ServiceRegistry();
    registry.register(svc);
    const gateway = new UnifiedMcpGateway({ registry });
    const unifiedReply = await gateway.handleRpc(
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { method: 'token', scopes: ['sample:read'], dynamicTools: true },
      '127.0.0.1'
    );
    const unifiedTools = /** @type {{ result?: { tools?: Array<{ name?: string, annotations?: Record<string, unknown> }> } }} */ (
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
