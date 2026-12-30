// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import { AuditLog } from '../../src/shared/audit-log.js';
import { DashboardServer, redactLanStatusPayload } from '../../src/shared/dashboard-server.js';
import {
  formatMaintenanceOutput,
  MAINTENANCE_TARGETS,
  MaintenanceManager,
} from '../../src/shared/maintenance-manager.js';

/**
 * Invokes `DashboardServer._handleRequest` directly with a synthetic socket IP
 * and headers so LAN / allowlist / proxy-header behaviour is tested deterministically.
 *
 * @param {DashboardServer} server
 * @param {{ remoteAddress: string, method: string, url: string, headers?: Record<string, string>, body?: string }} opts
 * @returns {Promise<{ statusCode: number, headers: Record<string, unknown>, body: string }>}
 */
async function invokeDashboard(server, opts) {
  const req = /** @type {any} */ (Readable.from(opts.body !== undefined ? [Buffer.from(opts.body)] : []));
  req.method = opts.method;
  req.url = opts.url;
  req.headers = { ...(opts.headers || {}) };
  req.socket = { remoteAddress: opts.remoteAddress };

  const chunks = /** @type {Buffer[]} */ ([]);
  let statusCode = 200;
  /** @type {Record<string, unknown>} */
  let resHeaders = {};

  const res = /** @type {any} */ (new EventEmitter());
  res.writableEnded = false;
  res.destroyed = false;
  res.headersSent = false;
  res.writeHead = (/** @type {number} */ code, /** @type {Record<string, unknown>} */ hdrs = {}) => {
    statusCode = code;
    resHeaders = { ...hdrs };
    res.headersSent = true;
    return res;
  };
  res.setHeader = (/** @type {string} */ k, /** @type {unknown} */ v) => {
    resHeaders[k.toLowerCase()] = v;
  };
  res.write = (/** @type {Buffer | string} */ chunk) => {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    return true;
  };
  res.end = (/** @type {Buffer | string | undefined} */ chunk) => {
    if (chunk !== undefined) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    }
    res.writableEnded = true;
    res.emit('finish');
  };

  await /** @type {any} */ (server)._handleRequest(req, res);
  return { statusCode, headers: resHeaders, body: Buffer.concat(chunks).toString('utf8') };
}

/**
 * Builds a minimal DashboardServer wired to stubbed maintenance controllers.
 *
 * @param {{ lanEnabled: boolean, lanAllowlist?: string }} opts
 */
function createTestServer(opts) {
  const auditLog = new AuditLog({ maxEntries: 50 });
  /** @type {Array<{ op: string, arg?: unknown }>} */
  const calls = [];
  const server = new DashboardServer({
    host: '127.0.0.1',
    listenPort: 39123,
    lanEnabled: opts.lanEnabled,
    lanAllowlist: opts.lanAllowlist ?? '',
    auditLog,
    controller: /** @type {any} */ ({
      getStatusSnapshot: async () => ({
        services: [{ id: 'desktop', name: 'Local Desktop', enabled: true, status: 'running' }],
        proxy: { paused: false, port: 39120 },
      }),
      setPaused: async () => ({}),
      setFunnelEnabled: async () => ({}),
      rotateToken: async () => {
        calls.push({ op: 'rotateToken' });
        return { token: 'new' };
      },
      restartPlaywright: async () => ({}),
      clearAuditLog: async () => ({}),
      requestShutdown: async () => {
        calls.push({ op: 'shutdown' });
      },
      updateSettings: async (/** @type {Record<string, unknown>} */ patch) => {
        calls.push({ op: 'updateSettings', arg: patch });
        return { ok: true, settings: patch };
      },
      dismissDiagnostics: async () => {
        calls.push({ op: 'dismissDiagnostics' });
        return { ok: true, dismissed: true };
      },
      dismissUpdate: async (/** @type {string | null} */ ver) => {
        calls.push({ op: 'dismissUpdate', arg: ver });
        return { ok: true, dismissedUpdateVersion: ver };
      },
      runSelfRepair: async (/** @type {Record<string, unknown>} */ repairOpts) => {
        calls.push({ op: 'selfRepair', arg: repairOpts });
        return { ok: true, statusCode: 200, summary: 'All healthy', checks: [] };
      },
      runServiceSelfRepair: async (
        /** @type {string} */ serviceId,
        /** @type {Record<string, unknown>} */ repairOpts
      ) => {
        calls.push({ op: 'serviceSelfRepair', arg: { serviceId, ...repairOpts } });
        return { ok: true, statusCode: 200, serviceId, summary: 'Service healthy', checks: [] };
      },
      installMdmSidecar: async (/** @type {{ isLoopback?: boolean }} */ { isLoopback }) => {
        calls.push({ op: 'installMdm', arg: { isLoopback } });
        return isLoopback ? { ok: true, statusCode: 200 } : { ok: false, statusCode: 403, reason: 'loopback_required' };
      },
      updateMdmHelpers: async (/** @type {{ isLoopback?: boolean }} */ { isLoopback }) => {
        calls.push({ op: 'updateMdmHelpers', arg: { isLoopback } });
        return isLoopback ? { ok: true, statusCode: 200 } : { ok: false, statusCode: 403 };
      },
      runMdmSelfCheck: async () => {
        calls.push({ op: 'mdmSelfCheck' });
        return { ok: true, statusCode: 200 };
      },
      restartMdmSidecar: async () => {
        calls.push({ op: 'mdmRestart' });
        return { ok: true, statusCode: 200 };
      },
      pickDownloadFolder: async (/** @type {{ isLoopback?: boolean }} */ { isLoopback }) => {
        calls.push({ op: 'pickFolder', arg: { isLoopback } });
        return isLoopback ? { ok: true, statusCode: 200 } : { ok: false, statusCode: 403 };
      },
      installRemoteDesktopAgent: async (/** @type {{ isLoopback?: boolean }} */ { isLoopback }) => {
        calls.push({ op: 'installMeshAgent', arg: { isLoopback } });
        return isLoopback ? { ok: true, statusCode: 200 } : { ok: false, statusCode: 403, reason: 'loopback_required' };
      },
      uninstallRemoteDesktopAgent: async (/** @type {{ isLoopback?: boolean }} */ { isLoopback }) => {
        calls.push({ op: 'uninstallMeshAgent', arg: { isLoopback } });
        return isLoopback ? { ok: true, statusCode: 200 } : { ok: false, statusCode: 403, reason: 'loopback_required' };
      },
      checkForUpdates: async () => {
        calls.push({ op: 'checkForUpdates' });
        return { currentVersion: '2.0.0', latestVersion: '2.1.0', updateAvailable: true };
      },
      requestUpdate: async () => {
        calls.push({ op: 'requestUpdate' });
        return { ok: true, targetVersion: '2.1.0', installMethod: 'git' };
      },
      getMaintenanceStatus: async () => ({
        ok: true,
        inFlight: null,
        targets: MAINTENANCE_TARGETS.map((id) => ({
          id,
          label: id,
          category: id === 'npm-deps' || id === 'playwright' ? 'dependency' : 'sidecar',
          installed: true,
          version: '1.0.0',
          detail: 'Installed',
          actionLabel: 'Update',
          supported: true,
        })),
      }),
      runMaintenanceInstall: async (
        /** @type {string} */ target,
        /** @type {Record<string, unknown>} */ installOpts
      ) => {
        calls.push({ op: 'maintenanceInstall', arg: { target, ...installOpts } });
        return { ok: true, statusCode: 200, target, message: `Updated ${target}` };
      },
    }),
  });
  return { server, calls };
}

describe('LAN Maintenance Authorisation & Sidecar/Dependency Management', () => {
  it('allows all 4 maintenance categories from allowlisted LAN clients when lanEnabled is true', async () => {
    const { server, calls } = createTestServer({
      lanEnabled: true,
      lanAllowlist: '192.168.1.0/24',
    });
    const lanHeaders = {
      host: '192.168.1.50:39123',
      origin: 'http://192.168.1.50:39123',
      'content-type': 'application/json',
    };

    const lanAllowedPosts = [
      ['/api/self-repair', '{}'],
      ['/api/services/desktop/self-repair', '{}'],
      ['/api/download/self-check', '{}'],
      ['/api/download/restart', '{}'],
      ['/api/download/install', '{}'],
      ['/api/download/update-helpers', '{}'],
      ['/api/desktop/remote/install-agent', '{}'],
      ['/api/desktop/remote/uninstall-agent', '{}'],
      ['/api/update/check', '{}'],
      ['/api/update/apply', '{}'],
      ['/api/maintenance/install', JSON.stringify({ target: 'cloudflared', force: true })],
      ['/api/download/pick-folder', '{}'],
    ];
    const loopbackRequiredPosts = [['/api/browser/launch-cdp', '{}']];

    for (const [url, body] of lanAllowedPosts) {
      const res = await invokeDashboard(server, {
        remoteAddress: '192.168.1.77',
        method: 'POST',
        url,
        headers: lanHeaders,
        body,
      });
      assert.equal(res.statusCode, 200, `Expected 200 on LAN for ${url}, got ${res.statusCode}: ${res.body}`);
    }
    for (const [url, body] of loopbackRequiredPosts) {
      const res = await invokeDashboard(server, {
        remoteAddress: '192.168.1.77',
        method: 'POST',
        url,
        headers: lanHeaders,
        body,
      });
      assert.equal(
        res.statusCode,
        403,
        `Expected 403 loopback_required on LAN for ${url}, got ${res.statusCode}: ${res.body}`
      );
    }

    const statusRes = await invokeDashboard(server, {
      remoteAddress: '192.168.1.77',
      method: 'GET',
      url: '/api/maintenance/status',
      headers: { host: '192.168.1.50:39123' },
    });
    assert.equal(statusRes.statusCode, 200);
    const statusJson = JSON.parse(statusRes.body);
    assert.equal(statusJson.ok, true);
    assert.equal(statusJson.targets.length, MAINTENANCE_TARGETS.length);

    // Hub System tab renders Sidecars & Dependencies card with enabled buttons on LAN
    const hubRes = await invokeDashboard(server, {
      remoteAddress: '192.168.1.77',
      method: 'GET',
      url: '/hub?tab=system',
      headers: { host: '192.168.1.50:39123' },
    });
    assert.equal(hubRes.statusCode, 200);
    assert.match(hubRes.body, /Sidecars &amp; Dependencies/);
    assert.match(hubRes.body, /data-maintenance-install="cloudflared"/);
    assert.doesNotMatch(hubRes.body, /id="btn-hub-apply-update"[^>]*disabled/);
    assert.ok(calls.length >= lanAllowedPosts.length);
  });

  it('treats explicit LAN allowlist as loopback while keeping blank-allowlist, proxied, non-allowlisted, and disabled LAN properly gated', async () => {
    const { server, calls } = createTestServer({
      lanEnabled: true,
      lanAllowlist: '192.168.1.0/24',
    });
    const lanHeaders = {
      host: '192.168.1.50:39123',
      origin: 'http://192.168.1.50:39123',
      'content-type': 'application/json',
    };

    // 1. Explicitly allowlisted LAN IP is treated as trusted-local (execute, modify, save settings)
    for (const [url, body] of [
      ['/api/shutdown', '{}'],
      ['/api/token/rotate', '{}'],
      ['/api/settings', JSON.stringify({ readOnlyMode: false })],
    ]) {
      const res = await invokeDashboard(server, {
        remoteAddress: '192.168.1.77',
        method: 'POST',
        url,
        headers: lanHeaders,
        body,
      });
      assert.equal(res.statusCode, 200, `${url} should succeed for explicitly allowlisted LAN IP`);
    }
    const pickFolderLanRes = await invokeDashboard(server, {
      remoteAddress: '192.168.1.77',
      method: 'POST',
      url: '/api/download/pick-folder',
      headers: lanHeaders,
      body: '{}',
    });
    assert.equal(
      pickFolderLanRes.statusCode,
      200,
      '/api/download/pick-folder is trusted-local and should succeed on explicitly allowlisted LAN IP'
    );

    // 2. Proxied requests (X-Forwarded-For / CF-Connecting-IP) are rejected even when allowlisted
    const beforeProxyCount = calls.length;
    /** @type {Record<string, string>[]} */
    const proxyHeaders = [{ 'x-forwarded-for': '203.0.113.10' }, { 'cf-connecting-ip': '198.51.100.5' }];
    for (const proxyHeader of proxyHeaders) {
      const res = await invokeDashboard(server, {
        remoteAddress: '192.168.1.77',
        method: 'POST',
        url: '/api/self-repair',
        headers: { ...lanHeaders, ...proxyHeader },
        body: '{}',
      });
      assert.equal(res.statusCode, 403, 'Proxied self-repair must be blocked');
    }

    // 3. Non-allowlisted LAN IP is rejected
    const unallowed = await invokeDashboard(server, {
      remoteAddress: '192.168.2.99',
      method: 'POST',
      url: '/api/maintenance/install',
      headers: lanHeaders,
      body: JSON.stringify({ target: 'cloudflared' }),
    });
    assert.equal(unallowed.statusCode, 403);

    // 4. Disabled LAN rejects LAN maintenance
    const { server: disabledServer } = createTestServer({ lanEnabled: false });
    const disabledRes = await invokeDashboard(disabledServer, {
      remoteAddress: '192.168.1.77',
      method: 'POST',
      url: '/api/self-repair',
      headers: lanHeaders,
      body: '{}',
    });
    assert.equal(disabledRes.statusCode, 403);
    assert.equal(calls.length, beforeProxyCount);

    // 5. Blank allowlist (open private subnet) allows non-destructive UI/dismiss actions, blocks sensitive mutations
    const { server: openLanServer } = createTestServer({ lanEnabled: true, lanAllowlist: '' });
    for (const [url, body] of [
      ['/api/diagnostics/dismiss', '{}'],
      ['/api/update/dismiss', JSON.stringify({ version: '2.1.0' })],
      ['/api/settings', JSON.stringify({ dashboardSetupDismissedPages: { ssh: true } })],
      ['/api/settings', JSON.stringify({ dashboardCollapsedSections: { 'sec-logs': true } })],
    ]) {
      const res = await invokeDashboard(openLanServer, {
        remoteAddress: '192.168.1.88',
        method: 'POST',
        url,
        headers: lanHeaders,
        body,
      });
      assert.equal(res.statusCode, 200, `${url} should be allowed for non-destructive UI actions on LAN`);
    }
    for (const [url, body] of [
      ['/api/shutdown', '{}'],
      ['/api/token/rotate', '{}'],
      ['/api/download/pick-folder', '{}'],
      ['/api/settings', JSON.stringify({ readOnlyMode: false })],
    ]) {
      const res = await invokeDashboard(openLanServer, {
        remoteAddress: '192.168.1.88',
        method: 'POST',
        url,
        headers: lanHeaders,
        body,
      });
      assert.equal(res.statusCode, 403, `${url} must remain restricted on blank-allowlist LAN`);
    }
  });

  it('MaintenanceManager validates targets, enforces authorization & mutex, scrubs env, and redacts output', async () => {
    /** @type {Array<{ file: string, args: string[], env: Record<string, string | undefined> }>} */
    const execCalls = [];
    /** @type {(() => void) | undefined} */
    let releaseSlowOp;
    const slowBarrier = new Promise((r) => {
      releaseSlowOp = () => r(undefined);
    });
    let cloudflaredForceSeen = false;

    process.env.TEST_SECRET_SHOULD_NOT_LEAK = 'super-secret-value';
    try {
      const mgr = new MaintenanceManager({
        packageRoot: '/tmp/fake-local-mcp',
        existsFn: (p) => p.endsWith('node_modules') || p.endsWith('cli.js'),
        readFileFn: /** @type {any} */ (
          async () => JSON.stringify({ version: '2.5.0', dependencies: { playwright: '^1.50.0', express: '^5.0.0' } })
        ),
        execFileFn: async (file, args, opts) => {
          execCalls.push({ file, args, env: opts.env || {} });
          if (args.includes('chromium')) {
            await slowBarrier;
          }
          return {
            stdout: 'Installed ok https://user:secretpass@example.com/pkg',
            stderr: '',
          };
        },
        getCloudflaredStatus: () => ({ installed: true, binaryPath: '/tmp/cloudflared', active: false }),
        installCloudflared: async ({ force }) => {
          cloudflaredForceSeen = Boolean(force);
          return { binaryPath: '/tmp/cloudflared' };
        },
        getMdmStatus: () => ({ installed: false, version: null, supported: true }),
        installMdm: async () => ({ ok: true, statusCode: 200 }),
        updateMdmHelpers: async () => ({ ok: true, statusCode: 200, output: 'yt-dlp updated' }),
        getMeshAgentStatus: () => ({ installed: false, version: null, supported: true }),
        installMeshAgent: async () => ({ ok: true, statusCode: 200 }),
      });

      // Fail-closed without authorized: true
      const unauth = await mgr.runInstall('npm-deps', { authorized: false });
      assert.equal(unauth.ok, false);
      assert.equal(unauth.statusCode, 403);

      // Invalid target rejected with 400
      const badTarget = await mgr.runInstall('rm-rf-everything', { authorized: true });
      assert.equal(badTarget.ok, false);
      assert.equal(badTarget.statusCode, 400);

      // Status reports all 6 targets
      const status = await mgr.getStatus();
      assert.equal(status.ok, true);
      assert.equal(status.targets.length, 6);

      // cloudflared force update
      const cfRes = await mgr.runInstall('cloudflared', { authorized: true, force: true });
      assert.equal(cfRes.ok, true);
      assert.equal(cloudflaredForceSeen, true);

      // npm-deps scrubs env and redacts inline credentials
      const npmRes = await mgr.runInstall('npm-deps', { authorized: true, clientIp: '192.168.1.77' });
      assert.equal(npmRes.ok, true);
      assert.equal(execCalls.length, 1);
      assert.equal(execCalls[0].env.TEST_SECRET_SHOULD_NOT_LEAK, undefined);
      assert.doesNotMatch(npmRes.output || '', /secretpass/);

      // Concurrency mutex returns 409 while playwright install is running
      const p1 = mgr.runInstall('playwright', { authorized: true });
      const p2 = mgr.runInstall('npm-deps', { authorized: true });
      const r2 = await p2;
      assert.equal(r2.ok, false);
      assert.equal(r2.statusCode, 409);
      releaseSlowOp?.();
      const r1 = await p1;
      assert.equal(r1.ok, true);

      // Output truncation helper caps long logs cleanly
      const manyLines = Array.from({ length: 60 }, (_, i) => `line-${i + 1}`).join('\n');
      const truncated = formatMaintenanceOutput(manyLines, '');
      assert.match(truncated, /20 earlier lines omitted/);
      assert.match(truncated, /line-60/);
    } finally {
      delete process.env.TEST_SECRET_SHOULD_NOT_LEAK;
    }
  });

  it('MaintenanceManager uses runSubprocessFn when execFileFn is omitted and logs actual statusCode', async () => {
    /** @type {Array<{ statusCode?: number, outcome?: string, toolName?: string }>} */
    const auditEntries = [];
    const auditLog = /** @type {any} */ ({
      record: (/** @type {any} */ entry) => auditEntries.push(entry),
    });

    const mgr = new MaintenanceManager({
      packageRoot: '/tmp/fake-local-mcp',
      existsFn: (p) => p.endsWith('node_modules') || p.endsWith('cli.js'),
      runSubprocessFn: async (_cmd, args) => {
        if ((args ?? []).includes('chromium')) {
          return {
            exitCode: 1,
            signal: null,
            stdoutTail: '',
            stderrTail: 'install failed',
            outputTail: '',
            truncated: false,
          };
        }
        return { exitCode: 0, signal: null, stdoutTail: 'ok', stderrTail: '', outputTail: 'ok', truncated: false };
      },
      auditLog,
    });

    const okRes = await mgr.runInstall('npm-deps', { authorized: true, clientIp: '127.0.0.1' });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.statusCode, 200);
    assert.equal(auditEntries.at(-1)?.statusCode, 200);

    const failRes = await mgr.runInstall('playwright', { authorized: true, clientIp: '127.0.0.1' });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.statusCode, 500);
    assert.match(failRes.error || '', /exit code 1/);
    assert.equal(auditEntries.at(-1)?.statusCode, 500);

    const unavailRes = await mgr.runInstall('cloudflared', { authorized: true, clientIp: '127.0.0.1' });
    assert.equal(unavailRes.ok, false);
    assert.equal(unavailRes.statusCode, 501);
    assert.equal(auditEntries.at(-1)?.statusCode, 501);
  });
});

describe('Strict loopback and unallowlisted LAN security boundaries', () => {
  it('blocks /api/download/restart, /api/download/update-helpers, and /api/update/nightly for unallowlisted LAN clients', async () => {
    const { server } = createTestServer({ lanEnabled: true, lanAllowlist: '192.168.1.99/32' });
    const lanHeaders = {
      host: '192.168.1.50:39123',
      origin: 'http://192.168.1.50:39123',
      'content-type': 'application/json',
    };
    for (const url of ['/api/download/restart', '/api/download/update-helpers', '/api/update/nightly']) {
      const res = await invokeDashboard(server, {
        remoteAddress: '192.168.1.77',
        method: 'POST',
        url,
        headers: lanHeaders,
        body: '{}',
      });
      assert.equal(res.statusCode, 403, `Unallowlisted LAN client must receive 403 for ${url}`);
    }
  });

  it('allows /api/update/nightly for allowlisted LAN clients while still blocking /connector/oauth/start', async () => {
    const { server } = createTestServer({ lanEnabled: true, lanAllowlist: '192.168.1.0/24' });
    const lanHeaders = {
      host: '192.168.1.50:39123',
      origin: 'http://192.168.1.50:39123',
      'content-type': 'application/json',
    };
    const nightlyRes = await invokeDashboard(server, {
      remoteAddress: '192.168.1.77',
      method: 'POST',
      url: '/api/update/nightly',
      headers: lanHeaders,
      body: '{}',
    });
    assert.notEqual(nightlyRes.statusCode, 403);

    const oauthRes = await invokeDashboard(server, {
      remoteAddress: '192.168.1.77',
      method: 'GET',
      url: '/connector/oauth/start?id=demo',
      headers: { host: '192.168.1.50:39123' },
    });
    assert.equal(oauthRes.statusCode, 403);
  });

  it('redactLanStatusPayload scrubs Telegram bot URLs without trailing slash and extended secret keys', () => {
    const scrubbed = /** @type {Record<string, unknown>} */ (
      redactLanStatusPayload({
        telegramUrl: 'https://api.telegram.org/bot123456:SECRET_TOKEN_ABC',
        masterToken: 'mt_live_12345',
        botToken: 'bt_live_12345',
        keyPassphrase: 'super-secret-passphrase',
        sshKey: '-----BEGIN OPENSSH PRIVATE KEY-----',
      })
    );
    assert.equal(scrubbed.telegramUrl, 'https://api.telegram.org/bot[REDACTED]');
    assert.equal(scrubbed.masterToken, '[REDACTED]');
    assert.equal(scrubbed.botToken, '[REDACTED]');
    assert.equal(scrubbed.keyPassphrase, '[REDACTED]');
    assert.equal(scrubbed.sshKey, '[REDACTED]');
  });
});
