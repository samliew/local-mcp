// @ts-check
import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { createSshTools } from '../../src/local-ssh/tools.js';
import { createTerminalTools } from '../../src/local-terminal/tools.js';
import { createTempDir } from '../helpers/test-utils.js';

/**
 * @param {import('../../src/shared/mcp-service-base.js').McpToolEntry[]} tools
 * @param {string} name
 */
function getTool(tools, name) {
  const t = tools.find((entry) => entry.name === name);
  assert.ok(t, `Expected tool ${name}`);
  return t;
}

test('ssh tools: ssh_upload_file, ssh_download_file, and ssh_sync_dir error and sync branches', async (t) => {
  const root = await createTempDir('lmcp-ssh-br-', t);
  const subDir = path.join(root, 'sub');
  await mkdir(path.join(root, '.git'), { recursive: true });
  await mkdir(subDir, { recursive: true });
  await writeFile(path.join(root, 'hello.txt'), 'hello world');
  await writeFile(path.join(root, '.env'), 'SECRET=1');
  await writeFile(path.join(subDir, 'nested.txt'), 'nested');
  await symlink(path.join(root, 'hello.txt'), path.join(root, 'link.txt'));

  const host = {
    id: 'h1',
    name: 'prod-box',
    host: '10.0.0.10',
    port: 22,
    username: 'ops',
    enabled: true,
    allowRemoteMcp: true,
    allowAiFiles: true,
    capabilities: { exec: true, files: true, tunnels: true },
  };

  let readOnly = false;
  let folderReadOnly = false;
  let mountReadOnly = false;
  /** @type {any} */
  let mounts = {
    resolvePath: async (/** @type {{ mount: string, path: string }} */ p) => {
      const absPath = path.resolve(root, p.path || '.');
      return {
        absPath,
        relPath: p.path || '.',
        mount: { name: 'work', readOnly: mountReadOnly, allowRemoteMcp: true },
      };
    },
    verifyWithinMount: async (/** @type {string} */ target) => {
      if (!target.startsWith(root)) throw new Error('outside mount');
    },
  };
  let hasSftpReadBytes = true;
  let readTruncated = false;
  const writeFails = false;
  /** @type {string[]} */
  const writtenRemote = [];
  /** @type {string[]} */
  const mkdirRemote = [];

  const client = /** @type {any} */ ({
    sftpWriteFile: async (/** @type {any} */ _h, /** @type {string} */ remotePath, /** @type {Buffer} */ data) => {
      writtenRemote.push(`${remotePath}:${data.length}`);
      return { path: remotePath, bytesWritten: data.length };
    },
    sftpReadFile: async (/** @type {any} */ _h, /** @type {string} */ remotePath) => ({
      path: remotePath,
      content: 'fallback-content',
      bytesRead: 16,
      truncated: readTruncated,
    }),
    execCommand: async (/** @type {any} */ _h, /** @type {string} */ cmd) => {
      mkdirRemote.push(cmd);
      return { stdout: '', stderr: '', exitCode: 0 };
    },
    sftpListDir: async (/** @type {any} */ _h, /** @type {string} */ remoteDir) => {
      if (remoteDir.endsWith('/nested')) {
        return { entries: [{ filename: 'leaf.txt', isDirectory: false, isSymlink: false, type: 'file', size: 5 }] };
      }
      return {
        entries: [
          { filename: '.', isDirectory: true, isSymlink: false, type: 'dir', size: 0 },
          { filename: '..', isDirectory: true, isSymlink: false, type: 'dir', size: 0 },
          { filename: '.git', isDirectory: true, isSymlink: false, type: 'dir', size: 0 },
          { filename: '.env', isDirectory: false, isSymlink: false, type: 'file', size: 8 },
          { filename: 'sym', isDirectory: false, isSymlink: true, type: 'symlink', size: 0 },
          { filename: 'nested', isDirectory: true, isSymlink: false, type: 'dir', size: 0 },
          { filename: 'a.txt', isDirectory: false, isSymlink: false, type: 'file', size: 4 },
        ],
      };
    },
  });
  Object.defineProperty(client, 'sftpReadBytes', {
    get() {
      if (!hasSftpReadBytes) return undefined;
      return async (/** @type {any} */ _h, /** @type {string} */ remotePath) => {
        if (writeFails) throw new Error('remote read fail');
        return { path: remotePath, data: Buffer.from('data'), bytesRead: 4, truncated: readTruncated };
      };
    },
  });

  const tools = createSshTools({
    getHostStore: () =>
      /** @type {any} */ ({
        get: (/** @type {string} */ id) => (id === 'h1' || id === 'prod-box' ? host : undefined),
        resolveHost: (/** @type {string} */ id) => (id === 'h1' || id === 'prod-box' ? host : undefined),
        list: () => [host],
        getSettings: () => ({ readOnly: false, allowAiFiles: true }),
      }),
    getClient: () => client,
    getReadOnly: () => readOnly,
    getFolderReadOnly: () => folderReadOnly,
    getFolderMounts: () => mounts,
    isEnforceRemoteTargetOptIn: () => false,
    onMetric: () => {},
  });

  const baseCtx = (/** @type {Record<string, unknown>} */ extra = {}) =>
    /** @type {any} */ ({
      isLocalhost: true,
      scopes: ['ssh:read', 'ssh:write'],
      requireApproval: async () => ({ approved: true }),
      ...extra,
    });

  // ssh_upload_file: reject directory target + missing freshMounts after approval
  const upload = getTool(tools, 'ssh_upload_file');
  await assert.rejects(
    () => upload.handler({ host: 'h1', mount: 'work', local_path: 'sub', remote_path: '/tmp/sub' }, baseCtx()),
    /regular file/
  );
  const savedMounts = mounts;
  await assert.rejects(
    () =>
      upload.handler(
        { host: 'h1', mount: 'work', local_path: 'hello.txt', remote_path: '/tmp/hello.txt' },
        baseCtx({
          requireApproval: async () => {
            mounts = null;
            return { approved: true };
          },
        })
      ),
    /mounts are required/
  );
  mounts = savedMounts;

  // ssh_download_file: folderReadOnly, mountReadOnly, missing mounts, fallback sftpReadFile, truncated, success
  const download = getTool(tools, 'ssh_download_file');
  folderReadOnly = true;
  await assert.rejects(
    () => download.handler({ host: 'h1', mount: 'work', local_path: 'out.txt', remote_path: '/tmp/a' }, baseCtx()),
    /Read-Only/
  );
  folderReadOnly = false;

  mountReadOnly = true;
  await assert.rejects(
    () => download.handler({ host: 'h1', mount: 'work', local_path: 'out.txt', remote_path: '/tmp/a' }, baseCtx()),
    /read-only/
  );
  mountReadOnly = false;

  hasSftpReadBytes = false;
  const dlFallback = /** @type {any} */ (
    await download.handler({ host: 'h1', mount: 'work', local_path: 'fallback.txt', remote_path: '/tmp/a' }, baseCtx())
  );
  assert.equal(dlFallback.ok, true);
  assert.equal(dlFallback.bytesWritten, 16);
  hasSftpReadBytes = true;

  readTruncated = true;
  await assert.rejects(
    () => download.handler({ host: 'h1', mount: 'work', local_path: 'out.txt', remote_path: '/tmp/big' }, baseCtx()),
    /maximum SFTP download size/
  );
  readTruncated = false;

  // ssh_download_file TOCTOU: folderReadOnly flipped during approval
  await assert.rejects(
    () =>
      download.handler(
        { host: 'h1', mount: 'work', local_path: 'out.txt', remote_path: '/tmp/a' },
        baseCtx({
          requireApproval: async () => {
            folderReadOnly = true;
            return { approved: true };
          },
        })
      ),
    /Read-Only/
  );
  folderReadOnly = false;

  // ssh_sync_dir branches
  const sync = getTool(tools, 'ssh_sync_dir');
  readOnly = true;
  await assert.rejects(
    () =>
      sync.handler(
        { host: 'h1', mount: 'work', local_dir: '.', remote_dir: '/tmp/sync', direction: 'upload' },
        baseCtx()
      ),
    /Read-Only/
  );
  readOnly = false;

  mountReadOnly = true;
  await assert.rejects(
    () =>
      sync.handler(
        { host: 'h1', mount: 'work', local_dir: '.', remote_dir: '/tmp/sync', direction: 'download', dry_run: true },
        baseCtx()
      ),
    /read-only/
  );
  mountReadOnly = false;

  const dryUp = /** @type {any} */ (
    await sync.handler(
      { host: 'h1', mount: 'work', local_dir: '.', remote_dir: '/tmp/sync', direction: 'upload', dry_run: true },
      baseCtx()
    )
  );
  assert.equal(dryUp.dryRun, true);
  assert.ok(dryUp.skippedSecrets.includes('.env'));
  assert.ok(dryUp.files.includes('hello.txt'));
  assert.ok(dryUp.files.includes('sub/nested.txt'));

  const dryDown = /** @type {any} */ (
    await sync.handler(
      { host: 'h1', mount: 'work', local_dir: '.', remote_dir: '/tmp/sync', direction: 'download', dry_run: true },
      baseCtx()
    )
  );
  assert.equal(dryDown.dryRun, true);
  assert.ok(dryDown.skippedSecrets.includes('.env'));
  assert.ok(dryDown.files.includes('a.txt'));
  assert.ok(dryDown.files.includes('nested/leaf.txt'));

  // Missing requireApproval
  await assert.rejects(
    () =>
      sync.handler(
        { host: 'h1', mount: 'work', local_dir: '.', remote_dir: '/tmp/sync', direction: 'upload' },
        baseCtx({ requireApproval: undefined })
      ),
    /requires operator approval/
  );

  // TOCTOU: readOnly flipped during approval
  await assert.rejects(
    () =>
      sync.handler(
        { host: 'h1', mount: 'work', local_dir: '.', remote_dir: '/tmp/sync', direction: 'upload' },
        baseCtx({
          requireApproval: async () => {
            readOnly = true;
            return { approved: true };
          },
        })
      ),
    /Read-Only Mode became active/
  );
  readOnly = false;

  // Actual upload + actual download
  const realUp = /** @type {any} */ (
    await sync.handler(
      { host: 'h1', mount: 'work', local_dir: '.', remote_dir: '/tmp/sync', direction: 'upload' },
      baseCtx()
    )
  );
  assert.equal(realUp.ok, true);
  assert.ok(mkdirRemote.length >= 1);
  assert.ok(writtenRemote.length >= 2);

  const realDown = /** @type {any} */ (
    await sync.handler(
      { host: 'h1', mount: 'work', local_dir: 'dl', remote_dir: '/tmp/sync', direction: 'download' },
      baseCtx()
    )
  );
  assert.equal(realDown.ok, true);
  assert.ok(realDown.fileCount >= 2);
});

test('terminal tools: terminal_search and terminal_export_transcript branches', async () => {
  const tools = createTerminalTools();
  const sampleText = [
    'line one alpha',
    'line two beta TOKEN=sk-1234567890abcdef',
    'line three gamma 🚀✨🔥',
    'line four delta',
  ].join('\n');

  const pty = {
    readSession: () => ({ output: sampleText }),
    listSessions: () => [{ id: 's1', cols: 100, rows: 40 }],
  };
  const ctx = /** @type {any} */ ({ pty });

  const search = getTool(tools, 'terminal_search_scrollback');
  await assert.rejects(() => search.handler({ session_id: '', query: 'a' }, ctx), /required/);
  await assert.rejects(() => search.handler({ session_id: 's1', query: 'x'.repeat(257) }, ctx), /256/);

  const subRes = /** @type {any} */ (
    await search.handler({ session_id: 's1', query: 'beta', mode: 'substring', context_lines: 1, max_matches: 5 }, ctx)
  );
  assert.equal(subRes.matchCount, 1);
  assert.equal(subRes.matches[0].before.length, 1);
  assert.equal(subRes.matches[0].after.length, 1);

  const fuzzyRes = /** @type {any} */ (
    await search.handler({ session_id: 's1', query: 'gama', mode: 'fuzzy', max_matches: 3 }, ctx)
  );
  assert.ok(fuzzyRes.matchCount >= 1);

  const regexRes = /** @type {any} */ (
    await search.handler({ session_id: 's1', query: 'alpha|delta', mode: 'regex', max_matches: 10 }, ctx)
  );
  assert.equal(regexRes.matchCount, 2);

  await assert.rejects(() => search.handler({ sessionId: 's1', query: '([unclosed', isRegex: true }, ctx), /./);

  const exportTool = getTool(tools, 'terminal_export_transcript');
  await assert.rejects(() => exportTool.handler({ sessionId: '' }, ctx), /required/);

  const txtExport = /** @type {any} */ (
    await exportTool.handler({ session_id: 's1', format: 'text', max_bytes: 1024 }, ctx)
  );
  assert.equal(txtExport.format, 'text');
  assert.ok(txtExport.bytes > 0);

  const castExport = /** @type {any} */ (
    await exportTool.handler({ session_id: 's1', format: 'asciicast', max_bytes: 1024 }, ctx)
  );
  assert.equal(castExport.format, 'asciicast');
  const lines = castExport.transcript.trim().split('\n');
  assert.equal(lines.length, 2);
  const header = JSON.parse(lines[0]);
  assert.equal(header.version, 2);
  assert.equal(header.width, 100);
  assert.equal(header.height, 40);
});
