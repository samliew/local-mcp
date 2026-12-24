// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { installLocalMeshAgent } from '../../src/local-desktop/meshagent-installer.js';
import {
  checkAndRepairRuntimeDeps,
  diagnoseAndFixRemoteDesktop,
} from '../../src/local-desktop/remote-desktop-doctor.js';

const VALID_HEX_KEY = 'a'.repeat(160);
const SECRET_KEY_FILE = '/tmp/secret-dir/mcp-loginkey.txt';
const SECRET_TOKEN = 'f'.repeat(80);

/**
 * Builds a minimal mock MeshCentralManager for doctor tests.
 *
 * @param {Partial<import('../../src/local-desktop/meshcentral-manager.js').MeshCentralSnapshot>} [snapOverrides]
 * @param {{
 *   settings?: Partial<import('../../src/shared/settings-store.js').MeshCentralSettings>,
 *   onRestart?: () => Promise<void> | void,
 *   onBootstrap?: () => Promise<unknown>,
 *   onProvisionCert?: (opts?: { force?: boolean }) => Promise<import('../../scripts/setup-meshcentral.mjs').TailscaleCertProvisionResult>,
 *   onUpdateSettings?: (patch: Partial<import('../../src/shared/settings-store.js').MeshCentralSettings>) => void,
 *   onSetLocalNodeInfo?: (info: { localNodeId: string | null, agentEnrolled: boolean, agentOnline?: boolean }) => void,
 *   restartTargetState?: import('../../src/local-desktop/meshcentral-manager.js').MeshCentralStatus,
 *   restartLastError?: string | null,
 * }} [hooks]
 */
function createMockManager(snapOverrides = {}, hooks = {}) {
  /** @type {import('../../src/local-desktop/meshcentral-manager.js').MeshCentralSnapshot} */
  const snap = {
    state: 'running',
    enabled: true,
    installed: true,
    port: 4430,
    lanOnly: true,
    externalHost: '',
    lastError: null,
    pid: 1001,
    restartCount: 0,
    localNodeId: 'node//local-1',
    agentEnrolled: true,
    agentOnline: true,
    baseDir: '/tmp/meshcentral',
    dataDir: '/tmp/meshcentral/meshcentral-data',
    loginKeyFile: SECRET_KEY_FILE,
    ...snapOverrides,
  };
  const settings = {
    enabled: snap.enabled,
    port: snap.port,
    lanOnly: snap.lanOnly,
    externalHost: snap.externalHost,
    loginUser: 'mcpadmin',
    ...hooks.settings,
  };
  const paths = {
    baseDir: '/tmp/meshcentral',
    dataDir: '/tmp/meshcentral/meshcentral-data',
    filesDir: '/tmp/meshcentral/meshcentral-files',
    backupsDir: '/tmp/meshcentral/meshcentral-backups',
    installersDir: '/tmp/meshcentral/installers',
    configFile: '/tmp/meshcentral/meshcentral-data/config.json',
    loginKeyFile: SECRET_KEY_FILE,
    dbFile: '/tmp/meshcentral/meshcentral-data/meshcentral.db',
    webCertFile: '/tmp/meshcentral/meshcentral-data/webserver-cert-public.crt',
    webKeyFile: '/tmp/meshcentral/meshcentral-data/webserver-cert-private.key',
  };
  return /** @type {any} */ ({
    getSnapshot: () => ({ ...snap }),
    getSettings: () => ({ ...settings }),
    getPaths: () => ({ ...paths }),
    updateSettings: (
      /** @type {Partial<import('../../src/shared/settings-store.js').MeshCentralSettings>} */ patch
    ) => {
      Object.assign(settings, patch);
      if (typeof patch.port === 'number') snap.port = patch.port;
      hooks.onUpdateSettings?.(patch);
    },
    setLocalNodeInfo: (
      /** @type {{ localNodeId: string | null, agentEnrolled: boolean, agentOnline?: boolean }} */ info
    ) => {
      snap.localNodeId = info.localNodeId;
      snap.agentEnrolled = info.agentEnrolled;
      snap.agentOnline = Boolean(info.agentOnline);
      hooks.onSetLocalNodeInfo?.(info);
    },
    ensureBootstrapped: async () => {
      return hooks.onBootstrap ? hooks.onBootstrap() : { skipped: false };
    },
    provisionTailscaleCert: async (/** @type {{ force?: boolean } | undefined} */ opts) => {
      if (hooks.onProvisionCert) return hooks.onProvisionCert(opts);
      return {
        provisioned: true,
        updated: true,
        skipped: false,
        dnsName: 'host.ts.net',
        reason: 'provisioned',
      };
    },
    restart: async () => {
      await hooks.onRestart?.();
      snap.state = hooks.restartTargetState ?? 'running';
      snap.lastError = hooks.restartLastError ?? null;
    },
  });
}

/**
 * Builds a minimal mock MeshCtrlClient for doctor tests.
 *
 * @param {Array<Partial<import('../../src/local-desktop/meshctrl-client.js').MeshCtrlDevice>> | (() => Array<Partial<import('../../src/local-desktop/meshctrl-client.js').MeshCtrlDevice>>)} devices
 * @param {{ ensureGroupResult?: { created?: boolean, groupName?: string, groupId?: string } }} [hooks]
 */
function createMockClient(devices, hooks = {}) {
  return /** @type {any} */ ({
    listDevices: async () => {
      const raw = typeof devices === 'function' ? devices() : devices;
      return raw.map((d) => ({
        nodeId: 'node//local-1',
        name: 'MY-PC',
        host: '127.0.0.1',
        os: 'Windows',
        online: true,
        conn: 1,
        groupId: 'mesh//1',
        groupName: 'Local MCP',
        isLocalHost: true,
        ...d,
      }));
    },
    ensureLocalMcpGroup: async () =>
      hooks.ensureGroupResult ?? { created: false, groupName: 'Local MCP', groupId: 'mesh//1' },
  });
}

/**
 * Returns default healthy file-system/cert/port stubs so individual tests override only what they test.
 *
 * @param {Record<string, any>} [overrides]
 */
function healthyOpts(overrides = {}) {
  return {
    isLoopback: true,
    platform: /** @type {NodeJS.Platform} */ ('linux'),
    existsSyncFn: () => true,
    readFileFn: async (/** @type {string} */ p) =>
      p.endsWith('config.json') ? JSON.stringify({ settings: { Port: 4430 } }) : `${VALID_HEX_KEY}\n`,
    statFn: async () => ({ mode: 0o100600 }),
    chmodFn: async () => {},
    syncConfigFn: async () => ({ created: false, updated: false, config: {} }),
    inspectCertFn: () => ({
      exists: true,
      trusted: true,
      isTailscale: false,
      commonName: '127.0.0.1',
      issuer: 'MeshCentralRoot',
      validTo: '2028-01-01T00:00:00.000Z',
      daysRemaining: 90,
    }),
    inspectListenersFn: async () => [],
    isPortOpenFn: async () => false,
    findNextPortFn: async (/** @type {number} */ p) => p + 1,
    checkRuntimeDeps: false,
    pollAttempts: 2,
    pollIntervalMs: 0,
    ...overrides,
  };
}

describe('diagnoseAndFixRemoteDesktop', () => {
  it('returns 403 loopback error when isLoopback is explicitly false', async () => {
    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts(),
      isLoopback: false,
      manager: createMockManager(),
      client: createMockClient([{}]),
    });

    assert.equal(res.ok, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.serviceId, 'desktop');
    assert.match(res.summary, /loopback/i);
    assert.equal(res.checks[0]?.id, 'loopback');
    assert.equal(res.checks[0]?.status, 'failed');
  });

  it('returns failed early when meshcentral package is not installed', async () => {
    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts(),
      manager: createMockManager({ state: 'not_installed', installed: false }),
      client: createMockClient([{}]),
    });

    assert.equal(res.ok, false);
    const pkg = res.checks.find((c) => c.id === 'package');
    assert.equal(pkg?.status, 'failed');
    assert.match(pkg?.detail ?? '', /npm install/i);
    assert.equal(
      res.checks.find((c) => c.id === 'sidecar_process'),
      undefined
    );
  });

  it('warns and returns early without force-enabling when Remote Plugin is disabled', async () => {
    let restarted = false;
    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts(),
      manager: createMockManager(
        { enabled: false, state: 'stopped' },
        {
          onRestart: () => {
            restarted = true;
          },
        }
      ),
      client: createMockClient([]),
    });

    const enabled = res.checks.find((c) => c.id === 'enabled');
    assert.equal(enabled?.status, 'warn');
    assert.equal(restarted, false);
    assert.equal(
      res.checks.find((c) => c.id === 'sidecar_process'),
      undefined
    );
  });

  it('passes cleanly when config, key, cert, port, sidecar, group, and agent are healthy', async () => {
    let restarted = false;
    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts(),
      manager: createMockManager(
        {},
        {
          onRestart: () => {
            restarted = true;
          },
        }
      ),
      client: createMockClient([{ online: true, isLocalHost: true, name: 'DEV-BOX' }]),
    });

    assert.equal(res.ok, true);
    assert.equal(res.fixedCount, 0);
    assert.equal(res.remainingCount, 0);
    assert.equal(restarted, false);
    assert.ok(res.checks.every((c) => c.status === 'ok'));
  });

  it('repairs invalid config.json, malformed login key, and loose POSIX permissions then restarts', async () => {
    let configContent = '{bad json';
    let keyContent = 'not-hex';
    let keyMode = 0o100644;
    let bootstrapped = false;
    let synced = false;
    /** @type {Array<[string, number]>} */
    const chmodCalls = [];
    let restarted = false;

    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        readFileFn: async (/** @type {string} */ p) => (p.endsWith('config.json') ? configContent : keyContent),
        statFn: async () => ({ mode: keyMode }),
        chmodFn: async (/** @type {string} */ p, /** @type {number} */ mode) => {
          chmodCalls.push([p, mode]);
          keyMode = 0o100000 | mode;
        },
        syncConfigFn: async () => {
          synced = true;
          configContent = JSON.stringify({ settings: { Port: 4430 } });
          return { created: false, updated: true, config: {} };
        },
        ensureBootstrappedFn: async () => {
          bootstrapped = true;
          keyContent = `${VALID_HEX_KEY}\n`;
        },
      }),
      manager: createMockManager(
        { state: 'running' },
        {
          onRestart: () => {
            restarted = true;
          },
        }
      ),
      client: createMockClient([{}]),
    });

    const cfg = res.checks.find((c) => c.id === 'config_and_key');
    assert.equal(cfg?.status, 'fixed');
    assert.equal(bootstrapped, true);
    assert.equal(synced, true);
    assert.equal(restarted, true);
    assert.equal(res.checks.find((c) => c.id === 'sidecar_process')?.status, 'fixed');
    assert.deepEqual(chmodCalls, [[SECRET_KEY_FILE, 0o600]]);
  });

  it('repairs POSIX login key permissions to 0600 when mode is too permissive', async () => {
    let keyMode = 0o100644;
    /** @type {Array<[string, number]>} */
    const chmodCalls = [];
    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        statFn: async () => ({ mode: keyMode }),
        chmodFn: async (/** @type {string} */ p, /** @type {number} */ mode) => {
          chmodCalls.push([p, mode]);
          keyMode = 0o100000 | mode;
        },
      }),
      manager: createMockManager(),
      client: createMockClient([{}]),
    });

    assert.equal(res.checks.find((c) => c.id === 'config_and_key')?.status, 'fixed');
    assert.deepEqual(chmodCalls, [[SECRET_KEY_FILE, 0o600]]);
  });

  it('auto-renews Tailscale TLS cert when expiring within 14 days and restarts sidecar', async () => {
    let renewed = false;
    let restarted = false;
    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        inspectCertFn: () => ({
          exists: true,
          trusted: true,
          isTailscale: true,
          commonName: 'box.tailnet.ts.net',
          issuer: "Let's Encrypt",
          validTo: '2026-12-30T00:00:00.000Z',
          daysRemaining: 7,
        }),
        provisionCertFn: async () => {
          renewed = true;
          return {
            provisioned: true,
            updated: true,
            skipped: false,
            dnsName: 'box.tailnet.ts.net',
            reason: 'provisioned',
          };
        },
      }),
      manager: createMockManager(
        { externalHost: 'box.tailnet.ts.net' },
        {
          onRestart: () => {
            restarted = true;
          },
        }
      ),
      client: createMockClient([{}]),
    });

    assert.equal(renewed, true);
    assert.equal(restarted, true);
    assert.equal(res.checks.find((c) => c.id === 'tls_cert')?.status, 'fixed');
    assert.equal(res.checks.find((c) => c.id === 'sidecar_process')?.status, 'fixed');
  });

  it('auto-kills orphaned MeshCentral process on port 4430 and restarts sidecar', async () => {
    /** @type {number[]} */
    const killed = [];
    let restarted = false;
    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        inspectListenersFn: async () => [
          {
            pid: 9999,
            name: 'node.exe',
            commandLine: 'node node_modules/meshcentral/meshcentral.js --datapath ...',
            isOrphanedSidecar: true,
          },
        ],
        killTreeFn: async (/** @type {number} */ pid) => {
          killed.push(pid);
        },
        waitPortFreeFn: async () => true,
      }),
      manager: createMockManager(
        { state: 'crashed' },
        {
          onRestart: () => {
            restarted = true;
          },
        }
      ),
      client: createMockClient([{}]),
    });

    assert.deepEqual(killed, [9999]);
    assert.equal(restarted, true);
    assert.equal(res.portConflict, undefined);
    assert.equal(res.checks.find((c) => c.id === 'port_conflict')?.status, 'fixed');
    assert.equal(res.checks.find((c) => c.id === 'sidecar_process')?.status, 'fixed');
  });

  it('does NOT auto-kill unrelated process on port 4430 and returns portConflict action_required', async () => {
    let killed = false;
    let restarted = false;
    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        inspectListenersFn: async () => [
          {
            pid: 5555,
            name: 'python.exe',
            commandLine: 'python -m http.server 4430',
            isOrphanedSidecar: false,
          },
        ],
        killTreeFn: async () => {
          killed = true;
        },
        forceKillPortFn: async () => {
          killed = true;
        },
        findNextPortFn: async () => 4431,
      }),
      manager: createMockManager(
        { state: 'stopped' },
        {
          onRestart: () => {
            restarted = true;
          },
        }
      ),
      client: createMockClient([{}]),
    });

    assert.equal(killed, false);
    assert.equal(restarted, false);
    assert.equal(res.checks.find((c) => c.id === 'port_conflict')?.status, 'action_required');
    assert.equal(res.portConflict?.port, 4430);
    assert.equal(res.portConflict?.suggestedPort, 4431);
    assert.equal(res.portConflict?.listeners[0]?.pid, 5555);
  });

  it('handles switchPort follow-up by updating port setting and restarting sidecar', async () => {
    /** @type {number | null} */
    let switchedTo = null;
    let restarted = false;
    const manager = createMockManager(
      { state: 'stopped' },
      {
        onRestart: () => {
          restarted = true;
        },
      }
    );
    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        switchPort: true,
        excludePids: [7777],
        findNextPortFn: async () => 4435,
        onSwitchPort: async (/** @type {number} */ nextPort) => {
          switchedTo = nextPort;
          manager.updateSettings({ port: nextPort });
        },
      }),
      manager,
      client: createMockClient([{}]),
    });

    assert.equal(switchedTo, 4435);
    assert.equal(restarted, true);
    assert.equal(res.checks.find((c) => c.id === 'port_conflict')?.status, 'fixed');
    assert.equal(res.checks.find((c) => c.id === 'sidecar_process')?.status, 'fixed');

    // Also verify default manager.updateSettings fallback when onSwitchPort is omitted
    const manager2 = createMockManager({ state: 'stopped', port: 4430 });
    const res2 = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        switchPort: true,
        findNextPortFn: async () => 4436,
      }),
      manager: manager2,
      client: createMockClient([{}]),
    });
    assert.equal(manager2.getSettings().port, 4436);
    assert.equal(res2.checks.find((c) => c.id === 'sidecar_process')?.status, 'fixed');
  });

  it('handles forceKillPortConflict follow-up by force-killing port listener and restarting', async () => {
    let forceKilledPort = 0;
    let restarted = false;
    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        forceKillPortConflict: true,
        inspectListenersFn: async () => [
          {
            pid: 5555,
            name: 'python.exe',
            commandLine: 'python -m http.server 4430',
            isOrphanedSidecar: false,
          },
        ],
        forceKillPortFn: async (/** @type {number} */ p) => {
          forceKilledPort = p;
        },
        waitPortFreeFn: async () => true,
      }),
      manager: createMockManager(
        { state: 'stopped' },
        {
          onRestart: () => {
            restarted = true;
          },
        }
      ),
      client: createMockClient([{}]),
    });

    assert.equal(forceKilledPort, 4430);
    assert.equal(restarted, true);
    assert.equal(res.checks.find((c) => c.id === 'port_conflict')?.status, 'fixed');
    assert.equal(res.checks.find((c) => c.id === 'sidecar_process')?.status, 'fixed');
  });

  it('creates default device group when missing and marks fixed', async () => {
    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts(),
      manager: createMockManager(),
      client: createMockClient([{}], {
        ensureGroupResult: { created: true, groupName: 'Local MCP', groupId: 'mesh//1' },
      }),
    });

    assert.equal(res.checks.find((c) => c.id === 'default_group')?.status, 'fixed');
  });

  it('reads group name from client.ensureLocalMcpGroup() { name } shape', async () => {
    const client = createMockClient([{}]);
    client.ensureLocalMcpGroup = async () => ({ created: true, name: 'Custom MCP Group', groupId: 'mesh//2' });
    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts(),
      manager: createMockManager(),
      client,
    });

    const grp = res.checks.find((c) => c.id === 'default_group');
    assert.equal(grp?.status, 'fixed');
    assert.match(grp?.detail ?? '', /Custom MCP Group/);
  });

  it('starts stopped OS MeshAgent service with elevation and verifies node online', async () => {
    let probeCount = 0;
    let serviceStarted = false;
    let installCalled = false;

    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        startOsServiceFn: async () => {
          serviceStarted = true;
          return { installed: true, attempted: true, started: true };
        },
        installAgentFn: async () => {
          installCalled = true;
          return { ok: true, statusCode: 200, agentOnline: true };
        },
      }),
      manager: createMockManager(),
      client: createMockClient(() => {
        probeCount += 1;
        return [{ online: probeCount >= 2, isLocalHost: true, nodeId: 'node//recovered', name: 'MY-PC' }];
      }),
    });

    assert.equal(serviceStarted, true);
    assert.equal(installCalled, false);
    assert.equal(res.checks.find((c) => c.id === 'remote_agent')?.status, 'fixed');
    assert.match(res.checks.find((c) => c.id === 'remote_agent')?.actionTaken ?? '', /OS service/i);
  });

  it('falls back to elevated MeshAgent install when agent is missing/offline after service check', async () => {
    let installCalled = false;
    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        startOsServiceFn: async () => ({ installed: false, attempted: false, started: false }),
        installAgentFn: async () => {
          installCalled = true;
          return {
            ok: true,
            statusCode: 200,
            installed: true,
            localNodeId: 'node//new-1',
            agentEnrolled: true,
            agentOnline: true,
          };
        },
      }),
      manager: createMockManager(),
      client: createMockClient([]),
    });

    assert.equal(installCalled, true);
    assert.equal(res.checks.find((c) => c.id === 'remote_agent')?.status, 'fixed');
  });

  it('surfaces action_required with manualCommand and steps when UAC is cancelled during install', async () => {
    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        startOsServiceFn: async () => ({ installed: false, attempted: false, started: false }),
        installAgentFn: async () => ({
          ok: false,
          statusCode: 500,
          reason: 'install_failed',
          error: `MeshAgent installation failed: The operation was canceled by the user. key=${SECRET_TOKEN} file=${SECRET_KEY_FILE}`,
          manualCommand: 'powershell -NoProfile -Command "Start-Process -Verb RunAs"',
          steps: ['1. Accept the UAC prompt.', '2. Run the command below:'],
        }),
      }),
      manager: createMockManager(),
      client: createMockClient([]),
    });

    const agentCheck = res.checks.find((c) => c.id === 'remote_agent');
    assert.equal(agentCheck?.status, 'action_required');
    assert.ok(res.manualCommand?.includes('Start-Process'));
    assert.equal(res.steps?.length, 2);
    assert.ok(!agentCheck?.detail.includes(SECRET_TOKEN), 'should redact long hex secret');
    assert.ok(!agentCheck?.detail.includes(SECRET_KEY_FILE), 'should redact loginKeyFile path');
  });

  it('redacts secrets and loginKeyFile paths across check details', async () => {
    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        ensureBootstrappedFn: async () => {
          throw new Error(`bootstrap failed for ${SECRET_KEY_FILE} with --loginkey ${SECRET_TOKEN}`);
        },
        readFileFn: async (/** @type {string} */ p) => (p.endsWith('config.json') ? '{}' : 'bad'),
      }),
      manager: createMockManager(),
      client: createMockClient([{}]),
    });

    const cfg = res.checks.find((c) => c.id === 'config_and_key');
    assert.equal(cfg?.status, 'failed');
    assert.ok(!cfg?.detail.includes(SECRET_KEY_FILE));
    assert.ok(!cfg?.detail.includes(SECRET_TOKEN));
    assert.ok(cfg?.detail.includes('[REDACTED]'));
  });

  it('handles Tailscale cert already-current, renewal failure, missing non-ts cert, and inspect error', async () => {
    const baseCert = {
      exists: false,
      trusted: false,
      isTailscale: false,
      commonName: null,
      issuer: null,
      validTo: null,
      daysRemaining: null,
    };

    const alreadyCurrent = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        inspectCertFn: () => baseCert,
        provisionCertFn: async () => ({
          provisioned: true,
          updated: false,
          skipped: false,
          dnsName: 'host.ts.net',
          reason: 'already_current',
        }),
      }),
      manager: createMockManager({ externalHost: 'host.ts.net' }),
      client: createMockClient([{}]),
    });
    assert.equal(alreadyCurrent.checks.find((c) => c.id === 'tls_cert')?.status, 'warn');

    const renewFailed = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        inspectCertFn: () => baseCert,
        provisionCertFn: async () => ({
          provisioned: false,
          updated: false,
          skipped: true,
          dnsName: 'host.ts.net',
          reason: 'tailscale_unavailable',
        }),
      }),
      manager: createMockManager({ externalHost: 'host.ts.net' }),
      client: createMockClient([{}]),
    });
    assert.equal(renewFailed.checks.find((c) => c.id === 'tls_cert')?.status, 'warn');

    const noExtCert = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({ inspectCertFn: () => baseCert }),
      manager: createMockManager({ externalHost: '' }),
      client: createMockClient([{}]),
    });
    assert.equal(noExtCert.checks.find((c) => c.id === 'tls_cert')?.status, 'ok');

    const certThrows = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        inspectCertFn: () => {
          throw new Error('x509 read failure');
        },
      }),
      manager: createMockManager(),
      client: createMockClient([{}]),
    });
    assert.equal(certThrows.checks.find((c) => c.id === 'tls_cert')?.status, 'warn');
  });

  it('handles sidecar restart failure, restart throw, missing manager, default group error, and missing client', async () => {
    const failedRestart = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts(),
      manager: createMockManager({ state: 'crashed' }, { restartTargetState: 'crashed', restartLastError: 'boom' }),
      client: createMockClient([{}]),
    });
    assert.equal(failedRestart.checks.find((c) => c.id === 'sidecar_process')?.status, 'failed');

    const throwingRestart = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts(),
      manager: createMockManager(
        { state: 'stopped' },
        {
          onRestart: () => {
            throw new Error('restart threw');
          },
        }
      ),
      client: createMockClient([{}]),
    });
    assert.equal(throwingRestart.checks.find((c) => c.id === 'sidecar_process')?.status, 'failed');

    const noManager = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts(),
      manager: null,
      client: createMockClient([{}]),
    });
    assert.equal(noManager.checks.find((c) => c.id === 'sidecar_process')?.status, 'failed');

    const groupErr = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        ensureDefaultGroupFn: async () => {
          throw new Error('meshctrl group failure');
        },
      }),
      manager: createMockManager(),
      client: createMockClient([{}]),
    });
    assert.equal(groupErr.checks.find((c) => c.id === 'default_group')?.status, 'warn');

    const noClient = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts(),
      manager: createMockManager(),
      client: null,
    });
    assert.equal(noClient.checks.find((c) => c.id === 'remote_agent')?.status, 'warn');
  });

  it('handles OS service check paths on win32 and posix via injected execFileFn', async () => {
    /**
     * Decodes a PowerShell `-EncodedCommand` script if present.
     *
     * @param {string[]} args
     * @returns {string}
     */
    const decodePs = (args) => {
      const idx = args.indexOf('-EncodedCommand');
      return idx !== -1 && typeof args[idx + 1] === 'string'
        ? Buffer.from(args[idx + 1], 'base64').toString('utf16le')
        : '';
    };

    // win32: stopped -> elevated start -> comes online on poll 2
    let winCalls = 0;
    let probeCount = 0;
    const winStarted = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        platform: /** @type {NodeJS.Platform} */ ('win32'),
        execFileFn: async (/** @type {string} */ _file, /** @type {string[]} */ args) => {
          winCalls += 1;
          const decoded = decodePs(args);
          if (decoded.includes('IsInRole')) return { stdout: 'False\n', stderr: '' };
          if (decoded.includes('UserInteractive')) return { stdout: 'True\n', stderr: '' };
          if (decoded.includes('-Verb RunAs')) return { stdout: '', stderr: '' };
          return { stdout: 'Stopped\r\n', stderr: '' };
        },
      }),
      manager: createMockManager(),
      client: createMockClient(() => {
        probeCount += 1;
        return [{ online: probeCount >= 2, isLocalHost: true }];
      }),
    });
    assert.equal(winStarted.checks.find((c) => c.id === 'remote_agent')?.status, 'fixed');
    assert.ok(winCalls >= 2);

    // win32: stopped -> UAC cancelled
    const winCancelled = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        platform: /** @type {NodeJS.Platform} */ ('win32'),
        execFileFn: async (/** @type {string} */ _file, /** @type {string[]} */ args) => {
          const decoded = decodePs(args);
          if (decoded.includes('IsInRole')) return { stdout: 'False\n', stderr: '' };
          if (decoded.includes('UserInteractive')) return { stdout: 'True\n', stderr: '' };
          if (decoded.includes('-Verb RunAs')) throw new Error('The operation was canceled by the user.');
          return { stdout: 'Stopped', stderr: '' };
        },
      }),
      manager: createMockManager(),
      client: createMockClient([]),
    });
    assert.equal(winCancelled.checks.find((c) => c.id === 'remote_agent')?.status, 'action_required');
    assert.ok(winCancelled.manualCommand);
    assert.ok((winCancelled.steps?.length ?? 0) > 0);

    // win32: missing service -> falls through to installAgentFn returning ok but offline
    const winMissing = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        platform: /** @type {NodeJS.Platform} */ ('win32'),
        execFileFn: async () => ({ stdout: 'MISSING', stderr: '' }),
        installAgentFn: async () => ({
          ok: true,
          statusCode: 200,
          installed: true,
          agentEnrolled: true,
          agentOnline: false,
        }),
      }),
      manager: createMockManager(),
      client: createMockClient([]),
    });
    assert.equal(winMissing.checks.find((c) => c.id === 'remote_agent')?.status, 'warn');

    // win32: running service -> falls through to installAgentFn
    const winAlreadyRunning = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        platform: /** @type {NodeJS.Platform} */ ('win32'),
        execFileFn: async () => ({ stdout: 'Running', stderr: '' }),
        installAgentFn: async () => ({ ok: true, statusCode: 200, agentOnline: true }),
      }),
      manager: createMockManager(),
      client: createMockClient([]),
    });
    assert.equal(winAlreadyRunning.checks.find((c) => c.id === 'remote_agent')?.status, 'fixed');

    // posix (linux): inactive service -> sudo -n requires password -> action_required with systemctl start command
    const prevDisplay = process.env.DISPLAY;
    const prevWayland = process.env.WAYLAND_DISPLAY;
    delete process.env.DISPLAY;
    delete process.env.WAYLAND_DISPLAY;
    let posixInactive;
    try {
      posixInactive = await diagnoseAndFixRemoteDesktop({
        ...healthyOpts({
          platform: /** @type {NodeJS.Platform} */ ('linux'),
          execFileFn: async (/** @type {string} */ file) => {
            if (file === 'systemctl') return { stdout: 'inactive\n', stderr: '' };
            if (file === 'sudo') {
              throw Object.assign(new Error('sudo: a password is required'), {
                code: 1,
                stderr: 'sudo: a password is required',
              });
            }
            return { stdout: '', stderr: '' };
          },
          installAgentFn: async () => ({
            ok: false,
            statusCode: 409,
            reason: 'manual_elevation_required',
            error: 'Run with sudo.',
          }),
        }),
        manager: createMockManager(),
        client: createMockClient([]),
      });
    } finally {
      if (prevDisplay !== undefined) process.env.DISPLAY = prevDisplay;
      if (prevWayland !== undefined) process.env.WAYLAND_DISPLAY = prevWayland;
    }
    assert.equal(posixInactive.checks.find((c) => c.id === 'remote_agent')?.status, 'action_required');
    assert.match(posixInactive.manualCommand ?? '', /systemctl start '?meshagent'?/i);

    // posix (linux): inactive service -> sudo -n succeeds and node comes online
    let linuxProbe = 0;
    const posixStarted = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        platform: /** @type {NodeJS.Platform} */ ('linux'),
        execFileFn: async (/** @type {string} */ file) => {
          if (file === 'systemctl') return { stdout: 'inactive\n', stderr: '' };
          if (file === 'sudo') return { stdout: '', stderr: '' };
          return { stdout: '', stderr: '' };
        },
      }),
      manager: createMockManager(),
      client: createMockClient(() => {
        linuxProbe += 1;
        return [{ online: linuxProbe >= 2, isLocalHost: true }];
      }),
    });
    assert.equal(posixStarted.checks.find((c) => c.id === 'remote_agent')?.status, 'fixed');

    // posix (linux): active service -> falls through to installAgentFn
    const posixActive = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        platform: /** @type {NodeJS.Platform} */ ('linux'),
        execFileFn: async () => ({ stdout: 'active\n', stderr: '' }),
        installAgentFn: async () => ({ ok: true, statusCode: 200, agentOnline: true }),
      }),
      manager: createMockManager(),
      client: createMockClient([]),
    });
    assert.equal(posixActive.checks.find((c) => c.id === 'remote_agent')?.status, 'fixed');
  });

  it('falls back to install when OS service starts but agent stays offline', async () => {
    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        pollAttempts: 2,
        pollIntervalMs: 1,
        startOsServiceFn: async () => ({ installed: true, attempted: true, started: true }),
        installAgentFn: async () => ({ ok: true, statusCode: 200, agentOnline: true }),
      }),
      manager: createMockManager(),
      client: createMockClient([{ online: false, isLocalHost: true }]),
    });

    assert.equal(res.checks.find((c) => c.id === 'remote_agent')?.status, 'fixed');
    assert.match(res.checks.find((c) => c.id === 'remote_agent')?.actionTaken ?? '', /still offline/i);
  });

  it('handles startOsServiceFn throw and config stat error gracefully', async () => {
    let statCalls = 0;
    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        statFn: async () => {
          statCalls += 1;
          if (statCalls === 1) throw new Error('EACCES');
          return { mode: 0o100600 };
        },
        startOsServiceFn: async () => {
          throw new Error('service probe crashed');
        },
        installAgentFn: async () => ({ ok: true, statusCode: 200, agentOnline: true }),
      }),
      manager: createMockManager(),
      client: createMockClient([]),
    });

    assert.equal(res.checks.find((c) => c.id === 'config_and_key')?.status, 'fixed');
    assert.equal(res.checks.find((c) => c.id === 'remote_agent')?.status, 'fixed');
  });

  it('fails closed with 403 when isLoopback is omitted', async () => {
    const opts = /** @type {Record<string, any>} */ (healthyOpts());
    delete opts.isLoopback;
    const res = await diagnoseAndFixRemoteDesktop({
      ...opts,
      manager: createMockManager(),
      client: createMockClient([{}]),
    });

    assert.equal(res.ok, false);
    assert.equal(res.statusCode, 403);
    assert.equal(res.checks[0]?.id, 'loopback');
    assert.equal(res.checks[0]?.status, 'failed');
  });

  it('reports config_and_key failed when key is malformed without bootstrap or re-validation fails', async () => {
    const noBootstrap = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        readFileFn: async (/** @type {string} */ p) => {
          if (p.endsWith('config.json')) return JSON.stringify({ settings: { Port: 4430 } });
          throw new Error('EIO reading key');
        },
      }),
      manager: null,
      client: null,
    });
    const cfgNoBoot = noBootstrap.checks.find((c) => c.id === 'config_and_key');
    assert.equal(cfgNoBoot?.status, 'failed');
    assert.match(cfgNoBoot?.detail ?? '', /bootstrap unavailable/i);

    const stillInvalid = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        readFileFn: async () => 'still-bad',
        statFn: async () => ({ mode: 0o100644 }),
        ensureBootstrappedFn: async () => {},
        syncConfigFn: async () => ({ created: false, updated: true, config: {} }),
      }),
      manager: createMockManager(),
      client: createMockClient([{}]),
    });
    const cfgStillBad = stillInvalid.checks.find((c) => c.id === 'config_and_key');
    assert.equal(cfgStillBad?.status, 'failed');
    assert.match(cfgStillBad?.detail ?? '', /still missing or invalid/i);
    assert.match(cfgStillBad?.detail ?? '', /still missing or malformed/i);

    const modeStillBad = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        statFn: async () => ({ mode: 0o100644 }),
      }),
      manager: createMockManager(),
      client: createMockClient([{}]),
    });
    const cfgModeBad = modeStillBad.checks.find((c) => c.id === 'config_and_key');
    assert.equal(cfgModeBad?.status, 'failed');
    assert.match(cfgModeBad?.detail ?? '', /still not 0600|0644/i);
  });

  it('fails sidecar_process check when restarted sidecar binds an unexpected port', async () => {
    const manager = createMockManager(
      { state: 'stopped', port: 4430 },
      {
        onRestart: () => {
          // Simulate manager binding wrong port after restart
          manager.updateSettings({ port: 4499 });
        },
      }
    );
    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts(),
      manager,
      client: createMockClient([{}]),
    });

    const sidecar = res.checks.find((c) => c.id === 'sidecar_process');
    assert.equal(sidecar?.status, 'failed');
    assert.match(sidecar?.detail ?? '', /unexpected port 4499/i);
  });

  it('anchors MeshCentral orphan matcher so unrelated paths containing meshcentral are not auto-killed', async () => {
    let capturedMatcher =
      /** @type {((info: { pid: number, name: string, commandLine: string }) => boolean) | null} */ (null);
    let killed = false;

    const res = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        inspectListenersFn: async (
          /** @type {number} */ _port,
          /** @type {{ matchOrphanFn?: (info: { pid: number, name: string, commandLine: string }) => boolean }} */ opts
        ) => {
          capturedMatcher = opts.matchOrphanFn ?? null;
          const cmd = 'node /home/alice/meshcentral-notes/server.js --port 4430';
          return [
            {
              pid: 4242,
              name: 'node',
              commandLine: cmd,
              isOrphanedSidecar: Boolean(capturedMatcher?.({ pid: 4242, name: 'node', commandLine: cmd })),
            },
          ];
        },
        killTreeFn: async () => {
          killed = true;
        },
      }),
      manager: createMockManager({ state: 'stopped' }),
      client: createMockClient([{}]),
    });

    assert.ok(capturedMatcher);
    const match = /** @type {(info: { pid: number, name: string, commandLine: string }) => boolean} */ (
      capturedMatcher
    );
    assert.equal(match({ pid: 1, name: 'node', commandLine: 'node /home/alice/meshcentral-notes/server.js' }), false);
    assert.equal(match({ pid: 2, name: 'node', commandLine: 'node my-meshcentral.js' }), false);
    assert.equal(match({ pid: 3, name: 'node', commandLine: 'node app.js --note=meshcentral' }), false);
    assert.equal(
      match({ pid: 4, name: 'node.exe', commandLine: 'node "C:\\app\\node_modules\\meshcentral\\meshcentral.js"' }),
      true
    );
    assert.equal(match({ pid: 5, name: 'node', commandLine: 'node /opt/meshcentral.js --datapath /d' }), true);
    assert.equal(killed, false);
    assert.equal(res.checks.find((c) => c.id === 'port_conflict')?.status, 'action_required');
  });

  it('skips download/install on Get-Service query failure and distinguishes 1223/policy/non-interactive', async () => {
    /** @param {string[]} args */
    const decodePs = (args) => {
      const idx = args.indexOf('-EncodedCommand');
      return idx !== -1 && typeof args[idx + 1] === 'string'
        ? Buffer.from(args[idx + 1], 'base64').toString('utf16le')
        : '';
    };

    // Get-Service throws -> queryFailed: must NOT trigger download/install
    let installCalled = false;
    const queryFail = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        platform: /** @type {NodeJS.Platform} */ ('win32'),
        execFileFn: async () => {
          throw new Error('Access denied querying services');
        },
        installAgentFn: async () => {
          installCalled = true;
          return { ok: true, statusCode: 200, agentOnline: true };
        },
      }),
      manager: createMockManager(),
      client: createMockClient([]),
    });
    assert.equal(installCalled, false);
    assert.equal(queryFail.checks.find((c) => c.id === 'remote_agent')?.status, 'warn');
    assert.match(queryFail.checks.find((c) => c.id === 'remote_agent')?.detail ?? '', /Could not query Mesh Agent/i);
    assert.ok(queryFail.manualCommand);

    // Bare "1223" in Start-Process error must NOT be treated as UAC cancellation
    let bareInstallCalled = false;
    await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        platform: /** @type {NodeJS.Platform} */ ('win32'),
        execFileFn: async (/** @type {string} */ _file, /** @type {string[]} */ args) => {
          const decoded = decodePs(args);
          if (decoded.includes('IsInRole')) return { stdout: 'False\n', stderr: '' };
          if (decoded.includes('UserInteractive')) return { stdout: 'True\n', stderr: '' };
          if (decoded.includes('-Verb RunAs')) throw new Error('Service failed after 1223 ms timeout');
          return { stdout: 'Stopped', stderr: '' };
        },
        installAgentFn: async () => {
          bareInstallCalled = true;
          return { ok: true, statusCode: 200, agentOnline: true };
        },
      }),
      manager: createMockManager(),
      client: createMockClient([]),
    });
    assert.equal(bareInstallCalled, true);

    // Explicit error 1223 / 0x800704c7 IS treated as UAC cancellation
    let explicitInstallCalled = false;
    const explicitCancel = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        platform: /** @type {NodeJS.Platform} */ ('win32'),
        execFileFn: async (/** @type {string} */ _file, /** @type {string[]} */ args) => {
          const decoded = decodePs(args);
          if (decoded.includes('IsInRole')) return { stdout: 'False\n', stderr: '' };
          if (decoded.includes('UserInteractive')) return { stdout: 'True\n', stderr: '' };
          if (decoded.includes('-Verb RunAs')) throw new Error('Start-Process failed with 0x800704c7 (error 1223)');
          return { stdout: 'Stopped', stderr: '' };
        },
        installAgentFn: async () => {
          explicitInstallCalled = true;
          return { ok: true, statusCode: 200, agentOnline: true };
        },
      }),
      manager: createMockManager(),
      client: createMockClient([]),
    });
    assert.equal(explicitInstallCalled, false);
    assert.equal(explicitCancel.checks.find((c) => c.id === 'remote_agent')?.status, 'action_required');

    // Policy blocked (0x800704ec / 1260) -> action_required without re-installing
    let policyInstallCalled = false;
    const policyRes = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        platform: /** @type {NodeJS.Platform} */ ('win32'),
        execFileFn: async (/** @type {string} */ _file, /** @type {string[]} */ args) => {
          const decoded = decodePs(args);
          if (decoded.includes('IsInRole')) return { stdout: 'False\n', stderr: '' };
          if (decoded.includes('UserInteractive')) return { stdout: 'True\n', stderr: '' };
          if (decoded.includes('-Verb RunAs')) throw new Error('Blocked by group policy (0x800704ec)');
          return { stdout: 'Stopped', stderr: '' };
        },
        installAgentFn: async () => {
          policyInstallCalled = true;
          return { ok: true, statusCode: 200, agentOnline: true };
        },
      }),
      manager: createMockManager(),
      client: createMockClient([]),
    });
    assert.equal(policyInstallCalled, false);
    assert.equal(policyRes.checks.find((c) => c.id === 'remote_agent')?.status, 'action_required');
    assert.match(policyRes.checks.find((c) => c.id === 'remote_agent')?.detail ?? '', /policy/i);

    // Non-interactive (Session 0) -> action_required without prompting
    const nonIntRes = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        platform: /** @type {NodeJS.Platform} */ ('win32'),
        execFileFn: async (/** @type {string} */ _file, /** @type {string[]} */ args) => {
          const decoded = decodePs(args);
          if (decoded.includes('IsInRole')) return { stdout: 'False\n', stderr: '' };
          if (decoded.includes('UserInteractive')) return { stdout: 'False\n', stderr: '' };
          return { stdout: 'Stopped', stderr: '' };
        },
        installAgentFn: async () => {
          throw new Error('should not call install in non-interactive session');
        },
      }),
      manager: createMockManager(),
      client: createMockClient([]),
    });
    assert.equal(nonIntRes.checks.find((c) => c.id === 'remote_agent')?.status, 'action_required');
    assert.match(nonIntRes.checks.find((c) => c.id === 'remote_agent')?.detail ?? '', /non-interactive/i);
  });

  it('uses launchctl on darwin (never systemctl) and forwards execFileFn to installAgent', async () => {
    /** @type {string[]} */
    const seenBins = [];
    const macNotFound = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        platform: /** @type {NodeJS.Platform} */ ('darwin'),
        execFileFn: async (/** @type {string} */ file) => {
          seenBins.push(file);
          throw new Error('Could not find service "meshagent"');
        },
        installAgentFn: async (/** @type {Parameters<typeof installLocalMeshAgent>[0]} */ opts) => {
          assert.equal(typeof opts.execFileFn, 'function');
          return { ok: true, statusCode: 200, agentOnline: true };
        },
      }),
      manager: createMockManager(),
      client: createMockClient([]),
    });
    assert.ok(seenBins.includes('launchctl'));
    assert.ok(!seenBins.includes('systemctl'));
    assert.equal(macNotFound.checks.find((c) => c.id === 'remote_agent')?.status, 'fixed');

    // darwin stopped -> runElevated called -> returns action_required when password required
    let elevCalled = false;
    const macStopped = await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        platform: /** @type {NodeJS.Platform} */ ('darwin'),
        execFileFn: async (/** @type {string} */ file) => {
          assert.notEqual(file, 'systemctl');
          return { stdout: '{\n  "Label" = "meshagent";\n}', stderr: '' };
        },
        runElevatedFn: async () => {
          elevCalled = true;
          return {
            ok: false,
            method: /** @type {const} */ ('sudo-n'),
            exitCode: 1,
            stdout: '',
            stderr: 'sudo: a password is required',
            errorKind: /** @type {const} */ ('password_required'),
            manualCommand: 'sudo launchctl kickstart -k system/meshagent',
            steps: ['Run in Terminal'],
          };
        },
      }),
      manager: createMockManager(),
      client: createMockClient([]),
    });
    assert.equal(elevCalled, true);
    assert.equal(macStopped.checks.find((c) => c.id === 'remote_agent')?.status, 'action_required');
    assert.match(macStopped.manualCommand ?? '', /launchctl/i);
  });

  it('maps elevation failure kinds in installLocalMeshAgent and checks execFileFn forwarding', async () => {
    const client = createMockClient([{ online: true, isLocalHost: true }]);
    client.downloadAgent = async () => ({ filePath: '/tmp/mc/installers/meshagent64-LocalMCP.exe' });
    const mgr = createMockManager();

    for (const [errorKind, expectedReason, expectedStatus] of [
      ['cancelled', 'elevation_cancelled', 409],
      ['policy_blocked', 'policy_blocked', 403],
      ['password_required', 'manual_elevation_required', 409],
      ['non_interactive', 'manual_elevation_required', 409],
      ['access_denied', 'access_denied', 403],
      ['failed', 'install_failed', 500],
    ]) {
      const res = await installLocalMeshAgent({
        manager: mgr,
        client,
        isLoopback: true,
        platform: 'win32',
        skipCertProvision: true,
        runElevatedFn: async () => ({
          ok: false,
          method: /** @type {const} */ ('runas'),
          exitCode: 1,
          stdout: '',
          stderr: `boom ${errorKind}`,
          errorKind: /** @type {import('../../src/shared/elevation.js').ElevationErrorKind} */ (errorKind),
          manualCommand: 'Start-Process ...',
          steps: ['step 1'],
        }),
      });
      assert.equal(res.ok, false);
      assert.equal(res.reason, expectedReason);
      assert.equal(res.statusCode, expectedStatus);
    }
  });

  it('passes skipCertProvision: true from doctor and skips cert reload in installLocalMeshAgent', async () => {
    let seenSkip = false;
    await diagnoseAndFixRemoteDesktop({
      ...healthyOpts({
        startOsServiceFn: async () => ({ installed: false, attempted: false, started: false }),
        installAgentFn: async (/** @type {Parameters<typeof installLocalMeshAgent>[0]} */ opts) => {
          seenSkip = Boolean(opts.skipCertProvision);
          return { ok: true, statusCode: 200, agentOnline: true };
        },
      }),
      manager: createMockManager(),
      client: createMockClient([]),
    });
    assert.equal(seenSkip, true);

    let certCalled = false;
    let restartCalled = false;
    const client = createMockClient([{ online: true, isLocalHost: true }]);
    client.downloadAgent = async () => ({ filePath: '/tmp/meshcentral/installers/meshagent64-LocalMCP.exe' });
    const installRes = await installLocalMeshAgent({
      manager: createMockManager(
        {},
        {
          onRestart: () => {
            restartCalled = true;
          },
        }
      ),
      client,
      isLoopback: true,
      platform: 'win32',
      skipCertProvision: true,
      provisionTailscaleCertFn: async () => {
        certCalled = true;
        return { provisioned: true, updated: true, skipped: false, dnsName: 'h.ts.net', reason: 'provisioned' };
      },
      execFileFn: async (_file, args) => {
        const idx = args.indexOf('-EncodedCommand');
        if (idx !== -1 && typeof args[idx + 1] === 'string') {
          const decoded = Buffer.from(args[idx + 1], 'base64').toString('utf16le');
          if (decoded.includes('IsInRole')) return { stdout: 'False\n', stderr: '' };
          if (decoded.includes('UserInteractive')) return { stdout: 'True\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      },
      pollAttempts: 1,
      pollIntervalMs: 0,
    });

    assert.equal(installRes.ok, true);
    assert.equal(certCalled, false);
    assert.equal(restartCalled, false);
  });
});

describe('checkAndRepairRuntimeDeps', () => {
  it('reverts mutated package.json, patches meshcentral.js, reinstalls optional deps, and rebuilds', async () => {
    /** @type {string[]} */
    const calls = [];
    let modulesPresent = false;
    const res = await checkAndRepairRuntimeDeps({
      repoRoot: '/repo',
      platform: 'win32',
      existsSyncFn: () => true,
      patchMeshCentralFn: () => ({ exists: true, patched: true, changes: ['node-windows@1.0.0-beta.8'] }),
      checkModuleFn: () => modulesPresent,
      cleanupSharpTempFn: async () => 1,
      execFileFn: async (file, args) => {
        calls.push(`${file} ${args.join(' ')}`);
        if (file === 'git' && args[0] === 'diff') {
          return { stdout: '- "node-windows": "^1.0.0-beta.8"\n+ "node-windows": "0.1.14"\n', stderr: '' };
        }
        if (args.includes('--include=optional')) {
          modulesPresent = true;
        }
        return { stdout: '', stderr: '' };
      },
    });

    assert.equal(res.needsRestart, true);
    assert.equal(res.check.id, 'runtime_deps');
    assert.equal(res.check.status, 'fixed');
    assert.ok(calls.some((c) => c === 'git checkout -- package.json package-lock.json'));
    assert.ok(calls.some((c) => c.includes('install --include=optional')));
    assert.ok(calls.some((c) => c.includes('run build')));
    assert.match(res.check.actionTaken ?? '', /reverted package\.json and package-lock\.json/);
    assert.match(res.check.actionTaken ?? '', /removed 1 stale sharp temp directory/);
  });

  it('returns ok when deps, patch, and build:check are healthy', async () => {
    /** @type {string[]} */
    const calls = [];
    const res = await checkAndRepairRuntimeDeps({
      repoRoot: '/repo',
      platform: 'win32',
      existsSyncFn: () => true,
      patchMeshCentralFn: () => ({ exists: true, patched: false, changes: [] }),
      checkModuleFn: () => true,
      execFileFn: async (file, args) => {
        calls.push(`${file} ${args.join(' ')}`);
        return { stdout: '', stderr: '' };
      },
    });

    assert.equal(res.needsRestart, false);
    assert.equal(res.check.status, 'ok');
    assert.ok(!calls.some((c) => c.includes('checkout')));
    assert.ok(!calls.some((c) => c.includes('install')));
  });
});
