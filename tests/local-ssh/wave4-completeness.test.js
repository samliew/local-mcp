// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseSshConfig } from '../../src/local-ssh/config-importer.js';
import { ManagedSshClient } from '../../src/local-ssh/ssh-client.js';
import { createSshTools } from '../../src/local-ssh/tools.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('local-ssh wave4 completeness', () => {
  it('expands glob Include directives via tinyglobby', async (t) => {
    const dir = await createTempDir('lmcp-ssh-glob-', t);
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    const sshDir = path.join(dir, '.ssh');
    const confDir = path.join(sshDir, 'conf.d');
    await fs.mkdir(confDir, { recursive: true });
    await fs.writeFile(
      path.join(confDir, '01-alpha.conf'),
      'Host alpha\n  HostName alpha.example.test\n  User deploy\n',
      'utf8'
    );
    await fs.writeFile(
      path.join(confDir, '02-beta.conf'),
      'Host beta\n  HostName beta.example.test\n  Port 2222\n',
      'utf8'
    );
    process.env.HOME = dir;
    process.env.USERPROFILE = dir;
    try {
      const mainCfg = `Include ${path.join(confDir, '*.conf')}\nHost main\n  HostName main.example.test\n`;
      const parsed = await parseSshConfig(mainCfg, { baseDir: sshDir });
      const names = parsed.hosts.map((h) => h.name).sort();
      assert.deepEqual(names, ['alpha', 'beta', 'main']);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
    }
  });

  it('uses SSH_AUTH_SOCK agent when no password or privateKey is configured', async () => {
    const prevSock = process.env.SSH_AUTH_SOCK;
    process.env.SSH_AUTH_SOCK = '/tmp/test-ssh-agent.sock';
    try {
      const fakeStore = {
        getHostSecrets: () => ({}),
        getKnownHostKey: () => null,
      };
      const client = new ManagedSshClient({ hostStore: /** @type {any} */ (fakeStore) });
      const built = await client._buildConnectConfig({
        id: 'h1',
        name: 'Agent Host',
        hostname: 'example.test',
        port: 22,
        username: 'ubuntu',
        enabled: true,
        allowAiCommands: true,
        allowAiFiles: true,
        allowRemoteMcp: false,
      });
      assert.equal(built.config.agent, '/tmp/test-ssh-agent.sock');

      const withPw = await new ManagedSshClient({
        hostStore: /** @type {any} */ ({ getHostSecrets: () => ({ password: 'pw' }), getKnownHostKey: () => null }),
      })._buildConnectConfig({
        id: 'h2',
        name: 'PW Host',
        hostname: 'example.test',
        port: 22,
        username: 'ubuntu',
        enabled: true,
        allowAiCommands: true,
        allowAiFiles: true,
        allowRemoteMcp: false,
      });
      assert.equal(withPw.config.agent, undefined);
    } finally {
      if (prevSock === undefined) delete process.env.SSH_AUTH_SOCK;
      else process.env.SSH_AUTH_SOCK = prevSock;
    }
  });

  it('supports ssh_sync_dir download dryRun and atomic download with Secret Guard', async (t) => {
    const dir = await createTempDir('lmcp-ssh-sync-', t);
    const host = {
      id: 'srv1',
      name: 'Server 1',
      hostname: 'srv1.example.test',
      port: 22,
      username: 'ubuntu',
      enabled: true,
      allowAiCommands: true,
      allowAiFiles: true,
    };
    const fakeStore = {
      listHosts: () => [host],
      resolveHost: (/** @type {string} */ ref) => (ref === 'srv1' ? host : null),
      getSettings: () => ({ allowAiCommands: true, allowAiFiles: true }),
    };
    /** @type {Record<string, Buffer>} */
    const remoteFiles = {
      '/remote/app/readme.txt': Buffer.from('hello download'),
    };
    const fakeClient = {
      async sftpListDir(/** @type {any} */ _h, /** @type {string} */ p) {
        if (p === '/remote/app') {
          return {
            entries: [
              { filename: 'readme.txt', isDirectory: false, isSymlink: false, type: 'file', size: 14 },
              { filename: '.env', isDirectory: false, isSymlink: false, type: 'file', size: 12 },
              { filename: 'link', isDirectory: false, isSymlink: true, type: 'symlink', size: 0 },
            ],
          };
        }
        return { entries: [] };
      },
      async sftpReadBytes(/** @type {any} */ _h, /** @type {string} */ p) {
        const data = remoteFiles[p] ?? Buffer.alloc(0);
        return { path: p, data, bytesRead: data.length, truncated: false };
      },
    };
    const fakeMounts = {
      async resolvePath(/** @type {{ mount: string, path: string }} */ { mount, path: relPath }) {
        return {
          absPath: path.resolve(dir, String(relPath || '')),
          relPath: String(relPath || ''),
          mount: { name: mount, readOnly: false },
        };
      },
      async verifyWithinMount(/** @type {string} */ targetPath) {
        const rel = path.relative(dir, targetPath);
        if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('escapes mount');
      },
    };

    const tools = createSshTools({
      getHostStore: () => /** @type {any} */ (fakeStore),
      getClient: () => /** @type {any} */ (fakeClient),
      getTunnelManager: () => /** @type {any} */ ({ list: () => [] }),
      getReadOnly: () => false,
      getFolderMounts: () => /** @type {any} */ (fakeMounts),
      getFolderReadOnly: () => false,
      isEnforceRemoteTargetOptIn: () => false,
    });
    const syncTool = tools.find((x) => x.name === 'ssh_sync_dir');
    assert.ok(syncTool);

    const dry = /** @type {any} */ (
      await syncTool.handler(
        { host: 'srv1', mount: 'tmp', local_dir: '.', remote_dir: '/remote/app', direction: 'download', dry_run: true },
        { scopes: ['ssh:write'], isLocalhost: true }
      )
    );
    assert.equal(dry.fileCount, 1);
    assert.deepEqual(dry.files, ['readme.txt']);
    assert.deepEqual(dry.skippedSecrets, ['.env']);

    const real = /** @type {any} */ (
      await syncTool.handler(
        {
          host: 'srv1',
          mount: 'tmp',
          local_dir: '.',
          remote_dir: '/remote/app',
          direction: 'download',
          dry_run: false,
        },
        { scopes: ['ssh:write'], isLocalhost: true, requireApproval: async () => true }
      )
    );
    assert.equal(real.fileCount, 1);
    const saved = await fs.readFile(path.join(dir, 'readme.txt'), 'utf8');
    assert.equal(saved, 'hello download');
  });

  it('rejects glob Include patterns pointing outside ~/.ssh/', async (t) => {
    const dir = await createTempDir('lmcp-ssh-glob-block-', t);
    const outsideDir = path.join(dir, 'outside');
    const sshDir = path.join(dir, '.ssh');
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.mkdir(sshDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, 'leak.conf'), 'Host leaked\n  HostName leak.example.test\n', 'utf8');
    const prevHome = process.env.HOME;
    const prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = dir;
    process.env.USERPROFILE = dir;
    try {
      const cfg = `Include ${path.join(outsideDir, '*.conf')}\nHost ok\n  HostName ok.example.test\n`;
      const parsed = await parseSshConfig(cfg, { baseDir: sshDir });
      assert.deepEqual(
        parsed.hosts.map((h) => h.name),
        ['ok']
      );
      assert.ok(parsed.warnings.some((w) => /outside ~\/\.ssh/i.test(w)));
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      if (prevUserProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = prevUserProfile;
    }
  });
});
