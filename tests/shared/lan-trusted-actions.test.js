// @ts-check
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { DashboardServer } from '../../src/shared/dashboard-server.js';

/**
 * Invokes `DashboardServer._handleRequest` with a synthetic HTTP request and captures the JSON/HTML response.
 *
 * @param {DashboardServer} server
 * @param {{
 *   method?: string,
 *   url: string,
 *   remoteAddress?: string,
 *   host?: string,
 *   origin?: string,
 *   headers?: Record<string, string>,
 *   body?: Record<string, unknown>,
 * }} opts
 * @returns {Promise<{ statusCode: number, headers: Record<string, unknown>, text: string, json: any }>}
 */
async function invokeDashboard(server, opts) {
  const method = opts.method ?? 'POST';
  const remoteAddress = opts.remoteAddress ?? '127.0.0.1';
  const host = opts.host ?? (remoteAddress === '127.0.0.1' ? '127.0.0.1:8931' : `${remoteAddress}:8931`);
  const payloadStr = opts.body ? JSON.stringify(opts.body) : method === 'POST' ? '{}' : '';

  const req = /** @type {any} */ (Readable.from(payloadStr ? [Buffer.from(payloadStr, 'utf8')] : []));
  req.method = method;
  req.url = opts.url;
  req.socket = { remoteAddress };
  req.headers = {
    host,
    ...(method === 'POST'
      ? {
          origin: opts.origin ?? `http://${host}`,
          'content-type': 'application/json',
        }
      : {}),
    ...(opts.headers ?? {}),
  };

  let statusCode = 0;
  /** @type {Record<string, unknown>} */
  const headers = {};
  /** @type {Buffer[]} */
  const chunks = [];

  const res = /** @type {any} */ ({
    headersSent: false,
    writableEnded: false,
    writeHead(/** @type {number} */ code, /** @type {Record<string, unknown>} */ hdrs = {}) {
      statusCode = code;
      Object.assign(headers, hdrs);
      this.headersSent = true;
    },
    setHeader(/** @type {string} */ k, /** @type {unknown} */ v) {
      headers[String(k).toLowerCase()] = v;
    },
    getHeader(/** @type {string} */ k) {
      return headers[String(k).toLowerCase()];
    },
    write(/** @type {unknown} */ chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
      return true;
    },
    end(/** @type {unknown} */ chunk) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
      }
      this.writableEnded = true;
    },
  });

  await server._handleRequest(req, res);
  const text = Buffer.concat(chunks).toString('utf8');
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // Non-JSON response
  }
  return { statusCode, headers, text, json };
}

/**
 * Creates a `DashboardServer` with spy handlers capturing `isLoopback` flags.
 *
 * @param {{ lanEnabled?: boolean, lanAllowlist?: string }} [opts]
 */
function createSpyDashboard(opts = {}) {
  /** @type {Record<string, any>} */
  const calls = {};
  const controller = /** @type {any} */ ({
    async getStatusSnapshot() {
      return {
        proxy: { port: 8932, paused: false },
        gateway: { port: 8932, token: 'secret-gateway-token-123456' },
        settings: { readOnlyMode: false },
        services: [],
      };
    },
    getActiveGatewayToken() {
      return 'secret-gateway-token-123456';
    },
    async runSelfRepair(/** @type {any} */ arg) {
      calls.runSelfRepair = arg;
      return { ok: true, statusCode: 200, summary: 'repaired', isLoopbackReceived: arg.isLoopback };
    },
    async runServiceSelfRepair(/** @type {string} */ serviceId, /** @type {any} */ arg) {
      calls.runServiceSelfRepair = { serviceId, ...arg };
      return { ok: true, statusCode: 200, summary: `repaired ${serviceId}`, isLoopbackReceived: arg.isLoopback };
    },
    async requestNightlyUpdate() {
      calls.requestNightlyUpdate = true;
      return { ok: true, statusCode: 200, message: 'started' };
    },
    async installMdmSidecar(/** @type {any} */ arg) {
      calls.installMdmSidecar = arg;
      return { ok: true, statusCode: 200, isLoopbackReceived: arg.isLoopback };
    },
    async updateMdmHelpers(/** @type {any} */ arg) {
      calls.updateMdmHelpers = arg;
      return { ok: true, statusCode: 200, isLoopbackReceived: arg.isLoopback };
    },
    async pickDownloadFolder(/** @type {any} */ arg) {
      calls.pickDownloadFolder = arg;
      return {
        ok: Boolean(arg.isLoopback),
        statusCode: arg.isLoopback ? 200 : 403,
        isLoopbackReceived: arg.isLoopback,
      };
    },
    async installRemoteDesktopAgent(/** @type {any} */ arg) {
      calls.installRemoteDesktopAgent = arg;
      return { ok: true, statusCode: 200, isLoopbackReceived: arg.isLoopback };
    },
    async uninstallRemoteDesktopAgent(/** @type {any} */ arg) {
      calls.uninstallRemoteDesktopAgent = arg;
      return { ok: true, statusCode: 200, isLoopbackReceived: arg.isLoopback };
    },
    async launchLocalChromeCdp(/** @type {any} */ arg) {
      calls.launchLocalChromeCdp = arg;
      return {
        ok: Boolean(arg.isLoopback),
        statusCode: arg.isLoopback ? 200 : 403,
        isLoopbackReceived: arg.isLoopback,
      };
    },
  });

  const server = new DashboardServer({
    listenPort: 8931,
    auditLog: /** @type {any} */ ({ getRecent: () => [], record: () => {} }),
    controller,
    lanEnabled: opts.lanEnabled ?? true,
    lanAllowlist: opts.lanAllowlist ?? '100.64.0.0/10',
  });
  return { server, calls };
}

describe('Trusted LAN / Tailscale management authorisation', () => {
  const TAILSCALE_IP = '100.64.12.34';

  it('allows whitelisted Tailscale IP to run global and per-service auto-repair with isLoopback=true', async () => {
    const { server, calls } = createSpyDashboard();

    const globalRes = await invokeDashboard(server, {
      url: '/api/self-repair',
      remoteAddress: TAILSCALE_IP,
      body: { forceKillPortConflict: true },
    });
    assert.equal(globalRes.statusCode, 200);
    assert.equal(calls.runSelfRepair?.isLoopback, true);
    assert.equal(calls.runSelfRepair?.clientIp, TAILSCALE_IP);

    const svcRes = await invokeDashboard(server, {
      url: '/api/services/desktop/self-repair',
      remoteAddress: TAILSCALE_IP,
      body: { forceKillPortConflict: true },
    });
    assert.equal(svcRes.statusCode, 200);
    assert.equal(calls.runServiceSelfRepair?.serviceId, 'desktop');
    assert.equal(calls.runServiceSelfRepair?.isLoopback, true);
  });

  it('allows whitelisted Tailscale IP for nightly updates, MDM install/helpers, MeshAgent install/uninstall, and client config token reveal', async () => {
    const { server, calls } = createSpyDashboard();

    const nightlyRes = await invokeDashboard(server, {
      url: '/api/update/nightly',
      remoteAddress: TAILSCALE_IP,
    });
    assert.equal(nightlyRes.statusCode, 200);
    assert.equal(calls.requestNightlyUpdate, true);

    const mdmInstallRes = await invokeDashboard(server, {
      url: '/api/download/install',
      remoteAddress: TAILSCALE_IP,
      body: {},
    });
    assert.equal(mdmInstallRes.statusCode, 200);
    assert.equal(calls.installMdmSidecar?.isLoopback, true);

    const mdmHelpersRes = await invokeDashboard(server, {
      url: '/api/download/update-helpers',
      remoteAddress: TAILSCALE_IP,
      body: {},
    });
    assert.equal(mdmHelpersRes.statusCode, 200);
    assert.equal(calls.updateMdmHelpers?.isLoopback, true);

    const meshInstallRes = await invokeDashboard(server, {
      url: '/api/desktop/remote/install-agent',
      remoteAddress: TAILSCALE_IP,
      body: {},
    });
    assert.equal(meshInstallRes.statusCode, 200);
    assert.equal(calls.installRemoteDesktopAgent?.isLoopback, true);

    const meshUninstallRes = await invokeDashboard(server, {
      url: '/api/desktop/remote/uninstall-agent',
      remoteAddress: TAILSCALE_IP,
      body: {},
    });
    assert.equal(meshUninstallRes.statusCode, 200);
    assert.equal(calls.uninstallRemoteDesktopAgent?.isLoopback, true);

    const connectRes = await invokeDashboard(server, {
      url: '/api/clients/connect',
      remoteAddress: TAILSCALE_IP,
      body: { client: 'cursor', service: 'shared', dryRun: true, reveal: true },
    });
    assert.equal(connectRes.statusCode, 200);
    assert.ok(
      String(connectRes.json?.snippet || '').includes('secret-gateway-token-123456'),
      'expected whitelisted Tailscale client to receive revealed gateway token in dry-run snippet'
    );
  });

  it('allows pick-folder on whitelisted Tailscale/LAN IP while keeping Connector OAuth and launch-cdp strictly same-machine loopback only', async () => {
    const { server, calls } = createSpyDashboard();

    const pickRes = await invokeDashboard(server, {
      url: '/api/download/pick-folder',
      remoteAddress: TAILSCALE_IP,
      body: {},
    });
    assert.equal(pickRes.statusCode, 200);
    assert.equal(calls.pickDownloadFolder?.isLoopback, true);

    const cdpRes = await invokeDashboard(server, {
      url: '/api/browser/launch-cdp',
      remoteAddress: TAILSCALE_IP,
      body: {},
    });
    assert.equal(cdpRes.statusCode, 403);
    assert.notEqual(calls.launchLocalChromeCdp?.isLoopback, true);

    const oauthStartRes = await invokeDashboard(server, {
      method: 'GET',
      url: '/connector/oauth/start?id=demo',
      remoteAddress: TAILSCALE_IP,
    });
    assert.equal(oauthStartRes.statusCode, 403);

    const oauthCbRes = await invokeDashboard(server, {
      method: 'GET',
      url: '/connector/oauth/callback?code=abc&state=xyz',
      remoteAddress: TAILSCALE_IP,
    });
    assert.equal(oauthCbRes.statusCode, 403);
  });

  it('rejects non-whitelisted LAN clients (blank allowlist or outside CIDR) and proxy-forwarded requests', async () => {
    // Blank allowlist (private subnet only, not explicitly whitelisted)
    const { server: openLanServer, calls: openCalls } = createSpyDashboard({
      lanEnabled: true,
      lanAllowlist: '',
    });

    const nightlyBlocked = await invokeDashboard(openLanServer, {
      url: '/api/update/nightly',
      remoteAddress: TAILSCALE_IP,
    });
    assert.equal(nightlyBlocked.statusCode, 403);

    const mdmBlocked = await invokeDashboard(openLanServer, {
      url: '/api/download/install',
      remoteAddress: TAILSCALE_IP,
      body: {},
    });
    assert.equal(mdmBlocked.statusCode, 403);

    const repairNoForce = await invokeDashboard(openLanServer, {
      url: '/api/self-repair',
      remoteAddress: TAILSCALE_IP,
      body: {},
    });
    assert.equal(repairNoForce.statusCode, 200);
    assert.equal(openCalls.runSelfRepair?.isLoopback, false);

    // Explicitly whitelisted IP with X-Forwarded-For proxy header must NOT be treated as trusted local
    const { server: strictServer } = createSpyDashboard({
      lanEnabled: true,
      lanAllowlist: '100.64.0.0/10',
    });
    const proxiedRes = await invokeDashboard(strictServer, {
      url: '/api/update/nightly',
      remoteAddress: TAILSCALE_IP,
      headers: { 'x-forwarded-for': '203.0.113.5' },
    });
    assert.equal(proxiedRes.statusCode, 403);
  });
});
