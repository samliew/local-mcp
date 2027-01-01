// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, it } from 'node:test';
import {
  installMdmPortable,
  resolveDefaultMdmBinDir,
  resolveMdmAssetName,
  runMdmSelfCheck,
} from '../../src/local-download/mdm-installer.js';
import { MdmManager } from '../../src/local-download/mdm-manager.js';
import { LocalDownloadService } from '../../src/local-download/service.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import { DEFAULT_DOWNLOAD_SETTINGS } from '../../src/shared/settings-store.js';
import { createTempDir } from '../helpers/test-utils.js';

/**
 * Helper to invoke a tool on LocalDownloadService.
 *
 * @param {LocalDownloadService} svc
 * @param {string} name
 * @param {Record<string, unknown>} [args]
 */
async function callDlTool(svc, name, args = {}) {
  try {
    const res = await svc.callTool(name, args, { scopes: ['download:read', 'download:write'] });
    const anyRes = /** @type {any} */ (res);
    let parsed = anyRes;
    if (anyRes && Array.isArray(anyRes.content) && typeof anyRes.content[0]?.text === 'string') {
      try {
        parsed = JSON.parse(anyRes.content[0].text);
      } catch {
        parsed = { raw: anyRes.content[0].text };
      }
    }
    return { isError: Boolean(anyRes?.isError), parsed };
  } catch (err) {
    return { isError: true, parsed: { error: err instanceof Error ? err.message : String(err) } };
  }
}

describe('mdm-installer deep coverage', () => {
  it('resolves binDir across env variants and rejects unsupported platforms/versions', () => {
    assert.ok(resolveDefaultMdmBinDir({ LOCAL_MCP_MDM_BIN_DIR: '/custom/mdm' }).endsWith('mdm'));
    assert.ok(resolveDefaultMdmBinDir({ LOCAL_MCP_DATA_DIR: '/custom/data' }).includes('custom'));
    assert.ok(resolveDefaultMdmBinDir({ LBM_DATA_DIR: '/legacy/data' }).includes('legacy'));

    assert.throws(() => resolveMdmAssetName('not-semver', 'linux', 'x64'), /Invalid Mister Download Manager version/);
    assert.throws(() => resolveMdmAssetName('0.6.0', 'darwin', 'arm64'), /not supported on macOS/);
    assert.throws(() => resolveMdmAssetName('0.6.0', 'freebsd', 'x64'), /No official portable/);
    assert.match(resolveMdmAssetName('0.6.0', 'win32', 'x64'), /\.zip$/);
    assert.match(resolveMdmAssetName('0.6.0', 'linux', 'x64'), /\.tar\.gz$/);
  });

  it('handles runMdmSelfCheck success, non-zero output, and bare error', async () => {
    const ok = await runMdmSelfCheck('/bin/mdm', {
      execFileFn: async () => ({ stdout: 'ok=true\nheadless=true', stderr: '' }),
    });
    assert.equal(ok.code, 0);

    const errWithOut = await runMdmSelfCheck('/bin/mdm', {
      execFileFn: async () => {
        const e = Object.assign(new Error('fail'), { code: 2, stdout: 'missing: ffmpeg', stderr: '' });
        throw e;
      },
    });
    assert.equal(errWithOut.code, 2);
    assert.equal(errWithOut.ok, false);

    const errBare = await runMdmSelfCheck('/bin/mdm', {
      execFileFn: async () => {
        throw new Error('ENOENT');
      },
    });
    assert.equal(errBare.code, -1);
    assert.match(errBare.error || '', /ENOENT/);
  });

  it('covers installMdmPortable error paths and successful streaming install', async (t) => {
    const binDir = await createTempDir('lmcp-mdm-inst-', t);
    const asset = resolveMdmAssetName('0.6.0', 'linux', 'x64');
    const archiveBytes = Buffer.from('fake-tar-gz-bytes');
    const realSha = crypto.createHash('sha256').update(archiveBytes).digest('hex');

    // Redirect origin guard on 'latest'
    await assert.rejects(
      () =>
        installMdmPortable({
          binDir,
          version: 'latest',
          platform: 'linux',
          arch: 'x64',
          fetchFn: async () =>
            /** @type {any} */ ({
              ok: true,
              status: 200,
              statusText: 'OK',
              url: 'https://evil.example.com/releases/tag/v1.0.0',
            }),
        }),
      /Refused unexpected redirect origin/
    );

    // GitHub latest HTTP error
    await assert.rejects(
      () =>
        installMdmPortable({
          binDir,
          version: 'latest',
          platform: 'linux',
          arch: 'x64',
          fetchFn: async () => /** @type {any} */ ({ ok: false, status: 503, statusText: 'Down', url: '' }),
        }),
      /HTTP 503/
    );

    // Missing checksum in SHA256SUMS.txt
    await assert.rejects(
      () =>
        installMdmPortable({
          binDir,
          version: '0.6.0',
          platform: 'linux',
          arch: 'x64',
          fetchFn: async () =>
            /** @type {any} */ ({
              ok: true,
              status: 200,
              statusText: 'OK',
              url: 'https://github.com/anefzaoui/misterdownloadmanager/releases/download/v0.6.0/SHA256SUMS.txt',
              headers: new Headers(),
              text: async () => '0'.repeat(64) + '  other-file.tar.gz\n',
            }),
        }),
      /Missing SHA-256 checksum/
    );

    // Insecure redirect on SHA256SUMS.txt
    await assert.rejects(
      () =>
        installMdmPortable({
          binDir,
          version: '0.6.0',
          platform: 'linux',
          arch: 'x64',
          fetchFn: async () =>
            /** @type {any} */ ({
              ok: true,
              status: 200,
              statusText: 'OK',
              url: 'http://insecure.example.com/SHA256SUMS.txt',
              headers: new Headers(),
              text: async () => '',
            }),
        }),
      /Refused insecure redirect/
    );

    // Oversized Content-Length on SHA256SUMS.txt
    await assert.rejects(
      () =>
        installMdmPortable({
          binDir,
          version: '0.6.0',
          platform: 'linux',
          arch: 'x64',
          fetchFn: async () =>
            /** @type {any} */ ({
              ok: true,
              status: 200,
              statusText: 'OK',
              url: 'https://github.com/x',
              headers: new Headers({ 'content-length': String(1024 * 1024) }),
              text: async () => '',
            }),
        }),
      /exceeds maximum allowed size/
    );

    // Checksum mismatch
    await assert.rejects(
      () =>
        installMdmPortable({
          binDir,
          version: '0.6.0',
          platform: 'linux',
          arch: 'x64',
          fetchFn: async (url) => {
            if (String(url).includes('SHA256SUMS')) {
              return /** @type {any} */ ({
                ok: true,
                status: 200,
                statusText: 'OK',
                url: String(url),
                headers: new Headers(),
                text: async () => `${'a'.repeat(64)}  ${asset}\n`,
              });
            }
            return /** @type {any} */ ({
              ok: true,
              status: 200,
              statusText: 'OK',
              url: String(url),
              headers: new Headers(),
              body: Readable.toWeb(Readable.from([archiveBytes])),
            });
          },
        }),
      /checksum mismatch/
    );

    // Full successful streaming install (with mocked tar extraction)
    const installed = await installMdmPortable({
      binDir,
      version: '0.6.0',
      platform: 'linux',
      arch: 'x64',
      skipSelfCheck: true,
      fetchFn: async (url) => {
        if (String(url).includes('SHA256SUMS')) {
          return /** @type {any} */ ({
            ok: true,
            status: 200,
            statusText: 'OK',
            url: String(url),
            headers: new Headers(),
            body: Readable.toWeb(Readable.from([Buffer.from(`${realSha}  ${asset}\n`)])),
          });
        }
        return /** @type {any} */ ({
          ok: true,
          status: 200,
          statusText: 'OK',
          url: String(url),
          headers: new Headers(),
          body: Readable.toWeb(Readable.from([archiveBytes])),
        });
      },
      archiveExecFileFn: async (_cmd, args) => {
        const destIdx = args.indexOf('-C');
        const destDir = destIdx >= 0 ? args[destIdx + 1] : '';
        if (destDir) {
          const wrapDir = path.join(destDir, 'mdm-0.6.0');
          await mkdir(path.join(wrapDir, 'data'), { recursive: true });
          await writeFile(path.join(wrapDir, 'misterdownloadmanager'), '#!/bin/sh\n');
          await writeFile(path.join(wrapDir, 'misterdownloadmanager-cli'), '#!/bin/sh\n');
        }
        return { stdout: '', stderr: '' };
      },
    });
    assert.equal(installed.ok, true);
    assert.equal(installed.sha256, realSha);
  });
});

describe('mdm-manager deep coverage', () => {
  it('handles setInstalling, setAutoRestart, updateSettings, getLogs limit, and restart()', async (t) => {
    const dir = await createTempDir('lmcp-mdm-mgr-', t);
    const binDir = path.join(dir, 'bin');
    const dataDir = path.join(dir, 'data');
    const dlDir = path.join(dir, 'downloads');
    await mkdir(binDir, { recursive: true });
    await mkdir(dataDir, { recursive: true });
    await mkdir(dlDir, { recursive: true });
    const appBin = path.join(
      binDir,
      process.platform === 'win32' ? 'misterdownloadmanager.exe' : 'misterdownloadmanager'
    );
    await writeFile(appBin, '#!/bin/sh\n');

    let nextPid = 424242;
    /** @type {any} */
    let activeChild = null;
    const makeFakeChild = () => {
      const c = Object.assign(new EventEmitter(), {
        pid: nextPid++,
        exitCode: null,
        signalCode: null,
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
      });
      activeChild = c;
      return c;
    };

    let readCalls = 0;
    let portOpen = false;
    const mgr = new MdmManager({
      settings: { ...DEFAULT_DOWNLOAD_SETTINGS, enabled: true, defaultDownloadDir: dlDir },
      binDir,
      dataDir,
      homeDir: dir,
      ipcPollIntervalMs: 10,
      startupTimeoutMs: 500,
      stopTimeoutMs: 100,
      orphanWaitMs: 50,
      resolveBinariesFn: () => ({ installed: true, appBin, cliBin: null, source: 'managed', versionInfo: null }),
      validatePathSafetyFn: (p) => ({ safe: true, resolvedPath: p }),
      readIpcEndpointFn: async () => {
        readCalls += 1;
        if (readCalls === 1) {
          throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        }
        return { port: 50000, token: `tok-${readCalls}`, mtimeMs: Date.now() + readCalls };
      },
      isPortOpenFn: async () => portOpen,
      spawnFn: /** @type {any} */ (
        () => {
          portOpen = true;
          return makeFakeChild();
        }
      ),
      killTreeFn: async () => {
        portOpen = false;
        if (activeChild) {
          activeChild.exitCode = 0;
          activeChild.emit('exit', 0, null);
        }
      },
      ipcClient: /** @type {any} */ ({
        invalidateEndpointCache: () => {},
        setApiEnabled: async () => {},
        list: async () => ({ downloads: [] }),
        requestExit: async () => {
          portOpen = false;
          if (activeChild && activeChild.exitCode === null) {
            activeChild.exitCode = 0;
            activeChild.emit('exit', 0, null);
          }
        },
      }),
      cliClient: /** @type {any} */ ({
        stopActiveProcesses: async () => {},
      }),
    });

    mgr.setInstalling(true);
    assert.equal(mgr.getSnapshot().state, 'installing');
    mgr.setInstalling(false);
    assert.equal(mgr.getSnapshot().state, 'stopped');

    mgr.setAutoRestart(false);
    const upd = mgr.updateSettings({ defaultDownloadDir: dlDir });
    assert.equal(upd.runtimeSettingsChanged, false);
    const upd2 = mgr.updateSettings({ enabled: false });
    assert.equal(upd2.runtimeSettingsChanged, true);
    mgr.updateSettings({ enabled: true });

    await mgr.start();
    assert.equal(mgr.getSnapshot().state, 'running');
    assert.ok(mgr.getLogs(1).length <= 1);
    activeChild.stdout.emit('data', Buffer.from('line1\nline2\n'));
    activeChild.stderr.emit('data', Buffer.from('err1\n'));
    activeChild.stdout.emit('close');
    activeChild.stderr.emit('close');

    // Second start while running is a no-op
    await mgr.start();
    assert.equal(mgr.getSnapshot().state, 'running');

    // Restart cleanly
    await mgr.restart();
    assert.equal(mgr.getSnapshot().state, 'running');

    await mgr.stop();
    assert.equal(mgr.getSnapshot().state, 'stopped');
  });
});

describe('local-download tools deep coverage', () => {
  it('covers guard, validation, checksum, schedule, throttle, and error branches', async (t) => {
    const dir = await createTempDir('lmcp-dl-deep-', t);
    const testFile = path.join(dir, 'sample.txt');
    await writeFile(testFile, 'hello download');
    const sha256 = crypto.createHash('sha256').update('hello download').digest('hex');

    const dlSvc = new LocalDownloadService({
      enabled: true,
      getDownloadSettings: () => ({ ...DEFAULT_DOWNLOAD_SETTINGS, enabled: true, defaultDownloadDir: dir }),
      isGlobalReadOnly: () => false,
      auditLog: new AuditLog(100),
      approvalQueue: new ApprovalQueue(),
      mdmManager: /** @type {any} */ ({
        getSnapshot: () => ({
          state: 'running',
          enabled: true,
          installed: true,
          version: '0.6.0',
          appBin: '/bin/mdm',
          cliBin: '/bin/mdm-cli',
          pid: 1,
          ipcPort: 50001,
          dataDir: dir,
          downloadDir: dir,
          downloadDirValid: true,
          configWarning: null,
          lastError: null,
          restartCount: 0,
        }),
        getSettings: () => ({ ...DEFAULT_DOWNLOAD_SETTINGS, enabled: true, defaultDownloadDir: dir }),
        getIpcClient: () => null,
        getCliClient: () => null,
        updateSettings: () => ({
          runtimeSettingsChanged: false,
          settings: { ...DEFAULT_DOWNLOAD_SETTINGS, defaultDownloadDir: dir },
        }),
        start: async () => {},
        stop: async () => {},
        restart: async () => {},
        getLogs: () => [],
      }),
      ipcClient: /** @type {any} */ ({
        list: async () => ({
          downloads: [
            {
              id: 1,
              name: 'sample.txt',
              dir,
              path: testFile,
              status: 'Completed',
              size: 14,
              downloaded: 14,
              speed: 0,
              queue: 'main',
              exists: true,
            },
          ],
          speed: 0,
          queues: ['main'],
          categories: [],
          free: 10 * 1024 * 1024 * 1024,
        }),
        add: async () => ({ ok: true, id: 2 }),
        act: async () => ({ done: [1], skipped: [] }),
        queueControl: async () => ({ done: [1], skipped: [] }),
        setLimit: async () => ({ ok: true }),
      }),
    });
    t.after(async () => /** @type {any} */ (dlSvc).stop?.());

    const listRes = await callDlTool(dlSvc, 'download_list', {});
    assert.equal(listRes.isError, false);

    const badChecksum = await callDlTool(dlSvc, 'download_verify_checksum', {
      file_path: testFile,
      expected: '0'.repeat(64),
      algorithm: 'sha256',
    });
    assert.equal(badChecksum.isError, false);
    assert.equal(badChecksum.parsed?.match, false);

    const goodChecksum = await callDlTool(dlSvc, 'download_verify_checksum', {
      file_path: testFile,
      expected: sha256,
      algorithm: 'sha256',
    });
    assert.equal(goodChecksum.isError, false);
    assert.equal(goodChecksum.parsed?.match, true);

    const badControl = await callDlTool(dlSvc, 'download_control', { action: 'pause', ids: [] });
    assert.equal(badControl.isError, true);

    const addBadUrl = await callDlTool(dlSvc, 'download_add', { url: 'ftp://not-allowed.test/file' });
    assert.equal(addBadUrl.isError, true);

    const schedRes = await callDlTool(dlSvc, 'download_schedule_set', {
      queue: 'main',
      startTime: '02:00',
      stopTime: '06:00',
      enabled: true,
    });
    assert.ok(schedRes.parsed);

    const throttleRes = await callDlTool(dlSvc, 'download_throttle_set', { speedLimitKbps: 512 });
    assert.ok(throttleRes.parsed);
  });
});
