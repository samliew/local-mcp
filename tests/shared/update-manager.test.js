// @ts-check
import assert from 'node:assert/strict';
import { createTempDir } from '../helpers/test-utils.js';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import zlib from 'node:zlib';
import {
  acquireUpdateLock,
  buildMinimalSubprocessEnv,
  capReleaseNotes,
  checkForLatestRelease,
  clearLastUpdateError,
  compareSemver,
  detectInstallMethod,
  runNightlyUpdatePreflight,
  downloadValidatedTarball,
  executeUpdate,
  extractTarGzSafely,
  isAllowedDownloadUrl,
  isNewerStableRelease,
  isPlaceholderReleasePublicKey,
  isReleaseOlderThanDays,
  parseSemver,
  PINNED_RELEASE_PUBLIC_KEY_PEM,
  readLastUpdateError,
  readUpdateLogTail,
  releaseUpdateLock,
  resolveNpmInvocation,
  runUpdatePreflight,
  verifyReleaseSignature,
  verifySriIntegrity,
  writeLastUpdateError,
} from '../../src/shared/update-manager.js';
import { readLastUpdateErrorDiagnostic } from '../../src/shared/self-repair.js';

/**
 * Creates a minimal USTAR `.tar.gz` buffer from an array of entries.
 *
 * @param {Array<{ name: string, content?: string | Buffer, typeflag?: string }>} entries
 * @returns {Buffer}
 */
function buildTarGz(entries) {
  /** @type {Buffer[]} */
  const blocks = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    const data = entry.content
      ? Buffer.isBuffer(entry.content)
        ? entry.content
        : Buffer.from(entry.content, 'utf8')
      : Buffer.alloc(0);
    const typeflag = entry.typeflag ?? '0';
    header.write(entry.name, 0, Math.min(100, Buffer.byteLength(entry.name)), 'utf8');
    header.write('0000644\0', 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156);
    header[156] = typeflag.charCodeAt(0);
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i];
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(header);
    if (data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

/**
 * Creates a fake ChildProcess EventEmitter that immediately emits stdout and exit.
 *
 * @param {number} exitCode
 * @param {string} [stdoutText]
 */
function makeMockSpawn(exitCode = 0, stdoutText = 'ok\n') {
  /** @type {Array<{ bin: string, args: string[] }>} */
  const calls = [];
  /** @type {any} */
  const spawnFn = (/** @type {string} */ bin, /** @type {string[]} */ args) => {
    calls.push({ bin, args: [...args] });
    const child = new EventEmitter();
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    /** @type {any} */ (child).stdout = stdout;
    /** @type {any} */ (child).stderr = stderr;
    queueMicrotask(() => {
      if (stdoutText) stdout.emit('data', Buffer.from(stdoutText, 'utf8'));
      child.emit('exit', exitCode, null);
      child.emit('close', exitCode, null);
    });
    return child;
  };
  return { spawnFn, calls };
}

describe('update-manager — semver, cache, preflight, safe tar.gz, lockfile, and executeUpdate', () => {
  let tmpRoot = '';

  before(async () => {
    tmpRoot = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-update-test-')));
  });

  after(async () => {
    await rm(tmpRoot, { recursive: true, force: true });
  });

  it('parses, compares semver, and rejects prereleases as newer stable releases', () => {
    assert.deepEqual(parseSemver('v2.1.0'), {
      major: 2,
      minor: 1,
      patch: 0,
      prerelease: null,
      normalized: '2.1.0',
    });
    assert.equal(parseSemver('not-a-ver'), null);
    assert.equal(compareSemver('2.1.0', '2.2.0'), -1);
    assert.equal(compareSemver('2.2.0', '2.1.0'), 1);
    assert.equal(compareSemver('2.1.0', '2.1.0'), 0);
    assert.equal(compareSemver('2.2.0-beta.1', '2.2.0'), -1);
    assert.equal(isNewerStableRelease('2.1.0', 'v2.2.0'), true);
    assert.equal(isNewerStableRelease('2.1.0', '2.1.0'), false);
    assert.equal(isNewerStableRelease('2.1.0', '2.2.0-rc.1'), false);
  });

  it('evaluates 7-day release age rule and release notes capping', () => {
    const now = Date.parse('2026-12-24T00:00:00Z');
    assert.equal(isReleaseOlderThanDays('2026-12-10T00:00:00Z', 7, now), true);
    assert.equal(isReleaseOlderThanDays('2026-12-22T00:00:00Z', 7, now), false);
    assert.equal(isReleaseOlderThanDays('invalid-date', 7, now), false);
    const short = capReleaseNotes('hello');
    assert.equal(short.truncated, false);
    const huge = capReleaseNotes('a'.repeat(40_000));
    assert.equal(huge.truncated, true);
    assert.ok(Buffer.byteLength(huge.text, 'utf8') <= 32 * 1024);
  });

  it('builds minimal subprocess env, resolves npm-cli.js on Windows, and detects install methods', () => {
    const env = buildMinimalSubprocessEnv({
      PATH: '/usr/bin',
      HOME: '/home/test',
      SECRET_API_KEY: 'do-not-leak',
      npm_config_registry: 'https://registry.npmjs.org/',
    });
    assert.equal(env.PATH, '/usr/bin');
    assert.equal(env.npm_config_registry, 'https://registry.npmjs.org/');
    assert.equal(env.SECRET_API_KEY, undefined);

    const winInv = resolveNpmInvocation(['install'], {
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      existsFn: (p) => p.endsWith('npm-cli.js'),
    });
    assert.equal(winInv.bin, 'C:\\Program Files\\nodejs\\node.exe');
    assert.ok(winInv.args[0].endsWith('npm-cli.js'));

    assert.equal(detectInstallMethod('/repo/local-mcp', { existsFn: (p) => p.endsWith('.git') }), 'git');
    assert.equal(
      detectInstallMethod('/usr/local/lib/node_modules/@samliew/local-mcp', { existsFn: () => false }),
      'npm'
    );
    assert.equal(detectInstallMethod('/opt/local-mcp', { existsFn: () => false }), 'manual');
  });

  it('validates allowlisted HTTPS download URLs and SRI integrity hashes', () => {
    assert.equal(isAllowedDownloadUrl('https://api.github.com/repos/samliew/local-mcp/tarball/v2.2.0'), true);
    assert.equal(isAllowedDownloadUrl('https://registry.npmjs.org/@samliew/local-mcp/-/local-mcp-2.2.0.tgz'), true);
    assert.equal(isAllowedDownloadUrl('http://api.github.com/foo'), false);
    assert.equal(isAllowedDownloadUrl('https://evil.example.com/pkg.tgz'), false);

    const payload = Buffer.from('hello tarball');
    const sha512 = crypto.createHash('sha512').update(payload).digest('base64');
    assert.equal(verifySriIntegrity(payload, `sha512-${sha512}`), true);
    assert.equal(verifySriIntegrity(payload, 'sha512-AAAA'), false);
  });

  it('checks GitHub primary, caches for 1 hour, and falls back to npm when GitHub fails', async () => {
    const dataDir = path.join(tmpRoot, 'cache-test');
    let ghCalls = 0;
    let nowMs = Date.parse('2026-12-24T10:00:00Z');
    /** @type {any} */
    const fetchGitHub = async (/** @type {string} */ url) => {
      ghCalls += 1;
      assert.ok(String(url).includes('api.github.com'));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          tag_name: 'v2.2.0',
          html_url: 'https://github.com/samliew/local-mcp/releases/tag/v2.2.0',
          published_at: '2026-12-20T00:00:00Z',
          body: '## Highlights\n- Startup update check',
          tarball_url: 'https://api.github.com/repos/samliew/local-mcp/tarball/v2.2.0',
          draft: false,
          prerelease: false,
        }),
      };
    };

    const first = await checkForLatestRelease({
      currentVersion: '2.1.0',
      dataDir,
      fetchFn: fetchGitHub,
      nowFn: () => nowMs,
    });
    assert.equal(first.updateAvailable, true);
    assert.equal(first.latestVersion, '2.2.0');
    assert.equal(first.fromCache, false);
    assert.equal(first.release?.source, 'github');
    assert.equal(ghCalls, 1);

    // Within 1 hour -> cache hit
    nowMs += 10 * 60 * 1000;
    const second = await checkForLatestRelease({
      currentVersion: '2.1.0',
      dataDir,
      fetchFn: fetchGitHub,
      nowFn: () => nowMs,
    });
    assert.equal(second.fromCache, true);
    assert.equal(ghCalls, 1);

    // Bypass cache + GitHub 403 -> npm fallback
    /** @type {any} */
    const fetchFallback = async (/** @type {string} */ url) => {
      if (String(url).includes('api.github.com')) {
        return { ok: false, status: 403, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          version: '2.3.0',
          dist: {
            tarball: 'https://registry.npmjs.org/@samliew/local-mcp/-/local-mcp-2.3.0.tgz',
            integrity: 'sha512-abc',
          },
        }),
      };
    };
    const third = await checkForLatestRelease({
      currentVersion: '2.1.0',
      dataDir,
      bypassCache: true,
      fetchFn: fetchFallback,
      nowFn: () => nowMs,
    });
    assert.equal(third.updateAvailable, true);
    assert.equal(third.latestVersion, '2.3.0');
    assert.equal(third.release?.source, 'npm');
  });

  it('enforces git preflight rules (non-main refusal, dirty <7d refusal, unpushed refusal, dirty >7d forceCleanGit)', async () => {
    const now = Date.parse('2026-12-24T00:00:00Z');
    /** @param {Record<string, { stdout?: string, exitCode?: number }>} map */
    const mkExec = (map) => async (/** @type {string} */ _file, /** @type {string[]} */ args) => {
      const key = args.slice(0, 2).join(' ');
      const hit = map[key] ?? { stdout: '', exitCode: 0 };
      return { stdout: hit.stdout ?? '', stderr: '', exitCode: hit.exitCode ?? 0 };
    };

    const nonMain = await runUpdatePreflight({
      packageRoot: tmpRoot,
      installMethod: 'git',
      execFileFn: mkExec({ 'rev-parse --abbrev-ref': { stdout: 'feature/x\n' } }),
    });
    assert.equal(nonMain.ok, false);
    assert.equal(nonMain.reason, 'non_main_branch');

    const dirtyRecent = await runUpdatePreflight({
      packageRoot: tmpRoot,
      installMethod: 'git',
      release: /** @type {any} */ ({ publishedAt: '2026-12-22T00:00:00Z' }),
      nowFn: () => now,
      execFileFn: mkExec({
        'rev-parse --abbrev-ref': { stdout: 'main\n' },
        'status --porcelain': { stdout: ' M README.md\n' },
      }),
    });
    assert.equal(dirtyRecent.ok, false);
    assert.equal(dirtyRecent.reason, 'dirty_git');

    const unpushed = await runUpdatePreflight({
      packageRoot: tmpRoot,
      installMethod: 'git',
      release: /** @type {any} */ ({ publishedAt: '2026-12-10T00:00:00Z' }),
      nowFn: () => now,
      execFileFn: mkExec({
        'rev-parse --abbrev-ref': { stdout: 'main\n' },
        'status --porcelain': { stdout: ' M README.md\n' },
        'rev-list --count': { stdout: '2\n' },
      }),
    });
    assert.equal(unpushed.ok, false);
    assert.equal(unpushed.reason, 'unpushed_commits');

    const forceOk = await runUpdatePreflight({
      packageRoot: tmpRoot,
      installMethod: 'git',
      release: /** @type {any} */ ({ publishedAt: '2026-12-10T00:00:00Z' }),
      nowFn: () => now,
      execFileFn: mkExec({
        'rev-parse --abbrev-ref': { stdout: 'main\n' },
        'status --porcelain': { stdout: ' M README.md\n' },
        'rev-list --count': { stdout: '0\n' },
      }),
    });
    assert.equal(forceOk.ok, true);
    assert.equal(forceOk.forceCleanGit, true);
  });

  it('safely extracts tar.gz archives and rejects path traversal and symlinks', async () => {
    const dest = path.join(tmpRoot, 'tar-ok');
    const goodTar = buildTarGz([
      { name: 'package/package.json', content: '{"name":"@samliew/local-mcp","version":"2.2.0"}' },
      { name: 'package/bin/local-mcp.js', content: '#!/usr/bin/env node\n' },
    ]);
    const res = await extractTarGzSafely(goodTar, dest);
    assert.equal(res.extractedFiles, 2);
    assert.match(await readFile(path.join(dest, 'package.json'), 'utf8'), /2\.2\.0/);

    const traversalTar = buildTarGz([{ name: 'package/../../evil.txt', content: 'boom' }]);
    await assert.rejects(() => extractTarGzSafely(traversalTar, path.join(tmpRoot, 'tar-bad1')), /Path traversal/);

    const symlinkTar = buildTarGz([{ name: 'package/link', typeflag: '2', content: '' }]);
    await assert.rejects(
      () => extractTarGzSafely(symlinkTar, path.join(tmpRoot, 'tar-bad2')),
      /Disallowed TAR entry type/
    );
  });

  it('validates download redirects against host allowlist', async () => {
    /** @type {any} */
    const badRedirectFetch = async () => ({
      ok: false,
      status: 302,
      headers: new Headers({ location: 'https://evil.example.com/malicious.tgz' }),
    });
    await assert.rejects(
      () =>
        downloadValidatedTarball('https://api.github.com/repos/samliew/local-mcp/tarball/v2.2.0', {
          fetchFn: badRedirectFetch,
        }),
      /not allowlisted/
    );
  });

  it('executes git force-clean update with backup patch and manual tarball update preserving .env', async () => {
    // 1. git force-clean path
    const gitRoot = path.join(tmpRoot, 'git-exec');
    const gitData = path.join(tmpRoot, 'git-data');
    const gitLogs = path.join(gitData, 'logs');
    await mkdir(gitRoot, { recursive: true });
    await writeFile(path.join(gitRoot, 'untracked-note.txt'), 'keep me backed up', 'utf8');
    /** @type {string[][]} */
    const gitCalls = [];
    const execGit = async (/** @type {string} */ _file, /** @type {string[]} */ args) => {
      gitCalls.push(args);
      if (args[0] === 'diff') return { stdout: 'diff --git a/a b/a\n', stderr: '', exitCode: 0 };
      if (args[0] === 'ls-files') return { stdout: 'untracked-note.txt\n.env\n', stderr: '', exitCode: 0 };
      return { stdout: '', stderr: '', exitCode: 0 };
    };
    const { spawnFn } = makeMockSpawn(0);
    const gitRes = await executeUpdate({
      packageRoot: gitRoot,
      dataDir: gitData,
      logsDir: gitLogs,
      installMethod: 'git',
      preflight: { ok: true, installMethod: 'git', branch: 'main', dirty: true, forceCleanGit: true },
      release: {
        version: '2.2.0',
        tagName: 'v2.2.0',
        releaseUrl: 'https://github.com/samliew/local-mcp/releases/tag/v2.2.0',
        publishedAt: '2026-12-01T00:00:00Z',
        releaseNotes: '',
        releaseNotesTruncated: false,
        tarballUrl: null,
        integrity: null,
        source: 'github',
      },
      execFileFn: execGit,
      spawnFn,
    });
    assert.equal(gitRes.ok, true);
    assert.ok(gitRes.backupPatchPath);
    const patchText = await readFile(/** @type {string} */ (gitRes.backupPatchPath), 'utf8');
    assert.match(patchText, /untracked-note\.txt/);
    assert.ok(gitCalls.some((c) => c[0] === 'clean' && c.includes('-e') && c.includes('.env')));

    // 2. manual tarball path preserving .env
    const manualRoot = path.join(tmpRoot, 'manual-exec');
    await mkdir(manualRoot, { recursive: true });
    await writeFile(path.join(manualRoot, '.env'), 'SECRET=keep', 'utf8');
    const tarGz = buildTarGz([
      { name: 'pkg/package.json', content: '{"name":"@samliew/local-mcp","version":"2.2.0"}' },
      { name: 'pkg/bin/local-mcp.js', content: '#!/usr/bin/env node\n' },
      { name: 'pkg/.env', content: 'SHOULD_NOT_OVERWRITE' },
    ]);
    const sri = `sha512-${crypto.createHash('sha512').update(tarGz).digest('base64')}`;
    /** @type {any} */
    const fetchTar = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(tarGz.byteLength) }),
      arrayBuffer: async () => tarGz.buffer.slice(tarGz.byteOffset, tarGz.byteOffset + tarGz.byteLength),
    });
    const manualRes = await executeUpdate({
      packageRoot: manualRoot,
      dataDir: gitData,
      logsDir: gitLogs,
      installMethod: 'manual',
      release: {
        version: '2.2.0',
        tagName: 'v2.2.0',
        releaseUrl: 'https://github.com/samliew/local-mcp/releases/tag/v2.2.0',
        publishedAt: '2026-12-20T00:00:00Z',
        releaseNotes: '',
        releaseNotesTruncated: false,
        tarballUrl: 'https://registry.npmjs.org/@samliew/local-mcp/-/local-mcp-2.2.0.tgz',
        integrity: sri,
        source: 'npm',
      },
      fetchFn: fetchTar,
      spawnFn,
    });
    assert.equal(manualRes.ok, true);
    assert.equal(await readFile(path.join(manualRoot, '.env'), 'utf8'), 'SECRET=keep');
    assert.match(await readFile(path.join(manualRoot, 'package.json'), 'utf8'), /2\.2\.0/);
  });

  it('manages PID lockfile, last-update-error diagnostic, and update.log tail', async () => {
    const dataDir = path.join(tmpRoot, 'lock-and-log');
    const logsDir = path.join(dataDir, 'logs');
    const firstLock = await acquireUpdateLock(dataDir, { pid: process.pid });
    assert.equal(firstLock.acquired, true);
    const secondLock = await acquireUpdateLock(dataDir, { pid: process.pid + 1 });
    assert.equal(secondLock.acquired, false);
    await releaseUpdateLock(dataDir, process.pid);
    const thirdLock = await acquireUpdateLock(dataDir, { pid: process.pid });
    assert.equal(thirdLock.acquired, true);
    await releaseUpdateLock(dataDir, process.pid);

    await writeLastUpdateError(dataDir, { targetVersion: '2.2.0', message: 'npm install failed' });
    const err = await readLastUpdateError(dataDir);
    assert.equal(err?.targetVersion, '2.2.0');
    const diag = await readLastUpdateErrorDiagnostic(dataDir);
    assert.equal(diag?.component, 'update');
    assert.equal(diag?.severity, 'warning');
    await clearLastUpdateError(dataDir);
    assert.equal(await readLastUpdateError(dataDir), null);

    await mkdir(logsDir, { recursive: true });
    await writeFile(path.join(logsDir, 'update.log'), 'line1\nline2\nline3\n', 'utf8');
    const tail = await readUpdateLogTail(logsDir, 2);
    assert.equal(tail.exists, true);
    assert.deepEqual(tail.lines, ['line2', 'line3']);
  });

  it('enforces streaming byte cap on chunked downloads without Content-Length', async () => {
    let cancelCalled = false;
    const stream = new ReadableStream({
      pull(controller) {
        controller.enqueue(new Uint8Array(64));
      },
      cancel() {
        cancelCalled = true;
      },
    });
    /** @type {any} */
    const chunkedFetch = async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      body: stream,
    });
    await assert.rejects(
      () =>
        downloadValidatedTarball('https://registry.npmjs.org/@samliew/local-mcp/-/local-mcp-2.2.0.tgz', {
          fetchFn: chunkedFetch,
          maxBytes: 100,
        }),
      /exceeds maximum/
    );
    assert.equal(cancelCalled, true);
  });

  it('replaces existing symlinks in manual tarball sync without following symlink targets', async () => {
    const manualRoot = path.join(tmpRoot, 'manual-symlink');
    const outsideTarget = path.join(tmpRoot, 'outside-secret.txt');
    const dataDir = path.join(tmpRoot, 'manual-symlink-data');
    await mkdir(manualRoot, { recursive: true });
    await writeFile(outsideTarget, 'ORIGINAL_OUTSIDE', 'utf8');
    await symlink(outsideTarget, path.join(manualRoot, 'package.json'));

    const tarGz = buildTarGz([
      { name: 'pkg/package.json', content: '{"name":"@samliew/local-mcp","version":"2.2.0"}' },
      { name: 'pkg/bin/local-mcp.js', content: '#!/usr/bin/env node\n' },
    ]);
    const sri = `sha512-${crypto.createHash('sha512').update(tarGz).digest('base64')}`;
    /** @type {any} */
    const fetchTar = async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-length': String(tarGz.byteLength) }),
      arrayBuffer: async () => tarGz.buffer.slice(tarGz.byteOffset, tarGz.byteOffset + tarGz.byteLength),
    });
    const { spawnFn } = makeMockSpawn(0);
    const res = await executeUpdate({
      packageRoot: manualRoot,
      dataDir,
      logsDir: path.join(dataDir, 'logs'),
      installMethod: 'manual',
      release: {
        version: '2.2.0',
        tagName: 'v2.2.0',
        releaseUrl: 'https://github.com/samliew/local-mcp/releases/tag/v2.2.0',
        publishedAt: '2026-12-20T00:00:00Z',
        releaseNotes: '',
        releaseNotesTruncated: false,
        tarballUrl: 'https://registry.npmjs.org/@samliew/local-mcp/-/local-mcp-2.2.0.tgz',
        integrity: sri,
        source: 'npm',
      },
      fetchFn: fetchTar,
      spawnFn,
    });
    assert.equal(res.ok, true);
    assert.equal(await readFile(outsideTarget, 'utf8'), 'ORIGINAL_OUTSIDE');
    assert.equal((await lstat(path.join(manualRoot, 'package.json'))).isSymbolicLink(), false);
    assert.match(await readFile(path.join(manualRoot, 'package.json'), 'utf8'), /2\.2\.0/);
  });

  it('honours forceClean option in runUpdatePreflight on dirty git trees', async () => {
    const res = await runUpdatePreflight({
      packageRoot: tmpRoot,
      installMethod: 'git',
      forceClean: true,
      execFileFn: async (_file, args) => {
        const joined = args.join(' ');
        if (joined.includes('rev-parse --abbrev-ref')) return { stdout: 'main\n', stderr: '', exitCode: 0 };
        if (joined.includes('status --porcelain')) return { stdout: ' M README.md\n', stderr: '', exitCode: 0 };
        if (joined.includes('rev-list --count')) return { stdout: '0\n', stderr: '', exitCode: 0 };
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.forceCleanGit, true);
  });

  it('allowlists objects.githubusercontent.com and parses signed release assets from GitHub API', async () => {
    assert.equal(
      isAllowedDownloadUrl('https://objects.githubusercontent.com/github-production-release-asset-123/tarball.tgz'),
      true
    );
    const dataDir = path.join(tmpRoot, 'signed-assets-cache');
    /** @type {any} */
    const fetchWithAssets = async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        tag_name: 'v2.4.0',
        html_url: 'https://github.com/samliew/local-mcp/releases/tag/v2.4.0',
        published_at: '2026-12-25T00:00:00Z',
        body: 'Signed release',
        tarball_url: 'https://api.github.com/repos/samliew/local-mcp/tarball/v2.4.0',
        assets: [
          {
            name: 'local-mcp-2.4.0.tgz',
            browser_download_url: 'https://github.com/samliew/local-mcp/releases/download/v2.4.0/local-mcp-2.4.0.tgz',
          },
          {
            name: 'SHA256SUMS',
            browser_download_url: 'https://github.com/samliew/local-mcp/releases/download/v2.4.0/SHA256SUMS',
          },
          {
            name: 'SHA256SUMS.sig',
            browser_download_url: 'https://github.com/samliew/local-mcp/releases/download/v2.4.0/SHA256SUMS.sig',
          },
        ],
        draft: false,
        prerelease: false,
      }),
    });
    const res = await checkForLatestRelease({
      currentVersion: '2.1.0',
      dataDir,
      bypassCache: true,
      fetchFn: fetchWithAssets,
    });
    assert.equal(
      res.release?.tarballUrl,
      'https://github.com/samliew/local-mcp/releases/download/v2.4.0/local-mcp-2.4.0.tgz'
    );
    assert.equal(res.release?.tarballAssetName, 'local-mcp-2.4.0.tgz');
    assert.equal(
      res.release?.sha256SumsUrl,
      'https://github.com/samliew/local-mcp/releases/download/v2.4.0/SHA256SUMS'
    );
    assert.equal(
      res.release?.signatureUrl,
      'https://github.com/samliew/local-mcp/releases/download/v2.4.0/SHA256SUMS.sig'
    );
  });

  it('pins a real Ed25519 release public key and still fails closed on placeholder keys', () => {
    assert.equal(isPlaceholderReleasePublicKey(PINNED_RELEASE_PUBLIC_KEY_PEM), false);
    assert.equal(isPlaceholderReleasePublicKey(''), true);
    assert.equal(isPlaceholderReleasePublicKey(null), true);

    const placeholderPem = [
      '-----BEGIN PUBLIC KEY-----',
      'MCowBQYDK2VwAyEAu7Q2rS1xX9p8J4kL2mN5vW8zC3fG6hJ9kM0pQ2rS4tU=',
      '-----END PUBLIC KEY-----',
    ].join('\n');
    assert.equal(isPlaceholderReleasePublicKey(placeholderPem), true);

    const { publicKey } = crypto.generateKeyPairSync('ed25519');
    const realPubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    assert.equal(isPlaceholderReleasePublicKey(realPubPem), false);

    assert.throws(
      () =>
        verifyReleaseSignature({
          tarballBuffer: Buffer.from('payload', 'utf8'),
          checksumsText: `${'0'.repeat(64)}  local-mcp-2.4.0.tgz\n`,
          signatureBuffer: Buffer.alloc(64, 1),
          filename: 'local-mcp-2.4.0.tgz',
          publicKeyPem: placeholderPem,
          requireSignedUpdates: true,
        }),
      /scripts\/generate-release-key\.mjs/
    );
  });

  it('parses PAX extended headers with multi-byte UTF-8 filenames using byte offsets', async () => {
    const utf8Path = 'pkg/café-日本語-file.txt';
    const recordBody = Buffer.from(` path=${utf8Path}\n`, 'utf8');
    // Compute exact PAX record length (decimal length prefix + body)
    let totalLen = recordBody.length + String(recordBody.length).length;
    while (totalLen !== recordBody.length + String(totalLen).length) {
      totalLen = recordBody.length + String(totalLen).length;
    }
    const paxData = Buffer.concat([Buffer.from(String(totalLen), 'ascii'), recordBody]);
    assert.equal(paxData.length, totalLen);

    const tarGz = buildTarGz([
      { name: 'PaxHeader/entry', typeflag: 'x', content: paxData },
      { name: 'pkg/fallback-name.txt', typeflag: '0', content: 'utf8-ok' },
    ]);
    const dest = path.join(tmpRoot, 'tar-pax-utf8');
    const res = await extractTarGzSafely(tarGz, dest);
    assert.equal(res.extractedFiles, 1);
    assert.equal(await readFile(path.join(dest, 'café-日本語-file.txt'), 'utf8'), 'utf8-ok');
  });

  it('fails closed in runUpdatePreflight when upstream commit count cannot be verified', async () => {
    const failUpstream = await runUpdatePreflight({
      packageRoot: tmpRoot,
      installMethod: 'git',
      forceClean: true,
      execFileFn: async (_file, args) => {
        const joined = args.join(' ');
        if (joined.includes('rev-parse --abbrev-ref')) return { stdout: 'main\n', stderr: '', exitCode: 0 };
        if (joined.includes('status --porcelain')) return { stdout: ' M README.md\n', stderr: '', exitCode: 0 };
        if (joined.includes('rev-list --count')) {
          return { stdout: '', stderr: 'fatal: no upstream configured', exitCode: 128 };
        }
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    });
    assert.equal(failUpstream.ok, false);
    assert.equal(failUpstream.reason, 'unverified_upstream');
    assert.equal(failUpstream.forceCleanGit, false);

    const badCount = await runUpdatePreflight({
      packageRoot: tmpRoot,
      installMethod: 'git',
      forceClean: true,
      execFileFn: async (_file, args) => {
        const joined = args.join(' ');
        if (joined.includes('rev-parse --abbrev-ref')) return { stdout: 'main\n', stderr: '', exitCode: 0 };
        if (joined.includes('status --porcelain')) return { stdout: ' M README.md\n', stderr: '', exitCode: 0 };
        if (joined.includes('rev-list --count')) return { stdout: 'not-a-number\n', stderr: '', exitCode: 0 };
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    });
    assert.equal(badCount.ok, false);
    assert.equal(badCount.reason, 'unverified_upstream');
  });

  it('cancels response body streams on 3xx redirects in downloadValidatedTarball', async () => {
    let cancelCount = 0;
    const expected = Buffer.from('final-tarball-bytes');
    let hop = 0;
    /** @type {any} */
    const redirectFetch = async () => {
      hop += 1;
      if (hop === 1) {
        return {
          ok: false,
          status: 302,
          headers: new Headers({
            location: 'https://objects.githubusercontent.com/github-production-release-asset-1/local-mcp.tgz',
          }),
          body: new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]));
            },
            cancel() {
              cancelCount += 1;
            },
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(expected.byteLength) }),
        arrayBuffer: async () => expected.buffer.slice(expected.byteOffset, expected.byteOffset + expected.byteLength),
      };
    };
    const buf = await downloadValidatedTarball(
      'https://github.com/samliew/local-mcp/releases/download/v2.4.0/local-mcp-2.4.0.tgz',
      { fetchFn: redirectFetch }
    );
    assert.equal(cancelCount, 1);
    assert.deepEqual(buf, expected);
  });

  it('allows only one contender to take over a stale update lock atomically', async () => {
    const dataDir = path.join(tmpRoot, 'lock-race');
    await mkdir(dataDir, { recursive: true });
    const lockPath = path.join(dataDir, 'update.lock');
    // Dead/stale lock (PID 999999999 and old timestamp)
    await writeFile(lockPath, `${JSON.stringify({ pid: 999999999, createdAt: 1000 })}\n`, 'utf8');

    const results = await Promise.all([
      acquireUpdateLock(dataDir, { pid: process.pid, nowFn: () => 2_000_000_000 }),
      acquireUpdateLock(dataDir, { pid: process.pid + 1, nowFn: () => 2_000_000_000 }),
      acquireUpdateLock(dataDir, { pid: process.pid + 2, nowFn: () => 2_000_000_000 }),
      acquireUpdateLock(dataDir, { pid: process.pid + 3, nowFn: () => 2_000_000_000 }),
    ]);
    const winners = results.filter((r) => r.acquired);
    assert.equal(winners.length, 1);
    const saved = JSON.parse(await readFile(lockPath, 'utf8'));
    assert.equal(typeof saved.pid, 'number');
    assert.equal(typeof saved.nonce, 'string');
    await releaseUpdateLock(dataDir, saved.pid);
  });

  it('generate-release-key.mjs refuses paths inside git repo and writes mode 0600 outside repo', async () => {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);
    const scriptPath = path.resolve(process.cwd(), 'scripts', 'generate-release-key.mjs');

    await assert.rejects(() =>
      execFileAsync(process.execPath, [scriptPath, path.join(process.cwd(), 'tmp-test-key.pem')])
    );

    const outKey = path.join(tmpRoot, 'offline-release-key.pem');
    const { stdout } = await execFileAsync(process.execPath, [scriptPath, outKey]);
    assert.match(stdout, /BEGIN PUBLIC KEY/);
    assert.match(stdout, /RELEASE_SIGNING_KEY_PEM/);
    assert.match(stdout, /PINNED_RELEASE_PUBLIC_KEY_PEM/);
    if (process.platform !== 'win32') {
      const st = await lstat(outKey);
      assert.equal(st.mode & 0o777, 0o600);
    }
    const keyPem = await readFile(outKey, 'utf8');
    assert.match(keyPem, /BEGIN PRIVATE KEY/);
  });

  it('recovers from a stale update.lock.takeover and rejects unsigned manual tarballs before downloading', async () => {
    const staleDir = path.join(tmpRoot, 'stale-takeover');
    await mkdir(staleDir, { recursive: true });
    const oldTs = Date.now() - 120_000;
    await writeFile(path.join(staleDir, 'update.lock'), JSON.stringify({ pid: 999999, createdAt: oldTs }), 'utf8');
    await writeFile(
      path.join(staleDir, 'update.lock.takeover'),
      JSON.stringify({ pid: 999999, createdAt: oldTs }),
      'utf8'
    );
    const acq = await acquireUpdateLock(staleDir, { pid: process.pid, staleMs: 60_000 });
    assert.equal(acq.acquired, true);
    await releaseUpdateLock(staleDir, process.pid);

    let fetchCalled = false;
    await assert.rejects(
      () =>
        executeUpdate({
          installMethod: 'manual',
          currentVersion: '2.1.0',
          packageRoot: staleDir,
          dataDir: staleDir,
          logsDir: path.join(staleDir, 'logs'),
          release: {
            version: '3.0.0',
            tagName: 'v3.0.0',
            releaseUrl: 'https://github.com/samliew/local-mcp/releases/tag/v3.0.0',
            publishedAt: '2026-12-01T00:00:00Z',
            releaseNotes: '',
            releaseNotesTruncated: false,
            tarballUrl: 'https://github.com/samliew/local-mcp/archive/refs/tags/v3.0.0.tar.gz',
            integrity: null,
            source: 'github',
          },
          fetchFn: async () => {
            fetchCalled = true;
            throw new Error('should not download');
          },
        }),
      /Refusing unsigned tarball update/i
    );
    assert.equal(fetchCalled, false);
  });
});

describe('runNightlyUpdatePreflight', () => {
  it('rejects non-git installs, detached HEAD, leading-dash branch names, and dirty trees', async () => {
    const nonGit = await runNightlyUpdatePreflight({ packageRoot: '/tmp', installMethod: 'npm' });
    assert.equal(nonGit.ok, false);
    assert.equal(nonGit.reason, 'unsupported_install_method');

    const detached = await runNightlyUpdatePreflight({
      packageRoot: '/tmp',
      installMethod: 'git',
      execFileFn: async () => ({ exitCode: 0, stdout: 'HEAD\n', stderr: '' }),
    });
    assert.equal(detached.ok, false);
    assert.equal(detached.reason, 'invalid_branch');

    const dashBranch = await runNightlyUpdatePreflight({
      packageRoot: '/tmp',
      installMethod: 'git',
      execFileFn: async () => ({ exitCode: 0, stdout: '-evil-branch\n', stderr: '' }),
    });
    assert.equal(dashBranch.ok, false);
    assert.equal(dashBranch.reason, 'invalid_branch');

    const dirty = await runNightlyUpdatePreflight({
      packageRoot: '/tmp',
      installMethod: 'git',
      execFileFn: async (_cmd, args) => {
        if (args[0] === 'rev-parse') return { exitCode: 0, stdout: 'main\n', stderr: '' };
        return { exitCode: 0, stdout: ' M src/shared/dashboard-server.js\n', stderr: '' };
      },
    });
    assert.equal(dirty.ok, false);
    assert.equal(dirty.reason, 'dirty_working_tree');

    const clean = await runNightlyUpdatePreflight({
      packageRoot: '/tmp',
      installMethod: 'git',
      execFileFn: async (_cmd, args) => {
        if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { exitCode: 0, stdout: 'main\n', stderr: '' };
        if (args[0] === 'status') return { exitCode: 0, stdout: '', stderr: '' };
        return { exitCode: 0, stdout: '32ca951\n', stderr: '' };
      },
    });
    assert.equal(clean.ok, true);
    assert.equal(clean.branch, 'main');
    assert.equal(clean.beforeSha, '32ca951');
  });
});

describe('update-manager validation, semver, and archive error edge cases', () => {
  it('handles semver edge cases, prereleases, and release age checks', () => {
    assert.equal(parseSemver('invalid'), null);
    assert.equal(parseSemver(''), null);
    assert.deepEqual(parseSemver('v2.1.3'), { major: 2, minor: 1, patch: 3, prerelease: null, normalized: '2.1.3' });
    assert.equal(compareSemver('2.0.0', '2.0.0'), 0);
    assert.equal(compareSemver('2.1.0', '2.0.9'), 1);
    assert.equal(compareSemver('1.9.9', '2.0.0'), -1);

    assert.equal(isNewerStableRelease('2.0.0', '2.1.0-beta.1'), false);
    assert.equal(isNewerStableRelease('2.0.0', '2.0.0'), false);
    assert.equal(isNewerStableRelease('2.0.0', '2.0.1'), true);

    assert.equal(isReleaseOlderThanDays(new Date(Date.now() - 10 * 86_400_000).toISOString(), 7), true);
    assert.equal(isReleaseOlderThanDays(new Date().toISOString(), 7), false);
    assert.equal(isReleaseOlderThanDays('not-a-date', 7), false);

    assert.deepEqual(capReleaseNotes(''), { text: '', truncated: false });
    const capped = capReleaseNotes('x'.repeat(80_000));
    assert.equal(capped.truncated, true);
    assert.ok(capped.text.length < 80_000);
  });

  it('rejects disallowed download URLs and invalid SRI integrity digests', () => {
    assert.equal(isAllowedDownloadUrl('http://github.com/samliew/local-mcp/archive/v2.tar.gz'), false);
    assert.equal(isAllowedDownloadUrl('https://evil.example.com/local-mcp.tar.gz'), false);
    assert.equal(isAllowedDownloadUrl('not-a-url'), false);
    assert.equal(isAllowedDownloadUrl('https://api.github.com/repos/samliew/local-mcp/tarball/v2.1.0'), true);

    assert.equal(verifySriIntegrity(Buffer.from('hello'), 'sha512-wrongdigest'), false);
    assert.equal(verifySriIntegrity(Buffer.from('hello'), 'md5-abc'), false);
    assert.equal(verifySriIntegrity(Buffer.from('hello'), ''), false);
  });

  it('rejects corrupt gzip data in extractTarGzSafely cleanly', async (t) => {
    const dir = await createTempDir('lmcp-upd-corrupt-', t);
    const badGz = path.join(dir, 'corrupt.tar.gz');
    const outDir = path.join(dir, 'out');
    await writeFile(badGz, Buffer.from('not-a-real-gzip-stream'));
    await assert.rejects(() => extractTarGzSafely(Buffer.from('not-a-real-gzip-stream'), outDir));
    void badGz;
    void readFile;
  });
});
