// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import { MCP_APP_BUNDLES } from '../../scripts/build-assets.mjs';
import { LocalAutomationService, MCP_APP_AUTOMATION_PANEL_URI } from '../../src/local-automation/service.js';
import { LocalConnectorService, MCP_APP_CONNECTOR_PANEL_URI } from '../../src/local-connector/service.js';
import { LocalDbService, MCP_APP_DB_PANEL_URI } from '../../src/local-db/service.js';
import { LocalDesktopService, MCP_APP_DESKTOP_PANEL_URI } from '../../src/local-desktop/service.js';
import { LocalDownloadService, MCP_APP_DOWNLOAD_PANEL_URI } from '../../src/local-download/service.js';
import { LocalFolderService, MCP_APP_FOLDER_PANEL_URI } from '../../src/local-folder/service.js';
import { LocalTerminalService, MCP_APP_TERMINAL_PANEL_URI } from '../../src/local-terminal/service.js';
import { ServiceRegistry } from '../../src/shared/service-plugin.js';
import { MCP_APP_CONTROL_CENTER_URI, UnifiedMcpGateway } from '../../src/shared/unified-mcp.js';
import { createTempDir } from '../helpers/test-utils.js';

const ALL_SCOPES = [
  'terminal:read',
  'terminal:write',
  'download:read',
  'download:write',
  'folder:read',
  'folder:write',
  'desktop:read',
  'desktop:write',
  'connector:read',
  'connector:write',
  'db:read',
  'db:write',
  'automation:read',
  'automation:write',
];

describe('Antigravity MCP App Plugin Panels', () => {
  it('builds all 10 self-contained MCP App HTML bundles under 10 MiB with valid JS and font-weight <= 500', async () => {
    assert.equal(MCP_APP_BUNDLES.length, 10);
    for (const bundle of MCP_APP_BUNDLES) {
      const html = await fs.readFile(bundle.outPath, 'utf8');
      assert.ok(Buffer.byteLength(html, 'utf8') < 10 * 1024 * 1024, `${bundle.id} must be < 10 MiB`);
      assert.match(html, /^<!doctype html>/i, `${bundle.id} must start with <!doctype html>`);
      assert.equal(html.includes('/* <!--APP_SCRIPT--> */'), false, `${bundle.id} must inline its script`);
      assert.equal(html.includes('/* <!--BASE_CSS--> */'), false, `${bundle.id} must inline base CSS`);
      assert.doesNotMatch(html, /font-weight:\s*(?:bold|bolder)\b/i, `${bundle.id} must not use bold/bolder`);
      for (const m of html.matchAll(/font-weight:\s*(\d+)/gi)) {
        assert.ok(Number(m[1]) <= 500, `${bundle.id} must cap font-weight at 500, found ${m[0]}`);
      }
      // Syntax-check every inline <script> inside the built bundle via vm.Script
      const scripts = [...html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/gi)];
      assert.ok(scripts.length >= 1, `${bundle.id} must contain at least one inline <script>`);
      for (let i = 0; i < scripts.length; i += 1) {
        assert.doesNotThrow(
          () => new vm.Script(scripts[i][1], { filename: `${bundle.id}-script-${i}.js` }),
          `${bundle.id} inline script #${i} must parse cleanly`
        );
      }
    }
  });

  it('registers ui:// resources, entrypoints, {} invocation, and localhost/readOnly/toolProfile gating across all 8 runtime panels', async (t) => {
    const tmpDir = await createTempDir('lmcp-panels-', t);
    let globalReadOnly = false;
    const registry = new ServiceRegistry();

    const terminalSvc = new LocalTerminalService({
      isGlobalReadOnly: () => globalReadOnly,
    });
    const downloadSvc = new LocalDownloadService({
      isGlobalReadOnly: () => globalReadOnly,
    });
    const folderSvc = new LocalFolderService({
      initialMounts: [{ name: 'demo', rootPath: tmpDir, readOnly: false, addedAt: new Date().toISOString() }],
      isGlobalReadOnly: () => globalReadOnly,
    });
    const desktopSvc = new LocalDesktopService({
      isGlobalReadOnly: () => globalReadOnly,
    });
    const connectorSvc = new LocalConnectorService({
      enabled: true,
      isGlobalReadOnly: () => globalReadOnly,
    });
    const dbSvc = new LocalDbService({
      enabled: true,
      isGlobalReadOnly: () => globalReadOnly,
    });
    const automationSvc = new LocalAutomationService({
      enabled: true,
      dataDir: tmpDir,
      isGlobalReadOnly: () => globalReadOnly,
    });

    await Promise.all([
      terminalSvc.start(),
      downloadSvc.start(),
      folderSvc.start(),
      desktopSvc.start(),
      connectorSvc.start(),
      dbSvc.start(),
      automationSvc.start(),
    ]);
    registry.register(terminalSvc);
    registry.register(downloadSvc);
    registry.register(folderSvc);
    registry.register(desktopSvc);
    registry.register(connectorSvc);
    registry.register(dbSvc);
    registry.register(automationSvc);

    const gateway = new UnifiedMcpGateway({
      registry,
      operatorController: {
        getOperatorStatus: async () => ({
          paused: false,
          readOnlyMode: globalReadOnly,
          services: registry.list().map((s) => s.getStatus()),
          pendingApprovals: [],
        }),
        decideApproval: async () => ({ found: false }),
        updateSettings: async (patch) => {
          if (typeof patch.readOnlyMode === 'boolean') globalReadOnly = patch.readOnlyMode;
          return { readOnlyMode: globalReadOnly };
        },
        setServiceEnabled: async (serviceId, enabled) => ({ id: serviceId, enabled }),
      },
    });

    try {
      const localAuth = {
        method: /** @type {const} */ ('token'),
        scopes: ALL_SCOPES,
        isLocalhost: true,
      };
      const remoteAuth = {
        method: /** @type {const} */ ('token'),
        scopes: ALL_SCOPES,
        isLocalhost: false,
      };
      const readonlyProfileAuth = {
        method: /** @type {const} */ ('token'),
        scopes: ALL_SCOPES,
        isLocalhost: true,
        toolProfile: 'readonly',
      };

      // 1. resources/list exposes all 8 runtime ui:// resources (Control Center + 7 services)
      const resList = await gateway._dispatchRpc(
        { jsonrpc: '2.0', id: 1, method: 'resources/list', params: {} },
        localAuth,
        '127.0.0.1',
        'POST',
        '/mcp'
      );
      const resources = /** @type {Array<{ uri: string, mimeType?: string }>} */ (
        /** @type {{ resources?: unknown }} */ (resList?.result)?.resources ?? []
      );
      const expectedUris = [
        MCP_APP_CONTROL_CENTER_URI,
        MCP_APP_TERMINAL_PANEL_URI,
        MCP_APP_DOWNLOAD_PANEL_URI,
        MCP_APP_FOLDER_PANEL_URI,
        MCP_APP_DESKTOP_PANEL_URI,
        MCP_APP_CONNECTOR_PANEL_URI,
        MCP_APP_DB_PANEL_URI,
        MCP_APP_AUTOMATION_PANEL_URI,
      ];
      for (const uri of expectedUris) {
        const found = resources.find((r) => r.uri === uri);
        assert.ok(found, `Expected ${uri} in resources/list`);
        assert.equal(found.mimeType, 'text/html;profile=mcp-app');

        // resources/read serves self-contained HTML
        const readRes = await gateway._dispatchRpc(
          { jsonrpc: '2.0', id: `read-${uri}`, method: 'resources/read', params: { uri } },
          localAuth,
          '127.0.0.1',
          'POST',
          '/mcp'
        );
        const contents = /** @type {Array<{ uri: string, mimeType: string, text: string }>} */ (
          /** @type {{ contents?: unknown }} */ (readRes?.result)?.contents ?? []
        );
        assert.equal(contents.length, 1);
        assert.equal(contents[0].mimeType, 'text/html;profile=mcp-app');
        assert.match(contents[0].text, /^<!doctype html>/i);
      }

      // 2. tools/list exposes all 8 entrypoint tools with aux_pane + global entrypoints
      const toolsList = await gateway._dispatchRpc(
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        localAuth,
        '127.0.0.1',
        'POST',
        '/mcp'
      );
      const tools = /** @type {Array<{ name: string, _meta?: Record<string, any> }>} */ (
        /** @type {{ tools?: unknown }} */ (toolsList?.result)?.tools ?? []
      );

      const expectedPanels = [
        { tool: 'lmcp_open_control_center', uri: MCP_APP_CONTROL_CENTER_URI, hideComposer: false },
        { tool: 'terminal_open_panel', uri: MCP_APP_TERMINAL_PANEL_URI, hideComposer: true },
        { tool: 'download_open_panel', uri: MCP_APP_DOWNLOAD_PANEL_URI, hideComposer: false },
        { tool: 'folder_open_panel', uri: MCP_APP_FOLDER_PANEL_URI, hideComposer: false },
        { tool: 'desktop_open_panel', uri: MCP_APP_DESKTOP_PANEL_URI, hideComposer: false },
        { tool: 'connector_open_panel', uri: MCP_APP_CONNECTOR_PANEL_URI, hideComposer: false },
        { tool: 'db_open_panel', uri: MCP_APP_DB_PANEL_URI, hideComposer: false },
        { tool: 'automation_open_panel', uri: MCP_APP_AUTOMATION_PANEL_URI, hideComposer: false },
      ];

      for (const spec of expectedPanels) {
        const toolDef = tools.find((item) => item.name === spec.tool);
        assert.ok(toolDef, `Expected tool ${spec.tool} in tools/list`);
        assert.equal(toolDef._meta?.ui?.resourceUri, spec.uri);
        const eps = toolDef._meta?.['com.google.antigravity/ui']?.entrypoints;
        assert.ok(Array.isArray(eps), `Expected entrypoints on ${spec.tool}`);
        const aux = eps.find((/** @type {{ type: string }} */ e) => e.type === 'aux_pane');
        const glob = eps.find((/** @type {{ type: string }} */ e) => e.type === 'global');
        assert.ok(aux, `Expected aux_pane entrypoint on ${spec.tool}`);
        assert.ok(glob, `Expected global entrypoint on ${spec.tool}`);
        if (spec.hideComposer) {
          assert.equal(aux.hideFloatingComposer, true);
        }

        // Calling with {} works cleanly for localhost, remote, and readonly key profiles
        const localCall = await gateway._dispatchRpc(
          {
            jsonrpc: '2.0',
            id: `call-local-${spec.tool}`,
            method: 'tools/call',
            params: { name: spec.tool, arguments: {} },
          },
          localAuth,
          '127.0.0.1',
          'POST',
          '/mcp'
        );
        const localData =
          /** @type {{ structuredContent?: Record<string, unknown>, isError?: boolean } | undefined} */ (
            localCall?.result
          );
        assert.equal(localData?.isError, false);
        assert.equal(localData?.structuredContent?.isLocalhost, true);

        const remoteCall = await gateway._dispatchRpc(
          {
            jsonrpc: '2.0',
            id: `call-remote-${spec.tool}`,
            method: 'tools/call',
            params: { name: spec.tool, arguments: {} },
          },
          remoteAuth,
          '203.0.113.10',
          'POST',
          '/mcp'
        );
        const remoteData =
          /** @type {{ structuredContent?: Record<string, unknown>, isError?: boolean } | undefined} */ (
            remoteCall?.result
          );
        assert.equal(remoteData?.isError, false);
        assert.equal(remoteData?.structuredContent?.isLocalhost, false);

        const roProfileCall = await gateway._dispatchRpc(
          {
            jsonrpc: '2.0',
            id: `call-ro-${spec.tool}`,
            method: 'tools/call',
            params: { name: spec.tool, arguments: {} },
          },
          readonlyProfileAuth,
          '127.0.0.1',
          'POST',
          '/mcp'
        );
        const roData = /** @type {{ structuredContent?: Record<string, unknown>, isError?: boolean } | undefined} */ (
          roProfileCall?.result
        );
        assert.equal(roData?.isError, false);
        assert.equal(roData?.structuredContent?.toolProfile, 'readonly');
      }

      // 3. App-only state tools carry visibility: ['app'] and reflect globalReadOnly
      globalReadOnly = true;
      for (const appTool of [
        'lmcp_control_center_get_state',
        'terminal_app_get_state',
        'download_app_get_state',
        'folder_app_get_state',
        'folder_app_list_dir',
        'desktop_app_get_state',
        'connector_app_get_state',
        'db_app_get_state',
        'automation_app_get_state',
      ]) {
        const toolDef = tools.find((item) => item.name === appTool);
        assert.ok(toolDef, `Expected app tool ${appTool} in tools/list`);
        assert.deepEqual(toolDef._meta?.ui?.visibility, ['app']);
      }

      const termRoState = await gateway._dispatchRpc(
        { jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'terminal_app_get_state', arguments: {} } },
        localAuth,
        '127.0.0.1',
        'POST',
        '/mcp'
      );
      const termData = /** @type {{ structuredContent?: Record<string, unknown> } | undefined} */ (termRoState?.result);
      assert.equal(termData?.structuredContent?.readOnly, true);

      // 4. folder_app_list_dir works for mounted folder
      await fs.writeFile(path.join(tmpDir, 'hello.txt'), 'hi', 'utf8');
      const dirRes = await gateway._dispatchRpc(
        {
          jsonrpc: '2.0',
          id: 100,
          method: 'tools/call',
          params: { name: 'folder_app_list_dir', arguments: { mount: 'demo' } },
        },
        localAuth,
        '127.0.0.1',
        'POST',
        '/mcp'
      );
      const dirData =
        /** @type {{ structuredContent?: { items?: Array<{ name: string }> }, isError?: boolean } | undefined} */ (
          dirRes?.result
        );
      assert.equal(dirData?.isError, false);
      assert.ok((dirData?.structuredContent?.items ?? []).some((e) => e.name === 'hello.txt'));
    } finally {
      await Promise.all([
        terminalSvc.stop(),
        downloadSvc.stop(),
        folderSvc.stop(),
        desktopSvc.stop(),
        connectorSvc.stop(),
        dbSvc.stop(),
        automationSvc.stop(),
      ]);
    }
  });
});
