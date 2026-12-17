// @ts-check
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createRemoteDesktopTools } from '../../src/local-desktop/remote-desktop-tools.js';
import { DEFAULT_MESHCENTRAL_SETTINGS } from '../../src/shared/settings-store.js';

/**
 * Builds a minimal tool lookup map from `createRemoteDesktopTools`.
 *
 * @param {Parameters<typeof createRemoteDesktopTools>[0]} deps
 */
function buildToolMap(deps) {
  const tools = createRemoteDesktopTools(deps);
  return new Map(tools.map((t) => [t.name, t]));
}

/**
 * Creates a fake MeshCentralManager for branch coverage tests.
 *
 * @param {Record<string, any>} [overrides]
 */
function makeManager(overrides = {}) {
  const snap = {
    state: 'running',
    enabled: true,
    installed: true,
    port: 4430,
    lanOnly: true,
    externalHost: '',
    lastError: null,
    localNodeId: 'node//local-1',
    agentEnrolled: true,
    agentOnline: true,
    ...overrides,
  };
  const baseDir = path.join(os.tmpdir(), 'lmcp-rdt-cov');
  return /** @type {any} */ ({
    getSnapshot: () => ({ ...snap }),
    getPaths: () => ({
      baseDir,
      dataDir: path.join(baseDir, 'meshcentral-data'),
      filesDir: path.join(baseDir, 'meshcentral-files'),
      installersDir: path.join(baseDir, 'installers'),
      configFile: path.join(baseDir, 'meshcentral-data', 'config.json'),
      loginKeyFile: path.join(baseDir, 'meshcentral-data', 'mcp-loginkey.txt'),
      dbFile: path.join(baseDir, 'meshcentral-data', 'meshcentral.db'),
    }),
    getLogs: () => [
      { timestamp: '2026-01-01T00:00:00Z', stream: 'stdout', text: 'ready' },
      { timestamp: '2026-01-01T00:00:01Z', stream: 'stderr', text: 'warn' },
    ],
    ...overrides.methods,
  });
}

describe('remote-desktop-tools.js branch coverage', () => {
  it('covers assertMeshCentralRunning and requireClient guard branches', async () => {
    /** @type {any} */
    let manager = makeManager({ enabled: false });
    /** @type {any} */
    let client = null;
    const tools = buildToolMap({
      getManager: () => manager,
      getClient: () => client,
      getSettings: () => ({ ...DEFAULT_MESHCENTRAL_SETTINGS }),
    });
    const ctx = /** @type {any} */ ({ getDesktopSecurity: () => ({ readOnly: false }) });

    await assert.rejects(() => /** @type {any} */ (tools.get('remote_desktop_devices')).handler({}, ctx), /disabled/);

    manager = makeManager({ state: 'not_installed', installed: false });
    await assert.rejects(
      () => /** @type {any} */ (tools.get('remote_desktop_devices')).handler({}, ctx),
      /not installed/
    );

    manager = makeManager({ state: 'crashed', lastError: 'boom' });
    await assert.rejects(
      () => /** @type {any} */ (tools.get('remote_desktop_devices')).handler({}, ctx),
      /not running \(state: crashed\) \(boom\)/
    );

    manager = makeManager({ state: 'stopped', lastError: null });
    await assert.rejects(
      () => /** @type {any} */ (tools.get('remote_desktop_devices')).handler({}, ctx),
      /not running \(state: stopped\)\./
    );

    manager = null;
    client = null;
    await assert.rejects(
      () => /** @type {any} */ (tools.get('remote_desktop_devices')).handler({}, ctx),
      /not configured/
    );
  });

  it('covers remote_desktop_status, inspect_host, and events fallback/null-manager branches', async () => {
    /** @type {any} */
    let manager = null;
    /** @type {any} */
    let client = null;
    const tools = buildToolMap({
      getManager: () => manager,
      getClient: () => client,
      getSettings: () => ({ ...DEFAULT_MESHCENTRAL_SETTINGS, port: 4444 }),
      getFirstLanIpv4: () => '10.0.0.5',
    });
    const ctx = /** @type {any} */ ({ getDesktopSecurity: () => ({ readOnly: false }) });

    const statusStopped = await /** @type {any} */ (tools.get('remote_desktop_status')).handler({}, ctx);
    assert.equal(statusStopped.state, 'stopped');
    assert.equal(statusStopped.port, 4444);
    assert.match(statusStopped.lanUrl, /10\.0\.0\.5:4444/);

    const inspectStopped = await /** @type {any} */ (tools.get('remote_desktop_inspect_host')).handler(
      { includeRecentLogs: false },
      ctx
    );
    assert.equal(inspectStopped.state, 'stopped');
    assert.equal(inspectStopped.tls, null);
    assert.deepEqual(inspectStopped.recentLogs, []);

    const eventsStopped = await /** @type {any} */ (tools.get('remote_desktop_events')).handler(
      { includeProcessLogs: false },
      ctx
    );
    assert.equal(eventsStopped.nodeId, null);
    assert.deepEqual(eventsStopped.events, []);
    assert.deepEqual(eventsStopped.processLogs, []);

    // Running client without manager + no local devices + non-string serverVersion + failing listEvents
    client = {
      getLanBaseUrl: () => 'https://10.0.0.5:4444',
      getServerInfo: async () => ({ version: 123 }),
      listDevices: async () => [{ nodeId: 'node//foreign', isLocalHost: false, online: true }],
      listEvents: async () => {
        throw new Error('events failed');
      },
    };
    const statusNoLocal = await /** @type {any} */ (tools.get('remote_desktop_status')).handler({}, ctx);
    assert.equal(statusNoLocal.state, 'running');
    assert.equal(statusNoLocal.localNodeId, null);
    assert.equal(statusNoLocal.serverVersion, null);

    const inspectNoLocal = await /** @type {any} */ (tools.get('remote_desktop_inspect_host')).handler(
      { logLimit: 1 },
      ctx
    );
    assert.equal(inspectNoLocal.localNodeId, null);
    assert.equal(inspectNoLocal.activeShareCount, 0);

    manager = makeManager();
    const eventsWithLogs = await /** @type {any} */ (tools.get('remote_desktop_events')).handler({ limit: 1 }, ctx);
    assert.equal(eventsWithLogs.processLogs.length, 1);
    assert.deepEqual(eventsWithLogs.events, []);
  });

  it('covers readOnly, missing requestApproval, and approval-denied branches across write tools', async () => {
    let readOnly = true;
    const approvalApproved = false;
    const approvalReason = '';
    const manager = makeManager();
    const client = /** @type {any} */ ({
      createShare: async () => ({ shareId: 's1' }),
      sendToast: async () => ({ ok: true }),
      sendMessage: async () => ({ ok: true }),
      openUrl: async () => ({ ok: true }),
      sendPowerAction: async () => ({ ok: true }),
    });
    const tools = buildToolMap({
      getManager: () => manager,
      getClient: () => client,
      getSettings: () => ({ ...DEFAULT_MESHCENTRAL_SETTINGS, allowPowerActions: true, allowDestructivePower: true }),
    });
    const makeCtx = (withApproval = true) =>
      /** @type {any} */ ({
        getDesktopSecurity: () => ({ readOnly }),
        ...(withApproval
          ? { requestApproval: async () => ({ approved: approvalApproved, reason: approvalReason }) }
          : {}),
      });

    // Read-Only blocks before approval
    for (const [name, args] of /** @type {const} */ ([
      ['remote_desktop_share_create', {}],
      ['remote_desktop_toast', { message: 'hi' }],
      ['remote_desktop_handoff', { reason: 'help' }],
      ['remote_desktop_message', { message: 'hi' }],
      ['remote_desktop_open_url', { url: 'https://example.com' }],
      ['remote_desktop_power', { action: 'sleep', confirmAction: 'sleep', reason: 'nap' }],
    ])) {
      await assert.rejects(
        () => /** @type {any} */ (tools.get(name)).handler(args, makeCtx()),
        /blocked in Read-Only mode/
      );
    }

    readOnly = false;

    // Missing requestApproval
    for (const [name, args] of /** @type {const} */ ([
      ['remote_desktop_share_create', {}],
      ['remote_desktop_handoff', { reason: 'help' }],
      ['remote_desktop_open_url', { url: 'https://example.com' }],
      ['remote_desktop_power', { action: 'sleep', confirmAction: 'sleep', reason: 'nap' }],
    ])) {
      await assert.rejects(
        () => /** @type {any} */ (tools.get(name)).handler(args, makeCtx(false)),
        /approval queue is required/i
      );
    }

    // Approval denied with empty reason falls back to default message
    for (const [name, args] of /** @type {const} */ ([
      [
        'remote_desktop_share_create',
        {
          guestName: 'G',
          durationMinutes: 10,
          interactive: false,
          fileSharing: false,
          type: 'desktop',
          consent: 'prompt',
        },
      ],
      ['remote_desktop_handoff', { reason: 'help' }],
      ['remote_desktop_open_url', { url: 'https://example.com/a?tok=secret', reason: 'check' }],
      ['remote_desktop_power', { action: 'sleep', confirmAction: 'sleep', reason: 'nap' }],
    ])) {
      await assert.rejects(
        () => /** @type {any} */ (tools.get(name)).handler(args, makeCtx(true)),
        /Approval denied by operator\./
      );
    }

    // Post-approval readOnly TOCTOU re-check
    const flipToReadOnlyCtx = /** @type {any} */ ({
      getDesktopSecurity: () => ({ readOnly }),
      requestApproval: async () => {
        readOnly = true;
        return { approved: true };
      },
    });
    for (const [name, args] of /** @type {const} */ ([
      ['remote_desktop_share_create', {}],
      ['remote_desktop_handoff', { reason: 'help' }],
      ['remote_desktop_open_url', { url: 'https://example.com' }],
      ['remote_desktop_power', { action: 'sleep', confirmAction: 'sleep', reason: 'nap' }],
    ])) {
      readOnly = false;
      await assert.rejects(
        () => /** @type {any} */ (tools.get(name)).handler(args, flipToReadOnlyCtx),
        /Read-Only mode was enabled/
      );
    }

    // open_url invalid URL, scheme, embedded credentials; power mismatch
    readOnly = false;
    await assert.rejects(
      () => /** @type {any} */ (tools.get('remote_desktop_open_url')).handler({ url: 'not a url' }, makeCtx()),
      /Invalid URL format/
    );
    await assert.rejects(
      () => /** @type {any} */ (tools.get('remote_desktop_open_url')).handler({ url: 'ftp://example.com' }, makeCtx()),
      /Disallowed URL scheme/
    );
    await assert.rejects(
      () =>
        /** @type {any} */ (tools.get('remote_desktop_open_url')).handler(
          { url: 'https://user:pass@example.com' },
          makeCtx()
        ),
      /embedded credentials/
    );
    await assert.rejects(
      () =>
        /** @type {any} */ (tools.get('remote_desktop_power')).handler(
          { action: 'sleep', confirmAction: 'reset', reason: 'mismatch' },
          makeCtx()
        ),
      /confirmation mismatch/
    );
  });

  it('covers revoke_all fallback/abort and handoff focus/toast abort & fallback branches', async () => {
    const controller = new AbortController();
    /** @type {any} */
    const revokeFallback = async () => ({ revoked: 3 });
    let manager = makeManager({
      methods: { revokeAllActiveShares: () => revokeFallback() },
    });
    let focusErr = /** @type {Error | null} */ (null);
    let toastErr = /** @type {Error | null} */ (null);
    const toolsMap = new Map([
      [
        'window_focus',
        /** @type {any} */ ({
          handler: async () => {
            if (focusErr) throw focusErr;
            return { focused: true };
          },
        }),
      ],
    ]);
    const disabled = new Set();
    const client = /** @type {any} */ ({
      revokeAllShares: async () => {
        throw new Error('meshctrl failed');
      },
      resolveLocalHostNode: async () => ({ nodeId: 'node//local-1' }),
      sendToast: async () => {
        if (toastErr) throw toastErr;
        return { ok: true };
      },
      createShare: async (/** @type {any} */ opts) => ({
        shareId: 'sh_1',
        url: 'https://127.0.0.1:4430/?c=1',
        expiresAt: '2026-01-01',
        nodeId: opts.nodeId,
      }),
    });

    const tools = buildToolMap({
      getManager: () => manager,
      getClient: () => client,
      getSettings: () => ({ ...DEFAULT_MESHCENTRAL_SETTINGS }),
      getToolsMap: () => toolsMap,
      getDisabledTools: () => disabled,
    });

    const ctx = /** @type {any} */ ({
      signal: controller.signal,
      getDesktopSecurity: () => ({ readOnly: false }),
      requestApproval: async () => ({ approved: true }),
    });

    // revoke_all falls back to manager.revokeAllActiveShares()
    const revoked = await /** @type {any} */ (tools.get('remote_desktop_revoke_all')).handler({}, ctx);
    assert.equal(revoked.revoked, 3);
    assert.equal(revoked.nodeId, 'node//local-1');

    // revoke_all rethrows when manager has no fallback
    manager = makeManager({ methods: {} });
    await assert.rejects(
      () => /** @type {any} */ (tools.get('remote_desktop_revoke_all')).handler({}, ctx),
      /meshctrl failed/
    );

    // handoff tolerates non-aborted focus & toast errors
    focusErr = new Error('focus failed');
    toastErr = new Error('toast failed');
    const handoffRes = await /** @type {any} */ (tools.get('remote_desktop_handoff')).handler(
      {
        reason: 'check',
        windowTitle: 'Notepad',
        fileSharing: true,
        guestName: 'Sam',
        durationMinutes: 20,
        interactive: false,
        consent: 'prompt',
      },
      ctx
    );
    assert.equal(handoffRes.focusedWindow, false);
    assert.equal(handoffRes.toastSent, false);

    // Aborted signal rethrows in revoke_all, handoff focus, and handoff toast
    controller.abort();
    await assert.rejects(
      () => /** @type {any} */ (tools.get('remote_desktop_revoke_all')).handler({}, ctx),
      /meshctrl failed/
    );
    await assert.rejects(
      () =>
        /** @type {any} */ (tools.get('remote_desktop_handoff')).handler({ reason: 'check', windowId: 'win1' }, ctx),
      /focus failed/
    );
    focusErr = null;
    await assert.rejects(
      () =>
        /** @type {any} */ (tools.get('remote_desktop_handoff')).handler({ reason: 'check', windowId: 'win1' }, ctx),
      /toast failed/
    );
  });
});
