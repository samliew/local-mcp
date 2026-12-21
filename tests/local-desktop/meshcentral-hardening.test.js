// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { redactSetupMessage } from '../../scripts/setup-meshcentral.mjs';
import { findLocalMeshAgentBinary } from '../../src/local-desktop/meshagent-installer.js';
import { redactMeshCentralLog } from '../../src/local-desktop/meshcentral-manager.js';
import { isAllowedRequestHostname, MeshCtrlClient } from '../../src/local-desktop/meshctrl-client.js';
import { createRemoteDesktopTools } from '../../src/local-desktop/remote-desktop-tools.js';
import { DEFAULT_MESHCENTRAL_SETTINGS, mergeMeshCentralSettings } from '../../src/shared/settings-store.js';

/**
 * Creates a minimal fake MeshCentralManager for unit tests.
 *
 * @param {string} baseDir
 */
function createFakeManager(baseDir) {
  const snap = {
    state: /** @type {'running'} */ ('running'),
    enabled: true,
    port: 4430,
    lanOnly: true,
    externalHost: '',
    lastError: null,
    pid: 12345,
    restartCount: 0,
    localNodeId: /** @type {string | null} */ ('node//local1'),
    agentEnrolled: true,
    agentOnline: true,
    baseDir,
    dataDir: path.join(baseDir, 'meshcentral-data'),
    loginKeyFile: path.join(baseDir, 'meshcentral-data', 'mcp-loginkey.txt'),
  };
  return /** @type {any} */ ({
    getSnapshot: () => ({ ...snap }),
    getSettings: () => ({ ...DEFAULT_MESHCENTRAL_SETTINGS, port: snap.port, externalHost: snap.externalHost }),
    getPaths: () => ({
      baseDir: snap.baseDir,
      dataDir: snap.dataDir,
      filesDir: path.join(snap.baseDir, 'meshcentral-files'),
      installersDir: path.join(snap.baseDir, 'installers'),
      configFile: path.join(snap.dataDir, 'config.json'),
      loginKeyFile: snap.loginKeyFile,
      dbFile: path.join(snap.dataDir, 'meshcentral.db'),
    }),
    setLocalNodeInfo: (
      /** @type {{ localNodeId: string | null, agentEnrolled: boolean, agentOnline?: boolean }} */ info
    ) => {
      snap.localNodeId = info.localNodeId;
      snap.agentEnrolled = info.agentEnrolled;
      snap.agentOnline = Boolean(info.agentOnline);
    },
  });
}

describe('MeshCentral & Remote Desktop hardening regressions', () => {
  it('validates externalHost in mergeMeshCentralSettings and rejects URL injection tokens', () => {
    const valid = mergeMeshCentralSettings({ externalHost: 'host.tail.ts.net:8443' }, DEFAULT_MESHCENTRAL_SETTINGS);
    assert.equal(valid.externalHost, 'host.tail.ts.net:8443');

    const validIpv6 = mergeMeshCentralSettings({ externalHost: '[::1]:4430' }, DEFAULT_MESHCENTRAL_SETTINGS);
    assert.equal(validIpv6.externalHost, '[::1]:4430');

    for (const bad of [
      'evil.com@good.ts.net',
      'good.ts.net/path',
      'good.ts.net?foo=1',
      'good.ts.net#frag',
      'good..ts.net',
      'good.ts.net with space',
    ]) {
      const merged = mergeMeshCentralSettings({ externalHost: bad }, DEFAULT_MESHCENTRAL_SETTINGS);
      assert.equal(merged.externalHost, '', `Expected invalid externalHost "${bad}" to fall back to empty string`);
    }
  });

  it('redacts --pass, --loginkey, --loginpass, --loginkeyfile, and Bearer tokens', () => {
    const raw =
      'meshctrl --pass supersecret --loginkey abc123 --loginpass pw99 --loginkeyfile /tmp/k.txt Authorization: Bearer tok_xyz';
    const r1 = redactMeshCentralLog(raw);
    const r2 = redactSetupMessage(raw);
    for (const out of [r1, r2]) {
      assert.ok(!out.includes('supersecret'));
      assert.ok(!out.includes('abc123'));
      assert.ok(!out.includes('pw99'));
      assert.ok(!out.includes('/tmp/k.txt'));
      assert.ok(!out.includes('tok_xyz'));
    }
  });

  it('rejects unspecified bind addresses in isAllowedRequestHostname while allowing loopback and RFC1918', () => {
    assert.equal(isAllowedRequestHostname('0.0.0.0'), false);
    assert.equal(isAllowedRequestHostname('::'), false);
    assert.equal(isAllowedRequestHostname('::0'), false);
    assert.equal(isAllowedRequestHostname('127.0.0.1'), true);
    assert.equal(isAllowedRequestHostname('192.168.1.50'), true);
  });

  it('rejects leading-dash CLI option injection in MeshCtrlClient.sendMessage', async () => {
    const manager = createFakeManager(path.join(os.tmpdir(), 'mc-hardening-msg'));
    const client = new MeshCtrlClient({
      manager,
      execFileFn: async () => ({ stdout: '', stderr: '' }),
    });
    await assert.rejects(
      () => client.sendMessage({ message: '--loginkeyfile=/etc/passwd' }),
      /cannot start with "-"/i
    );
    await assert.rejects(() => client.sendMessage({ message: 'hello', title: '--evil' }), /cannot start with "-"/i);
  });

  it('rejects conflicting fileSharing=false with type containing files in createShare', async () => {
    const manager = createFakeManager(path.join(os.tmpdir(), 'mc-hardening-share'));
    const client = new MeshCtrlClient({
      manager,
      execFileFn: async () => ({ stdout: '[]', stderr: '' }),
    });
    await assert.rejects(
      () => client.createShare({ nodeId: 'node//local1', fileSharing: false, type: 'desktop,files' }),
      /Conflicting share options/i
    );
  });

  it('coalesces concurrent listDevices calls and clears stale cache on empty output', async () => {
    let calls = 0;
    let returnEmpty = false;
    const manager = createFakeManager(path.join(os.tmpdir(), 'mc-hardening-devices'));
    const client = new MeshCtrlClient({
      manager,
      hostnameFn: () => 'test-host',
      execFileFn: async () => {
        calls += 1;
        await new Promise((r) => setTimeout(r, 20));
        if (returnEmpty) return { stdout: '', stderr: '' };
        return {
          stdout: JSON.stringify([{ _id: 'node//local1', name: 'test-host', conn: 1 }]),
          stderr: '',
        };
      },
    });

    const [a, b] = await Promise.all([client.listDevices(), client.listDevices()]);
    assert.equal(calls, 1);
    assert.equal(a.length, 1);
    assert.equal(b.length, 1);
    assert.notEqual(a[0], b[0]);

    returnEmpty = true;
    const refreshed = await client.listDevices({ forceRefresh: true });
    assert.equal(refreshed.length, 0);
    assert.equal(calls, 2);
  });

  it('skips symlinks and sorts candidates deterministically in findLocalMeshAgentBinary', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'mc-agent-find-'));
    try {
      const target = path.join(tmpDir, 'real-target');
      await writeFile(target, 'ok', 'utf8');
      await symlink(target, path.join(tmpDir, 'meshagent-01-link'));
      await mkdir(path.join(tmpDir, 'meshagent-02-dir'));
      const goodFile = path.join(tmpDir, 'meshagent-03-real');
      await writeFile(goodFile, 'bin', 'utf8');
      await writeFile(path.join(tmpDir, 'meshagent-04-later'), 'bin2', 'utf8');

      const found = await findLocalMeshAgentBinary({
        installersDir: tmpDir,
        platform: 'linux',
      });
      assert.equal(found, goodFile);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('re-validates SSRF after operator approval in remote_desktop_open_url', async () => {
    const manager = createFakeManager(path.join(os.tmpdir(), 'mc-hardening-ssrf'));
    let ssrfChecks = 0;
    let opened = false;
    const fakeClient = /** @type {any} */ ({
      openUrl: async () => {
        opened = true;
        return { ok: true, nodeId: 'node//local1', origin: 'https://example.com' };
      },
    });
    const tools = createRemoteDesktopTools({
      getManager: () => manager,
      getClient: () => fakeClient,
      getSettings: () => DEFAULT_MESHCENTRAL_SETTINGS,
      validateOutboundUrlFn: async (rawUrl) => {
        ssrfChecks += 1;
        if (ssrfChecks === 1) {
          return { ok: true, url: new URL(rawUrl), resolvedIps: [{ address: '93.184.216.34', family: 4 }] };
        }
        return { ok: false, reason: 'DNS rebinding blocked after approval.' };
      },
    });
    const openUrlTool = tools.find((t) => t.name === 'remote_desktop_open_url');
    assert.ok(openUrlTool);

    await assert.rejects(
      () =>
        openUrlTool.handler(
          { url: 'https://example.com/page' },
          /** @type {any} */ ({
            getDesktopSecurity: () => ({ readOnly: false }),
            requestApproval: async () => ({ approved: true }),
          })
        ),
      /DNS rebinding blocked/i
    );
    assert.equal(ssrfChecks, 2);
    assert.equal(opened, false);
  });

  it('rejects conflicting fileSharing and type in remote_desktop_share_create before approval', async () => {
    const manager = createFakeManager(path.join(os.tmpdir(), 'mc-hardening-share-tool'));
    let approvalCalled = false;
    const tools = createRemoteDesktopTools({
      getManager: () => manager,
      getClient: () => /** @type {any} */ ({ createShare: async () => ({}) }),
      getSettings: () => DEFAULT_MESHCENTRAL_SETTINGS,
    });
    const shareTool = tools.find((t) => t.name === 'remote_desktop_share_create');
    assert.ok(shareTool);

    await assert.rejects(
      () =>
        shareTool.handler(
          { fileSharing: false, type: 'desktop,files' },
          /** @type {any} */ ({
            getDesktopSecurity: () => ({ readOnly: false }),
            requestApproval: async () => {
              approvalCalled = true;
              return { approved: true };
            },
          })
        ),
      /Conflicting share options/i
    );
    assert.equal(approvalCalled, false);
  });
});
