// @ts-check
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runDoctor } from '../../src/shared/doctor.js';
import { McpServiceBase } from '../../src/shared/mcp-service-base.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('Phase 1.4 remediation_hint & doctor legacy workflow check', () => {
  it('returns structuredContent.remediation_hint and Hint text on Read-Only block', async () => {
    const svc = new McpServiceBase({
      id: 'folder',
      name: 'Test Folder',
      description: 'Test folder service',
      routePrefix: '/folder',
      scopes: ['folder:read', 'folder:write'],
      readOnly: true,
    });
    svc.registerTool({
      name: 'write_demo',
      description: 'Mutating test tool',
      category: 'write',
      requiredScope: 'folder:write',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    });

    const rpcReply = await svc._dispatchRpc(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'write_demo', arguments: {} } },
      { method: 'token', scopes: ['folder:read', 'folder:write'], isLocalhost: true },
      '127.0.0.1',
      'POST',
      '/folder/mcp'
    );
    const result = /** @type {any} */ (rpcReply?.result);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Read-Only/i);
    assert.match(result.content[0].text, /Hint:/);
    assert.equal(result.structuredContent.code, 'READ_ONLY_MODE');
    assert.ok(result.structuredContent.remediation_hint);
  });

  it('doctor warns when persisted workflows use legacy camelCase tool args', async (t) => {
    const dataDir = await createTempDir('doctor-wf-', t);
    const wfDir = path.join(dataDir, 'automation', 'workflows');
    await mkdir(wfDir, { recursive: true });
    await writeFile(
      path.join(wfDir, 'legacy.yaml'),
      [
        'id: legacy',
        'steps:',
        '  - id: s1',
        '    service: terminal',
        '    tool: terminal_exec',
        '    args:',
        '      timeoutMs: 5000',
        '      stripAnsi: true',
        '',
      ].join('\n'),
      'utf8'
    );

    const report = await runDoctor(
      /** @type {any} */ ({
        dataDir,
        keysFile: path.join(dataDir, 'keys.json'),
        configFile: path.join(dataDir, 'config.json'),
        downloadDir: path.join(dataDir, 'download'),
        mdmBinDir: path.join(dataDir, 'bin', 'mdm'),
        meshcentralDir: path.join(dataDir, 'meshcentral'),
        playwrightPort: 18931,
        proxyPort: 18932,
        dashboardPort: 18933,
        funnelEnabled: false,
        tunnelProvider: 'none',
        agentEnabled: false,
        services: {
          desktop: { enabled: false },
          download: { enabled: false },
        },
      }),
      {
        isPortOpenFn: async () => false,
        tailscaleManager: /** @type {any} */ ({
          getStatus: async () => ({ available: false, error: 'skip' }),
        }),
      }
    );

    const wfCheck = report.checks.find((c) => c.name === 'Automation Workflows (snake_case)');
    assert.ok(wfCheck, 'expected Automation Workflows (snake_case) doctor check');
    assert.equal(wfCheck.status, 'warn');
    assert.match(wfCheck.detail, /legacy\.yaml/);
    assert.match(wfCheck.detail, /stripAnsi/);
    assert.match(wfCheck.detail, /timeoutMs/);
  });
});
