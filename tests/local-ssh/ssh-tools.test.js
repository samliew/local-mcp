// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { LocalSshService } from '../../src/local-ssh/service.js';
import { ManagedSshClient } from '../../src/local-ssh/ssh-client.js';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { SettingsStore } from '../../src/shared/settings-store.js';
import { createTempDir } from '../helpers/test-utils.js';

/**
 * Creates a fake ssh2 Client that supports exec, sftp, and forwardOut (ProxyJump).
 *
 * @param {{
 *   onExec?: (cmd: string, stream: EventEmitter) => void,
 *   sftpReadBuf?: Buffer,
 *   sftpDirEntries?: Array<{ filename: string, longname: string, attrs: { size: number, mtime: number } }>,
 *   onEnd?: () => void,
 * }} [behavior]
 */
function makeFakeSshClient(behavior = {}) {
  const client = new EventEmitter();
  let ended = false;
  /** @type {any} */ (client).connect = () => {
    setImmediate(() => client.emit('ready'));
  };
  /** @type {any} */ (client).end = () => {
    ended = true;
    behavior.onEnd?.();
  };
  /** @type {any} */ (client).isEnded = () => ended;
  /** @type {any} */ (client).forwardOut = (
    /** @type {any} */ _srcIp,
    /** @type {any} */ _srcPort,
    /** @type {any} */ _dstHost,
    /** @type {any} */ _dstPort,
    /** @type {any} */ cb
  ) => {
    cb(null, new EventEmitter());
  };
  /** @type {any} */ (client).exec = (/** @type {string} */ cmd, /** @type {any} */ cb) => {
    const stream = new EventEmitter();
    /** @type {any} */ (stream).stderr = new EventEmitter();
    /** @type {any} */ (stream).destroy = () => stream.emit('close', 137);
    cb(null, stream);
    setImmediate(() => {
      if (behavior.onExec) {
        behavior.onExec(cmd, stream);
      } else {
        stream.emit('data', Buffer.from(`ran:${cmd}\n`));
        stream.emit('close', 0);
      }
    });
  };
  /** @type {any} */ (client).sftp = (/** @type {any} */ cb) => {
    cb(null, {
      readdir: (/** @type {string} */ _p, /** @type {any} */ rcb) => rcb(null, behavior.sftpDirEntries ?? []),
      createReadStream: () => {
        const s = new EventEmitter();
        /** @type {any} */ (s).destroy = () => s.emit('close');
        setImmediate(() => {
          s.emit('data', behavior.sftpReadBuf ?? Buffer.from('hello'));
          s.emit('close');
        });
        return s;
      },
      createWriteStream: () => {
        const s = new EventEmitter();
        /** @type {any} */ (s).end = () => setImmediate(() => s.emit('close'));
        /** @type {any} */ (s).destroy = () => s.emit('close');
        return s;
      },
    });
  };
  return client;
}

describe('LocalSshService tools, approvals, secrets redaction & SFTP binary safety', () => {
  it('omits sshSecrets from SettingsStore.getPublic() while persisting them in get()', async () => {
    const tmpDir = await createTempDir('lmcp-ssh-sec-');
    try {
      const store = new SettingsStore(path.join(tmpDir, 'config.json'));
      const svc = new LocalSshService({ enabled: true, settingsStore: store });
      const host = await svc.hostStore.upsertHost({
        name: 'prod-web',
        hostname: '10.0.0.10',
        username: 'deploy',
      });
      await svc.hostStore.setHostSecrets(host.id, { password: 'super-secret-ssh-password' });

      const pub = /** @type {Record<string, unknown>} */ (store.getPublic());
      assert.equal('sshSecrets' in pub, false, 'sshSecrets must never appear in getPublic()');
      assert.equal(svc.hostStore.getHostSecrets(host.id).password, 'super-secret-ssh-password');

      // Reload from disk to verify patch.sshSecrets persistence
      const reloaded = new SettingsStore(path.join(tmpDir, 'config.json'));
      await reloaded.load();
      assert.equal(/** @type {any} */ (reloaded.get()).sshSecrets?.[host.id]?.password, 'super-secret-ssh-password');
      assert.equal('sshSecrets' in /** @type {Record<string, unknown>} */ (reloaded.getPublic()), false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces operator approval via _buildToolContext on ssh_exec and blocks when denied', async () => {
    const tmpDir = await createTempDir('lmcp-ssh-appr-');
    try {
      const store = new SettingsStore(path.join(tmpDir, 'config.json'));
      await store.update({
        services: /** @type {any} */ ({
          ssh: { allowAiCommands: true, allowAiFiles: true },
        }),
      });
      let approved = false;
      const fakeQueue = {
        requestApproval: async () => ({ approved, reason: approved ? 'approved' : 'denied-by-operator' }),
      };
      const svc = new LocalSshService({
        enabled: true,
        settingsStore: store,
        approvalQueue: /** @type {any} */ (fakeQueue),
      });
      const host = await svc.hostStore.upsertHost({
        name: 'app01',
        hostname: '10.0.0.20',
        username: 'ubuntu',
        allowAiCommands: true,
        allowAiFiles: true,
      });
      await svc.hostStore.pinHostKey(host.hostname, host.port, 'SHA256:fake');

      // Inject fake ssh client
      const client = new ManagedSshClient({
        hostStore: svc.hostStore,
        clientFactory: () => makeFakeSshClient(),
      });
      /** @type {any} */ (svc)._sshClient = client;

      const execTool = /** @type {any} */ (svc)._tools.get('ssh_exec');
      assert.ok(execTool);
      const ctx = svc._buildToolContext({});

      await assert.rejects(
        () => execTool.handler({ host: 'app01', command: 'uptime' }, ctx),
        /Approval denied for "ssh_exec"/
      );

      approved = true;
      const res = /** @type {any} */ (await execTool.handler({ host: 'app01', command: 'uptime' }, ctx));
      assert.equal(res.exitCode, 0);
      assert.match(res.stdout, /ran:uptime/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('filters remote callers out of Local-only hosts in ssh_panel_state', async () => {
    const tmpDir = await createTempDir('lmcp-ssh-rem-');
    try {
      const store = new SettingsStore(path.join(tmpDir, 'config.json'));
      const svc = new LocalSshService({
        enabled: true,
        settingsStore: store,
        isEnforceRemoteTargetOptIn: () => true,
      });
      await svc.hostStore.upsertHost({
        name: 'local-only-box',
        hostname: '10.0.0.30',
        username: 'sam',
        allowRemoteMcp: false,
      });
      await svc.hostStore.upsertHost({
        name: 'remote-ok-box',
        hostname: '10.0.0.31',
        username: 'sam',
        allowRemoteMcp: true,
      });

      const panelTool = /** @type {any} */ (svc)._tools.get('ssh_panel_state');
      assert.ok(panelTool);
      const remoteState = /** @type {any} */ (await panelTool.handler({}, { isRemoteClient: true }));
      assert.deepEqual(
        remoteState.hosts.map((/** @type {any} */ h) => h.name),
        ['remote-ok-box']
      );

      const localState = /** @type {any} */ (await panelTool.handler({}, { isRemoteClient: false }));
      assert.equal(localState.hosts.length, 2);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves binary bytes intact during ssh_download_file via sftpReadBytes', async () => {
    const tmpDir = await createTempDir('lmcp-ssh-bin-');
    try {
      const mountDir = path.join(tmpDir, 'work');
      const store = new SettingsStore(path.join(tmpDir, 'config.json'));
      await store.update({
        services: /** @type {any} */ ({
          ssh: { allowAiCommands: false, allowAiFiles: true },
        }),
      });
      const { mkdir } = await import('node:fs/promises');
      await mkdir(mountDir, { recursive: true });
      const mounts = new MountManager([
        { name: 'work', rootPath: mountDir, readOnly: false, addedAt: new Date().toISOString() },
      ]);

      const rawBinary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe, 0x80, 0x01]);
      const fakeQueue = { requestApproval: async () => ({ approved: true, reason: 'ok' }) };
      const svc = new LocalSshService({
        enabled: true,
        settingsStore: store,
        approvalQueue: /** @type {any} */ (fakeQueue),
        getFolderMounts: () => mounts,
        getFolderReadOnly: () => false,
      });
      const host = await svc.hostStore.upsertHost({
        name: 'filesrv',
        hostname: '10.0.0.40',
        username: 'sam',
        allowAiFiles: true,
      });
      await svc.hostStore.pinHostKey(host.hostname, host.port, 'SHA256:fake');
      /** @type {any} */ (svc)._sshClient = new ManagedSshClient({
        hostStore: svc.hostStore,
        clientFactory: () => makeFakeSshClient({ sftpReadBuf: rawBinary }),
      });

      const dlTool = /** @type {any} */ (svc)._tools.get('ssh_download_file');
      assert.ok(dlTool);
      const res = /** @type {any} */ (
        await dlTool.handler(
          { host: 'filesrv', remote_path: '/tmp/logo.png', mount: 'work', local_path: 'logo.png' },
          svc._buildToolContext({})
        )
      );
      assert.equal(res.ok, true);
      assert.equal(res.bytesWritten, rawBinary.length);
      const written = await readFile(path.join(mountDir, 'logo.png'));
      assert.equal(Buffer.compare(written, rawBinary), 0, 'binary bytes must not be corrupted by UTF-8 transcoding');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('pools ProxyJump bastion connection across execs, keeps it alive during exec, and closes it on closeAll()', async () => {
    const tmpDir = await createTempDir('lmcp-ssh-jump-');
    try {
      const store = new SettingsStore(path.join(tmpDir, 'config.json'));
      const svc = new LocalSshService({ enabled: true, settingsStore: store });
      const jump = await svc.hostStore.upsertHost({ name: 'bastion', hostname: '10.0.0.1', username: 'sam' });
      const target = await svc.hostStore.upsertHost({
        name: 'private',
        hostname: '10.0.0.2',
        username: 'sam',
        proxyJump: 'bastion',
      });
      await svc.hostStore.pinHostKey(jump.hostname, jump.port, 'SHA256:j');
      await svc.hostStore.pinHostKey(target.hostname, target.port, 'SHA256:t');

      let jumpEndedDuringTargetExec = false;
      let jumpEnded = false;
      let targetEndedCount = 0;
      let jumpCreatedCount = 0;
      let callCount = 0;

      const client = new ManagedSshClient({
        hostStore: svc.hostStore,
        clientFactory: () => {
          callCount += 1;
          if (callCount === 1) {
            jumpCreatedCount += 1;
            return makeFakeSshClient({ onEnd: () => (jumpEnded = true) });
          }
          return makeFakeSshClient({
            onExec: (_cmd, stream) => {
              jumpEndedDuringTargetExec = jumpEnded;
              stream.emit('data', Buffer.from('from-private'));
              stream.emit('close', 0);
            },
            onEnd: () => (targetEndedCount += 1),
          });
        },
      });

      const out1 = await client.execCommand(target, 'whoami');
      assert.equal(out1.exitCode, 0);
      assert.equal(out1.stdout, 'from-private');
      assert.equal(jumpEndedDuringTargetExec, false, 'jump connection must remain open while target exec runs');
      assert.equal(jumpEnded, false, 'pooled bastion connection must remain open for reuse after target exec finishes');
      assert.equal(targetEndedCount, 0, 'target connection must stay pooled after exec finishes');
      assert.equal(client.getPooledConnectionCount(), 2);

      const out2 = await client.execCommand(target, 'id');
      assert.equal(out2.exitCode, 0);
      assert.equal(jumpCreatedCount, 1, 'second exec must reuse pooled bastion connection');
      assert.equal(targetEndedCount, 0, 'second exec must reuse pooled target connection');

      client.closeAll();
      assert.equal(jumpEnded, true, 'pooled bastion connection must close on closeAll()');
      assert.equal(targetEndedCount, 1, 'pooled target connection must close on closeAll()');
      assert.equal(client.getPooledConnectionCount(), 0);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('evicts pooled ProxyJump bastion on error/close and exposes keepalive, Win32 agent pipe, and tunnel/pool telemetry', async (t) => {
    const tmpDir = await createTempDir('lmcp-ssh-pool-');
    t.after(() => rm(tmpDir, { recursive: true, force: true }));
    const store = new SettingsStore(path.join(tmpDir, 'config.json'));
    /** @type {Array<Record<string, unknown>>} */
    const capturedConfigs = [];
    /** @type {any} */
    let lastJumpConn = null;

    const svc = new LocalSshService({ enabled: true, settingsStore: store });
    const jump = await svc.hostStore.upsertHost({ name: 'bastion2', hostname: '10.0.1.1', username: 'sam' });
    const target = await svc.hostStore.upsertHost({
      name: 'private2',
      hostname: '10.0.1.2',
      username: 'sam',
      proxyJump: 'bastion2',
    });
    await svc.hostStore.pinHostKey(jump.hostname, jump.port, 'SHA256:j2');
    await svc.hostStore.pinHostKey(target.hostname, target.port, 'SHA256:t2');

    const prevSock = process.env.SSH_AUTH_SOCK;
    delete process.env.SSH_AUTH_SOCK;
    try {
      const client = new ManagedSshClient({
        hostStore: svc.hostStore,
        platform: 'win32',
        pipeExists: (p) => p === '\\\\.\\pipe\\openssh-ssh-agent',
        clientFactory: () => {
          const ee = /** @type {any} */ (makeFakeSshClient());
          const origConnect = ee.connect;
          ee.connect = (/** @type {any} */ cfg) => {
            capturedConfigs.push(cfg);
            if (!cfg.sock) lastJumpConn = ee;
            origConnect(cfg);
          };
          return ee;
        },
      });

      const withPipe = await client._buildConnectConfig(jump);
      assert.equal(withPipe.config.agent, '\\\\.\\pipe\\openssh-ssh-agent');
      assert.equal(withPipe.config.keepaliveInterval, 15_000);
      assert.equal(withPipe.config.keepaliveCountMax, 3);

      const withoutPipeClient = new ManagedSshClient({
        hostStore: svc.hostStore,
        platform: 'win32',
        pipeExists: () => false,
      });
      const withoutPipe = await withoutPipeClient._buildConnectConfig(jump);
      assert.equal(withoutPipe.config.agent, undefined);
      assert.notEqual(withPipe.credFingerprint, withoutPipe.credFingerprint);

      // Concurrent target calls share pooled bastion + target connections.
      await Promise.all([client.execCommand(target, 'echo 1'), client.execCommand(target, 'echo 2')]);
      assert.equal(client.getPooledConnectionCount(), 2);
      assert.ok(capturedConfigs.every((c) => c.keepaliveInterval === 15_000 && c.keepaliveCountMax === 3));

      // Dropping bastion evicts both the bastion and dependent target connection from the pool.
      assert.ok(lastJumpConn);
      lastJumpConn.emit('close');
      assert.equal(client.getPooledConnectionCount(), 0);
    } finally {
      if (prevSock === undefined) delete process.env.SSH_AUTH_SOCK;
      else process.env.SSH_AUTH_SOCK = prevSock;
    }

    // Verify telemetry fields in buildPanelState, getHealth, and getStatus.
    const health = svc.getHealth();
    const status = svc.getStatus();
    assert.equal(health.details?.activeTunnelCount, 0);
    assert.deepEqual(health.details?.activeTunnels, []);
    assert.equal(health.details?.pooledConnectionCount, 0);
    assert.equal(status.details?.activeTunnelCount, 0);
    assert.deepEqual(status.details?.activeTunnels, []);
    assert.equal(status.details?.pooledConnectionCount, 0);

    const panelTool = /** @type {any} */ (svc)._tools.get('ssh_panel_state');
    assert.ok(panelTool);
    const panelState = /** @type {any} */ (await panelTool.handler({}, svc._buildToolContext({})));
    assert.equal(panelState.activeTunnelCount, 0);
    assert.deepEqual(panelState.activeTunnels, []);
    assert.equal(panelState.pooledConnectionCount, 0);
  });

  it('re-checks host authorisation after approval on ssh_exec (CODE-07)', async () => {
    const tmpDir = await createTempDir('lmcp-ssh-toctou-');
    try {
      const store = new SettingsStore(path.join(tmpDir, 'config.json'));
      await store.update({ services: /** @type {any} */ ({ ssh: { allowAiCommands: true } }) });
      /** @type {LocalSshService | null} */
      let svcRef = null;
      let hostId = '';
      const svc = new LocalSshService({
        enabled: true,
        settingsStore: store,
        approvalQueue: /** @type {any} */ ({
          requestApproval: async () => {
            await svcRef?.hostStore.upsertHost({
              id: hostId,
              name: 'box-toctou',
              hostname: '10.0.0.9',
              username: 'u',
              allowAiCommands: false,
            });
            return { approved: true };
          },
        }),
      });
      svcRef = svc;
      const host = await svc.hostStore.upsertHost({
        name: 'box-toctou',
        hostname: '10.0.0.9',
        username: 'u',
        allowAiCommands: true,
      });
      hostId = host.id;
      const execTool = /** @type {any} */ (svc)._tools.get('ssh_exec');
      const ctx = svc._buildToolContext({});
      await assert.rejects(() => execTool.handler({ host: 'box-toctou', command: 'id' }, ctx), /allowAiCommands/i);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects oversized ssh_upload_file before reading file contents (CODE-03)', async () => {
    const tmpDir = await createTempDir('lmcp-ssh-size-');
    try {
      const { mkdir, truncate, writeFile } = await import('node:fs/promises');
      const mountDir = path.join(tmpDir, 'mount');
      await mkdir(mountDir, { recursive: true });
      const bigFile = path.join(mountDir, 'big.bin');
      await writeFile(bigFile, Buffer.alloc(0));
      await truncate(bigFile, 11 * 1024 * 1024);

      const settings = new SettingsStore(path.join(tmpDir, 'config.json'));
      await settings.load();
      await settings.update({
        services: /** @type {any} */ ({
          ssh: {
            enabled: true,
            allowAiFiles: true,
          },
        }),
      });
      const fakeMounts = /** @type {any} */ ({
        resolvePath: async () => ({ absPath: bigFile, mount: { name: 'work', readOnly: false } }),
      });
      const svc = new LocalSshService({
        enabled: true,
        settingsStore: settings,
        approvalQueue: /** @type {any} */ ({ requestApproval: async () => ({ approved: true }) }),
        getFolderMounts: () => fakeMounts,
      });
      await svc.hostStore.upsertHost({
        name: 'box',
        hostname: '10.0.0.1',
        username: 'u',
        enabled: true,
        allowAiFiles: true,
      });
      const uploadTool = /** @type {any} */ (svc)._tools.get('ssh_upload_file');
      assert.ok(uploadTool);
      const ctx = svc._buildToolContext({});
      await assert.rejects(
        () =>
          uploadTool.handler({ host: 'box', mount: 'work', local_path: 'big.bin', remote_path: '/tmp/big.bin' }, ctx),
        /exceeds maximum SFTP transfer size/i
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('hardens ProxyJump: strips TOFU pin, rejects disabled jump host, times out forwardOut, and destroys sock on pre-ready error', async () => {
    const { createTempDir } = await import('../helpers/test-utils.js');
    const tmpDir = await createTempDir('lmcp-ssh-jump-hard-');
    const store = new SettingsStore(path.join(tmpDir, 'config.json'));
    const svc = new LocalSshService({ enabled: true, settingsStore: store });
    const jump = await svc.hostStore.upsertHost({
      name: 'bastion',
      hostname: '10.0.0.1',
      username: 'sam',
      enabled: false,
    });
    const target = await svc.hostStore.upsertHost({
      name: 'priv',
      hostname: '10.0.0.2',
      username: 'sam',
      proxyJump: 'bastion',
    });
    await svc.hostStore.pinHostKey(target.hostname, target.port, 'SHA256:t');

    const client = new ManagedSshClient({
      hostStore: svc.hostStore,
      clientFactory: () => makeFakeSshClient(),
    });
    // Disabled bastion rejected.
    await assert.rejects(() => client.execCommand(target, 'id'), /disabled/i);

    // Re-enable bastion without pinning -> testConnection with pinHostKey:true must NOT auto-pin bastion.
    await svc.hostStore.upsertHost({ ...jump, enabled: true });
    const unpinnedClient = new ManagedSshClient({
      hostStore: svc.hostStore,
      clientFactory: () => {
        const ee = new EventEmitter();
        /** @type {any} */ (ee).connect = (/** @type {any} */ cfg) => {
          setImmediate(() => {
            const ok = cfg.hostVerifier(Buffer.from('bastion-key'));
            if (!ok) ee.emit('error', new Error('host key rejected'));
            else ee.emit('ready');
          });
        };
        /** @type {any} */ (ee).end = () => {};
        return ee;
      },
    });
    const probe = await unpinnedClient.testConnection(target, { pinHostKey: true });
    assert.equal(probe.ok, false);
    assert.equal(probe.code, 'SSH_HOST_KEY_UNPINNED');
    assert.equal(svc.hostStore.getKnownHostKey(jump.hostname, jump.port), null);

    // Pin bastion, then simulate forwardOut timeout.
    await svc.hostStore.pinHostKey(jump.hostname, jump.port, 'SHA256:j');
    const timeoutClient = new ManagedSshClient({
      hostStore: svc.hostStore,
      clientFactory: () => {
        const ee = makeFakeSshClient();
        /** @type {any} */ (ee).forwardOut = () => {
          // Hang intentionally.
        };
        return ee;
      },
    });
    await assert.rejects(
      () => timeoutClient.execCommand(target, 'id', { timeoutMs: 1_000 }),
      /forwardOut .* timed out/i
    );

    // Verify forwarded sock is destroyed if target fails before ready.
    let sockDestroyed = false;
    let calls = 0;
    const destroyClient = new ManagedSshClient({
      hostStore: svc.hostStore,
      clientFactory: () => {
        calls += 1;
        if (calls === 1) {
          const jc = makeFakeSshClient();
          /** @type {any} */ (jc).forwardOut = (
            /** @type {any} */ _a,
            /** @type {any} */ _b,
            /** @type {any} */ _c,
            /** @type {any} */ _d,
            /** @type {any} */ cb
          ) => {
            const sock = new EventEmitter();
            /** @type {any} */ (sock).destroy = () => {
              sockDestroyed = true;
            };
            cb(null, sock);
          };
          return jc;
        }
        const tc = new EventEmitter();
        /** @type {any} */ (tc).connect = () => {
          setImmediate(() => tc.emit('error', new Error('target failed before ready')));
        };
        /** @type {any} */ (tc).end = () => {};
        return tc;
      },
    });
    await assert.rejects(() => destroyClient.execCommand(target, 'id'), /target failed before ready/i);
    assert.equal(sockDestroyed, true, 'forwarded socket must be destroyed on pre-ready failure');
  });

  it('decodes split multi-byte UTF-8 chunks via StringDecoder and honors AbortSignal on SFTP ops', async () => {
    const { createTempDir } = await import('../helpers/test-utils.js');
    const tmpDir = await createTempDir('lmcp-ssh-utf8-');
    const store = new SettingsStore(path.join(tmpDir, 'config.json'));
    const svc = new LocalSshService({ enabled: true, settingsStore: store });
    const host = await svc.hostStore.upsertHost({ name: 'utf8box', hostname: '10.0.0.5', username: 'u' });
    await svc.hostStore.pinHostKey(host.hostname, host.port, 'SHA256:u');

    const rocket = Buffer.from('🚀ok', 'utf8'); // 🚀 is 4 bytes: F0 9F 9A 80
    const errCh = Buffer.from('café', 'utf8'); // é is 2 bytes: C3 A9
    const client = new ManagedSshClient({
      hostStore: svc.hostStore,
      clientFactory: () =>
        makeFakeSshClient({
          onExec: (_cmd, stream) => {
            stream.emit('data', rocket.subarray(0, 2));
            stream.emit('data', rocket.subarray(2));
            /** @type {any} */ (stream).stderr.emit('data', errCh.subarray(0, 4));
            /** @type {any} */ (stream).stderr.emit('data', errCh.subarray(4));
            stream.emit('close', 0);
          },
        }),
    });
    const res = await client.execCommand(host, 'echo');
    assert.equal(res.stdout, '🚀ok');
    assert.equal(res.stderr, 'café');

    // Pre-aborted SFTP calls reject immediately.
    const preAborted = AbortSignal.abort(new Error('already aborted'));
    await assert.rejects(() => client.sftpListDir(host, '/', { signal: preAborted }), /aborted/i);
    await assert.rejects(() => client.sftpReadBytes(host, '/a', { signal: preAborted }), /aborted/i);
    await assert.rejects(() => client.sftpWriteFile(host, '/a', Buffer.from('x'), { signal: preAborted }), /aborted/i);

    // Mid-stream SFTP read abort destroys stream.
    let readDestroyed = false;
    const ac = new AbortController();
    const slowClient = new ManagedSshClient({
      hostStore: svc.hostStore,
      clientFactory: () => {
        const c = new EventEmitter();
        /** @type {any} */ (c).connect = () => setImmediate(() => c.emit('ready'));
        /** @type {any} */ (c).end = () => {};
        /** @type {any} */ (c).sftp = (/** @type {any} */ cb) =>
          cb(null, {
            createReadStream: () => {
              const s = new EventEmitter();
              /** @type {any} */ (s).destroy = () => {
                readDestroyed = true;
              };
              setImmediate(() => ac.abort());
              return s;
            },
          });
        return c;
      },
    });
    await assert.rejects(() => slowClient.sftpReadBytes(host, '/slow', { signal: ac.signal }), /aborted/i);
    assert.equal(readDestroyed, true);
  });

  it('re-validates mount readOnly right before ssh_download_file write and updates getStatus()/telemetry/summary cap', async () => {
    const { createTempDir } = await import('../helpers/test-utils.js');
    const { mkdir } = await import('node:fs/promises');
    const tmpDir = await createTempDir('lmcp-ssh-dl-toctou-');
    const mountDir = path.join(tmpDir, 'work');
    await mkdir(mountDir, { recursive: true });
    const store = new SettingsStore(path.join(tmpDir, 'config.json'));
    await store.update({
      services: /** @type {any} */ ({
        ssh: { allowAiCommands: true, allowAiFiles: true },
      }),
    });

    let folderReadOnly = false;
    /** @type {string | null} */
    let seenArgsSummary = null;
    const svc = new LocalSshService({
      enabled: true,
      settingsStore: store,
      approvalQueue: /** @type {any} */ ({
        requestApproval: async (/** @type {any} */ req) => {
          seenArgsSummary = req.argsSummary;
          return { approved: true, reason: 'ok' };
        },
      }),
      getFolderMounts: () =>
        new MountManager([{ name: 'work', rootPath: mountDir, readOnly: false, addedAt: new Date().toISOString() }]),
      getFolderReadOnly: () => folderReadOnly,
    });
    const host = await svc.hostStore.upsertHost({
      name: 'dlbox',
      hostname: '10.0.0.55',
      username: 'u',
      allowAiCommands: true,
      allowAiFiles: true,
    });
    await svc.hostStore.pinHostKey(host.hostname, host.port, 'SHA256:d');
    /** @type {any} */ (svc)._sshClient = {
      execCommand: async () => ({ exitCode: 0, stdout: 'ok', stderr: '', truncated: false, durationMs: 1 }),
      sftpReadBytes: async () => {
        // Flip global folder read-only during SFTP download!
        folderReadOnly = true;
        return { path: '/tmp/a', data: Buffer.from('secret'), bytesRead: 6, truncated: false };
      },
    };

    const dlTool = /** @type {any} */ (svc)._tools.get('ssh_download_file');
    const execTool = /** @type {any} */ (svc)._tools.get('ssh_exec');
    const ctx = svc._buildToolContext({});
    await assert.rejects(
      () => dlTool.handler({ host: 'dlbox', remote_path: '/tmp/a', mount: 'work', local_path: 'a.txt' }, ctx),
      /Read-Only/i
    );

    // Execute a command with a very long payload and verify 200-char approval summary cap + telemetry.
    await execTool.handler({ host: 'dlbox', command: 'echo ' + 'a'.repeat(500) }, ctx);
    assert.ok(seenArgsSummary && String(seenArgsSummary).length <= 200);
    assert.match(String(seenArgsSummary), /"host":"dlbox"/);

    const status = svc.getStatus();
    const health = svc.getHealth();
    assert.equal(status.totalRequests, 1);
    assert.equal(/** @type {any} */ (status.details?.telemetry)?.commandsExecuted, 1);
    assert.equal(/** @type {any} */ (status.details?.telemetry)?.totalRequests, 1);
    assert.equal(/** @type {any} */ (health.details?.telemetry)?.commandsExecuted, 1);
    assert.equal(/** @type {any} */ (health.details?.telemetry)?.totalRequests, 1);
    assert.equal(status.details?.hostCount, health.details?.hostCount);
  });

  it('Wave 1 SSH regressions: S-01 isSymlink/type, S-02 single-flight coalescing & abort, S-03 tunnel idle pin', async () => {
    const tmpDir = await createTempDir('lmcp-ssh-w1-');
    try {
      const store = new SettingsStore(path.join(tmpDir, 'config.json'));
      const svc = new LocalSshService({ enabled: true, settingsStore: store });
      const host = await svc.hostStore.upsertHost({
        name: 'poolbox',
        hostname: '10.0.0.66',
        username: 'deploy',
        allowAiCommands: true,
        allowAiFiles: true,
      });
      await svc.hostStore.pinHostKey(host.hostname, host.port, 'SHA256:p');

      // S-01: sftpListDir detects symlinks/dirs from both longname and POSIX attrs.mode.
      const s1Client = new ManagedSshClient({
        hostStore: svc.hostStore,
        clientFactory: () =>
          makeFakeSshClient({
            sftpDirEntries: [
              { filename: 'sym', longname: 'lrwxrwxrwx 1 u u 5 Jan 1 sym -> a', attrs: { size: 5, mtime: 1000 } },
              { filename: 'dir', longname: 'drwxr-xr-x 2 u u 4096 Jan 1 dir', attrs: { size: 4096, mtime: 1000 } },
              { filename: 'file', longname: '-rw-r--r-- 1 u u 10 Jan 1 file', attrs: { size: 10, mtime: 1000 } },
              // Mode-only fallback when longname is empty
              /** @type {any} */ ({
                filename: 'mode-sym',
                longname: '',
                attrs: { size: 0, mtime: 1000, mode: 0o120777 },
              }),
              /** @type {any} */ ({
                filename: 'mode-dir',
                longname: '',
                attrs: { size: 0, mtime: 1000, mode: 0o040755 },
              }),
            ],
          }),
      });
      const listed = await s1Client.sftpListDir(host, '/');
      assert.equal(listed.entries[0].isSymlink, true);
      assert.equal(listed.entries[0].type, 'symlink');
      assert.equal(listed.entries[1].isDirectory, true);
      assert.equal(listed.entries[1].type, 'dir');
      assert.equal(listed.entries[2].isDirectory, false);
      assert.equal(listed.entries[2].isSymlink, false);
      assert.equal(listed.entries[2].type, 'file');
      assert.equal(listed.entries[3].isSymlink, true);
      assert.equal(listed.entries[3].type, 'symlink');
      assert.equal(listed.entries[4].isDirectory, true);
      assert.equal(listed.entries[4].type, 'dir');
      s1Client.closeAll();

      // S-02: concurrent cold-pool calls coalesce to a single SSH connection.
      let factoryCalls = 0;
      /** @type {any[]} */
      const createdClients = [];
      const s2Client = new ManagedSshClient({
        hostStore: svc.hostStore,
        poolIdleMs: 120,
        clientFactory: () => {
          factoryCalls += 1;
          const c = new EventEmitter();
          /** @type {any} */ (c).connect = () => {
            setTimeout(() => c.emit('ready'), 30);
          };
          /** @type {any} */ (c).end = () => {
            /** @type {any} */ (c).ended = true;
            c.emit('close');
          };
          createdClients.push(c);
          return c;
        },
      });
      const results = await Promise.all([
        s2Client.withConnection(host, async () => 'r1'),
        s2Client.withConnection(host, async () => 'r2'),
        s2Client.withConnection(host, async () => 'r3'),
        s2Client.withConnection(host, async () => 'r4'),
      ]);
      assert.deepEqual(results, ['r1', 'r2', 'r3', 'r4']);
      assert.equal(factoryCalls, 1, 'concurrent cold-pool calls must share one SSH handshake');
      assert.equal(s2Client.getPooledConnectionCount(), 1);

      // S-03: active tunnel stream prevents idle eviction until stream closes.
      const tunnelStream = new EventEmitter();
      /** @type {any} */ (tunnelStream).destroyed = false;
      await s2Client.withConnection(host, async (conn) => {
        s2Client.trackTunnelStream(host.id, conn, tunnelStream);
      });
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(s2Client.getPooledConnectionCount(), 1, 'active tunnel must keep pooled SSH connection alive');
      tunnelStream.emit('close');
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(s2Client.getPooledConnectionCount(), 0, 'connection should evict after tunnel closes and idles out');

      // S-02 signal abort cancels pending handshake cleanly.
      const ac = new AbortController();
      let abortedConnEnded = false;
      const s2AbortClient = new ManagedSshClient({
        hostStore: svc.hostStore,
        clientFactory: () => {
          const c = new EventEmitter();
          /** @type {any} */ (c).connect = () => {
            // Never emits ready
          };
          /** @type {any} */ (c).end = () => {
            abortedConnEnded = true;
          };
          return c;
        },
      });
      const pendingPromise = s2AbortClient.withConnection(host, async () => 'nope', { signal: ac.signal });
      setTimeout(() => ac.abort(), 15);
      await assert.rejects(() => pendingPromise, /aborted/i);
      assert.equal(abortedConnEnded, true);
      s2AbortClient.closeAll();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
