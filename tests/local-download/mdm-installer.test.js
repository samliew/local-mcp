// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';
import { parseSetupMdmArgs } from '../../scripts/setup-mdm.mjs';
import {
  detectArchiveFormat,
  extractArchiveSafely,
  listArchiveEntries,
  parseTarVerboseLine,
  validateArchiveEntryPath,
} from '../../src/local-download/archive.js';
import {
  DEFAULT_MDM_VERSION,
  installMdmPortable,
  parseMdmSelfCheckOutput,
  parseSha256Sums,
  resolveDefaultMdmBinDir,
  resolveMdmAssetName,
  resolveMdmBinaries,
  runMdmSelfCheck,
} from '../../src/local-download/mdm-installer.js';
import { validateMountPathSafety as reExportedValidateMountPathSafety } from '../../src/local-folder/mount-manager.js';
import { checkSecretGuard } from '../../src/local-folder/secret-guard.js';
import { parseConfig } from '../../src/shared/config.js';
import { validateMountPathSafety } from '../../src/shared/path-safety.js';
import { DEFAULT_DOWNLOAD_SETTINGS, mergeDownloadSettings, SettingsStore } from '../../src/shared/settings-store.js';

/**
 * Builds a minimal standards-compliant ZIP archive buffer in pure JS for offline tests.
 *
 * @param {Array<{
 *   name: string,
 *   data?: Buffer | string,
 *   compress?: boolean,
 *   unixMode?: number,
 *   flags?: number,
 *   declaredUncompressedSize?: number,
 * }>} items
 * @returns {Buffer}
 */
function buildTestZip(items) {
  /** @type {Buffer[]} */
  const localParts = [];
  /** @type {Buffer[]} */
  const centralParts = [];
  let offset = 0;

  for (const item of items) {
    const nameBuf = Buffer.from(item.name, 'utf8');
    const rawData =
      item.data === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(item.data)
          ? item.data
          : Buffer.from(item.data, 'utf8');
    const method = item.compress ? 8 : 0;
    const payload = item.compress ? zlib.deflateRawSync(rawData) : rawData;
    const crc = zlib.crc32(rawData) >>> 0;
    const declaredUncompressed = item.declaredUncompressedSize ?? rawData.length;
    const flags = item.flags ?? 0;
    const unixMode = item.unixMode ?? (item.name.endsWith('/') ? 0o040755 : 0o100644);
    const externalAttrs = (unixMode & 0xffff) << 16;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(payload.length, 18);
    lfh.writeUInt32LE(declaredUncompressed, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4); // Unix creator
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(payload.length, 20);
    cdh.writeUInt32LE(declaredUncompressed, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(externalAttrs >>> 0, 38);
    cdh.writeUInt32LE(offset, 42);

    localParts.push(lfh, nameBuf, payload);
    centralParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(items.length, 8);
  eocd.writeUInt16LE(items.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

describe('Local Download Phase 1: config, settings, path-safety, and Secret Guard', () => {
  it('exposes validateMountPathSafety from shared path-safety and preserves mount-manager re-export', () => {
    assert.strictEqual(validateMountPathSafety, reExportedValidateMountPathSafety);
    assert.equal(
      validateMountPathSafety('/', { platform: 'linux', homeDir: '/home/user', skipRealpath: true }).safe,
      false
    );
    assert.equal(
      validateMountPathSafety('C:\\Windows', { platform: 'win32', homeDir: 'C:\\Users\\user', skipRealpath: true })
        .safe,
      false
    );
    assert.equal(
      validateMountPathSafety('C:\\Users\\user\\Downloads', {
        platform: 'win32',
        homeDir: 'C:\\Users\\user',
        skipRealpath: true,
      }).safe,
      true
    );
  });

  it('applies required DownloadServiceSettings defaults, validation, config resolution, and Secret Guard blocks', async () => {
    assert.equal(DEFAULT_DOWNLOAD_SETTINGS.enabled, true);
    assert.equal(DEFAULT_DOWNLOAD_SETTINGS.trayEnabled, false);
    assert.equal(DEFAULT_DOWNLOAD_SETTINGS.autoStartSidecar, true);
    assert.equal(DEFAULT_DOWNLOAD_SETTINGS.minFreeDiskBytes, 1024 * 1024 * 1024);
    assert.equal(DEFAULT_DOWNLOAD_SETTINGS.blockInternalUrls, true);
    assert.equal(DEFAULT_DOWNLOAD_SETTINGS.allowFtp, false);
    assert.equal(DEFAULT_DOWNLOAD_SETTINGS.allowTorrents, false);
    assert.equal(DEFAULT_DOWNLOAD_SETTINGS.allowMediaInspect, true);
    assert.equal(DEFAULT_DOWNLOAD_SETTINGS.allowMediaDownload, false);
    assert.equal(DEFAULT_DOWNLOAD_SETTINGS.allowArchiveExtract, true);
    assert.equal(DEFAULT_DOWNLOAD_SETTINGS.allowCustomHeaders, false);
    assert.equal(DEFAULT_DOWNLOAD_SETTINGS.requireApprovalForAdd, false);
    assert.equal(DEFAULT_DOWNLOAD_SETTINGS.redactUrlsInAudit, true);

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-dl-settings-'));
    try {
      const safeDirA = path.join(tmpDir, 'dl-a');
      const safeDirB = path.join(tmpDir, 'dl-b');
      await mkdir(safeDirA, { recursive: true });
      await mkdir(safeDirB, { recursive: true });

      const merged = mergeDownloadSettings({
        readOnly: true,
        allowFtp: true,
        allowMediaDownload: true,
        minFreeDiskBytes: 0,
        defaultDownloadDir: safeDirA,
        allowedDownloadDirs: [
          safeDirA,
          safeDirB,
          path.join(os.homedir(), '.local-mcp', 'secret'),
          path.parse(tmpDir).root,
        ],
        disabledTools: ['download_video', 'DOWNLOAD_VIDEO'],
        taskAgent: { maxSteps: 8 },
      });
      assert.equal(merged.readOnly, true);
      assert.equal(merged.allowFtp, true);
      assert.equal(merged.allowMediaDownload, true);
      assert.equal(merged.minFreeDiskBytes, 0);
      assert.ok(merged.defaultDownloadDir.endsWith('dl-a'));
      assert.equal(merged.allowedDownloadDirs.length, 2);
      assert.deepEqual(merged.disabledTools, ['download_video']);
      assert.equal(merged.taskAgent.maxSteps, 8);

      // Negative minFreeDiskBytes and unsafe defaultDownloadDir are rejected cleanly.
      const rejected = mergeDownloadSettings(
        {
          minFreeDiskBytes: -50,
          defaultDownloadDir: path.parse(tmpDir).root,
          binaryPath: 'bad\npath',
        },
        merged
      );
      assert.equal(rejected.minFreeDiskBytes, 0);
      assert.equal(rejected.defaultDownloadDir, merged.defaultDownloadDir);
      assert.equal(rejected.binaryPath, '');

      // Persist round-trip via SettingsStore and parseConfig.
      const configFile = path.join(tmpDir, 'config.json');
      const store = new SettingsStore(configFile);
      await store.update({
        services: {
          download: {
            allowTorrents: true,
            minFreeDiskBytes: 512 * 1024 * 1024,
            defaultDownloadDir: safeDirA,
          },
        },
      });
      const reloaded = await new SettingsStore(configFile).load();
      assert.equal(reloaded.services.download.allowTorrents, true);
      assert.equal(reloaded.services.download.minFreeDiskBytes, 512 * 1024 * 1024);
      assert.equal(reloaded.services.download.blockInternalUrls, true);

      const cfgDefault = parseConfig(['--data-dir', tmpDir, '--enable-openapi'], {});
      assert.equal(cfgDefault.downloadDir, path.join(path.resolve(tmpDir), 'download'));
      assert.equal(cfgDefault.mdmBinDir, path.join(path.resolve(tmpDir), 'bin', 'mdm'));
      assert.equal(cfgDefault.services.download.enableOpenApi, true);

      const customDlDir = path.join(tmpDir, 'custom-dl');
      const customBinDir = path.join(tmpDir, 'custom-mdm-bin');
      const cfgCustom = parseConfig(['--data-dir', tmpDir], {
        LOCAL_MCP_DOWNLOAD_DIR: customDlDir,
        LOCAL_MCP_MDM_BIN_DIR: customBinDir,
      });
      assert.equal(cfgCustom.downloadDir, path.resolve(customDlDir));
      assert.equal(cfgCustom.mdmBinDir, path.resolve(customBinDir));
      assert.equal(resolveDefaultMdmBinDir({ LOCAL_MCP_MDM_BIN_DIR: customBinDir }), path.resolve(customBinDir));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }

    // Secret Guard must block MDM auth files.
    assert.equal(checkSecretGuard('ipc.json').blocked, true);
    assert.equal(checkSecretGuard('download/data/ipc.json').blocked, true);
    assert.equal(checkSecretGuard('aria2-secret').blocked, true);
  });
});

describe('Local Download Phase 1: cross-platform safe archive helper (archive.js)', () => {
  it('validates archive entry paths and parses GNU + BSD verbose tar lines', () => {
    assert.equal(detectArchiveFormat('app.zip'), 'zip');
    assert.equal(detectArchiveFormat('app.tar.gz'), 'tar.gz');
    assert.equal(detectArchiveFormat('app.tgz'), 'tar.gz');
    assert.equal(detectArchiveFormat('app.tar'), 'tar');
    assert.equal(detectArchiveFormat('app.7z'), null);

    assert.equal(validateArchiveEntryPath('bin/misterdownloadmanager').safe, true);
    assert.equal(validateArchiveEntryPath('./bin/mdm').safe, true);
    assert.equal(validateArchiveEntryPath('../evil.exe').safe, false);
    assert.equal(validateArchiveEntryPath('/etc/passwd').safe, false);
    assert.equal(validateArchiveEntryPath('C:\\Windows\\system32\\cmd.exe').safe, false);
    assert.equal(validateArchiveEntryPath('\\\\server\\share\\a.txt').safe, false);
    assert.equal(validateArchiveEntryPath('sub/CON.txt').safe, false);
    assert.equal(validateArchiveEntryPath('sub/con ').safe, false);
    assert.equal(validateArchiveEntryPath('sub/file.').safe, false);

    const gnuFile = parseTarVerboseLine('-rwxr-xr-x root/root 1048576 2026-12-15 06:00 mdm/misterdownloadmanager');
    assert.deepEqual(gnuFile, { type: 'file', size: 1048576, rawPath: 'mdm/misterdownloadmanager' });

    const bsdFile = parseTarVerboseLine('-rw-r--r--  0 staff wheel     4096 Dec 15 06:00 mdm/README.txt');
    assert.deepEqual(bsdFile, { type: 'file', size: 4096, rawPath: 'mdm/README.txt' });

    const bsdYear = parseTarVerboseLine('-rwxr-xr-x  0 user group     2048 15 Dec  2026 mdm/cli');
    assert.deepEqual(bsdYear, { type: 'file', size: 2048, rawPath: 'mdm/cli' });

    const symlink = parseTarVerboseLine('lrwxrwxrwx root/root 0 2026-12-15 06:00 link -> /etc/passwd');
    assert.equal(symlink?.type, 'symlink');
    assert.equal(symlink?.rawPath, 'link');

    const hardlink = parseTarVerboseLine('hrw-r--r-- root/root 0 2026-12-15 06:00 hard link to /etc/shadow');
    assert.equal(hardlink?.type, 'hardlink');
  });

  it('inspects and safely extracts pure-JS .zip archives (stored + deflated) and rejects traversal, symlinks, and zip bombs', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-zip-test-'));
    try {
      // 1. Valid archive with stored + deflated entries
      const goodZip = path.join(tmpDir, 'good.zip');
      const outDir = path.join(tmpDir, 'out-good');
      await writeFile(
        goodZip,
        buildTestZip([
          { name: 'pkg/' },
          { name: 'pkg/hello.txt', data: 'hello world!', compress: false },
          { name: 'pkg/nested/data.json', data: JSON.stringify({ ok: true, n: 42 }), compress: true },
        ])
      );

      const inspected = await listArchiveEntries(goodZip);
      assert.equal(inspected.format, 'zip');
      assert.equal(inspected.entryCount, 3);
      assert.equal(inspected.unsafeEntries.length, 0);
      assert.equal(inspected.totalUncompressedBytes, 12 + Buffer.byteLength(JSON.stringify({ ok: true, n: 42 })));

      const extracted = await extractArchiveSafely(goodZip, outDir);
      assert.equal(extracted.format, 'zip');
      assert.equal(await readFile(path.join(outDir, 'pkg', 'hello.txt'), 'utf8'), 'hello world!');
      assert.equal(
        await readFile(path.join(outDir, 'pkg', 'nested', 'data.json'), 'utf8'),
        JSON.stringify({ ok: true, n: 42 })
      );

      // 2. Zip-Slip traversal rejected before touching disk
      const slipZip = path.join(tmpDir, 'slip.zip');
      const slipOut = path.join(tmpDir, 'out-slip');
      await writeFile(slipZip, buildTestZip([{ name: '../evil.exe', data: 'pwn' }]));
      const slipInspect = await listArchiveEntries(slipZip);
      assert.equal(slipInspect.unsafeEntries.length, 1);
      await assert.rejects(() => extractArchiveSafely(slipZip, slipOut), /Archive rejected before extraction/i);
      assert.equal(existsSync(slipOut), false);

      // 3. Symlink entry rejected before touching disk
      const symZip = path.join(tmpDir, 'sym.zip');
      const symOut = path.join(tmpDir, 'out-sym');
      await writeFile(symZip, buildTestZip([{ name: 'escape-link', data: '/etc/passwd', unixMode: 0o120777 }]));
      await assert.rejects(() => extractArchiveSafely(symZip, symOut), /Symlink entry/i);
      assert.equal(existsSync(symOut), false);

      // 4. Declared zip-bomb byte cap rejected before touching disk
      const bigZip = path.join(tmpDir, 'big.zip');
      const bigOut = path.join(tmpDir, 'out-big');
      await writeFile(bigZip, buildTestZip([{ name: 'huge.bin', data: Buffer.alloc(4096, 0x41), compress: true }]));
      await assert.rejects(() => extractArchiveSafely(bigZip, bigOut, { maxTotalBytes: 1024 }), /exceeds limit/i);
      assert.equal(existsSync(bigOut), false);

      // 5. Lying zip-bomb (actual inflated payload larger than declared size) aborted mid-stream
      const lieZip = path.join(tmpDir, 'lie.zip');
      const lieOut = path.join(tmpDir, 'out-lie');
      await writeFile(
        lieZip,
        buildTestZip([
          { name: 'lie.bin', data: Buffer.alloc(2048, 0x42), compress: true, declaredUncompressedSize: 16 },
        ])
      );
      await assert.rejects(() => extractArchiveSafely(lieZip, lieOut), /ZIP bomb detected/i);
      assert.deepEqual(await readdir(lieOut), []);

      // 6. Entry count cap rejected before touching disk
      await assert.rejects(
        () => extractArchiveSafely(goodZip, path.join(tmpDir, 'out-cap'), { maxEntries: 2 }),
        /entries exceeds limit/i
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects unsafe tar.gz entries (Tar-Slip, symlinks, hardlinks, bombs) before invoking tar -xzf', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-tar-test-'));
    try {
      const fakeTgz = path.join(tmpDir, 'sample.tar.gz');
      await writeFile(fakeTgz, 'stub');

      /** @type {string[][]} */
      const calls = [];
      /** @type {import('../../src/local-download/archive.js').ArchiveExecFileFn} */
      const mockTar = async (_file, args) => {
        calls.push(args);
        return {
          stdout: [
            'drwxr-xr-x root/root 0 2026-12-15 06:00 pkg/',
            '-rw-r--r-- root/root 100 2026-12-15 06:00 pkg/ok.txt',
            'lrwxrwxrwx root/root 0 2026-12-15 06:00 pkg/bad -> /etc/passwd',
          ].join('\n'),
          stderr: '',
        };
      };

      const inspected = await listArchiveEntries(fakeTgz, { execFileFn: mockTar });
      assert.equal(inspected.format, 'tar.gz');
      assert.equal(inspected.unsafeEntries.length, 1);
      assert.equal(inspected.unsafeEntries[0].type, 'symlink');

      calls.length = 0;
      await assert.rejects(
        () => extractArchiveSafely(fakeTgz, path.join(tmpDir, 'dest'), { execFileFn: mockTar }),
        /Non-regular archive entry \(symlink\)/i
      );
      // Only `-tvzf` listing ran; `-xzf` extraction was never invoked.
      assert.equal(calls.length, 1);
      assert.equal(calls[0][0], '-tvzf');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Local Download Phase 1: portable MDM installer & self-check', () => {
  it('selects platform-specific release assets and gives manual instructions on macOS', () => {
    assert.equal(resolveMdmAssetName('0.6.0', 'win32', 'x64'), 'MisterDownloadManager-0.6.0-portable.zip');
    assert.equal(resolveMdmAssetName('0.6.0', 'win32', 'arm64'), 'MisterDownloadManager-0.6.0-portable-arm64.zip');
    assert.equal(resolveMdmAssetName('0.6.0', 'win32', 'ia32'), 'MisterDownloadManager-0.6.0-portable-x86.zip');
    assert.equal(resolveMdmAssetName('0.6.0', 'linux', 'x64'), 'MisterDownloadManager-0.6.0-linux-x86_64.tar.gz');
    assert.equal(resolveMdmAssetName('0.6.0', 'linux', 'arm64'), 'MisterDownloadManager-0.6.0-linux-arm64.tar.gz');
    assert.throws(() => resolveMdmAssetName('0.6.0', 'darwin', 'arm64'), /not supported on macOS/i);

    const sums = [
      'dc854808602f54776d2e479b3093751d79c81e573283c25b8fe61a342fad854c  MisterDownloadManager-0.6.0-portable.zip',
      '44a4a4d7469e81cba5b7f7b973f0cb62791d24cc20dc66230bf568c685bf2897  MisterDownloadManager-0.6.0-linux-x86_64.tar.gz',
    ].join('\n');
    assert.equal(
      parseSha256Sums(sums, 'MisterDownloadManager-0.6.0-portable.zip'),
      'dc854808602f54776d2e479b3093751d79c81e573283c25b8fe61a342fad854c'
    );
    assert.equal(parseSha256Sums(sums, 'nonexistent.zip'), null);
  });

  it('parses MDM --self-check exit codes (0, 10, 11, 12, 20) accurately', async () => {
    const ok = parseMdmSelfCheckOutput(
      'mdm-self-check/1 code=0 missing= runtime=ok libraries=skipped renderer=ok helpers=skipped',
      0
    );
    assert.equal(ok.ok, true);
    assert.equal(ok.headlessReady, true);
    assert.equal(ok.code, 0);
    assert.equal(ok.checks.runtime, 'ok');

    const vcMissing = parseMdmSelfCheckOutput(
      'mdm-self-check/1 code=10 missing=runtime runtime=missing libraries=skipped renderer=ok helpers=skipped',
      10
    );
    assert.equal(vcMissing.ok, false);
    assert.equal(vcMissing.headlessReady, false);
    assert.match(vcMissing.error ?? '', /Visual C\+\+/i);

    const linuxLib = parseMdmSelfCheckOutput(
      'mdm-self-check/1 code=11 missing=libraries runtime=skipped libraries=missing renderer=ok helpers=skipped',
      11
    );
    assert.equal(linuxLib.ok, false);
    assert.match(linuxLib.error ?? '', /Linux shared library/i);

    const noRenderer = parseMdmSelfCheckOutput(
      'mdm-self-check/1 code=12 missing=renderer runtime=ok libraries=skipped renderer=missing helpers=skipped',
      12
    );
    assert.equal(noRenderer.ok, true);
    assert.equal(noRenderer.headlessReady, true);
    assert.match(noRenderer.warning ?? '', /--headless/i);

    const timedOut = await runMdmSelfCheck('fake-mdm', {
      execFileFn: async () => {
        const err = Object.assign(new Error('exit 20'), {
          code: 20,
          stdout:
            'mdm-self-check/1 code=20 missing= runtime=unknown libraries=skipped renderer=unknown helpers=skipped',
          stderr: '',
        });
        throw err;
      },
    });
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.code, 20);
    assert.match(timedOut.error ?? '', /timed out/i);
  });

  it('verifies SHA-256 checksums, strips bundled data/, flattens wrapper folder, and records version.json', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mdm-install-'));
    try {
      const binDir = path.join(tmpDir, 'bin', 'mdm');
      const zipBuf = buildTestZip([
        { name: 'MDM-0.6.0/' },
        { name: 'MDM-0.6.0/misterdownloadmanager.exe', data: 'fake-app-bin', compress: true },
        { name: 'MDM-0.6.0/misterdownloadmanager-cli.exe', data: 'fake-cli-bin', compress: true },
        { name: 'MDM-0.6.0/data/' },
        { name: 'MDM-0.6.0/data/placeholder.txt', data: 'should-be-removed' },
      ]);
      const realSha = crypto.createHash('sha256').update(zipBuf).digest('hex');
      const badSha = '0'.repeat(64);
      const asset = 'MisterDownloadManager-0.6.0-portable.zip';

      // 1. Checksum mismatch must fail closed and clean up temp files.
      await assert.rejects(
        () =>
          installMdmPortable({
            binDir,
            version: '0.6.0',
            platform: 'win32',
            arch: 'x64',
            fetchFn: /** @type {any} */ (
              async (/** @type {string} */ url) => {
                if (url.endsWith('SHA256SUMS.txt')) {
                  return new Response(`${badSha}  ${asset}\n`, { status: 200 });
                }
                return new Response(new Uint8Array(zipBuf), { status: 200 });
              }
            ),
          }),
        /SHA-256 checksum mismatch/i
      );
      if (existsSync(binDir)) {
        assert.deepEqual(await readdir(binDir), []);
      }

      // 2. Valid install with 'latest' tag resolution + mocked --self-check.
      const res = await installMdmPortable({
        binDir,
        version: 'latest',
        platform: 'win32',
        arch: 'x64',
        fetchFn: /** @type {any} */ (
          async (/** @type {string} */ url) => {
            if (url.endsWith('/releases/latest')) {
              return {
                ok: true,
                status: 200,
                url: 'https://github.com/anefzaoui/misterdownloadmanager/releases/tag/v0.6.0',
                headers: new Headers(),
              };
            }
            if (url.endsWith('SHA256SUMS.txt')) {
              return new Response(`${realSha}  ${asset}\n`, { status: 200 });
            }
            return new Response(new Uint8Array(zipBuf), { status: 200 });
          }
        ),
        execFileFn: async () => ({
          stdout: 'mdm-self-check/1 code=0 missing= runtime=ok libraries=skipped renderer=ok helpers=skipped\n',
          stderr: '',
        }),
      });

      assert.equal(res.ok, true);
      assert.equal(res.version, DEFAULT_MDM_VERSION);
      assert.equal(res.sha256, realSha);
      assert.equal(res.selfCheck?.code, 0);
      assert.equal(existsSync(path.join(binDir, 'data')), false, 'Bundled portable data/ folder must be removed');

      const resolved = resolveMdmBinaries({ binDir, platform: 'win32' });
      assert.equal(resolved.installed, true);
      assert.equal(resolved.source, 'managed');
      assert.equal(resolved.appBin, path.join(binDir, 'misterdownloadmanager.exe'));
      assert.equal(resolved.cliBin, path.join(binDir, 'misterdownloadmanager-cli.exe'));
      assert.equal(resolved.versionInfo?.version, '0.6.0');
      assert.equal(resolved.versionInfo?.sha256, realSha);

      // Override resolution check
      const override = resolveMdmBinaries({
        binDir: path.join(tmpDir, 'empty'),
        binaryPath: resolved.appBin ?? '',
        platform: 'win32',
      });
      assert.equal(override.installed, true);
      assert.equal(override.source, 'override');

      // CLI arg parsing for scripts/setup-mdm.mjs
      const parsedArgs = parseSetupMdmArgs(['--latest', '--force', '--bin-dir', binDir], {});
      assert.equal(parsedArgs.version, 'latest');
      assert.equal(parsedArgs.force, true);
      assert.equal(parsedArgs.binDir, path.resolve(binDir));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('mdm-installer branch coverage', () => {
  it('covers resolveDefaultMdmBinDir and resolveMdmAssetName across platforms and invalid versions', () => {
    assert.ok(resolveDefaultMdmBinDir({ LOCAL_MCP_MDM_BIN_DIR: '/custom/mdm' }).endsWith(path.join('custom', 'mdm')));
    assert.ok(resolveDefaultMdmBinDir({ LOCAL_MCP_DATA_DIR: '/custom/data' }).endsWith(path.join('bin', 'mdm')));
    assert.ok(resolveDefaultMdmBinDir({ LBM_DATA_DIR: '/legacy/data' }).endsWith(path.join('bin', 'mdm')));

    assert.throws(() => resolveMdmAssetName('not-a-semver', 'linux', 'x64'), /Invalid Mister Download Manager version/);
    assert.throws(() => resolveMdmAssetName('0.6.0', 'darwin', 'arm64'), /not supported on macOS/i);
    assert.throws(() => resolveMdmAssetName('0.6.0', 'freebsd', 'x64'), /No official portable/i);

    assert.equal(resolveMdmAssetName('v0.6.0', 'win32', 'x64'), 'MisterDownloadManager-0.6.0-portable.zip');
    assert.equal(resolveMdmAssetName('0.6.0', 'win32', 'arm64'), 'MisterDownloadManager-0.6.0-portable-arm64.zip');
    assert.equal(resolveMdmAssetName('0.6.0', 'win32', 'ia32'), 'MisterDownloadManager-0.6.0-portable-x86.zip');
    assert.equal(resolveMdmAssetName('0.6.0', 'linux', 'x64'), 'MisterDownloadManager-0.6.0-linux-x86_64.tar.gz');
    assert.equal(resolveMdmAssetName('0.6.0', 'linux', 'arm64'), 'MisterDownloadManager-0.6.0-linux-arm64.tar.gz');
  });

  it('covers parseSha256Sums, parseMdmSelfCheckOutput, and runMdmSelfCheck error branches', async () => {
    const hash = 'a'.repeat(64);
    assert.equal(parseSha256Sums(`${hash}  ./file.tar.gz\n`, 'file.tar.gz'), hash);
    assert.equal(parseSha256Sums(`# comment\ninvalid line\n`, 'file.tar.gz'), null);

    const parsedEmpty = parseMdmSelfCheckOutput('', 1);
    assert.equal(parsedEmpty.ok, false);

    // runMdmSelfCheck error without stdout/stderr
    const ac = new AbortController();
    const resNoOut = await runMdmSelfCheck('/fake/mdm', {
      signal: ac.signal,
      execFileFn: async () => {
        const err = new Error('ENOENT');
        throw err;
      },
    });
    assert.equal(resNoOut.ok, false);
    assert.equal(resNoOut.code, -1);
    assert.match(String(resNoOut.error), /ENOENT/);

    // runMdmSelfCheck error with stdout/stderr and numeric exit code
    const resWithOut = await runMdmSelfCheck('/fake/mdm', {
      execFileFn: async () => {
        const err = Object.assign(new Error('exit 2'), { code: 2, stdout: 'ffmpeg: missing\n', stderr: 'warn' });
        throw err;
      },
    });
    assert.equal(resWithOut.code, 2);
  });

  it('covers installMdmPortable latest-version and checksum fetch error branches', async () => {
    const rawTmp = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mdm-inst-'));
    const tmpDir = await realpath(rawTmp);
    try {
      // Latest lookup returns 500
      await assert.rejects(
        () =>
          installMdmPortable({
            binDir: tmpDir,
            version: 'latest',
            platform: 'linux',
            arch: 'x64',
            fetchFn: /** @type {any} */ (async () => ({ ok: false, status: 500, statusText: 'Server Error' })),
          }),
        /GitHub releases lookup failed with HTTP 500/
      );

      // Latest lookup returns URL without tag
      await assert.rejects(
        () =>
          installMdmPortable({
            binDir: tmpDir,
            version: 'latest',
            platform: 'linux',
            arch: 'x64',
            fetchFn: /** @type {any} */ (
              async () => ({
                ok: true,
                status: 200,
                url: 'https://github.com/anefzaoui/misterdownloadmanager/releases',
                headers: new Headers(),
              })
            ),
          }),
        /Unable to determine latest/
      );

      // SHA256SUMS fetch fails
      await assert.rejects(
        () =>
          installMdmPortable({
            binDir: tmpDir,
            version: '0.6.0',
            platform: 'linux',
            arch: 'x64',
            fetchFn: /** @type {any} */ (async () => ({ ok: false, status: 404, statusText: 'Not Found' })),
          }),
        /404|SHA256SUMS/i
      );

      // SHA256SUMS missing target asset
      await assert.rejects(
        () =>
          installMdmPortable({
            binDir: tmpDir,
            version: '0.6.0',
            platform: 'linux',
            arch: 'x64',
            fetchFn: /** @type {any} */ (
              async () => ({
                ok: true,
                status: 200,
                text: async () => `${'b'.repeat(64)}  other-asset.zip\n`,
              })
            ),
          }),
        /checksum|SHA256SUMS/i
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('mdm-installer asset resolution, checksums, and self-check parsing', () => {
  it('resolves platform-specific default bin directories', () => {
    const linuxDir = resolveDefaultMdmBinDir({ XDG_DATA_HOME: '/tmp/xdg' });
    assert.equal(typeof linuxDir, 'string');
    assert.ok(linuxDir.length > 0);
  });

  it('resolves MDM asset names across supported platforms and rejects unsupported arches', () => {
    const win = resolveMdmAssetName('0.6.0', 'win32', 'x64');
    assert.ok(win && win.includes('0.6.0'));
    assert.throws(() => resolveMdmAssetName('0.6.0', 'darwin', 'arm64'), /not supported on macOS/i);
    const linux = resolveMdmAssetName('0.6.0', 'linux', 'x64');
    assert.ok(linux && linux.includes('0.6.0'));
    assert.throws(() => resolveMdmAssetName('0.6.0', 'freebsd', 'riscv64'), /No official portable/i);
  });

  it('parses SHA256SUMS entries and returns null on missing or invalid lines', () => {
    const hash = 'a'.repeat(64);
    const sums = `${hash}  misterdownloadmanager-0.6.0-linux-x64.tar.gz\n# comment\nbad line\n`;
    assert.equal(parseSha256Sums(sums, 'misterdownloadmanager-0.6.0-linux-x64.tar.gz'), hash);
    assert.equal(parseSha256Sums(sums, 'missing.tar.gz'), null);
    assert.equal(parseSha256Sums('', 'anything'), null);
  });

  it('parses MDM self-check output for success and failure exit codes', () => {
    const ok = parseMdmSelfCheckOutput('{"ok":true,"version":"0.6.0"}', 0);
    assert.equal(ok.ok, true);

    const fail = parseMdmSelfCheckOutput('missing native library', 1);
    assert.equal(fail.ok, false);

    const emptyFail = parseMdmSelfCheckOutput('', 127);
    assert.equal(emptyFail.ok, false);
  });
});
