// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { LocalSshService } from '../../src/local-ssh/service.js';
import { ManagedSshClient } from '../../src/local-ssh/ssh-client.js';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { SettingsStore } from '../../src/shared/settings-store.js';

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
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-ssh-sec-'));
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
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-ssh-appr-'));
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
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-ssh-rem-'));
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
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-ssh-bin-'));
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
          { host: 'filesrv', remotePath: '/tmp/logo.png', mount: 'work', localPath: 'logo.png' },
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

  it('keeps ProxyJump connection alive until target exec finishes, then closes both', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-ssh-jump-'));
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
      let targetEnded = false;
      let callCount = 0;

      const client = new ManagedSshClient({
        hostStore: svc.hostStore,
        clientFactory: () => {
          callCount += 1;
          if (callCount === 1) {
            return makeFakeSshClient({ onEnd: () => (jumpEnded = true) });
          }
          return makeFakeSshClient({
            onExec: (_cmd, stream) => {
              jumpEndedDuringTargetExec = jumpEnded;
              stream.emit('data', Buffer.from('from-private'));
              stream.emit('close', 0);
            },
            onEnd: () => (targetEnded = true),
          });
        },
      });

      const out = await client.execCommand(target, 'whoami');
      assert.equal(out.exitCode, 0);
      assert.equal(out.stdout, 'from-private');
      assert.equal(jumpEndedDuringTargetExec, false, 'jump connection must remain open while target exec runs');
      assert.equal(jumpEnded, true, 'jump connection must close after target exec finishes');
      assert.equal(targetEnded, true, 'target connection must close after exec finishes');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('re-checks host authorisation after approval on ssh_exec (CODE-07)', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-ssh-toctou-'));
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
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-ssh-size-'));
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
        () => uploadTool.handler({ host: 'box', mount: 'work', localPath: 'big.bin', remotePath: '/tmp/big.bin' }, ctx),
        /exceeds maximum SFTP transfer size/i
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
