// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import { createSshTools } from '../../src/local-ssh/tools.js';
import {
  ManagedSshClient,
  computeHostKeyFingerprint,
  isSshAuthFailureError,
  resolveDefaultAgentSock,
} from '../../src/local-ssh/ssh-client.js';
import { renderSshDashboardHtml } from '../../src/local-ssh/dashboard-view.js';

/**
 * Helper to create a fake ssh2 connection with configurable hooks.
 * @param {{
 *   connectBehavior?: 'ready' | 'error' | 'close' | 'auth-error',
 *   hostKey?: Buffer,
 *   execHandler?: (cmd: string, cb: Function) => void,
 *   sftpHandler?: (cb: Function) => void,
 *   forwardOutHandler?: (srcIp: string, srcPort: number, dstIp: string, dstPort: number, cb: Function) => void,
 * }} [opts]
 */
function makeFakeConn(opts = {}) {
  const conn = /** @type {any} */ (new EventEmitter());
  conn.ended = false;
  conn.end = () => {
    conn.ended = true;
    conn.emit('close');
  };
  conn.connect = (/** @type {any} */ cfg) => {
    setImmediate(() => {
      if (typeof cfg.hostVerifier === 'function' && opts.hostKey) {
        const ok = cfg.hostVerifier(opts.hostKey);
        if (!ok) {
          conn.emit('error', new Error('Host key rejected'));
          return;
        }
      }
      if (opts.connectBehavior === 'error') {
        conn.emit('error', new Error('Connection refused'));
      } else if (opts.connectBehavior === 'auth-error') {
        conn.emit('error', new Error('All configured authentication methods failed'));
      } else if (opts.connectBehavior === 'close') {
        conn.emit('close');
      } else {
        conn.emit('ready');
      }
    });
  };
  conn.exec = (/** @type {string} */ cmd, /** @type {Function} */ cb) => {
    if (opts.execHandler) {
      opts.execHandler(cmd, cb);
      return;
    }
    const stream = /** @type {any} */ (new EventEmitter());
    stream.stderr = new EventEmitter();
    stream.close = () => stream.emit('close', 0);
    stream.destroy = () => stream.emit('close', 0);
    setImmediate(() => {
      cb(null, stream);
      stream.emit('data', Buffer.from(`ok:${cmd}`));
      stream.emit('close', 0);
    });
  };
  conn.sftp = (/** @type {Function} */ cb) => {
    if (opts.sftpHandler) {
      opts.sftpHandler(cb);
      return;
    }
    const sftp = /** @type {any} */ (new EventEmitter());
    sftp.readdir = (/** @type {string} */ _p, /** @type {Function} */ rcb) => {
      setImmediate(() => rcb(null, []));
    };
    sftp.createReadStream = () => {
      const s = /** @type {any} */ (new EventEmitter());
      s.destroy = () => s.emit('close');
      setImmediate(() => {
        s.emit('data', Buffer.from('hello'));
        s.emit('close');
      });
      return s;
    };
    sftp.createWriteStream = () => {
      const s = /** @type {any} */ (new EventEmitter());
      s.destroy = () => s.emit('close');
      s.end = () => setImmediate(() => s.emit('close'));
      return s;
    };
    setImmediate(() => cb(null, sftp));
  };
  conn.forwardOut = (
    /** @type {string} */ a,
    /** @type {number} */ b,
    /** @type {string} */ c,
    /** @type {number} */ d,
    /** @type {Function} */ cb
  ) => {
    if (opts.forwardOutHandler) {
      opts.forwardOutHandler(a, b, c, d, cb);
      return;
    }
    const sock = /** @type {any} */ (new EventEmitter());
    sock.destroy = () => {};
    setImmediate(() => cb(null, sock));
  };
  return conn;
}

/**
 * Helper to create an in-memory hostStore mock for ssh-client tests.
 * @param {Array<Record<string, any>>} initialHosts
 */
function makeHostStoreStub(initialHosts = []) {
  /** @type {Map<string, { fingerprint: string, source: string }>} */
  const knownKeys = new Map();
  /** @type {Map<string, Record<string, string>>} */
  const secrets = new Map();
  const hosts = initialHosts;
  return {
    knownKeys,
    secrets,
    getSettings: () => ({
      allowAiCommands: true,
      allowAiFiles: true,
      defaultTimeoutMs: 5000,
      maxOutputBytes: 65536,
    }),
    resolveHost: (/** @type {string} */ ref) => hosts.find((h) => h.id === ref || h.name === ref) || null,
    listHosts: () => hosts,
    getHostSecrets: (/** @type {string} */ id) => secrets.get(id) || {},
    getKnownHostKey: (/** @type {string} */ host, /** @type {number} */ port) =>
      knownKeys.get(`${host}:${port}`) || null,
    pinHostKey: async (
      /** @type {string} */ host,
      /** @type {number} */ port,
      /** @type {string} */ fp,
      /** @type {string} */ source
    ) => {
      knownKeys.set(`${host}:${port}`, { fingerprint: fp, source });
    },
  };
}

describe('local-ssh tools.js branch coverage', () => {
  /**
   * Builds a configurable tool harness backed by a real temp dir for mount ops.
   * @param {string} rootDir
   */
  function buildHarness(rootDir) {
    const state = {
      readOnly: false,
      folderReadOnly: false,
      mountReadOnly: false,
      enforceRemote: true,
      allowAiCommands: true,
      allowAiFiles: true,
      hosts: [
        {
          id: 'h1',
          name: 'alpha',
          hostname: 'alpha.example',
          port: 22,
          enabled: true,
          allowAiCommands: true,
          allowAiFiles: true,
          allowRemoteMcp: false,
        },
        {
          id: 'h2',
          name: 'beta',
          hostname: 'beta.example',
          port: 22,
          enabled: true,
          allowAiCommands: true,
          allowAiFiles: true,
          allowRemoteMcp: true,
        },
        {
          id: 'h3',
          name: 'disabled',
          hostname: 'off.example',
          port: 22,
          enabled: false,
          allowAiCommands: false,
          allowAiFiles: false,
          allowRemoteMcp: false,
        },
      ],
      metrics: /** @type {string[]} */ ([]),
      tunnels: /** @type {Array<Record<string, unknown>>} */ ([]),
      hasMounts: true,
      hasTunnelMgr: true,
    };

    const hostStore = /** @type {any} */ ({
      getSettings: () => ({
        allowAiCommands: state.allowAiCommands,
        allowAiFiles: state.allowAiFiles,
        defaultTimeoutMs: 5000,
        maxOutputBytes: 65536,
      }),
      resolveHost: (/** @type {string} */ ref) => state.hosts.find((h) => h.id === ref || h.name === ref) || null,
      listHosts: () => state.hosts.filter((h) => h.enabled),
    });

    const client = /** @type {any} */ ({
      execCommand: async (/** @type {any} */ host, /** @type {string} */ cmd) => {
        if (host.id === 'h2' && cmd.includes('fail')) throw new Error('boom');
        return { exitCode: 0, stdout: `ran:${cmd}`, stderr: '', truncated: false, durationMs: 1 };
      },
      sftpReadFile: async (/** @type {any} */ _host, /** @type {string} */ p) => {
        if (p.includes('err')) throw new Error('read failed');
        return { path: p, content: 'content-123', bytesRead: 11, truncated: false };
      },
      sftpReadBytes: async (/** @type {any} */ _host, /** @type {string} */ p) => {
        if (p.includes('huge')) {
          return { path: p, data: Buffer.alloc(1), bytesRead: 1, truncated: true };
        }
        return { path: p, data: Buffer.from('bytes-abc'), bytesRead: 9, truncated: false };
      },
      sftpWriteFile: async (/** @type {any} */ _host, /** @type {string} */ p, /** @type {Buffer} */ data) => ({
        path: p,
        bytesWritten: data.length,
      }),
      sftpListDir: async (/** @type {any} */ _host, /** @type {string} */ p) => {
        if (p === '/remote-sync') {
          return {
            path: p,
            entries: [
              { filename: 'ok.txt', isDirectory: false, isSymlink: false, type: 'file', size: 9 },
              { filename: '.env', isDirectory: false, isSymlink: false, type: 'file', size: 12 },
              { filename: 'link', isDirectory: false, isSymlink: true, type: 'symlink', size: 0 },
              { filename: 'node_modules', isDirectory: true, isSymlink: false, type: 'dir', size: 0 },
              { filename: 'sub', isDirectory: true, isSymlink: false, type: 'dir', size: 0 },
            ],
            truncated: false,
          };
        }
        return {
          path: p,
          entries: [{ filename: 'a.txt', isDirectory: false, isSymlink: false, type: 'file', size: 5 }],
          truncated: false,
        };
      },
    });

    const mounts = /** @type {any} */ ({
      resolvePath: async (/** @type {{ mount: string, path: string }} */ req) => ({
        absPath: path.resolve(rootDir, req.path),
        mount: { name: req.mount, readOnly: state.mountReadOnly },
      }),
      verifyWithinMount: async () => {},
    });

    const tunnelMgr = /** @type {any} */ ({
      openTunnel: async (/** @type {any} */ opts) => {
        const entry = { tunnelId: 't1', ...opts, localPort: opts.localPort || 55555 };
        state.tunnels.push(entry);
        return entry;
      },
      listTunnels: () => state.tunnels,
      closeTunnel: async (/** @type {string} */ id) => {
        const idx = state.tunnels.findIndex((t) => t.tunnelId === id);
        if (idx === -1) return false;
        state.tunnels.splice(idx, 1);
        return true;
      },
    });

    const tools = createSshTools({
      getHostStore: () => hostStore,
      getClient: () => client,
      getTunnelManager: () => (state.hasTunnelMgr ? tunnelMgr : /** @type {any} */ (undefined)),
      getReadOnly: () => state.readOnly,
      isEnforceRemoteTargetOptIn: () => state.enforceRemote,
      getFolderMounts: () => (state.hasMounts ? mounts : null),
      getFolderReadOnly: () => state.folderReadOnly,
      onMetric: (m) => state.metrics.push(m),
    });

    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    /**
     * @param {string} name
     * @param {Record<string, unknown>} args
     * @param {any} ctx
     * @returns {Promise<any>}
     */
    const call = async (name, args, ctx) => {
      const tool = byName.get(name);
      if (!tool) throw new Error(`Missing tool ${name}`);
      return tool.handler(args, ctx);
    };
    return { state, client, byName, call };
  }

  it('covers list, exec, exec_batch, read_file, list_dir, and read_batch guards', async (t) => {
    const dir = await createTempDir('lmcp-ssh-tools-', t);
    const { state, call } = buildHarness(dir);
    const ctx = /** @type {any} */ ({ isRemoteClient: false, requireApproval: async () => {} });

    const listed = await call('ssh_list_hosts', { group: 'prod', tag: 'web' }, ctx);
    assert.equal(listed.hosts.length, 2);

    // Unknown / disabled / remote opt-in / read-only / disabled flags
    await assert.rejects(() => call('ssh_exec', { host: 'nope', command: 'id' }, ctx), /not found/);
    await assert.rejects(() => call('ssh_exec', { host: 'disabled', command: 'id' }, ctx), /disabled/);
    await assert.rejects(
      () => call('ssh_exec', { host: 'alpha', command: 'id' }, { ...ctx, isRemoteClient: true }),
      /Remote MCP/
    );

    state.readOnly = true;
    await assert.rejects(() => call('ssh_exec', { host: 'alpha', command: 'id' }, ctx), /Read-Only/);
    state.readOnly = false;

    state.allowAiCommands = false;
    await assert.rejects(() => call('ssh_exec', { host: 'alpha', command: 'id' }, ctx), /disabled/);
    state.allowAiFiles = false;
    await assert.rejects(
      () => call('ssh_read_file', { host: 'alpha', remote_path: '/etc/hosts' }, ctx),
      /read access is disabled/
    );
    state.allowAiCommands = true;
    state.allowAiFiles = true;

    const execOk = await call('ssh_exec', { host: 'alpha', command: 'uptime', timeout_ms: 2000 }, ctx);
    assert.equal(execOk.stdout, 'ran:uptime');

    const batchRes = await call(
      'ssh_exec_batch',
      { hosts: ['alpha', 'beta'], command: 'fail-cmd', concurrency: 2 },
      ctx
    );
    assert.equal(batchRes.ok, false);
    assert.equal(batchRes.succeeded, 1);
    assert.equal(batchRes.failed, 1);

    const rf = await call('ssh_read_file', { host: 'alpha', remote_path: '/a', max_bytes: 512 }, ctx);
    assert.equal(rf.content, 'content-123');
    const ld = await call('ssh_list_dir', { host: 'alpha', remote_path: '/var' }, ctx);
    assert.equal(ld.entries.length, 1);

    // read_batch: empty error, partial error, budget ok
    await assert.rejects(() => call('ssh_read_batch', { host: 'alpha', paths: [] }, ctx), /non-empty/);
    const rb = await call(
      'ssh_read_batch',
      { host: 'alpha', paths: ['/good.txt', '/err.txt'], max_total_bytes: 4096 },
      ctx
    );
    assert.equal(rb.count, 2);
    assert.ok(rb.files.some((/** @type {any} */ f) => f.path === '/good.txt' && f.ok === true));
    assert.ok(rb.files.some((/** @type {any} */ f) => f.path === '/err.txt' && f.ok === false));
  });

  it('covers upload, download, tunnels, remote_fs, and sync_dir branches', async (t) => {
    const dir = await createTempDir('lmcp-ssh-fs-', t);
    const { state, client, call } = buildHarness(dir);
    const ctx = /** @type {any} */ ({ isRemoteClient: false, requireApproval: async () => {} });

    const upFile = path.join(dir, 'up.txt');
    await writeFile(upFile, 'upload-payload', 'utf8');
    await mkdir(path.join(dir, 'subdir'), { recursive: true });

    // Upload guards & success
    state.readOnly = true;
    await assert.rejects(
      () => call('ssh_upload_file', { host: 'alpha', mount: 'm', local_path: 'up.txt', remote_path: '/r' }, ctx),
      /Read-Only/
    );
    state.readOnly = false;
    state.allowAiFiles = false;
    await assert.rejects(
      () => call('ssh_upload_file', { host: 'alpha', mount: 'm', local_path: 'up.txt', remote_path: '/r' }, ctx),
      /disabled/
    );
    state.allowAiFiles = true;
    state.hasMounts = false;
    await assert.rejects(
      () => call('ssh_upload_file', { host: 'alpha', mount: 'm', local_path: 'up.txt', remote_path: '/r' }, ctx),
      /mounts are required/
    );
    state.hasMounts = true;
    await assert.rejects(
      () => call('ssh_upload_file', { host: 'alpha', mount: 'm', local_path: 'subdir', remote_path: '/r' }, ctx),
      /regular file/
    );
    const upOk = await call(
      'ssh_upload_file',
      { host: 'alpha', mount: 'm', local_path: 'up.txt', remote_path: '/tmp/up.txt' },
      ctx
    );
    assert.equal(upOk.ok, true);
    assert.equal(upOk.bytesWritten, 14);

    // Download guards & success (including truncated error and fallback sftpReadFile)
    state.folderReadOnly = true;
    await assert.rejects(
      () => call('ssh_download_file', { host: 'alpha', remote_path: '/a', mount: 'm', local_path: 'dl.txt' }, ctx),
      /Read-Only/
    );
    state.folderReadOnly = false;
    state.mountReadOnly = true;
    await assert.rejects(
      () => call('ssh_download_file', { host: 'alpha', remote_path: '/a', mount: 'm', local_path: 'dl.txt' }, ctx),
      /read-only/
    );
    state.mountReadOnly = false;
    await assert.rejects(
      () => call('ssh_download_file', { host: 'alpha', remote_path: '/huge', mount: 'm', local_path: 'dl.txt' }, ctx),
      /exceeds maximum/
    );
    const dlOk = await call(
      'ssh_download_file',
      { host: 'alpha', remote_path: '/a', mount: 'm', local_path: 'dl.txt' },
      ctx
    );
    assert.equal(dlOk.bytesWritten, 9);
    assert.equal(await readFile(path.join(dir, 'dl.txt'), 'utf8'), 'bytes-abc');

    const origReadBytes = client.sftpReadBytes;
    client.sftpReadBytes = undefined;
    const dlFallback = await call(
      'ssh_download_file',
      { host: 'alpha', remote_path: '/a', mount: 'm', local_path: 'dl2.txt' },
      ctx
    );
    assert.equal(dlFallback.bytesWritten, 11);
    client.sftpReadBytes = origReadBytes;

    // Tunnels
    state.readOnly = true;
    await assert.rejects(() => call('ssh_tunnel_open', { host: 'alpha', remote_port: 5432 }, ctx), /Read-Only/);
    state.readOnly = false;
    state.hasTunnelMgr = false;
    await assert.rejects(() => call('ssh_tunnel_open', { host: 'alpha', remote_port: 5432 }, ctx), /not configured/);
    const emptyTunnels = await call('ssh_tunnel_list', {}, ctx);
    assert.equal(emptyTunnels.count, 0);
    state.hasTunnelMgr = true;

    await assert.rejects(() => call('ssh_tunnel_open', { host: 'alpha', remote_port: 5432 }, {}), /approval queue/);
    const tun = await call('ssh_tunnel_open', { host: 'alpha', remote_port: 5432, local_port: 0 }, ctx);
    assert.equal(tun.tunnelId, 't1');
    assert.equal((await call('ssh_tunnel_list', {}, ctx)).count, 1);
    await assert.rejects(() => call('ssh_tunnel_close', { tunnel_id: '' }, ctx), /required/);
    assert.equal((await call('ssh_tunnel_close', { tunnel_id: 't1' }, ctx)).closed, true);

    // remote_fs
    await assert.rejects(
      () => call('ssh_remote_fs', { host: 'alpha', action: 'chmod', remote_path: '/a' }, ctx),
      /action must be/
    );
    state.readOnly = true;
    await assert.rejects(
      () => call('ssh_remote_fs', { host: 'alpha', action: 'rm', remote_path: '/tmp/x' }, ctx),
      /Read-Only/
    );
    state.readOnly = false;
    await assert.rejects(() => call('ssh_remote_fs', { host: 'alpha', action: 'rm', remote_path: '/' }, ctx), /root/);
    await assert.rejects(
      () => call('ssh_remote_fs', { host: 'alpha', action: 'rm', remote_path: '/tmp/../etc' }, ctx),
      /\.\./
    );
    await assert.rejects(
      () => call('ssh_remote_fs', { host: 'alpha', action: 'stat', remote_path: 'bad\npath' }, ctx),
      /control/
    );
    await assert.rejects(
      () => call('ssh_remote_fs', { host: 'alpha', action: 'mkdir', remote_path: '/tmp/d' }, {}),
      /approval queue/
    );

    assert.equal((await call('ssh_remote_fs', { host: 'alpha', action: 'stat', remote_path: '/a' }, ctx)).ok, true);
    assert.equal(
      (await call('ssh_remote_fs', { host: 'alpha', action: 'tail', remote_path: '/a', lines: 10 }, ctx)).ok,
      true
    );
    assert.equal(
      (await call('ssh_remote_fs', { host: 'alpha', action: 'mkdir', remote_path: '/tmp/d' }, ctx)).ok,
      true
    );
    assert.equal(
      (
        await call(
          'ssh_remote_fs',
          { host: 'alpha', action: 'rename', remote_path: '/tmp/a', dest_path: '/tmp/b' },
          ctx
        )
      ).ok,
      true
    );

    // sync_dir upload + download (dryRun + live)
    const syncUpDir = path.join(dir, 'sync-up');
    await mkdir(path.join(syncUpDir, 'nested'), { recursive: true });
    await writeFile(path.join(syncUpDir, 'nested', 'hello.txt'), 'hi', 'utf8');
    await writeFile(path.join(syncUpDir, '.env'), 'SECRET=1', 'utf8');
    await symlink(path.join(syncUpDir, 'nested', 'hello.txt'), path.join(syncUpDir, 'sym.txt')).catch(() => {});

    const dryUp = await call(
      'ssh_sync_dir',
      { host: 'alpha', mount: 'm', local_dir: 'sync-up', remote_dir: '/up', direction: 'upload', dry_run: true },
      ctx
    );
    assert.equal(dryUp.dryRun, true);
    assert.ok(dryUp.skippedSecrets.includes('.env'));

    const liveUp = await call(
      'ssh_sync_dir',
      { host: 'alpha', mount: 'm', local_dir: 'sync-up', remote_dir: '/up', direction: 'upload', dry_run: false },
      ctx
    );
    assert.equal(liveUp.fileCount, 1);

    const syncDlDir = path.join(dir, 'sync-dl');
    await mkdir(syncDlDir, { recursive: true });
    const dryDl = await call(
      'ssh_sync_dir',
      {
        host: 'alpha',
        mount: 'm',
        local_dir: 'sync-dl',
        remote_dir: '/remote-sync',
        direction: 'download',
        dry_run: true,
      },
      ctx
    );
    assert.ok(dryDl.skippedSecrets.includes('.env'));
    const liveDl = await call(
      'ssh_sync_dir',
      {
        host: 'alpha',
        mount: 'm',
        local_dir: 'sync-dl',
        remote_dir: '/remote-sync',
        direction: 'download',
        dry_run: false,
      },
      ctx
    );
    assert.ok(liveDl.fileCount >= 1);
  });
});

describe('local-ssh ssh-client.js branch coverage', () => {
  it('covers standalone helpers (agent sock, fingerprint, auth failure matcher)', () => {
    assert.equal(resolveDefaultAgentSock({ env: { SSH_AUTH_SOCK: '/tmp/agent.sock' } }), '/tmp/agent.sock');
    assert.equal(
      resolveDefaultAgentSock({ env: {}, platform: 'win32', pipeExists: () => true }),
      '\\\\.\\pipe\\openssh-ssh-agent'
    );
    assert.equal(
      resolveDefaultAgentSock({
        env: {},
        platform: 'win32',
        pipeExists: () => {
          throw new Error('stat failed');
        },
      }),
      undefined
    );
    assert.equal(resolveDefaultAgentSock({ env: {}, platform: 'linux' }), undefined);

    const fp1 = computeHostKeyFingerprint(Buffer.from('abc'));
    const fp2 = computeHostKeyFingerprint('616263');
    const fp3 = computeHostKeyFingerprint(new Uint8Array([97, 98, 99]));
    assert.equal(fp1, fp2);
    assert.equal(fp1, fp3);
    assert.match(fp1, /^SHA256:/);

    assert.equal(isSshAuthFailureError(new Error('Permission denied')), true);
    assert.equal(isSshAuthFailureError('invalid private key'), true);
    assert.equal(isSshAuthFailureError(new Error('network timeout')), false);
  });

  it('covers pooling, host-key verification, ProxyJump, auth cooldown, and cleanup', async () => {
    const keyBuf = Buffer.from('server-key-1');
    const fp = computeHostKeyFingerprint(keyBuf);
    const otherKey = Buffer.from('server-key-2');
    const hostA = { id: 'a', name: 'a', hostname: 'a.test', port: 22, enabled: true };
    const hostB = { id: 'b', name: 'b', hostname: 'b.test', port: 22, enabled: true, proxyJump: 'a' };
    const hostBadCmd = { id: 'c', name: 'c', hostname: 'c.test', port: 22, proxyCommand: 'nc %h %p' };
    const store = makeHostStoreStub([hostA, hostB, hostBadCmd]);

    /** @type {Array<{ op: string, id: string }>} */
    const cooldownEvents = [];
    const authCooldown = /** @type {any} */ ({
      assertNotBlocked: () => {},
      recordAuthFailure: (/** @type {string} */ _svc, /** @type {string} */ id) =>
        cooldownEvents.push({ op: 'fail', id }),
      clearTarget: (/** @type {string} */ _svc, /** @type {string} */ id) => cooldownEvents.push({ op: 'clear', id }),
    });

    let currentKey = keyBuf;
    let behavior = /** @type {'ready' | 'error' | 'close' | 'auth-error'} */ ('ready');
    const client = new ManagedSshClient({
      hostStore: /** @type {any} */ (store),
      authCooldown,
      poolIdleMs: 120,
      clientFactory: () => makeFakeConn({ hostKey: currentKey, connectBehavior: behavior }),
    });

    // ProxyCommand without approval
    await assert.rejects(() => client.withConnection(/** @type {any} */ (hostBadCmd), async () => {}), /ProxyCommand/);

    // testConnection unpinned -> needsPin: true
    const unpinnedRes = await client.testConnection(/** @type {any} */ (hostA), { pinHostKey: false });
    assert.equal(unpinnedRes.ok, false);
    assert.equal(unpinnedRes.needsPin, true);

    // testConnection with TOFU pin
    const pinnedRes = await client.testConnection(/** @type {any} */ (hostA), { pinHostKey: true });
    assert.equal(pinnedRes.ok, true);
    assert.equal(pinnedRes.fingerprint, fp);

    // Pool reuse
    await client.execCommand(/** @type {any} */ (hostA), 'echo 1');
    assert.equal(client.getPooledConnectionCount(), 1);
    await client.execCommand(/** @type {any} */ (hostA), 'echo 2');
    assert.equal(client.getPooledConnectionCount(), 1);

    // Auth failure records cooldown
    behavior = 'auth-error';
    client.evictHost('a');
    await assert.rejects(() => client.execCommand(/** @type {any} */ (hostA), 'id'), /authentication methods failed/i);
    assert.ok(cooldownEvents.some((e) => e.op === 'fail' && e.id === 'a'));

    // Host key mismatch
    behavior = 'ready';
    currentKey = otherKey;
    const mismatchRes = await client.testConnection(/** @type {any} */ (hostA), { pinHostKey: true });
    assert.equal(mismatchRes.ok, false);
    assert.equal(mismatchRes.code, 'SSH_HOST_KEY_MISMATCH');

    // ProxyJump depth guard & success
    currentKey = keyBuf;
    await store.pinHostKey('b.test', 22, fp, 'ssh');
    await assert.rejects(
      () => client.withConnection(/** @type {any} */ (hostB), async () => {}, { _depth: 4 }),
      /depth/
    );
    const jumpOut = await client.execCommand(/** @type {any} */ (hostB), 'whoami');
    assert.equal(jumpOut.stdout, 'ok:whoami');

    // Eviction & closeAll
    client.closeAll();
    assert.equal(client.getPooledConnectionCount(), 0);
  });

  it('covers exec/SFTP abort, error, and truncation paths', async () => {
    const keyBuf = Buffer.from('k');
    const hostA = { id: 'a', name: 'a', hostname: 'a.test', port: 22, enabled: true };
    const store = makeHostStoreStub([hostA]);
    await store.pinHostKey('a.test', 22, computeHostKeyFingerprint(keyBuf), 'ssh');

    const client = new ManagedSshClient({
      hostStore: /** @type {any} */ (store),
      clientFactory: () =>
        makeFakeConn({
          hostKey: keyBuf,
          execHandler: (cmd, cb) => {
            if (cmd === 'exec-err') {
              setImmediate(() => cb(new Error('exec boom')));
              return;
            }
            const stream = /** @type {any} */ (new EventEmitter());
            stream.stderr = new EventEmitter();
            stream.close = () => stream.emit('close', 0);
            stream.destroy = () => stream.emit('close', 0);
            setImmediate(() => {
              cb(null, stream);
              if (cmd === 'big') {
                stream.emit('data', Buffer.alloc(2048, 'x'));
              } else {
                stream.emit('error', new Error('stream boom'));
              }
            });
          },
          sftpHandler: (cb) => {
            const sftp = /** @type {any} */ (new EventEmitter());
            sftp.readdir = (/** @type {string} */ _p, /** @type {Function} */ rcb) => {
              const items = Array.from({ length: 505 }, (_, i) => ({
                filename: `f${i}`,
                attrs: { size: i, mtime: 1700000000 },
                longname: i === 0 ? 'drwxr-xr-x' : '-rw-r--r--',
              }));
              setImmediate(() => rcb(null, items));
            };
            sftp.createReadStream = () => {
              const s = /** @type {any} */ (new EventEmitter());
              s.destroy = () => s.emit('close');
              setImmediate(() => {
                s.emit('data', Buffer.alloc(1024, 'y'));
              });
              return s;
            };
            sftp.createWriteStream = () => {
              const s = /** @type {any} */ (new EventEmitter());
              s.destroy = () => s.emit('close');
              s.end = () => setImmediate(() => s.emit('error', new Error('write boom')));
              return s;
            };
            setImmediate(() => cb(null, sftp));
          },
        }),
    });

    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => client.execCommand(/** @type {any} */ (hostA), 'id', { signal: ac.signal }), /aborted/);
    await assert.rejects(() => client.sftpListDir(/** @type {any} */ (hostA), '/', { signal: ac.signal }), /aborted/);
    await assert.rejects(
      () => client.sftpReadBytes(/** @type {any} */ (hostA), '/f', { signal: ac.signal }),
      /aborted/
    );
    await assert.rejects(
      () => client.sftpWriteFile(/** @type {any} */ (hostA), '/f', Buffer.from('x'), { signal: ac.signal }),
      /aborted/
    );

    await assert.rejects(() => client.execCommand(/** @type {any} */ (hostA), 'exec-err'), /exec boom/);
    await assert.rejects(() => client.execCommand(/** @type {any} */ (hostA), 'stream-err'), /stream boom/);

    const truncExec = await client.execCommand(/** @type {any} */ (hostA), 'big', { maxBytes: 1024 });
    assert.equal(truncExec.truncated, true);

    const dirList = await client.sftpListDir(/** @type {any} */ (hostA), '/');
    assert.equal(dirList.truncated, true);
    assert.equal(dirList.entries.length, 500);
    assert.equal(dirList.entries[0].isDirectory, true);

    const readTrunc = await client.sftpReadBytes(/** @type {any} */ (hostA), '/big', { maxBytes: 256 });
    assert.equal(readTrunc.truncated, true);
    assert.equal(readTrunc.bytesRead, 256);

    await assert.rejects(
      () => client.sftpWriteFile(/** @type {any} */ (hostA), '/f', Buffer.from('abc')),
      /write boom/
    );

    client.closeAll();
  });
});

describe('local-ssh dashboard-view.js branch coverage', () => {
  it('renders empty, populated, read-only, paused, disabled, and error states', () => {
    const emptyHtml = renderSshDashboardHtml({
      services: [{ id: 'ssh', label: 'Local SSH', state: 'running', enabled: true }],
      hosts: [],
      tools: [],
    });
    assert.match(emptyHtml, /No SSH hosts configured yet/);

    const fullHtml = renderSshDashboardHtml({
      services: [{ id: 'ssh', label: 'Local SSH', state: 'error', enabled: true, lastError: 'Boom' }],
      paused: true,
      globalReadOnly: true,
      openApiEnabled: true,
      urls: { openApiUrl: 'http://127.0.0.1:4321/api/ssh/openapi.json' },
      settings: { allowAiCommands: true, allowAiFiles: true, disabledTools: ['ssh_exec'] },
      hosts: [
        {
          id: 'h1',
          name: 'prod-1',
          hostname: '10.0.0.1',
          port: 2222,
          username: 'admin',
          group: 'prod',
          proxyJump: 'bastion',
          knownHostPinned: true,
          knownHostFingerprint: 'SHA256:abc',
          enabled: true,
          allowAiCommands: true,
          allowAiFiles: true,
          allowRemoteMcp: true,
          source: 'ssh-config',
        },
        {
          id: 'h2',
          name: 'dev-off',
          hostname: '10.0.0.2',
          enabled: false,
          knownHostPinned: false,
          allowAiCommands: false,
          allowAiFiles: false,
          allowRemoteMcp: false,
        },
      ],
      tools: [
        { name: 'ssh_list_hosts', category: 'read', description: 'List hosts' },
        { name: 'ssh_exec', category: 'exec', description: 'Exec cmd' },
      ],
      telemetry: {
        totalRequests: 12,
        sampleCount: 4,
        p50Ms: 10,
        p95Ms: 42,
        commandsExecuted: 5,
        sftpReads: 3,
        sftpWrites: 2,
      },
      auditEntries: [{ tool: 'ssh_exec', ok: true, durationMs: 15, timestamp: '2026-01-01T00:00:00Z' }],
    });
    assert.match(fullHtml, /prod-1/);
    assert.match(fullHtml, /dev-off/);
    assert.match(fullHtml, /Key Pinned/);
    assert.match(fullHtml, /Unpinned/);
    assert.match(fullHtml, /via bastion/);
    assert.match(fullHtml, /READ-ONLY/);

    const disabledHtml = renderSshDashboardHtml({
      services: [{ id: 'ssh', label: 'Local SSH', state: 'stopped', enabled: false }],
      enabled: false,
      settings: { enabled: false },
      hosts: [],
      tools: [],
    });
    assert.match(disabledHtml, /DISABLED/);
  });
});
