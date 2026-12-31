// @ts-check
/**
 * Opt-in live integration smoke test for Mister Download Manager (`LOCAL_MCP_TEST_MDM=1`).
 *
 * Downloads the pinned official MDM v0.6.0 portable archive into a temporary directory,
 * verifies `SHA256SUMS.txt`, executes `--self-check`, starts MDM in `--headless` mode with
 * `MDM_REMOTE=off`, downloads a file from a local loopback HTTP server, pauses/resumes/removes
 * it over TCP IPC, and verifies clean `exit` shutdown with zero orphaned processes.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { installMdmPortable } from '../../src/local-download/mdm-installer.js';
import { MdmManager } from '../../src/local-download/mdm-manager.js';
import { createTempDir } from '../helpers/test-utils.js';

const RUN_LIVE_MDM = process.env.LOCAL_MCP_TEST_MDM === '1';

describe('Local Download live MDM integration (opt-in via LOCAL_MCP_TEST_MDM=1)', { skip: !RUN_LIVE_MDM }, () => {
  it('installs MDM v0.6.0, verifies checksum, boots --headless, downloads a loopback file, and exits cleanly', async (t) => {
    const tmpRoot = await createTempDir('lmcp-mdm-live-', t);
    const binDir = path.join(tmpRoot, 'bin', 'mdm');
    const dataDir = path.join(tmpRoot, 'download', 'data');
    const dlDir = path.join(tmpRoot, 'Downloads');
    await mkdir(dlDir, { recursive: true });

    const payloadBytes = Buffer.from('Hello from local-mcp live MDM integration test!\n'.repeat(256), 'utf8');
    let releaseSlow = false;
    /** @type {Set<import('node:http').ServerResponse>} */
    const openSlowResponses = new Set();
    const fileServer = http.createServer((req, res) => {
      if (req.url === '/sample.txt') {
        res.writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'content-length': String(payloadBytes.length),
          'accept-ranges': 'bytes',
        });
        res.end(payloadBytes);
        return;
      }
      if (req.url === '/slow.txt') {
        res.writeHead(200, {
          'content-type': 'text/plain; charset=utf-8',
          'content-length': String(payloadBytes.length),
          'accept-ranges': 'bytes',
        });
        if (releaseSlow) {
          res.end(payloadBytes);
          return;
        }
        res.write(payloadBytes.subarray(0, 64));
        openSlowResponses.add(res);
        res.on('close', () => openSlowResponses.delete(res));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => fileServer.listen(0, '127.0.0.1', () => resolve(undefined)));
    const filePort = /** @type {import('node:net').AddressInfo} */ (fileServer.address()).port;

    const mgr = new MdmManager({
      binDir,
      dataDir,
      homeDir: tmpRoot,
      autoRestart: false,
      settings: {
        defaultDownloadDir: dlDir,
        blockInternalUrls: false,
      },
    });

    try {
      const installed = await installMdmPortable({ binDir });
      assert.equal(installed.ok, true);
      assert.equal(installed.version, '0.6.0');

      await mgr.start();
      const snap = mgr.getSnapshot();
      assert.equal(snap.state, 'running');
      assert.ok(snap.ipcPort && snap.ipcPort > 0);

      const ipc = mgr.getIpcClient();
      const testFileUrl = ['http', '://', '127.0.0.1', `:${filePort}/sample.txt`].join('');
      await ipc.add({ url: testFileUrl, dir: dlDir, name: 'sample.txt', silent: true });

      const deadline = Date.now() + 20_000;
      /** @type {number | null} */
      let sampleId = null;
      while (Date.now() < deadline) {
        const listRes = await ipc.list();
        const found = listRes.downloads.find((d) => d.name === 'sample.txt');
        if (found && found.status === 'Complete') {
          sampleId = found.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      assert.ok(sampleId !== null, 'Expected sample.txt download to complete');

      const savedContent = await readFile(path.join(dlDir, 'sample.txt'));
      assert.deepEqual(savedContent, payloadBytes);

      // Exercise pause, resume, and remove over IPC with a held transfer.
      const slowUrl = ['http', '://', '127.0.0.1', `:${filePort}/slow.txt`].join('');
      await ipc.add({ url: slowUrl, dir: dlDir, name: 'slow.txt', silent: true });

      const slowDeadline = Date.now() + 10_000;
      /** @type {number | null} */
      let slowId = null;
      while (Date.now() < slowDeadline) {
        const listRes = await ipc.list();
        const found = listRes.downloads.find((d) => d.name === 'slow.txt');
        if (found) {
          slowId = found.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(slowId !== null, 'Expected slow.txt download entry');

      await ipc.act('pause', [slowId]);
      releaseSlow = true;
      for (const r of openSlowResponses) r.destroy();
      await ipc.act('start', [slowId]);

      const resumeDeadline = Date.now() + 20_000;
      let slowCompleted = false;
      while (Date.now() < resumeDeadline) {
        const listRes = await ipc.list();
        const found = listRes.downloads.find((d) => d.id === slowId);
        if (found && found.status === 'Complete') {
          slowCompleted = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      assert.equal(slowCompleted, true);

      const removeRes = await ipc.act('remove', [sampleId, slowId]);
      assert.ok(removeRes.done.includes(sampleId));
      assert.ok(removeRes.done.includes(slowId));

      await mgr.stop();
      assert.equal(mgr.getSnapshot().state, 'stopped');
    } finally {
      for (const r of openSlowResponses) r.destroy();
      await mgr.stop().catch(() => {});
      await new Promise((resolve) => fileServer.close(() => resolve(undefined)));
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
