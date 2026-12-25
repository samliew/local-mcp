// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseSetupMdmArgs } from '../../scripts/setup-mdm.mjs';
import { buildLanBaseUrl, rewriteShareUrl } from '../../src/local-desktop/meshctrl-client.js';
import { validateArchiveEntryPath } from '../../src/local-download/archive.js';
import { validateDownloadUrl, validateMagnetUrl } from '../../src/local-download/policy.js';
import { LocalDownloadService } from '../../src/local-download/service.js';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { LocalTerminalService } from '../../src/local-terminal/service.js';
import { AuditStore } from '../../src/shared/audit-store.js';
import { ServiceRegistry } from '../../src/shared/service-plugin.js';
import { validateOutboundUrl } from '../../src/shared/ssrf-guard.js';
import { TunnelManager } from '../../src/shared/tunnel-manager.js';
import { UnifiedMcpGateway } from '../../src/shared/unified-mcp.js';

describe('Comprehensive code review regression fixes', () => {
  it('blocks embedded credentials in validateOutboundUrl', async () => {
    const res = await validateOutboundUrl('https://user:pass@example.com/path');
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.match(res.reason, /embedded credentials/i);
    }
  });

  it('guards AuditStore query/telemetry/prune against NaN inputs', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-audit-nan-'));
    const store = new AuditStore(path.join(tmpDir, 'audit.sqlite'));
    try {
      const q = store.query({ limit: Number.NaN, offset: Number.NaN });
      assert.equal(Array.isArray(q.entries), true);
      assert.doesNotThrow(() => store.queryTelemetryHistory(Number.NaN));
      assert.doesNotThrow(() => store.prune(Number.NaN));
    } finally {
      store.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('TunnelManager resets provider to none on disable() and validates before tearing down', async () => {
    const tm = new TunnelManager({
      tailscale: /** @type {any} */ ({ getStatus: async () => ({ active: false }), disable: async () => {} }),
      cloudflare: /** @type {any} */ ({
        startQuickTunnel: async () => ({ active: true, publicUrl: 'https://a.trycloudflare.com' }),
        getStatus: () => ({ active: true, publicUrl: 'https://a.trycloudflare.com' }),
        stop: async () => {},
      }),
    });
    await tm.enable('cloudflare-quick');
    assert.equal(tm.getStatus().provider, 'cloudflare-quick');
    await tm.disable();
    assert.equal(tm.getStatus().provider, 'none');
    await assert.rejects(() => tm.enable(/** @type {any} */ ('invalid-provider')), /Unsupported tunnel provider/);
  });

  it('redacts pendingApprovals in Control Center panel state for remote callers', async () => {
    const registry = new ServiceRegistry();
    const unified = new UnifiedMcpGateway({
      registry,
      operatorController: /** @type {any} */ ({
        getOperatorStatus: async () => ({ paused: false, pendingApprovals: [{ id: 'secret-id' }] }),
      }),
    });
    const remoteCall = await unified._executeControlCenterPanelTool(
      'lmcp_control_center_get_state',
      {},
      { method: 'token', scopes: ['browser:read'], isLocalhost: false }
    );
    assert.equal(remoteCall.isError, false);
    assert.deepEqual(remoteCall.structuredContent?.pendingApprovals, []);
  });

  it('enforces zodSchema in LocalFolderService, LocalTerminalService, and LocalDownloadService', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-zod-'));
    const folderSvc = new LocalFolderService({
      initialMounts: [{ name: 'w', rootPath: tmpDir, readOnly: false, addedAt: new Date().toISOString() }],
    });
    const termSvc = new LocalTerminalService({ approvalRequired: false });
    const dlSvc = new LocalDownloadService({
      mdmManager: /** @type {any} */ ({
        getSnapshot: () => ({ state: 'running', installed: true, version: '1.0.0', downloadDir: tmpDir }),
        getCliClient: () => ({}),
        stop: async () => {},
      }),
      ipcClient: /** @type {any} */ ({
        list: async () => ({
          downloads: [{ id: 1, url: 'https://cdn.example.com/file.zip?X-Amz-Signature=secret123' }],
        }),
      }),
      getDownloadSettings: () => /** @type {any} */ ({ defaultDownloadDir: tmpDir, redactUrlsInAudit: true }),
    });

    try {
      await assert.rejects(
        () => folderSvc.callTool('folder_open_panel', { tab: 'invalid_tab' }, { scopes: ['folder:read'] }),
        /Invalid arguments/
      );
      await assert.rejects(
        () =>
          termSvc.callTool(
            'terminal_resize',
            { sessionId: 's1', cols: Number.NaN, rows: 24 },
            { scopes: ['terminal:write'] }
          ),
        /Invalid arguments/
      );
      const killEntry = termSvc._tools.get('terminal_kill');
      assert.notEqual(killEntry?.readOnlyAllowed, true);

      await assert.rejects(
        () => dlSvc.callTool('download_open_panel', { tab: 'bad' }, { scopes: ['download:read'] }),
        /Invalid arguments/
      );
      const panelState = /** @type {{ downloads: Array<{ url: string }> }} */ (
        await dlSvc.callTool('download_app_get_state', {}, { scopes: ['download:read'] })
      );
      assert.equal(panelState.downloads[0].url.includes('secret123'), false);
    } finally {
      await folderSvc.stop();
      await termSvc.stop();
      await dlSvc.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects ASCII control characters in download URLs, magnet URIs, and archive entry paths', async () => {
    assert.equal(validateMagnetUrl('magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567\x07').ok, false);
    const dlCheck = await validateDownloadUrl('https://example.com/a\x7fb.zip', {});
    assert.equal(dlCheck.ok, false);
    assert.equal(validateArchiveEntryPath('dir/file\x07.txt').safe, false);
  });

  it('handles unbracketed IPv6 hosts in MeshCtrlClient URL helpers and missing values in setup-mdm', () => {
    assert.equal(buildLanBaseUrl('::1', 4430, null), 'https://[::1]:4430');
    assert.equal(
      rewriteShareUrl('https://127.0.0.1:4430/?auto=1', { externalHost: '::1', port: 4430 }),
      'https://[::1]:4430/?auto=1'
    );
    assert.throws(() => parseSetupMdmArgs(['--version']), /Missing value for --version/);
    assert.throws(() => parseSetupMdmArgs(['--bin-dir']), /Missing value for --bin-dir/);
  });
});
