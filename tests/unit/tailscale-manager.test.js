// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildFunnelDisableArgs,
  buildFunnelEnableArgs,
  parseTailscaleFunnelJson,
  TailscaleManager,
} from '../../src/tailscale-manager.js';

const EASY_MCP_FUNNEL_JSON = JSON.stringify({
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
    assert.deepEqual(
      buildFunnelEnableArgs(443, '/browser', 'http://127.0.0.1:8932'),
      ['funnel', '--bg', '--yes', '--https=443', '--set-path=/browser', 'http://127.0.0.1:8932']
    );
    assert.deepEqual(
      buildFunnelDisableArgs(443, '/browser'),
      ['funnel', '--https=443', '--set-path=/browser', 'off']
    );
    assert.deepEqual(
      buildFunnelEnableArgs(8443, '', 'http://127.0.0.1:8932'),
      ['funnel', '--bg', '--yes', '--https=8443', 'http://127.0.0.1:8932']
    );
    assert.deepEqual(buildFunnelDisableArgs(8443, ''), ['funnel', '--https=8443', 'off']);
  });

  it('coexists cleanly with Easy MCP on / while detecting conflicts if / is targeted', () => {
    const safeMount = parseTailscaleFunnelJson(
      EASY_MCP_FUNNEL_JSON,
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
      EASY_MCP_FUNNEL_JSON,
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
    let currentJson = EASY_MCP_FUNNEL_JSON;

    /** @type {import('../../src/tailscale-manager.js').ExecFileRunner} */
    const fakeExec = async (_file, args) => {
      calls.push(args);
      if (args[0] === 'funnel' && args[1] === 'status') {
        return { stdout: currentJson, stderr: '' };
      }
      if (args[0] === 'status') {
        return { stdout: JSON.stringify({ Self: { DNSName: 'sam-pc.pigeon-adelie.ts.net.' } }), stderr: '' };
      }
      if (args.includes('off')) {
        currentJson = EASY_MCP_FUNNEL_JSON;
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

    // Conflict guard when trying to mount / over Easy MCP (both enable AND disable must refuse!)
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
          return { stdout: EASY_MCP_FUNNEL_JSON, stderr: '' };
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
    assert.equal(calls.some((c) => c.includes('reset')), false);
  });
});
