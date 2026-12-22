// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  installMdmPortable,
  parseMdmSelfCheckOutput,
  parseSha256Sums,
  resolveDefaultMdmBinDir,
  resolveMdmAssetName,
  runMdmSelfCheck,
} from '../../src/local-download/mdm-installer.js';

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
