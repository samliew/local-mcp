// @ts-check
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import sharp from 'sharp';
import { MeshCtrlClient } from '../../src/local-desktop/meshctrl-client.js';
import { LocalDesktopService } from '../../src/local-desktop/service.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { generateOpenApiSpec } from '../../src/shared/openapi-generator.js';
import { DEFAULT_MESHCENTRAL_SETTINGS, mergeMeshCentralSettings } from '../../src/shared/settings-store.js';
import { mkUrl, waitFor } from '../helpers/test-utils.js';

/**
 * Creates a fake MeshCentralManager for unit tests.
 *
 * @param {Partial<import('../../src/local-desktop/meshcentral-manager.js').MeshCentralSnapshot>} [overrides]
 */
function createFakeManager(overrides = {}) {
  const baseDir = overrides.baseDir ?? path.join(os.tmpdir(), 'fake-mc-synth');
  const snap = {
    state: /** @type {'running'} */ ('running'),
    enabled: true,
    port: 4430,
    lanOnly: true,
    externalHost: '',
    lastError: null,
    pid: 22334,
    restartCount: 0,
    localNodeId: 'node//local-synth',
    agentEnrolled: true,
    agentOnline: true,
    baseDir,
    dataDir: path.join(baseDir, 'meshcentral-data'),
    loginKeyFile: path.join(baseDir, 'meshcentral-data', 'mcp-loginkey.txt'),
    ...overrides,
  };
  /** @type {Array<{ timestamp: string, stream: 'stdout' | 'stderr' | 'system', text: string }>} */
  const logs = [
    {
      timestamp: '2026-12-15T14:00:00.000Z',
      stream: 'system',
      text: `MeshCentral ready --loginkeyfile ${snap.loginKeyFile}`,
    },
    {
      timestamp: '2026-12-15T14:01:00.000Z',
      stream: 'stdout',
      text: `Session active ${mkUrl('https', '127.0.0.1:4430', '/?c=logLeakToken999')}`,
    },
  ];
  return /** @type {any} */ ({
    getSnapshot: () => ({ ...snap }),
    getSettings: () => ({ ...DEFAULT_MESHCENTRAL_SETTINGS, port: snap.port, externalHost: snap.externalHost }),
    getPaths: () => ({
      baseDir: snap.baseDir,
      dataDir: snap.dataDir,
      filesDir: path.join(snap.baseDir, 'meshcentral-files'),
      backupsDir: path.join(snap.baseDir, 'meshcentral-backups'),
      installersDir: path.join(snap.baseDir, 'installers'),
      configFile: path.join(snap.dataDir, 'config.json'),
      loginKeyFile: snap.loginKeyFile,
      dbFile: path.join(snap.dataDir, 'meshcentral.db'),
      webCertFile: path.join(snap.dataDir, 'webserver-cert-public.crt'),
      webKeyFile: path.join(snap.dataDir, 'webserver-cert-private.key'),
    }),
    getLogs: () => logs.map((e) => ({ ...e })),
    setLocalNodeInfo: (
      /** @type {{ localNodeId: string | null, agentEnrolled: boolean, agentOnline?: boolean }} */ info
    ) => {
      snap.localNodeId = info.localNodeId;
      snap.agentEnrolled = info.agentEnrolled;
      snap.agentOnline = Boolean(info.agentOnline);
    },
    revokeAllActiveShares: async () => ({ revoked: 0 }),
    start: async () => {},
    stop: async () => {},
  });
}

describe('MeshCentral Synthetic & Operator-Interaction Tools (Phases 1–5)', () => {
  it('1. MeshCtrlClient extensions enforce host pinning, timeout bounds, scheme checks, and redaction', async () => {
    const localHost = 'SYNTH-LOCAL-HOST';
    let onlyForeign = false;
    /** @type {Array<{ action: string, args: string[] }>} */
    const calls = [];

    const client = new MeshCtrlClient({
      baseDir: path.join(os.tmpdir(), 'lmcp-synth-mc'),
      getHostname: () => localHost,
      execFileFn: async (_file, args) => {
        const action = args[1];
        calls.push({ action, args });
        if (action === 'ListDevices') {
          return {
            stdout: JSON.stringify(
              onlyForeign
                ? [{ _id: 'node//foreign-99', name: 'OTHER-HOST', host: 'other.lan', conn: 1 }]
                : [
                    { _id: 'node//foreign-99', name: 'OTHER-HOST', host: 'other.lan', conn: 1 },
                    { _id: 'node//local-01', name: localHost, host: localHost, conn: 1 },
                  ]
            ),
            stderr: '',
          };
        }
        if (action === 'DeviceInfo') {
          return {
            stdout: JSON.stringify({ os: 'Windows 11 Pro', memory: '32 GB', arch: 'x64' }),
            stderr: '',
          };
        }
        if (action === 'ListEvents') {
          return {
            stdout: JSON.stringify([
              {
                time: '2026-12-15T14:05:00.000Z',
                etype: 'node',
                action: 'connect',
                userid: 'user//admin',
                msg: `Connected ${mkUrl('https', '127.0.0.1:4430', '/?c=eventSecretToken777')}`,
              },
            ]),
            stderr: '',
          };
        }
        return { stdout: 'OK\n', stderr: '' };
      },
    });

    // getDeviceInfo & listEvents resolve local node and redact secrets
    const infoRes = await client.getDeviceInfo();
    assert.equal(infoRes.nodeId, 'node//local-01');
    assert.equal(infoRes.info.os, 'Windows 11 Pro');

    const evRes = await client.listEvents({ limit: 500 });
    assert.equal(evRes.nodeId, 'node//local-01');
    assert.equal(evRes.events.length, 1);
    assert.doesNotMatch(String(evRes.events[0]?.msg ?? ''), /eventSecretToken777/);
    const listEvCall = calls.find((c) => c.action === 'ListEvents');
    assert.ok(listEvCall?.args.includes('100')); // Clamped to max 100

    // sendMessage enforces 5000..300000 ms timeoutMs (rejecting 0) and strips ASCII control chars
    await assert.rejects(() => client.sendMessage({ message: 'hi', timeoutMs: 0 }), /5000 and 300000/);
    const msgRes = await client.sendMessage({ message: 'Please\x07\x1breview', title: 'Alert\x0b', timeoutMs: 30_000 });
    assert.deepEqual(msgRes, { ok: true, nodeId: 'node//local-01', title: 'Alert', timeoutMs: 30_000 });
    const devMsgCall = calls.find((c) => c.action === 'DeviceMessage');
    assert.ok(devMsgCall?.args.includes('Please review'));

    // openUrl rejects non-http(s) schemes and embedded credentials
    await assert.rejects(() => client.openUrl({ url: 'file:///C:/Windows/win.ini' }), /Disallowed URL scheme/);
    await assert.rejects(
      () => client.openUrl({ url: mkUrl('https', 'user:pass@example.com', '/') }),
      /embedded credentials/
    );
    const urlRes = await client.openUrl({ url: mkUrl('https', 'example.com', '/docs') });
    assert.deepEqual(urlRes, { ok: true, nodeId: 'node//local-01', origin: mkUrl('https', 'example.com') });

    // sendPowerAction rejects unallowlisted actions
    await assert.rejects(
      () => client.sendPowerAction(/** @type {any} */ ({ action: 'amton' })),
      /Invalid power action/
    );
    const powRes = await client.sendPowerAction({ action: 'sleep' });
    assert.deepEqual(powRes, { ok: true, nodeId: 'node//local-01', action: 'sleep' });

    // Foreign-only host list MUST be rejected on every method
    onlyForeign = true;
    await assert.rejects(() => client.getDeviceInfo(), /not enrolled in MeshCentral/);
    await assert.rejects(() => client.listEvents(), /not enrolled in MeshCentral/);
    await assert.rejects(() => client.sendMessage({ message: 'hi' }), /not enrolled in MeshCentral/);
    await assert.rejects(() => client.openUrl({ url: mkUrl('https', 'example.com') }), /not enrolled in MeshCentral/);
    await assert.rejects(() => client.sendPowerAction({ action: 'sleep' }), /not enrolled in MeshCentral/);
  });

  it('2. Zero-LLM combo tools: revoke_all (Read-Only kill switch), inspect_host (partial resilience), events & handoff', async () => {
    const localHost = 'COMBO-LOCAL-HOST';
    const bearerTok = 'handoffBearerSecret888';
    const rawShareUrl = mkUrl('https', '127.0.0.1:4430', `/?c=${bearerTok}&share=sh_hoff01`);
    let sharesList = ['sh_old1', 'sh_old2'];
    let listDevicesCalls = 0;
    /** @type {Array<{ id?: string, title?: string }>} */
    const focusedWindows = [];
    let deviceInfoFails = false;

    const mgr = createFakeManager({ localNodeId: 'node//combo-01', agentEnrolled: true, agentOnline: true });
    const client = new MeshCtrlClient({
      manager: mgr,
      getHostname: () => localHost,
      getFirstLanIpv4: () => '192.168.1.44',
      execFileFn: async (_file, args) => {
        const action = args[1];
        if (action === 'ListDevices') {
          listDevicesCalls += 1;
          return {
            stdout: JSON.stringify([{ _id: 'node//combo-01', name: localHost, host: localHost, conn: 1 }]),
            stderr: '',
          };
        }
        if (action === 'ServerInfo') {
          return { stdout: JSON.stringify({ version: '1.3.1' }), stderr: '' };
        }
        if (action === 'DeviceInfo') {
          if (deviceInfoFails) throw new Error('DeviceInfo timeout');
          return { stdout: JSON.stringify({ os: 'Windows 11' }), stderr: '' };
        }
        if (action === 'DeviceSharing' && args.includes('--add')) {
          return { stdout: `ID: sh_hoff01\nURL: ${rawShareUrl}\n`, stderr: '' };
        }
        if (action === 'DeviceSharing' && args.includes('--remove')) {
          const idx = args.indexOf('--remove');
          const id = args[idx + 1];
          sharesList = sharesList.filter((s) => s !== id);
          return { stdout: 'OK\n', stderr: '' };
        }
        if (action === 'DeviceSharing') {
          return {
            stdout: sharesList
              .map(
                (id) =>
                  `----------\nIdentifier: ${id}\nType: Desktop\nGuest Name: Guest\nUser Consent: Desktop Notify\nDuration: 15 minutes\nURL: ${rawShareUrl}`
              )
              .join('\n'),
            stderr: '',
          };
        }
        return { stdout: 'OK\n', stderr: '' };
      },
    });

    const auditLog = new AuditLog({ maxEntries: 50, sqlite: false });
    const approvalQueue = new ApprovalQueue();
    const svc = new LocalDesktopService({
      meshcentralManager: mgr,
      meshctrlClient: client,
      approvalQueue,
      approvalTimeoutMs: 500,
      allowDesktopInput: true,
      auditLog,
      providers: {
        window: {
          list: async () => ({ supported: true, windows: [] }),
          focus: async (/** @type {{ id?: string, title?: string }} */ target) => {
            focusedWindows.push(target);
            return { focused: true };
          },
          resize: async () => ({ resized: true }),
        },
      },
    });

    // A. remote_desktop_inspect_host survives partial DeviceInfo failure, avoids redundant ListDevices calls, and redacts logs
    deviceInfoFails = true;
    listDevicesCalls = 0;
    const inspectRes = /** @type {any} */ (
      await svc.callTool('remote_desktop_inspect_host', { log_limit: 5 }, { scopes: ['desktop:read'] })
    );
    assert.equal(listDevicesCalls, 1);
    assert.equal(inspectRes.state, 'running');
    assert.equal(inspectRes.serverVersion, '1.3.1');
    assert.deepEqual(inspectRes.deviceInfo, {});
    assert.equal(inspectRes.activeShareCount, 2);
    assert.equal(inspectRes.recentLogs.length, 2);
    assert.doesNotMatch(JSON.stringify(inspectRes), /logLeakToken999/);
    assert.doesNotMatch(JSON.stringify(inspectRes), /mcp-loginkey\.txt/);
    deviceInfoFails = false;

    // B. remote_desktop_events works even when meshcentralManager is null
    const clientOnlySvc = new LocalDesktopService({
      meshctrlClient: client,
      auditLog,
    });
    const eventsRes = /** @type {any} */ (
      await clientOnlySvc.callTool('remote_desktop_events', { limit: 10 }, { scopes: ['desktop:read'] })
    );
    assert.equal(eventsRes.nodeId, 'node//combo-01');
    assert.deepEqual(eventsRes.processLogs, []);

    // C. remote_desktop_handoff requires ApprovalQueue, maps windowId -> id, sends toast, and redacts audit logs
    const handoffPromise = svc.callTool(
      'remote_desktop_handoff',
      { reason: 'CAPTCHA blocked login', window_id: '42', duration_minutes: 20 },
      { scopes: ['desktop:write'] }
    );
    let pending = approvalQueue.getPending();
    await waitFor(
      () => {
        pending = approvalQueue.getPending();
        return pending.length > 0;
      },
      { timeoutMs: 400, intervalMs: 10, message: 'Timed out waiting for pending approval' }
    );
    assert.equal(pending.length, 1);
    assert.equal(pending[0].toolName, 'remote_desktop_handoff');
    approvalQueue.decide(pending[0].id, true);

    const handoffRes = /** @type {any} */ (await handoffPromise);
    assert.equal(handoffRes.shareId, 'sh_hoff01');
    assert.equal(handoffRes.focusedWindow, true);
    assert.equal(handoffRes.toastSent, true);
    assert.equal(handoffRes.url, mkUrl('https', '192.168.1.44:4430', `/?c=${bearerTok}&share=sh_hoff01`));
    assert.deepEqual(focusedWindows, [{ id: '42' }]);
    assert.doesNotMatch(JSON.stringify(auditLog.getRecent(10)), new RegExp(bearerTok));

    // D. remote_desktop_revoke_all works even when Read-Only Mode is ON (MCP + OpenAPI parity)
    svc.readOnly = true;
    const roSpec = generateOpenApiSpec({
      serviceId: 'desktop',
      serviceName: 'Local Desktop',
      serverUrl: mkUrl('http', '127.0.0.1:8932'),
      tools: svc.listActiveTools(['desktop:read', 'desktop:write']),
      readOnly: true,
    });
    assert.ok(/** @type {any} */ (roSpec.paths)['/desktop/call/remote_desktop_revoke_all']);
    assert.equal(/** @type {any} */ (roSpec.paths)['/desktop/call/remote_desktop_handoff'], undefined);

    const revokeAllRes = /** @type {any} */ (
      await svc.callTool('remote_desktop_revoke_all', {}, { scopes: ['desktop:write'] })
    );
    assert.equal(revokeAllRes.ok, true);
    assert.equal(revokeAllRes.revoked, 2);
    assert.equal(sharesList.length, 0);

    // Telemetry counters updated accurately
    const tel = svc.getTelemetry();
    assert.equal(tel.remoteHandoffsCreated, 1);
    assert.equal(tel.remoteSessionsCreated, 1);
    assert.equal(tel.remoteToastsSent, 1);
  });

  it('3. Operator-interaction tools enforce SSRF blocking, audit query redaction, opt-in power gates & ApprovalQueue', async () => {
    const localHost = 'OP-LOCAL-HOST';
    let mcSettings = mergeMeshCentralSettings({});
    /** @type {string[]} */
    const executedActions = [];

    const mgr = createFakeManager({ localNodeId: 'node//op-01', agentEnrolled: true, agentOnline: true });
    const client = new MeshCtrlClient({
      manager: mgr,
      getSettings: () => mcSettings,
      getHostname: () => localHost,
      execFileFn: async (_file, args) => {
        const action = args[1];
        executedActions.push(action);
        if (action === 'ListDevices') {
          return {
            stdout: JSON.stringify([{ _id: 'node//op-01', name: localHost, host: localHost, conn: 1 }]),
            stderr: '',
          };
        }
        return { stdout: 'OK\n', stderr: '' };
      },
    });

    const auditLog = new AuditLog({ maxEntries: 50, sqlite: false });
    const approvalQueue = new ApprovalQueue();
    const svc = new LocalDesktopService({
      meshcentralManager: mgr,
      meshctrlClient: client,
      getMeshCentralSettings: () => mcSettings,
      approvalQueue,
      approvalTimeoutMs: 500,
      auditLog,
    });

    // A. remote_desktop_message works when writable and blocks in Read-Only mode
    const msgOut = /** @type {any} */ (
      await svc.callTool(
        'remote_desktop_message',
        { message: 'Build finished', title: 'CI', timeout_ms: 10_000 },
        { scopes: ['desktop:write'] }
      )
    );
    assert.equal(msgOut.ok, true);
    svc.readOnly = true;
    await assert.rejects(
      () => svc.callTool('remote_desktop_message', { message: 'Blocked' }, { scopes: ['desktop:write'] }),
      /Read-Only/
    );
    svc.readOnly = false;

    // B. remote_desktop_open_url blocks SSRF/dangerous URLs BEFORE ApprovalQueue and strips query strings in audit
    for (const badUrl of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      mkUrl('http', '127.0.0.1:8933', '/desktop'),
      mkUrl('http', '169.254.169.254', '/latest/meta-data/'),
      mkUrl('https', 'admin:secret@example.com', '/login'),
    ]) {
      await assert.rejects(
        () => svc.callTool('remote_desktop_open_url', { url: badUrl }, { scopes: ['desktop:write'] }),
        /Disallowed|SSRF|loopback|private|credentials/i
      );
      assert.equal(approvalQueue.getPending().length, 0);
    }

    const secretQuery = 'oauthSecretCode12345';
    const openUrlPromise = svc.callTool(
      'remote_desktop_open_url',
      { url: mkUrl('https', 'example.com', `/oauth/callback?code=${secretQuery}`), reason: 'Complete sign-in' },
      { scopes: ['desktop:write'] }
    );
    let pending = approvalQueue.getPending();
    await waitFor(
      () => {
        pending = approvalQueue.getPending();
        return pending.length > 0;
      },
      { timeoutMs: 400, intervalMs: 10, message: 'Timed out waiting for pending approval' }
    );
    assert.equal(pending.length, 1);
    assert.match(String(pending[0]?.argsSummary ?? ''), /\?\[REDACTED\]/);
    assert.match(String(pending[0]?.argsSummary ?? ''), /Complete sign-in/);
    assert.doesNotMatch(String(pending[0]?.argsSummary ?? ''), new RegExp(secretQuery));
    approvalQueue.decide(pending[0].id, true);

    const openRes = /** @type {any} */ (await openUrlPromise);
    assert.equal(openRes.origin, mkUrl('https', 'example.com'));
    assert.doesNotMatch(JSON.stringify(auditLog.getRecent(10)), new RegExp(secretQuery));

    // C. remote_desktop_power is hidden from tools/list & OpenAPI while allowPowerActions is false
    assert.equal(
      svc.listActiveTools(['desktop:read', 'desktop:write']).some((t) => t.name === 'remote_desktop_power'),
      false
    );
    const powerOffSpec = generateOpenApiSpec({
      serviceId: 'desktop',
      serviceName: 'Local Desktop',
      serverUrl: mkUrl('http', '127.0.0.1:8932'),
      tools: svc.listActiveTools(['desktop:read', 'desktop:write']),
      readOnly: false,
    });
    assert.equal(/** @type {any} */ (powerOffSpec.paths)['/desktop/call/remote_desktop_power'], undefined);
    await assert.rejects(
      () =>
        svc.callTool(
          'remote_desktop_power',
          { action: 'sleep', confirm_action: 'sleep', reason: 'Idle' },
          { scopes: ['desktop:write'] }
        ),
      /allowPowerActions|disabled/i
    );

    // Enable sleep only -> visible in tools/list & OpenAPI, rejects confirmAction mismatch, rejects reset/off, approves sleep
    mcSettings = mergeMeshCentralSettings({ allowPowerActions: true, allowDestructivePower: false });
    assert.equal(
      svc.listActiveTools(['desktop:read', 'desktop:write']).some((t) => t.name === 'remote_desktop_power'),
      true
    );
    const powerOnSpec = generateOpenApiSpec({
      serviceId: 'desktop',
      serviceName: 'Local Desktop',
      serverUrl: mkUrl('http', '127.0.0.1:8932'),
      tools: svc.listActiveTools(['desktop:read', 'desktop:write']),
      readOnly: false,
    });
    assert.ok(/** @type {any} */ (powerOnSpec.paths)['/desktop/call/remote_desktop_power']);

    await assert.rejects(
      () =>
        svc.callTool(
          'remote_desktop_power',
          { action: 'sleep', confirm_action: 'off', reason: 'Typo' },
          { scopes: ['desktop:write'] }
        ),
      /confirmation mismatch/i
    );
    await assert.rejects(
      () =>
        svc.callTool(
          'remote_desktop_power',
          { action: 'reset', confirm_action: 'reset', reason: 'Reboot' },
          { scopes: ['desktop:write'] }
        ),
      /allowDestructivePower|disabled/i
    );

    const sleepPromise = svc.callTool(
      'remote_desktop_power',
      { action: 'sleep', confirm_action: 'sleep', reason: 'Nightly idle sleep' },
      { scopes: ['desktop:write'] }
    );
    pending = approvalQueue.getPending();
    await waitFor(
      () => {
        pending = approvalQueue.getPending();
        return pending.length > 0;
      },
      { timeoutMs: 400, intervalMs: 10, message: 'Timed out waiting for pending approval' }
    );
    assert.equal(pending.length, 1);
    assert.equal(pending[0].toolName, 'remote_desktop_power');
    approvalQueue.decide(pending[0].id, true);

    const sleepRes = /** @type {any} */ (await sleepPromise);
    assert.deepEqual(sleepRes, { ok: true, nodeId: 'node//op-01', action: 'sleep' });

    const tel = svc.getTelemetry();
    assert.equal(tel.remoteMessagesSent, 1);
    assert.equal(tel.remoteUrlsOpened, 1);
    assert.equal(tel.remotePowerActions, 1);
  });

  it('4. LLM Task Agent tools: guided_handoff (vision + ApprovalQueue) and diagnose (redacted bundle)', async () => {
    const localHost = 'LLM-LOCAL-HOST';
    const rawShareUrl = mkUrl('https', '127.0.0.1:4430', '/?c=guidedSecretTok555&share=sh_guid01');
    let sharesCreated = 0;
    let capturesCalled = 0;
    /** @type {string[]} */
    const llmPrompts = [];

    const mgr = createFakeManager({ localNodeId: 'node//llm-01', agentEnrolled: true, agentOnline: true });
    const client = new MeshCtrlClient({
      manager: mgr,
      getHostname: () => localHost,
      execFileFn: async (_file, args) => {
        const action = args[1];
        if (action === 'ListDevices') {
          return {
            stdout: JSON.stringify([
              { _id: 'node//foreign-llm', name: 'FOREIGN-BOX', host: 'foreign.lan', conn: 1 },
              { _id: 'node//llm-01', name: localHost, host: localHost, conn: 1 },
            ]),
            stderr: '',
          };
        }
        if (action === 'ListEvents') {
          return {
            stdout: JSON.stringify([
              { time: '2026-12-15T14:10:00.000Z', etype: 'node', action: 'connect', msg: 'Agent online' },
            ]),
            stderr: '',
          };
        }
        if (action === 'DeviceSharing' && args.includes('--add')) {
          sharesCreated += 1;
          return { stdout: `ID: sh_guid01\nURL: ${rawShareUrl}\n`, stderr: '' };
        }
        return { stdout: 'OK\n', stderr: '' };
      },
    });

    const completeMock = async (/** @type {any} */ req) => {
      const userText = String(req.messages?.[0]?.content ?? '');
      llmPrompts.push(userText);
      if (req.messages?.[0]?.imageBase64 || req.imageBase64) {
        return {
          text: JSON.stringify({
            blocker: 'Windows UAC prompt requires administrator consent.',
            suggestedAction: 'Click Yes on the UAC prompt.',
          }),
          providerId: 'lmstudio',
          providerName: 'LM Studio',
          kind: 'local',
          model: 'vision-test-model',
          latencyMs: 5,
        };
      }
      return {
        text: JSON.stringify({
          healthy: true,
          summary: 'MeshCentral and local MeshAgent are online.',
          probableCause: null,
          recommendedSteps: ['No action needed.'],
        }),
        providerId: 'lmstudio',
        providerName: 'LM Studio',
        kind: 'local',
        model: 'vision-test-model',
        latencyMs: 5,
      };
    };

    const fakeRouter = /** @type {any} */ ({
      hasAvailableProvider: async () => true,
      resolveCandidates: async () => [{ id: 'lmstudio', kind: 'local', model: 'vision-test-model' }],
      complete: completeMock,
      completeWithFallback: completeMock,
    });

    const sampleJpeg = await sharp({
      create: { width: 800, height: 600, channels: 3, background: { r: 30, g: 60, b: 90 } },
    })
      .jpeg({ quality: 80 })
      .toBuffer();

    const approvalQueue = new ApprovalQueue();
    const svc = new LocalDesktopService({
      meshcentralManager: mgr,
      meshctrlClient: client,
      llmRouter: fakeRouter,
      approvalQueue,
      approvalTimeoutMs: 500,
      providers: {
        screenshot: {
          listDisplays: async () => [{ id: '0', name: 'Primary' }],
          capture: async () => {
            capturesCalled += 1;
            return sampleJpeg;
          },
        },
        activeWindow: async () => ({ supported: true, title: 'Installer', processName: 'setup.exe' }),
      },
    });

    // Strict Zod schema rejects unknown args and missing ApprovalQueue fails closed BEFORE screen capture
    await assert.rejects(
      () =>
        svc.callTool(
          'remote_desktop_guided_handoff',
          { context: 'bad', unexpectedField: true },
          { scopes: ['desktop:write'] }
        ),
      /Invalid arguments/i
    );
    const noApprovalSvc = new LocalDesktopService({
      meshcentralManager: mgr,
      meshctrlClient: client,
      llmRouter: fakeRouter,
      providers: {
        screenshot: {
          listDisplays: async () => [{ id: '0', name: 'Primary' }],
          capture: async () => {
            capturesCalled += 1;
            return sampleJpeg;
          },
        },
      },
    });
    await assert.rejects(
      () => noApprovalSvc.callTool('remote_desktop_guided_handoff', {}, { scopes: ['desktop:write'] }),
      /approval queue is required/i
    );
    assert.equal(capturesCalled, 0);

    // A. Denial in ApprovalQueue aborts guided_handoff before creating any share
    const deniedPromise = svc.callTool(
      'remote_desktop_guided_handoff',
      { context: 'Installing app' },
      { scopes: ['desktop:write'] }
    );
    let pending = approvalQueue.getPending();
    await waitFor(
      () => {
        pending = approvalQueue.getPending();
        return pending.length > 0;
      },
      { timeoutMs: 400, intervalMs: 10, message: 'Timed out waiting for pending approval' }
    );
    assert.equal(pending.length, 1);
    assert.match(String(pending[0]?.argsSummary ?? ''), /Windows UAC prompt/);
    approvalQueue.decide(pending[0].id, false, 'Not now');
    await assert.rejects(() => deniedPromise, /Not now/);
    assert.equal(sharesCreated, 0);

    // B. Approval mints short-lived share, sends toast, and updates telemetry
    const approvedPromise = svc.callTool(
      'remote_desktop_guided_handoff',
      { context: 'Installing app', duration_minutes: 10 },
      { scopes: ['desktop:write'] }
    );
    pending = approvalQueue.getPending();
    await waitFor(
      () => {
        pending = approvalQueue.getPending();
        return pending.length > 0;
      },
      { timeoutMs: 400, intervalMs: 10, message: 'Timed out waiting for pending approval' }
    );
    assert.equal(pending.length, 1);
    approvalQueue.decide(pending[0].id, true);

    const guidedRes = /** @type {any} */ (await approvedPromise);
    assert.equal(guidedRes.shareId, 'sh_guid01');
    assert.equal(guidedRes.toastSent, true);
    assert.match(guidedRes.summary, /Windows UAC prompt/);
    assert.equal(sharesCreated, 1);
    assert.equal(svc.getTelemetry().remoteHandoffsCreated, 1);
    assert.equal(svc.getTelemetry().remoteSessionsCreated, 1);
    assert.equal(svc.getTelemetry().remoteToastsSent, 1);

    // C. remote_desktop_diagnose redacts login keys/tokens and excludes foreign devices before sending diagnostics to LLM
    const diagRes = /** @type {any} */ (
      await svc.callTool('remote_desktop_diagnose', {}, { scopes: ['desktop:read'] })
    );
    assert.equal(diagRes.healthy, true);
    assert.equal(diagRes.agentOnline, true);
    const diagPrompt = llmPrompts[llmPrompts.length - 1] ?? '';
    assert.doesNotMatch(diagPrompt, /logLeakToken999/);
    assert.doesNotMatch(diagPrompt, /mcp-loginkey\.txt/);
    assert.doesNotMatch(diagPrompt, /FOREIGN-BOX/);
    assert.doesNotMatch(diagPrompt, /foreign\.lan/);
  });

  it('5. Post-approval TOCTOU re-checks block mutations if Read-Only, MeshCentral state, or power flags change while pending', async () => {
    const localHost = 'TOCTOU-LOCAL-HOST';
    let mcSettings = mergeMeshCentralSettings({ allowPowerActions: true, allowDestructivePower: true });
    let mcState = /** @type {'running' | 'stopped'} */ ('running');
    /** @type {string[]} */
    const mutatingCalls = [];

    const baseMgr = createFakeManager({ localNodeId: 'node//toctou-01', agentEnrolled: true, agentOnline: true });
    const mgr = /** @type {any} */ ({
      ...baseMgr,
      getSnapshot: () => ({ ...baseMgr.getSnapshot(), state: mcState }),
    });

    const client = new MeshCtrlClient({
      manager: mgr,
      getSettings: () => mcSettings,
      getHostname: () => localHost,
      execFileFn: async (_file, args) => {
        const action = args[1];
        if (action === 'ListDevices') {
          return {
            stdout: JSON.stringify([{ _id: 'node//toctou-01', name: localHost, host: localHost, conn: 1 }]),
            stderr: '',
          };
        }
        mutatingCalls.push(action);
        return { stdout: 'OK\n', stderr: '' };
      },
    });

    const completeMock = async () => ({
      text: JSON.stringify({
        blocker: 'Confirmation dialog open.',
        suggestedAction: 'Approve the dialog.',
      }),
      providerId: 'lmstudio',
      providerName: 'LM Studio',
      kind: 'local',
      model: 'vision-test-model',
      latencyMs: 5,
    });
    const fakeRouter = /** @type {any} */ ({
      hasAvailableProvider: async () => true,
      resolveCandidates: async () => [{ id: 'lmstudio', kind: 'local', model: 'vision-test-model' }],
      complete: completeMock,
      completeWithFallback: completeMock,
    });
    const sampleJpeg = await sharp({
      create: { width: 320, height: 240, channels: 3, background: { r: 20, g: 40, b: 60 } },
    })
      .jpeg({ quality: 80 })
      .toBuffer();

    const approvalQueue = new ApprovalQueue();
    const svc = new LocalDesktopService({
      meshcentralManager: mgr,
      meshctrlClient: client,
      getMeshCentralSettings: () => mcSettings,
      llmRouter: fakeRouter,
      approvalQueue,
      approvalTimeoutMs: 500,
      providers: {
        screenshot: {
          listDisplays: async () => [{ id: '0', name: 'Primary' }],
          capture: async () => sampleJpeg,
        },
        activeWindow: async () => ({ supported: true, title: 'Prompt', processName: 'app.exe' }),
      },
    });

    /**
     * Waits for one pending approval item to appear.
     * @returns {Promise<{ id: string, toolName: string }>}
     */
    const waitForPending = async () => {
      const deadline = Date.now() + 400;
      let pending = approvalQueue.getPending();
      await waitFor(
        () => {
          pending = approvalQueue.getPending();
          return pending.length > 0;
        },
        {
          timeoutMs: Math.max(50, deadline - Date.now()),
          intervalMs: 10,
          message: 'Timed out waiting for pending approval',
        }
      );
      assert.equal(pending.length, 1);
      return pending[0];
    };

    // A. remote_desktop_share_create: Read-Only enabled while approval is pending
    const sharePromise = svc.callTool('remote_desktop_share_create', {}, { scopes: ['desktop:write'] });
    let item = await waitForPending();
    svc.readOnly = true;
    approvalQueue.decide(item.id, true);
    await assert.rejects(() => sharePromise, /Read-Only/i);
    assert.deepEqual(mutatingCalls, []);
    svc.readOnly = false;

    // B. remote_desktop_handoff: Read-Only enabled while approval is pending
    const handoffPromise = svc.callTool(
      'remote_desktop_handoff',
      { reason: 'Operator needed' },
      { scopes: ['desktop:write'] }
    );
    item = await waitForPending();
    svc.readOnly = true;
    approvalQueue.decide(item.id, true);
    await assert.rejects(() => handoffPromise, /Read-Only/i);
    assert.deepEqual(mutatingCalls, []);
    svc.readOnly = false;

    // C. remote_desktop_open_url: MeshCentral stopped while approval is pending
    const openUrlPromise = svc.callTool(
      'remote_desktop_open_url',
      { url: mkUrl('https', 'example.com', '/docs') },
      { scopes: ['desktop:write'] }
    );
    item = await waitForPending();
    mcState = 'stopped';
    approvalQueue.decide(item.id, true);
    await assert.rejects(() => openUrlPromise, /not running/i);
    assert.deepEqual(mutatingCalls, []);
    mcState = 'running';

    // D. remote_desktop_power (sleep): allowPowerActions disabled while approval is pending
    const sleepPromise = svc.callTool(
      'remote_desktop_power',
      { action: 'sleep', confirm_action: 'sleep', reason: 'Idle sleep' },
      { scopes: ['desktop:write'] }
    );
    item = await waitForPending();
    mcSettings = mergeMeshCentralSettings({ allowPowerActions: false, allowDestructivePower: true });
    approvalQueue.decide(item.id, true);
    await assert.rejects(() => sleepPromise, /disabled/i);
    assert.deepEqual(mutatingCalls, []);

    // E. remote_desktop_power (reset): allowDestructivePower disabled while approval is pending
    mcSettings = mergeMeshCentralSettings({ allowPowerActions: true, allowDestructivePower: true });
    const resetPromise = svc.callTool(
      'remote_desktop_power',
      { action: 'reset', confirm_action: 'reset', reason: 'Apply updates' },
      { scopes: ['desktop:write'] }
    );
    item = await waitForPending();
    mcSettings = mergeMeshCentralSettings({ allowPowerActions: true, allowDestructivePower: false });
    approvalQueue.decide(item.id, true);
    await assert.rejects(() => resetPromise, /disabled/i);
    assert.deepEqual(mutatingCalls, []);

    // F. remote_desktop_guided_handoff: Read-Only enabled while approval is pending
    const guidedRoPromise = svc.callTool(
      'remote_desktop_guided_handoff',
      { context: 'Blocked on prompt' },
      { scopes: ['desktop:write'] }
    );
    item = await waitForPending();
    svc.readOnly = true;
    approvalQueue.decide(item.id, true);
    await assert.rejects(() => guidedRoPromise, /Read-Only/i);
    assert.deepEqual(mutatingCalls, []);
    svc.readOnly = false;

    // G. remote_desktop_guided_handoff: MeshCentral stopped while approval is pending
    const guidedStoppedPromise = svc.callTool(
      'remote_desktop_guided_handoff',
      { context: 'Blocked on prompt' },
      { scopes: ['desktop:write'] }
    );
    item = await waitForPending();
    mcState = 'stopped';
    approvalQueue.decide(item.id, true);
    await assert.rejects(() => guidedStoppedPromise, /not running/i);
    assert.deepEqual(mutatingCalls, []);
  });
});
