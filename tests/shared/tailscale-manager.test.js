// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildFunnelDisableArgs,
  buildFunnelEnableArgs,
  parseTailscaleFunnelJson,
  TailscaleManager,
} from '../../src/shared/tailscale-manager.js';

const EXISTING_ROOT_FUNNEL_JSON = JSON.stringify({
  TCP: { 443: { HTTPS: true } },
  Web: {
    'sam-pc.pigeon-adelie.ts.net:443': {
      Handlers: {
        '/': { Proxy: 'http://127.0.0.1:9494' },
      },
    },
  },
  AllowFunnel: {
    'sam-pc.pigeon-adelie.ts.net:443': true,
  },
});

describe('TailscaleManager', () => {
  it('builds targeted enable/disable args and never calls reset', () => {
    assert.deepEqual(buildFunnelEnableArgs(443, '/browser', 'http://127.0.0.1:8932'), [
      'funnel',
      '--bg',
      '--yes',
      '--https=443',
      '--set-path=/browser',
      'http://127.0.0.1:8932',
    ]);
    assert.deepEqual(buildFunnelDisableArgs(443, '/browser'), ['funnel', '--https=443', '--set-path=/browser', 'off']);
    assert.deepEqual(buildFunnelEnableArgs(8443, '', 'http://127.0.0.1:8932'), [
      'funnel',
      '--bg',
      '--yes',
      '--https=8443',
      'http://127.0.0.1:8932',
    ]);
    assert.deepEqual(buildFunnelDisableArgs(8443, ''), ['funnel', '--https=8443', 'off']);
  });

  it('coexists cleanly with an existing / mount while detecting conflicts if / is targeted', () => {
    const safeMount = parseTailscaleFunnelJson(
      EXISTING_ROOT_FUNNEL_JSON,
      null,
      443,
      '/browser',
      'http://127.0.0.1:8932'
    );
    assert.equal(safeMount.dnsName, 'sam-pc.pigeon-adelie.ts.net');
    assert.equal(safeMount.active, false);
    assert.equal(safeMount.conflict, null);
    assert.equal(safeMount.existingMounts.length, 1);

    const conflictingMount = parseTailscaleFunnelJson(
      EXISTING_ROOT_FUNNEL_JSON,
      null,
      443,
      '',
      'http://127.0.0.1:8932'
    );
    assert.ok(conflictingMount.conflict);
    assert.match(conflictingMount.conflict, /127\.0\.0\.1:9494/);
  });

  it('refuses to overwrite conflicting mount and executes surgical enable/disable commands', async () => {
    /** @type {string[][]} */
    const calls = [];
    let currentJson = EXISTING_ROOT_FUNNEL_JSON;

    /** @type {import('../../src/shared/tailscale-manager.js').ExecFileRunner} */
    const fakeExec = async (_file, args) => {
      calls.push(args);
      if (args[0] === 'funnel' && args[1] === 'status') {
        return { stdout: currentJson, stderr: '' };
      }
      if (args[0] === 'status') {
        return { stdout: JSON.stringify({ Self: { DNSName: 'sam-pc.pigeon-adelie.ts.net.' } }), stderr: '' };
      }
      if (args.includes('off')) {
        currentJson = EXISTING_ROOT_FUNNEL_JSON;
        return { stdout: '', stderr: '' };
      }
      // Enable /browser alongside /
      currentJson = JSON.stringify({
        Web: {
          'sam-pc.pigeon-adelie.ts.net:443': {
            Handlers: {
              '/': { Proxy: 'http://127.0.0.1:9494' },
              '/browser': { Proxy: 'http://127.0.0.1:8932' },
            },
          },
        },
        AllowFunnel: {
          'sam-pc.pigeon-adelie.ts.net:443': true,
        },
      });
      return { stdout: '', stderr: '' };
    };

    // Conflict guard when trying to mount / over an existing root mount (both enable AND disable must refuse!)
    const conflictingMgr = new TailscaleManager({
      httpsPort: 443,
      funnelPath: '',
      proxyPort: 8932,
      execFileFn: fakeExec,
    });
    await assert.rejects(() => conflictingMgr.enable(), /Refusing to overwrite/);
    await assert.rejects(() => conflictingMgr.disable(), /Refusing to disable foreign mount/);

    // Verify enable() fails if Funnel does not become active after CLI call
    const silentFailMgr = new TailscaleManager({
      httpsPort: 443,
      funnelPath: '/browser',
      proxyPort: 8932,
      execFileFn: async (_file, args) => {
        if (args[0] === 'funnel' && args[1] === 'status') {
          return { stdout: EXISTING_ROOT_FUNNEL_JSON, stderr: '' };
        }
        return { stdout: 'Funnel not enabled on tailnet', stderr: '' };
      },
    });
    await assert.rejects(() => silentFailMgr.enable(), /did not activate/);

    // Normalize localhost target with trailing slash
    const localhostJson = JSON.stringify({
      Web: {
        'sam-pc.pigeon-adelie.ts.net:443': {
          Handlers: { '/browser': { Proxy: 'http://localhost:8932/' } },
        },
      },
      AllowFunnel: { 'sam-pc.pigeon-adelie.ts.net:443': true },
    });
    const normSnap = parseTailscaleFunnelJson(localhostJson, null, 443, '/browser', 'http://127.0.0.1:8932');
    assert.equal(normSnap.active, true);
    assert.equal(normSnap.conflict, null);

    // Safe /browser mount enable + URL generation + surgical disable
    const mgr = new TailscaleManager({
      httpsPort: 443,
      funnelPath: '/browser',
      proxyPort: 8932,
      execFileFn: fakeExec,
    });
    const enabled = await mgr.enable();
    assert.equal(enabled.active, true);
    assert.equal(enabled.existingMounts.length, 2);

    const urls = mgr.buildPublicUrls('tok123');
    assert.equal(urls.mcpUrl, 'https://sam-pc.pigeon-adelie.ts.net/browser/mcp/tok123');
    assert.equal(urls.sseUrl, 'https://sam-pc.pigeon-adelie.ts.net/browser/sse/tok123');

    const disabled = await mgr.disable();
    assert.equal(disabled.active, false);
    assert.equal(disabled.existingMounts.length, 1);
    assert.equal(disabled.existingMounts[0].proxyTarget, 'http://127.0.0.1:9494');
    assert.equal(
      calls.some((c) => c.includes('reset')),
      false
    );
  });

  it('normalizes uppercase/trailing-dot hostnames and trailing-slash mountPaths', () => {
    const mixedCaseJson = JSON.stringify({
      Web: {
        'Sam-PC.Pigeon-Adelie.ts.net.:8443': {
          Handlers: {
            '/browser/': { Proxy: 'http://127.0.0.1:8932/' },
            '': { Proxy: 'http://127.0.0.1:9494' },
          },
        },
      },
      AllowFunnel: {
        'SAM-PC.pigeon-adelie.ts.net.:8443': true,
      },
    });

    const snap = parseTailscaleFunnelJson(
      mixedCaseJson,
      'SAM-PC.pigeon-adelie.ts.net.',
      8443,
      '/browser/',
      'http://127.0.0.1:8932'
    );
    assert.equal(snap.dnsName, 'sam-pc.pigeon-adelie.ts.net');
    assert.equal(snap.active, true);
    assert.equal(snap.conflict, null);
    assert.equal(snap.existingMounts[0].hostPort, 'sam-pc.pigeon-adelie.ts.net:8443');
    assert.equal(snap.existingMounts[0].mountPath, '/browser');
    assert.equal(snap.existingMounts[1].mountPath, '/');
  });

  it('checks candidate conflicts via checkConflictFor without mutating manager state and rejects disable when CLI unavailable', async () => {
    const mgr = new TailscaleManager({
      httpsPort: 8443,
      funnelPath: '/browser',
      proxyPort: 8932,
      execFileFn: async (_file, args) => {
        if (args[0] === 'funnel' && args[1] === 'status') {
          return { stdout: EXISTING_ROOT_FUNNEL_JSON, stderr: '' };
        }
        if (args[0] === 'status') {
          return { stdout: JSON.stringify({ Self: { DNSName: 'Sam-PC.pigeon-adelie.ts.net.' } }), stderr: '' };
        }
        throw new Error(`Unexpected command: ${args.join(' ')}`);
      },
    });

    const rootConflict = await mgr.checkConflictFor(443, '/');
    assert.ok(rootConflict.conflict);
    assert.match(rootConflict.conflict, /127\.0\.0\.1:9494/);
    assert.equal(mgr.httpsPort, 8443);
    assert.equal(mgr.funnelPath, '/browser');
    assert.equal(mgr.getLastSnapshot(), null);

    const safeCheck = await mgr.checkConflictFor(8443, '/browser');
    assert.equal(safeCheck.conflict, null);
    assert.equal(safeCheck.dnsName, 'sam-pc.pigeon-adelie.ts.net');

    /** @type {string[][]} */
    const unavailableCalls = [];
    const offlineMgr = new TailscaleManager({
      httpsPort: 8443,
      funnelPath: '/browser',
      proxyPort: 8932,
      execFileFn: async (_file, args) => {
        unavailableCalls.push(args);
        throw new Error('tailscale not found');
      },
    });

    await assert.rejects(() => offlineMgr.checkConflictFor(443, '/'), /Tailscale CLI is unavailable/);
    await assert.rejects(
      () => offlineMgr.disable(),
      /Cannot disable Tailscale Funnel safely while Tailscale CLI is unavailable/
    );
    assert.equal(
      unavailableCalls.some((c) => c.includes('off')),
      false
    );
  });
  it('detects port+path conflict even when dnsName is null', () => {
    const snap = parseTailscaleFunnelJson(
      JSON.stringify({
        Web: {
          'host.ts.net:443': {
            Handlers: { '/mcp': { Proxy: 'http://127.0.0.1:9999' } },
          },
        },
        AllowFunnel: { 'host.ts.net:443': true },
      }),
      null,
      443,
      '/mcp',
      'http://127.0.0.1:3100'
    );
    assert.ok(snap.conflict && snap.conflict.includes('already mapped'));
  });
});
