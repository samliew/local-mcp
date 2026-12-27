// @ts-check
import assert from 'node:assert/strict';
import { createTempDir } from '../helpers/test-utils.js';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { ElevatedHelper } from '../../src/shared/elevated-helper.js';
import {
  createElevatedWorkerRuntime,
  defaultIsParentAlive,
  isValidWorkerPipeName,
  readAndUnlinkBootstrap,
  splitBoundedChunks,
  createWin32KillOnCloseJob,
  verifyPipeServerPeer,
} from '../../src/shared/elevated-worker.js';
import { ProcessRegistry } from '../../src/shared/process-registry.js';

describe('ElevatedHelper & elevated-worker IPC', () => {
  it('validates pipe names, bootstrap payloads, and UTF-8 chunk splitting', async () => {
    assert.equal(isValidWorkerPipeName(`\\\\.\\pipe\\local-mcp-elevated-${'a'.repeat(32)}`, 'win32'), true);
    assert.equal(isValidWorkerPipeName('\\\\.\\pipe\\other-pipe', 'win32'), false);
    assert.equal(isValidWorkerPipeName('', 'win32'), false);
    assert.equal(isValidWorkerPipeName(`/tmp/local-mcp-elevated-${'b'.repeat(32)}.sock`, 'linux'), true);

    const emoji = '😀';
    const big = `${'x'.repeat(200)}${emoji}${'y'.repeat(200)}`;
    const chunks = splitBoundedChunks(big, 100);
    assert.ok(chunks.length >= 4);
    assert.equal(chunks.join(''), big);
    assert.deepEqual(splitBoundedChunks('', 100), []);

    assert.equal(defaultIsParentAlive(process.pid), true);
    assert.equal(defaultIsParentAlive(999_999_999), false);

    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-bs-')));
    try {
      const emptyPath = path.join(tmpDir, 'empty.json');
      await writeFile(emptyPath, '  ', 'utf8');
      await assert.rejects(() => readAndUnlinkBootstrap(emptyPath), /empty/);
      assert.equal(existsSync(emptyPath), false);

      const badPipe = path.join(tmpDir, 'bad-pipe.json');
      await writeFile(
        badPipe,
        JSON.stringify({ pipeName: 'bad', secret: 'a'.repeat(64), parentPid: 123, expiresAt: Date.now() + 5000 })
      );
      await assert.rejects(() => readAndUnlinkBootstrap(badPipe), /pipe name/);

      const badSecret = path.join(tmpDir, 'bad-secret.json');
      await writeFile(
        badSecret,
        JSON.stringify({
          pipeName: `\\\\.\\pipe\\local-mcp-elevated-${'a'.repeat(32)}`,
          secret: 'short',
          parentPid: 123,
          expiresAt: Date.now() + 5000,
        })
      );
      await assert.rejects(() => readAndUnlinkBootstrap(badSecret), /secret format/);

      const badPid = path.join(tmpDir, 'bad-pid.json');
      await writeFile(
        badPid,
        JSON.stringify({
          pipeName: `\\\\.\\pipe\\local-mcp-elevated-${'a'.repeat(32)}`,
          secret: 'a'.repeat(64),
          parentPid: 0,
          expiresAt: Date.now() + 5000,
        })
      );
      await assert.rejects(() => readAndUnlinkBootstrap(badPid), /parent PID/);

      const expired = path.join(tmpDir, 'expired.json');
      await writeFile(
        expired,
        JSON.stringify({
          pipeName: `\\\\.\\pipe\\local-mcp-elevated-${'a'.repeat(32)}`,
          secret: 'a'.repeat(64),
          parentPid: 123,
          expiresAt: Date.now() - 1000,
        })
      );
      await assert.rejects(() => readAndUnlinkBootstrap(expired), /expired/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('verifyPipeServerPeer validates win32 peer PID and executable path with injectable koffi mock', async () => {
    assert.deepEqual(
      await verifyPipeServerPeer({ expectedPid: 100, expectedNodePath: 'C:\\node.exe', platform: 'linux' }),
      { ok: true }
    );

    const noKoffi = await verifyPipeServerPeer({
      expectedPid: 100,
      expectedNodePath: 'C:\\node.exe',
      platform: 'win32',
      loadKoffiFn: async () => {
        throw new Error('missing');
      },
    });
    assert.equal(noKoffi.ok, false);

    const makeMockKoffi = (/** @type {{ serverPid: number, exePath: string }} */ cfg) => ({
      load: () => ({
        func: (/** @type {string} */ sig) => {
          if (sig.includes('GetNamedPipeServerProcessId')) {
            return (/** @type {unknown} */ _h, /** @type {number[]} */ out) => {
              out[0] = cfg.serverPid;
              return true;
            };
          }
          if (sig.includes('OpenProcess')) return () => ({ handle: 1 });
          if (sig.includes('CloseHandle')) return () => true;
          if (sig.includes('QueryFullProcessImageNameW')) {
            return (
              /** @type {unknown} */ _h,
              /** @type {number} */ _f,
              /** @type {Uint16Array} */ buf,
              /** @type {number[]} */ sz
            ) => {
              const encoded = Buffer.from(cfg.exePath, 'utf16le');
              new Uint8Array(buf.buffer).set(encoded);
              sz[0] = cfg.exePath.length;
              return true;
            };
          }
          return () => true;
        },
      }),
    });

    const okRes = await verifyPipeServerPeer({
      pipeHandle: 42,
      expectedPid: 555,
      expectedNodePath: 'C:\\Program Files\\nodejs\\node.exe',
      platform: 'win32',
      loadKoffiFn: async () => makeMockKoffi({ serverPid: 555, exePath: 'C:\\Program Files\\nodejs\\node.exe' }),
    });
    assert.equal(okRes.ok, true);

    const badPid = await verifyPipeServerPeer({
      pipeHandle: 42,
      expectedPid: 555,
      expectedNodePath: 'C:\\Program Files\\nodejs\\node.exe',
      platform: 'win32',
      loadKoffiFn: async () => makeMockKoffi({ serverPid: 999, exePath: 'C:\\Program Files\\nodejs\\node.exe' }),
    });
    assert.equal(badPid.ok, false);
    assert.match(badPid.reason ?? '', /PID mismatch/);

    const badPath = await verifyPipeServerPeer({
      pipeHandle: 42,
      expectedPid: 555,
      expectedNodePath: 'C:\\Program Files\\nodejs\\node.exe',
      platform: 'win32',
      loadKoffiFn: async () => makeMockKoffi({ serverPid: 555, exePath: 'C:\\Temp\\evil.exe' }),
    });
    assert.equal(badPath.ok, false);
    assert.match(badPath.reason ?? '', /executable mismatch/);

    // Probe via pipeName when pipeHandle is unavailable (real Windows libuv socket._handle.fd === -1)
    let closedProbe = 0;
    const probeMockKoffi = {
      load: () => ({
        func: (/** @type {string} */ sig) => {
          if (sig.includes('CreateFileW')) return () => 77;
          if (sig.includes('GetNamedPipeServerProcessId')) {
            return (/** @type {unknown} */ _h, /** @type {number[]} */ out) => {
              out[0] = 555;
              return true;
            };
          }
          if (sig.includes('OpenProcess')) return () => ({ handle: 1 });
          if (sig.includes('CloseHandle')) {
            return () => {
              closedProbe += 1;
              return true;
            };
          }
          if (sig.includes('QueryFullProcessImageNameW')) {
            return (
              /** @type {unknown} */ _h,
              /** @type {number} */ _f,
              /** @type {Uint16Array} */ buf,
              /** @type {number[]} */ sz
            ) => {
              const exePath = 'C:\\Program Files\\nodejs\\node.exe';
              const encoded = Buffer.from(exePath, 'utf16le');
              new Uint8Array(buf.buffer).set(encoded);
              sz[0] = exePath.length;
              return true;
            };
          }
          return () => true;
        },
      }),
    };
    const probeOk = await verifyPipeServerPeer({
      pipeHandle: null,
      pipeName: `\\\\.\\pipe\\local-mcp-elevated-${'c'.repeat(32)}`,
      expectedPid: 555,
      expectedNodePath: 'C:\\Program Files\\nodejs\\node.exe',
      platform: 'win32',
      loadKoffiFn: async () => probeMockKoffi,
    });
    assert.equal(probeOk.ok, true);
    assert.ok(closedProbe >= 2);

    // Fail closed when neither pipeHandle nor valid pipeName handle is available
    const noHandle = await verifyPipeServerPeer({
      pipeHandle: null,
      expectedPid: 555,
      expectedNodePath: 'C:\\Program Files\\nodejs\\node.exe',
      platform: 'win32',
      loadKoffiFn: async () => makeMockKoffi({ serverPid: 555, exePath: 'C:\\Program Files\\nodejs\\node.exe' }),
    });
    assert.equal(noHandle.ok, false);
    assert.match(noHandle.reason ?? '', /Named Pipe handle/);
  });

  it('performs full pipe handshake, rejects rogue clients, reuses worker, runs RPCs, and shuts down cleanly', async () => {
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-elev-ipc-')));
    const registry = new ProcessRegistry({ killFn: async () => {} });
    let launchCount = 0;
    /** @type {Awaited<ReturnType<typeof createElevatedWorkerRuntime>> | null} */
    let workerRuntime = null;

    const helper = new ElevatedHelper({
      runtimeDir: tmpDir,
      registry,
      handshakeTimeoutMs: 5_000,
      rpcTimeoutMs: 5_000,
      isElevatedFn: async () => false,
      getTaskStatusFn: async () => ({
        supported: true,
        installed: false,
        taskName: 'LocalMCP-ElevatedWorker',
        policyPath: '',
        maxCapabilities: [],
        allowElevatedTerminal: false,
      }),
      customLaunchFn: async ({ pipeName, bootstrapPath }) => {
        launchCount += 1;
        // First connect an unauthenticated rogue client with wrong token; server must stay open!
        await new Promise((resolve) => {
          const rogue = net.createConnection(pipeName, () => {
            rogue.write(
              `${JSON.stringify({ jsonrpc: '2.0', method: 'auth', params: { secret: '0'.repeat(64), pid: 1 } })}\n`
            );
          });
          rogue.once('close', () => resolve(undefined));
          rogue.once('error', () => resolve(undefined));
        });

        // Now launch the real worker runtime in-process
        workerRuntime = await createElevatedWorkerRuntime({
          bootstrapPath,
          watchdogIntervalMs: 0,
          handlers: {
            'desktop.input.ping': async (p) => ({ pong: p.value }),
          },
        });
        return { ok: true, pid: process.pid };
      },
    });

    try {
      // Enable Desktop first
      const r1 = await helper.enableForService('desktop');
      assert.equal(r1.ok, true);
      assert.equal(r1.active, true);
      assert.equal(r1.method, 'runas');
      assert.equal(launchCount, 1);
      assert.equal(helper.hasCapability('desktop.input'), true);
      assert.equal(helper.hasCapability('terminal.exec'), false);

      // Custom desktop handler works
      const pingCustom = await helper.request('desktop.input.ping', { value: 42 });
      assert.deepEqual(pingCustom, { pong: 42 });

      // terminal.exec rejected while terminal capability is disabled
      await assert.rejects(() => helper.request('terminal.exec', { command: 'echo hi' }), /CAPABILITY_DISABLED/);

      // Enable Terminal: reuses existing worker (zero second launch!)
      const r2 = await helper.enableForService('terminal');
      assert.equal(r2.ok, true);
      assert.equal(launchCount, 1);
      assert.equal(helper.hasCapability('terminal.exec'), true);

      // Run elevated terminal.exec
      const execRes = await helper.request('terminal.exec', { command: 'echo hello-elevated' });
      assert.equal(execRes.exitCode, 0);
      assert.match(execRes.stdout, /hello-elevated/);

      // Reject non-existent cwd and disallowed shells on elevated worker
      await assert.rejects(
        () => helper.request('terminal.exec', { command: 'echo hi', cwd: path.join(tmpDir, 'does-not-exist') }),
        /ENOENT|not a directory/i
      );
      await assert.rejects(
        () =>
          helper.request('terminal.exec', {
            command: 'echo hi',
            shell: '/bin/evil',
            allowedShells: ['/bin/sh'],
          }),
        /not in the allowedShells list/i
      );

      // Oversized payload rejected client-side
      await assert.rejects(() => helper.request('ping', { blob: 'x'.repeat(70_000) }), /exceeds 64 KB/);

      // Aborted signal rejected immediately
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(() => helper.request('ping', {}, { signal: ac.signal }), /aborted/);

      // Disable Terminal: Desktop remains active
      const stAfterTermOff = await helper.disableForService('terminal');
      assert.equal(stAfterTermOff.active, true);
      assert.equal(stAfterTermOff.services.desktop, true);
      assert.equal(stAfterTermOff.services.terminal, false);

      // Global Read-Only shuts down the worker cleanly
      await helper.onGlobalReadOnly();
      assert.equal(helper.isActive, false);
      assert.equal(helper.getStatus().method, 'none');
    } finally {
      await helper.shutdown();
      await /** @type {any} */ (workerRuntime)?.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports direct bypass when already elevated and handles error paths cleanly', async () => {
    const directHelper = new ElevatedHelper({
      isElevatedFn: async () => true,
    });
    const d1 = await directHelper.enableForService('desktop');
    assert.equal(d1.ok, true);
    assert.equal(d1.method, 'direct');
    assert.equal(directHelper.hasCapability('desktop.input'), true);
    await directHelper.disableForService('desktop');
    assert.equal(directHelper.isActive, false);

    // Unsupported service
    const badSvc = await directHelper.enableForService(/** @type {any} */ ('browser'));
    assert.equal(badSvc.ok, false);

    // Non-interactive session fails fast
    const nonInt = new ElevatedHelper({
      isElevatedFn: async () => false,
      isInteractiveFn: async () => false,
      getTaskStatusFn: async () => ({
        supported: true,
        installed: false,
        taskName: 'LocalMCP-ElevatedWorker',
        policyPath: '',
        maxCapabilities: [],
        allowElevatedTerminal: false,
      }),
    });
    const niRes = await nonInt.enableForService('desktop');
    assert.equal(niRes.ok, false);
    assert.equal(niRes.errorKind, 'non_interactive');

    // Auto-start never triggers interactive UAC when task is not installed
    const autoSt = await nonInt.autoStartIfConfigured({ desktop: true, terminal: true });
    assert.equal(autoSt.active, false);

    // UAC cancelled error propagates cleanly
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-uac-cancel-')));
    try {
      const cancelHelper = new ElevatedHelper({
        runtimeDir: tmpDir,
        isElevatedFn: async () => false,
        isInteractiveFn: async () => true,
        getTaskStatusFn: async () => ({
          supported: true,
          installed: false,
          taskName: 'LocalMCP-ElevatedWorker',
          policyPath: '',
          maxCapabilities: [],
          allowElevatedTerminal: false,
        }),
        spawnDetachedFn: async () => ({
          ok: false,
          method: 'runas',
          pid: null,
          errorKind: 'cancelled',
          stderr: 'User cancelled UAC',
          manualCommand: '',
          steps: [],
        }),
      });
      const cRes = await cancelHelper.enableForService('desktop');
      assert.equal(cRes.ok, false);
      assert.equal(cRes.errorKind, 'cancelled');
      assert.equal(cancelHelper.isActive, false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces Scheduled Task worker-policy.json capability ceiling and parent-PID watchdog exit', async () => {
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-sched-worker-')));
    const policyPath = path.join(tmpDir, 'worker-policy.json');
    await writeFile(
      policyPath,
      JSON.stringify({
        version: 1,
        nodePath: process.execPath,
        workerScriptPath: path.join(tmpDir, 'elevated-worker.js'),
        maxCapabilities: ['desktop.input', 'desktop.window', 'desktop.meshagent'],
        updatedAt: new Date().toISOString(),
      }),
      'utf8'
    );

    let parentAlive = true;
    let exitReason = '';
    /** @type {Awaited<ReturnType<typeof createElevatedWorkerRuntime>> | null} */
    let workerRuntime = null;

    const helper = new ElevatedHelper({
      runtimeDir: tmpDir,
      handshakeTimeoutMs: 5_000,
      isElevatedFn: async () => false,
      getTaskStatusFn: async () => ({
        supported: true,
        installed: true,
        taskName: 'LocalMCP-ElevatedWorker',
        policyPath,
        maxCapabilities: ['desktop.input', 'desktop.window', 'desktop.meshagent'],
        allowElevatedTerminal: false,
      }),
      customLaunchFn: async ({ bootstrapPath, mode }) => {
        assert.equal(mode, 'scheduled-task');
        workerRuntime = await createElevatedWorkerRuntime({
          bootstrapPath,
          scheduledTaskMode: true,
          policyPath,
          watchdogIntervalMs: 30,
          isParentAliveFn: () => parentAlive,
          verifyPeerFn: async () => ({ ok: true }),
          onExit: (reason) => {
            exitReason = reason;
          },
        });
        return { ok: true, pid: process.pid };
      },
    });

    try {
      // Desktop auto-starts silently via Scheduled Task
      const autoSt = await helper.autoStartIfConfigured({ desktop: true, terminal: true });
      assert.equal(autoSt.active, true);
      assert.equal(autoSt.method, 'scheduled-task');
      assert.equal(autoSt.services.desktop, true);
      // Terminal was blocked by Desktop-only policy ceiling during auto-start
      assert.equal(autoSt.services.terminal, false);

      // Even if someone calls setCapabilities directly with terminal.exec, worker enforces ceiling
      const capRes = await helper.request('setCapabilities', {
        capabilities: ['desktop.input', 'terminal.exec'],
      });
      assert.deepEqual(capRes.capabilities, ['desktop.input']);

      // Simulate parent exit -> watchdog terminates worker cleanly
      parentAlive = false;
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(exitReason, 'parent_exited');
    } finally {
      await helper.shutdown();
      await /** @type {any} */ (workerRuntime)?.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }

    // Also confirm missing policy fails closed in scheduledTaskMode
    const dummyBs = path.join(os.tmpdir(), `lmcp-nopol-${crypto.randomBytes(4).toString('hex')}.json`);
    await assert.rejects(
      () =>
        createElevatedWorkerRuntime({
          bootstrapPath: dummyBs,
          scheduledTaskMode: true,
          policyPath: path.join(os.tmpdir(), 'nonexistent-policy-file.json'),
        }),
      /worker-policy\.json/
    );
  });

  it('installs Scheduled Task when installTask=true on win32 and updates taskInstalled status', async () => {
    let installed = false;
    let installCalls = 0;
    const helper = new ElevatedHelper({
      platform: 'win32',
      execFileFn: async () => ({ stdout: '', stderr: '' }),
      isElevatedFn: async () => false,
      getTaskStatusFn: async () => ({
        supported: true,
        installed,
        taskName: 'LocalMCP-ElevatedWorker',
        policyPath: 'C:\\ProgramData\\local-mcp\\worker-policy.json',
        maxCapabilities: installed ? ['desktop.input', 'desktop.window', 'desktop.meshagent'] : [],
        allowElevatedTerminal: false,
      }),
      installTaskFn: async () => {
        installCalls += 1;
        installed = true;
        return {
          ok: true,
          taskName: 'LocalMCP-ElevatedWorker',
          policyPath: 'C:\\ProgramData\\local-mcp\\worker-policy.json',
          maxCapabilities: ['desktop.input', 'desktop.window', 'desktop.meshagent'],
        };
      },
      customLaunchFn: async () => ({ ok: false, errorKind: 'cancelled', stderr: 'simulated' }),
    });

    const res = await helper.enableForService('desktop', { installTask: true });
    assert.equal(installCalls, 1);
    assert.equal(helper.getStatus().taskInstalled, true);
    assert.equal(res.ok, false);
  });

  it('supports refreshTaskStatus, installTask, and uninstallTask lifecycle on ElevatedHelper', async () => {
    let installed = false;
    let allowTerm = false;
    const helper = new ElevatedHelper({
      platform: 'win32',
      getTaskStatusFn: async () => ({
        supported: true,
        installed,
        taskName: 'LocalMCP-ElevatedWorker',
        policyPath: 'C:\\ProgramData\\local-mcp\\worker-policy.json',
        maxCapabilities: installed
          ? allowTerm
            ? ['desktop.input', 'desktop.window', 'desktop.meshagent', 'terminal.exec', 'terminal.pty']
            : ['desktop.input', 'desktop.window', 'desktop.meshagent']
          : [],
        allowElevatedTerminal: allowTerm,
      }),
      installTaskFn: async (opts) => {
        installed = true;
        allowTerm = Boolean(opts?.allowElevatedTerminal);
        return {
          ok: true,
          taskName: 'LocalMCP-ElevatedWorker',
          policyPath: 'C:\\ProgramData\\local-mcp\\worker-policy.json',
          maxCapabilities: [],
        };
      },
      uninstallTaskFn: async () => {
        installed = false;
        allowTerm = false;
        return {
          ok: true,
          taskName: 'LocalMCP-ElevatedWorker',
          policyPath: 'C:\\ProgramData\\local-mcp\\worker-policy.json',
        };
      },
    });

    const st0 = await helper.refreshTaskStatus();
    assert.equal(st0.taskInstalled, false);
    assert.equal(st0.taskAllowElevatedTerminal, false);

    const st1 = await helper.installTask({ allowElevatedTerminal: true });
    assert.equal(st1.taskInstalled, true);
    assert.equal(st1.taskAllowElevatedTerminal, true);

    const st2 = await helper.uninstallTask();
    assert.equal(st2.taskInstalled, false);
    assert.equal(st2.taskAllowElevatedTerminal, false);
  });

  it('enforces capability gates and binary allowlist on desktop.window and desktop.meshagent RPCs', async () => {
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-win-mesh-')));
    /** @type {Awaited<ReturnType<typeof createElevatedWorkerRuntime>> | null} */
    let workerRuntime = null;
    const helper = new ElevatedHelper({
      runtimeDir: tmpDir,
      handshakeTimeoutMs: 5_000,
      isElevatedFn: async () => false,
      getTaskStatusFn: async () => ({
        supported: false,
        installed: false,
        taskName: 'LocalMCP-ElevatedWorker',
        policyPath: '',
        maxCapabilities: [],
        allowElevatedTerminal: false,
      }),
      customLaunchFn: async ({ bootstrapPath }) => {
        workerRuntime = await createElevatedWorkerRuntime({
          bootstrapPath,
          watchdogIntervalMs: 0,
        });
        return { ok: true, pid: process.pid };
      },
    });

    try {
      const en = await helper.enableForService('terminal');
      assert.equal(en.ok, true);
      await assert.rejects(() => helper.request('desktop.window.focus', { title: 'Test' }), /CAPABILITY_DISABLED/);
      await assert.rejects(
        () => helper.request('desktop.meshagent.exec', { action: 'install', filePath: 'C:\\meshagent.exe' }),
        /CAPABILITY_DISABLED/
      );

      const enDesk = await helper.enableForService('desktop');
      assert.equal(enDesk.ok, true);
      if (process.platform === 'win32') {
        await assert.rejects(
          () => helper.request('desktop.meshagent.exec', { action: 'bad', filePath: 'C:\\meshagent.exe' }),
          /action "install" or "uninstall"/
        );
        await assert.rejects(
          () => helper.request('desktop.meshagent.exec', { action: 'install', filePath: 'C:\\Windows\\cmd.exe' }),
          /verified MeshAgent/
        );
      } else {
        await assert.rejects(
          () => helper.request('desktop.window.focus', { title: 'Test' }),
          /only supported on win32/
        );
        await assert.rejects(
          () => helper.request('desktop.meshagent.exec', { action: 'install', filePath: 'C:\\meshagent.exe' }),
          /only supported on win32/
        );
      }
    } finally {
      await helper.shutdown();
      await /** @type {any} */ (workerRuntime)?.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('fails closed when Windows icacls ACL hardening fails and destroys socket on post-auth frame overflow', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-elev-acl-'));
    try {
      const prevUser = process.env.USERNAME;
      process.env.USERNAME = 'testuser';
      try {
        const winHelper = new ElevatedHelper({
          platform: 'win32',
          runtimeDir: tmpDir,
          execFileFn: async () => {
            throw new Error('icacls denied');
          },
        });
        await assert.rejects(
          () =>
            winHelper._writeAtomicBootstrap(path.join(tmpDir, 'boot.json'), {
              pipeName: '\\\\.\\pipe\\local-mcp-elevated-1',
              secret: 's',
              parentPid: 1,
              expiresAt: Date.now() + 1000,
            }),
          /Failed to harden elevated bootstrap directory ACLs/
        );
      } finally {
        if (prevUser === undefined) delete process.env.USERNAME;
        else process.env.USERNAME = prevUser;
      }

      const helper = new ElevatedHelper({ platform: 'linux', runtimeDir: tmpDir });
      let destroyed = false;
      const fakeSock = Object.assign(new EventEmitter(), {
        destroyed: false,
        destroy() {
          destroyed = true;
          fakeSock.destroyed = true;
          fakeSock.emit('close');
        },
        write() {},
      });
      /** @type {any} */ (helper)._socket = fakeSock;
      /** @type {any} */ (helper)._attachSocketListeners(fakeSock);
      fakeSock.emit('data', Buffer.alloc(70 * 1024, 'a'));
      assert.equal(destroyed, true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('createWin32KillOnCloseJob configures JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE and assigns PIDs', async () => {
    const noop = await createWin32KillOnCloseJob(undefined, 'linux');
    noop.assignPid(123);
    noop.close();

    /** @type {string[]} */
    const ops = [];
    const fakeKoffi = {
      struct: () => ({}),
      load: () => ({
        func: (/** @type {string} */ sig) => {
          const fn = sig.split('(')[0].trim().split(/\s+/).pop() || sig;
          return (/** @type {unknown[]} */ ...args) => {
            ops.push(fn);
            if (fn === 'CreateJobObjectW') return { job: 1 };
            if (fn === 'SetInformationJobObject') {
              const buf = /** @type {Buffer} */ (args[2]);
              assert.equal(buf.readUInt32LE(16), 0x2000);
              return true;
            }
            if (fn === 'OpenProcess') return { proc: args[2] };
            return true;
          };
        },
      }),
    };
    const job = await createWin32KillOnCloseJob(async () => fakeKoffi, 'win32');
    job.assignPid(4321);
    job.close();
    assert.ok(ops.includes('CreateJobObjectW'));
    assert.ok(ops.includes('SetInformationJobObject'));
    assert.ok(ops.includes('AssignProcessToJobObject'));
    assert.ok(ops.includes('CloseHandle'));
  });

  it('elevated worker supports node-pty sessions and terminal.pty.resize RPC', async () => {
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-elev-pty-')));
    try {
      const sockPath =
        process.platform === 'win32'
          ? `\\\\.\\pipe\\local-mcp-elevated-${'b'.repeat(32)}`
          : path.join(tmpDir, `local-mcp-elevated-${'b'.repeat(32)}.sock`);
      const secret = 'c'.repeat(64);
      const bootPath = path.join(tmpDir, 'boot.json');
      await writeFile(
        bootPath,
        JSON.stringify({ pipeName: sockPath, secret, parentPid: process.pid, expiresAt: Date.now() + 15_000 }),
        'utf8'
      );

      let resized = { cols: 0, rows: 0 };
      let written = '';
      let killed = false;
      /** @type {Array<(d: string) => void>} */
      const dataListeners = [];
      const fakeNodePty = {
        spawn: () => ({
          pid: 9876,
          write: (/** @type {string} */ d) => {
            written += d;
          },
          resize: (/** @type {number} */ c, /** @type {number} */ r) => {
            resized = { cols: c, rows: r };
          },
          kill: () => {
            killed = true;
          },
          onData: (/** @type {(d: string) => void} */ cb) => dataListeners.push(cb),
          onExit: () => {},
        }),
      };

      const helper = new ElevatedHelper({
        platform: process.platform,
        runtimeDir: tmpDir,
        spawnDetachedFn: async () => ({ ok: true, method: 'runas', pid: process.pid, manualCommand: '', steps: [] }),
      });

      const server = net.createServer();
      await new Promise((res) => server.listen(sockPath, () => res(undefined)));
      /** @type {net.Socket} */
      const serverSock = await new Promise((res) => {
        server.once('connection', res);
        void createElevatedWorkerRuntime({
          bootstrapPath: bootPath,
          platform: process.platform,
          loadNodePtyFn: async () => fakeNodePty,
        });
      });

      /** @param {Record<string, unknown>} obj */
      const sendReq = (obj) => serverSock.write(`${JSON.stringify(obj)}\n`);
      const nextMsg = () =>
        new Promise((res) => {
          let buf = '';
          const onData = (/** @type {Buffer} */ chunk) => {
            buf += chunk.toString('utf8');
            const nl = buf.indexOf('\n');
            if (nl !== -1) {
              serverSock.off('data', onData);
              res(JSON.parse(buf.slice(0, nl)));
            }
          };
          serverSock.on('data', onData);
        });

      const authMsg = await nextMsg();
      assert.equal(authMsg.method, 'auth');
      sendReq({ jsonrpc: '2.0', id: authMsg.id, result: { ok: true } });

      sendReq({ jsonrpc: '2.0', id: 1, method: 'setCapabilities', params: { capabilities: ['terminal.pty'] } });
      await nextMsg();

      sendReq({
        jsonrpc: '2.0',
        id: 2,
        method: 'terminal.pty.create',
        params: { sessionId: 's1', cols: 100, rows: 25 },
      });
      const createRes = await nextMsg();
      assert.equal(createRes.result.backend, 'node-pty');
      assert.equal(createRes.result.pid, 9876);

      sendReq({ jsonrpc: '2.0', id: 3, method: 'terminal.pty.write', params: { sessionId: 's1', data: 'ls\n' } });
      await nextMsg();
      assert.equal(written, 'ls\n');

      sendReq({
        jsonrpc: '2.0',
        id: 4,
        method: 'terminal.pty.resize',
        params: { sessionId: 's1', cols: 140, rows: 40 },
      });
      const resizeRes = await nextMsg();
      assert.deepEqual(resizeRes.result, { ok: true, cols: 140, rows: 40 });
      assert.deepEqual(resized, { cols: 140, rows: 40 });

      sendReq({ jsonrpc: '2.0', id: 5, method: 'shutdown', params: {} });
      await nextMsg();
      serverSock.destroy();
      server.close();
      void helper;
      void killed;
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects a racing pipe squatter during mutual HMAC challenge-response without leaking secret', async () => {
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-elev-squat-')));
    try {
      const sockPath =
        process.platform === 'win32'
          ? `\\\\.\\pipe\\local-mcp-elevated-${'d'.repeat(32)}`
          : path.join(tmpDir, `local-mcp-elevated-${'d'.repeat(32)}.sock`);
      const secret = 'e'.repeat(64);
      const policyPath = path.join(tmpDir, 'worker-policy.json');
      await writeFile(
        policyPath,
        JSON.stringify({
          version: 1,
          nodePath: process.execPath,
          workerScriptPath: path.join(tmpDir, 'elevated-worker.js'),
          maxCapabilities: ['desktop.input'],
          updatedAt: new Date().toISOString(),
        }),
        'utf8'
      );
      const bootPath = path.join(tmpDir, 'boot.json');
      await writeFile(
        bootPath,
        JSON.stringify({ pipeName: sockPath, secret, parentPid: process.pid, expiresAt: Date.now() + 15_000 }),
        'utf8'
      );

      /** @type {string[]} */
      const receivedFrames = [];
      /** @type {Record<string, unknown> | null} */
      let seenVerifyOpts = null;

      const squatter = net.createServer((sock) => {
        let buf = '';
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const nl = buf.indexOf('\n');
          if (nl === -1) return;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          receivedFrames.push(line);
          const msg = JSON.parse(line);
          if (msg.method === 'auth.hello') {
            sock.write(
              `${JSON.stringify({
                jsonrpc: '2.0',
                method: 'auth.challenge',
                params: { serverNonce: '1'.repeat(64), serverProof: '2'.repeat(64) },
              })}\n`
            );
          }
        });
      });
      await new Promise((res) => squatter.listen(sockPath, () => res(undefined)));
      try {
        await assert.rejects(
          () =>
            createElevatedWorkerRuntime({
              bootstrapPath: bootPath,
              scheduledTaskMode: true,
              policyPath,
              platform: process.platform,
              authChallengeTimeoutMs: 2_000,
              verifyPeerFn: async (opts) => {
                seenVerifyOpts = opts;
                return { ok: true };
              },
            }),
          /invalid HMAC proof/i
        );
        assert.ok(seenVerifyOpts, 'expected verifyPeerFn to be called');
        assert.equal(/** @type {{ pipeName?: unknown }} */ (seenVerifyOpts).pipeName, undefined);
        assert.equal(receivedFrames.length, 1, 'worker must not send secret or clientProof after bad serverProof');
        assert.equal(JSON.parse(receivedFrames[0]).method, 'auth.hello');
        assert.equal(receivedFrames[0].includes(secret), false);
      } finally {
        squatter.close();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('emits pty.exit once when setCapabilities revokes terminal.pty and supports keyboardType abort cancellation', async () => {
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-elev-cancel-')));
    /** @type {Awaited<ReturnType<typeof createElevatedWorkerRuntime>> | null} */
    let workerRuntime = null;
    /** @type {Array<(ev: { exitCode?: number }) => void>} */
    const exitListeners = [];
    let handlerAborted = false;
    /** @type {() => void} */
    let markHandlerStarted = () => {};
    const handlerStarted = new Promise((resolve) => {
      markHandlerStarted = () => resolve(undefined);
    });

    const helper = new ElevatedHelper({
      runtimeDir: tmpDir,
      handshakeTimeoutMs: 5_000,
      rpcTimeoutMs: 5_000,
      isElevatedFn: async () => false,
      getTaskStatusFn: async () => ({
        supported: false,
        installed: false,
        taskName: 'LocalMCP-ElevatedWorker',
        policyPath: '',
        maxCapabilities: [],
        allowElevatedTerminal: false,
      }),
      customLaunchFn: async ({ bootstrapPath }) => {
        workerRuntime = await createElevatedWorkerRuntime({
          bootstrapPath,
          watchdogIntervalMs: 0,
          loadNodePtyFn: async () => ({
            spawn: () => ({
              pid: 0,
              write: () => {},
              resize: () => {},
              kill: () => {},
              onData: () => {},
              onExit: (/** @type {(ev: { exitCode?: number }) => void} */ cb) => exitListeners.push(cb),
            }),
          }),
          handlers: {
            'desktop.input.keyboardType': async (_params, opts) => {
              markHandlerStarted();
              await new Promise((resolve, reject) => {
                const timer = setTimeout(() => resolve(undefined), 5_000);
                opts?.signal?.addEventListener(
                  'abort',
                  () => {
                    clearTimeout(timer);
                    handlerAborted = true;
                    reject(new Error('Keyboard typing aborted.'));
                  },
                  { once: true }
                );
              });
              return { ok: true };
            },
          },
        });
        return { ok: true, pid: process.pid };
      },
    });

    try {
      /** @type {Array<Record<string, unknown>>} */
      const ptyExits = [];
      helper.on('pty.exit', (ev) => ptyExits.push(ev));

      await helper.enableForService('terminal');
      await helper.enableForService('desktop');

      await helper.request('terminal.pty.create', { sessionId: 's-revoke' });
      // Revoking terminal capability kills the PTY session and emits pty.exit
      await helper.disableForService('terminal');
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(ptyExits.length, 1);
      assert.equal(ptyExits[0].sessionId, 's-revoke');
      assert.equal(ptyExits[0].exitCode, null);
      assert.equal(ptyExits[0].reason, 'capability_revoked');

      // Late onExit callback from the killed PTY must not emit a duplicate pty.exit
      for (const cb of exitListeners) cb({ exitCode: -1 });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(ptyExits.length, 1);

      // AbortSignal cancellation propagates from ElevatedHelper.request() to worker keyboardType handler
      const ac = new AbortController();
      const typePromise = helper.request(
        'desktop.input.keyboardType',
        { text: 'abcdef', delayMs: 20 },
        { signal: ac.signal }
      );
      await handlerStarted;
      ac.abort();
      await assert.rejects(() => typePromise, /aborted/i);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(handlerAborted, true);

      // Explicit desktop.input.cancel RPC returns cleanly
      const cancelRes = await helper.request('desktop.input.cancel', {});
      assert.deepEqual(cancelRes, { ok: true, cancelled: 0 });
    } finally {
      await helper.shutdown();
      await /** @type {any} */ (workerRuntime)?.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('decodes split multi-byte UTF-8 JSON-RPC frames without corruption on ElevatedHelper', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-elev-utf8-'));
    try {
      const helper = new ElevatedHelper({ platform: 'linux', runtimeDir: tmpDir });
      /** @type {Array<{ method: string, params: Record<string, unknown> }>} */
      const received = [];
      helper.on('notification', (n) => received.push(n));
      const fakeSock = Object.assign(new EventEmitter(), {
        destroyed: false,
        writable: true,
        destroy() {
          fakeSock.destroyed = true;
          fakeSock.emit('close');
        },
        write() {
          return true;
        },
      });
      /** @type {any} */ (helper)._socket = fakeSock;
      /** @type {any} */ (helper)._attachSocketListeners(fakeSock);

      const frame = Buffer.from(
        `${JSON.stringify({ jsonrpc: '2.0', method: 'pty.data', params: { sessionId: 'u1', data: 'hi 🚀✨' } })}\n`,
        'utf8'
      );
      const emojiPos = frame.indexOf(Buffer.from('🚀', 'utf8'));
      fakeSock.emit('data', frame.subarray(0, emojiPos + 2));
      fakeSock.emit('data', frame.subarray(emojiPos + 2));
      assert.equal(received.length, 1);
      assert.equal(received[0].params.data, 'hi 🚀✨');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('elevated-worker helper validation and edge cases', () => {
  it('validates win32 pipe names and posix socket paths strictly', () => {
    const hex = 'a'.repeat(32);
    assert.equal(isValidWorkerPipeName(`\\\\.\\pipe\\local-mcp-elevated-${hex}`, 'win32'), true);
    assert.equal(isValidWorkerPipeName('\\\\.\\pipe\\evil-pipe', 'win32'), false);
    assert.equal(isValidWorkerPipeName('', 'win32'), false);

    assert.equal(isValidWorkerPipeName(`/tmp/local-mcp-elevated-${hex}.sock`, 'linux'), true);
    assert.equal(isValidWorkerPipeName('/tmp/not-matching.sock', 'linux'), false);
    assert.equal(isValidWorkerPipeName('/tmp/evil\0.sock', 'linux'), false);
  });

  it('handles defaultIsParentAlive for valid, current, and invalid pids', () => {
    assert.equal(defaultIsParentAlive(99999999), false);
    assert.equal(defaultIsParentAlive(process.pid), true);
  });

  it('returns a no-op job handle from createWin32KillOnCloseJob on non-win32 platforms', async () => {
    const job = await createWin32KillOnCloseJob(async () => {
      throw new Error('should not be called');
    }, 'linux');
    assert.equal(typeof job.assignPid, 'function');
    assert.equal(typeof job.close, 'function');
    job.assignPid(process.pid);
    job.close();
  });

  it('splits multibyte UTF-8 text into byte-bounded chunks without corrupting characters', () => {
    const text = 'hello 😀 world 🚀 test';
    const chunks = splitBoundedChunks(text, 8);
    assert.ok(chunks.length > 1);
    assert.equal(chunks.join(''), text);
    for (const chunk of chunks) {
      assert.ok(Buffer.byteLength(chunk, 'utf8') <= 8);
    }
    assert.deepEqual(splitBoundedChunks('', 16), []);
  });

  it('readAndUnlinkBootstrap rejects missing or malformed bootstrap files', async (t) => {
    const dir = await createTempDir('lmcp-ew-boot-', t);
    await assert.rejects(() => readAndUnlinkBootstrap(path.join(dir, 'missing.json')));

    const badFile = path.join(dir, 'bad.json');
    await writeFile(badFile, '{not valid json', 'utf8');
    await assert.rejects(() => readAndUnlinkBootstrap(badFile));
  });
});
