// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { OfficeGenerator } from 'officeparser';
import sharp from 'sharp';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { destroyWorkerPool, runCpuTask } from '../../src/shared/worker-pool.js';

describe('Wave 1: Piscina CPU Worker Pool', () => {
  after(async () => {
    await destroyWorkerPool();
  });

  it('computes unified diff patches inside worker thread', async () => {
    const patch = await runCpuTask('computeDiff', {
      fileName: 'demo.js',
      oldText: 'const a = 1;\nconst b = 2;\n',
      newText: 'const a = 1;\nconst b = 3;\n',
    });
    assert.equal(typeof patch, 'string');
    assert.ok(String(patch).includes('-const b = 2;'));
    assert.ok(String(patch).includes('+const b = 3;'));
  });

  it('optimizes images via sharp inside worker thread', async () => {
    const rawPng = await sharp({
      create: { width: 40, height: 20, channels: 3, background: { r: 10, g: 120, b: 240 } },
    })
      .png()
      .toBuffer();

    const out = await runCpuTask('sharpOptimize', {
      buffer: rawPng,
      maxWidth: 20,
      quality: 80,
      format: 'webp',
    });
    assert.equal(out.mimeType, 'image/webp');
    assert.equal(out.width, 20);
    assert.equal(out.height, 10);
    assert.ok(out.buffer.byteLength > 0);
  });

  it('respects already-aborted AbortSignal', async () => {
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() =>
      runCpuTask('computeDiff', { fileName: 'a.js', oldText: 'a', newText: 'b' }, { signal: ac.signal })
    );
  });

  it('extracts PDF and Office documents in worker thread with zero-copy transferList', async () => {
    const genDocx = await OfficeGenerator.generate(
      /** @type {any} */ ({
        type: 'docx',
        content: [{ type: 'paragraph', text: 'Worker thread Office extraction test' }],
        metadata: { title: 'Worker Doc' },
      }),
      'docx'
    );
    const buf = /** @type {Buffer} */ (genDocx.value);
    const u8 = new Uint8Array(buf.byteLength);
    u8.set(buf);

    const officeRes =
      /** @type {{ totalPages: number, metadata: Record<string, string>, truncated: boolean, text: string }} */ (
        await runCpuTask(
          'extractDocument',
          { kind: 'office', buffer: u8, maxChars: 1000 },
          { transferList: [u8.buffer] }
        )
      );
    assert.equal(officeRes.totalPages, 1);
    assert.equal(officeRes.truncated, false);
    assert.ok(officeRes.text.includes('Worker thread Office extraction test'));
    assert.equal(officeRes.metadata.title, 'Worker Doc');
    // Transferred buffer is detached on the main thread
    assert.equal(u8.byteLength, 0);
  });

  it('extracts valid ZIP archives inside worker thread via extractZip', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-wp-zip-'));
    try {
      const genDocx = await OfficeGenerator.generate(
        /** @type {any} */ ({
          type: 'docx',
          content: [{ type: 'paragraph', text: 'zip payload' }],
        }),
        'docx'
      );
      const zipPath = path.join(tmpDir, 'sample.zip');
      const stagingDir = path.join(tmpDir, 'staging');
      await writeFile(zipPath, /** @type {Buffer} */ (genDocx.value));
      await mkdir(stagingDir, { recursive: true });

      const res = /** @type {{ ok: boolean }} */ (
        await runCpuTask('extractZip', { archivePath: zipPath, stagingDir, maxTotalBytes: 10 * 1024 * 1024 })
      );
      assert.equal(res.ok, true);
      const contentTypes = await readFile(path.join(stagingDir, '[Content_Types].xml'), 'utf8');
      assert.ok(contentTypes.includes('Types'));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('offloads bulk ast_search and ast_replace (>= 6 files) via astScanFiles worker task', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-wp-ast-'));
    try {
      const srcDir = path.join(tmpDir, 'src');
      await mkdir(srcDir, { recursive: true });
      for (let i = 0; i < 7; i++) {
        await writeFile(path.join(srcDir, `file${i}.js`), `console.log("msg_${i}");\n`, 'utf8');
      }
      const svc = new LocalFolderService({
        initialMounts: [{ name: 'ws', rootPath: tmpDir, readOnly: false, addedAt: new Date().toISOString() }],
        secretGuardEnabled: true,
        snapshotDbPath: null,
      });
      try {
        const searchRes = /** @type {{ count: number, matches: Array<{ path: string }> }} */ (
          await svc.callTool(
            'ast_search',
            { mount: 'ws', path: 'src', pattern: 'console.log($ARG)', maxResults: 20 },
            { scopes: ['folder:read'] }
          )
        );
        assert.equal(searchRes.count, 7);

        const replaceRes = /** @type {{ filesChanged: number, dryRun: boolean }} */ (
          await svc.callTool(
            'ast_replace',
            { mount: 'ws', path: 'src', pattern: 'console.log($ARG)', replacement: 'logger.info($ARG)', dryRun: false },
            { scopes: ['folder:read', 'folder:write'] }
          )
        );
        assert.equal(replaceRes.dryRun, false);
        assert.equal(replaceRes.filesChanged, 7);
        const updated = await readFile(path.join(srcDir, 'file0.js'), 'utf8');
        assert.ok(updated.includes('logger.info("msg_0")'));
      } finally {
        await svc.stop();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
