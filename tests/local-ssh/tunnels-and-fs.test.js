// @ts-check
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { LocalSshService } from '../../src/local-ssh/service.js';
import { SshTunnelManager } from '../../src/local-ssh/tunnel-manager.js';
import { createTempDir } from '../helpers/test-utils.js';

const AUTO_APPROVE = /** @type {any} */ ({ requestApproval: async () => ({ approved: true }) });

test('Phase 7: SshTunnelManager enforces 127.0.0.1 bind, max cap & clean shutdown teardown', async () => {
  const tm = new SshTunnelManager({ maxTunnels: 2 });
  await assert.rejects(
    () => tm.openTunnel({ hostId: 'h1', hostName: 'prod', remotePort: 5432, localHost: '0.0.0.0' }),
    /only bind to 127\.0\.0\.1/
  );
  const t1 = await tm.openTunnel({ hostId: 'h1', hostName: 'prod', remotePort: 5432 });
  assert.equal(t1.localHost, '127.0.0.1');
  assert.ok(t1.localPort > 0);
  const t2 = await tm.openTunnel({ hostId: 'h1', hostName: 'prod', remotePort: 6379 });
  assert.equal(tm.listTunnels().length, 2);

  await assert.rejects(
    () => tm.openTunnel({ hostId: 'h1', hostName: 'prod', remotePort: 3306 }),
    /Maximum concurrent SSH tunnels/
  );

  assert.equal(await tm.closeTunnel(t1.tunnelId), true);
  assert.equal(tm.listTunnels().length, 1);
  await tm.closeAll();
  assert.equal(tm.listTunnels().length, 0);
  assert.ok(t2.tunnelId);
});

test('Phase 7: ssh_remote_fs root-rm guard, ssh_read_batch byte cap & ssh_sync_dir dryRun + Secret Guard', async () => {
  const dir = await createTempDir('lmcp-p7-ssh-');
  try {
    writeFileSync(path.join(dir, 'deploy.sh'), 'echo hi\n', 'utf8');
    writeFileSync(path.join(dir, '.env'), 'SECRET=1\n', 'utf8');
    const mounts = new MountManager([
      { name: 'ws', rootPath: dir, readOnly: false, addedAt: new Date().toISOString() },
    ]);

    const mockHost = {
      id: 'h1',
      name: 'prod-1',
      enabled: true,
      allowAiCommands: true,
      allowAiFiles: true,
      allowCommands: true,
      allowFileTransfer: true,
      allowRemoteMcp: false,
    };
    const mockHostStore = /** @type {any} */ ({
      getSettings: () => ({ enabled: true, allowAiCommands: true, allowAiFiles: true, hosts: [mockHost] }),
      resolveHost: (/** @type {string} */ ref) => (ref === 'h1' || ref === 'prod-1' ? mockHost : null),
      listPublic: () => [mockHost],
    });
    const mockClient = /** @type {any} */ ({
      execCommand: async (/** @type {string} */ _id, /** @type {string} */ cmd) => ({
        exitCode: 0,
        stdout: `ran: ${cmd}`,
        stderr: '',
      }),
      sftpReadFile: async (/** @type {string} */ _id, /** @type {string} */ p) => ({
        path: p,
        content: 'A'.repeat(2048),
        bytesRead: 2048,
      }),
      sftpWriteFile: async () => ({ ok: true }),
    });

    const svc = new LocalSshService({
      enabled: true,
      hostStore: mockHostStore,
      sshClient: mockClient,
      getFolderMounts: () => mounts,
      approvalQueue: AUTO_APPROVE,
    });
    await svc.start();
    const auth = { scopes: ['ssh:read', 'ssh:exec', 'ssh:write'], isLocalhost: true };

    // Root rm is blocked
    await assert.rejects(
      () => svc.callTool('ssh_remote_fs', { host: 'h1', action: 'rm', remote_path: '/' }, auth),
      /remote root/i
    );

    // Tail works
    const tailRes = /** @type {any} */ (
      await svc.callTool(
        'ssh_remote_fs',
        { host: 'h1', action: 'tail', remote_path: '/var/log/app.log', lines: 10 },
        auth
      )
    );
    assert.equal(tailRes.ok, true);
    assert.match(tailRes.output, /tail -n 10/);

    // Batch read respects byte cap
    const batchRes = /** @type {any} */ (
      await svc.callTool('ssh_read_batch', { host: 'h1', paths: ['/a', '/b', '/c'], max_total_bytes: 2048 }, auth)
    );
    assert.equal(batchRes.ok, true);
    assert.ok(batchRes.totalBytes <= 2048);

    // Sync dir dryRun excludes .env via Secret Guard
    const syncRes = /** @type {any} */ (
      await svc.callTool(
        'ssh_sync_dir',
        { host: 'h1', mount: 'ws', local_dir: '', remote_dir: '/srv/app', direction: 'upload', dry_run: true },
        auth
      )
    );
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.dryRun, true);
    assert.deepEqual(syncRes.files, ['deploy.sh']);
    assert.deepEqual(syncRes.skippedSecrets, ['.env']);

    // Tunnel open/list/close via MCP tools + shutdown cleanup
    const openRes = /** @type {any} */ (await svc.callTool('ssh_tunnel_open', { host: 'h1', remote_port: 5432 }, auth));
    assert.equal(openRes.localHost, '127.0.0.1');
    const listRes = /** @type {any} */ (await svc.callTool('ssh_tunnel_list', {}, auth));
    assert.equal(listRes.count, 1);
    await svc.stop();
    const listAfterStop = /** @type {any} */ (await svc.callTool('ssh_tunnel_list', {}, auth));
    assert.equal(listAfterStop.count, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('S-04: SshTunnelManager destroys remoteStream if clientSocket closed before forwardFactory resolves', async () => {
  const { EventEmitter } = await import('node:events');
  const net = await import('node:net');
  /** @type {{ fn: ((stream: any) => void) | null }} */
  const resolveRef = { fn: null };
  let remoteDestroyed = false;

  const tm = new SshTunnelManager({
    forwardFactory: () =>
      new Promise((resolve) => {
        resolveRef.fn = resolve;
      }),
  });
  const tunnel = await tm.openTunnel({ hostId: 'h1', hostName: 'prod', remotePort: 5432 });
  try {
    const client = net.createConnection({ host: '127.0.0.1', port: tunnel.localPort });
    await new Promise((resolve) => client.once('connect', () => resolve(undefined)));
    client.destroy();
    await new Promise((r) => setTimeout(r, 30));

    const fakeRemote = new EventEmitter();
    /** @type {any} */ (fakeRemote).destroy = () => {
      remoteDestroyed = true;
    };
    /** @type {any} */ (fakeRemote).pipe = () => {};
    assert.ok(resolveRef.fn);
    resolveRef.fn(fakeRemote);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(remoteDestroyed, true, 'late remoteStream must be destroyed when clientSocket is already closed');
  } finally {
    await tm.closeAll();
  }
});
