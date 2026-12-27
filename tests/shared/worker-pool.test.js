// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { OfficeGenerator } from 'officeparser';
import sharp from 'sharp';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { destroyWorkerPool, runCpuTask } from '../../src/shared/worker-pool.js';
import { dataInspect, dataQuery, parseTabularBuffer } from '../../src/shared/workers/data-worker-tasks.js';
import { PDFDocument } from 'pdf-lib';
import runWorkerTask from '../../src/shared/workers/cpu-worker.js';
import { pdfFillForm, pdfInspectForm, pdfMerge, pdfStamp } from '../../src/shared/workers/pdf-worker-tasks.js';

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

// Merged from tests/shared/data-worker-tasks-branches.test.js
{
  describe('data-worker-tasks branch coverage', () => {
    it('covers CSV/TSV ArrayBuffer input, custom delimiter, duplicate/empty headers, and maxRows truncation', async () => {
      const csvText = 'id;;id;price\n1;a;10;2.5\n2;b;20;3.5\n3;c;30;4.5\n';
      const buf = Buffer.from(csvText, 'utf8');
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

      const parsed = await parseTabularBuffer({
        buffer: ab,
        format: 'csv',
        delimiter: ';',
        maxRows: 2,
      });
      assert.equal(parsed.format, 'csv');
      assert.deepEqual(parsed.columns, ['id', 'col_2', 'id_1', 'price']);
      assert.equal(parsed.rows.length, 2);
      assert.equal(parsed.totalRows, 3);
      assert.equal(parsed.truncated, true);

      const tsv = await parseTabularBuffer({
        buffer: Buffer.from('k\tv\nx\t1\n', 'utf8'),
        format: 'tsv',
      });
      assert.equal(tsv.format, 'tsv');
      assert.deepEqual(tsv.columns, ['k', 'v']);
      assert.equal(tsv.rows[0].v, 1);
    });

    it('covers JSONL object/primitive lines, mixed/null/boolean/real/integer column inference, and unsupported format', async () => {
      const jsonl = [
        JSON.stringify({ a: 1, b: true, c: null, d: 1.5, e: 'x', f: { nested: 1 } }),
        JSON.stringify({ a: 2, b: false, c: '', d: 2, e: 42, f: [1, 2] }),
        JSON.stringify('raw-scalar-line'),
        JSON.stringify([10, 20]),
      ].join('\n');

      const inspected = await dataInspect({
        buffer: Buffer.from(jsonl, 'utf8'),
        format: 'jsonl',
        sampleRows: 2,
      });
      assert.equal(inspected.format, 'jsonl');
      assert.equal(inspected.rowCount, 4);
      assert.equal(inspected.sampleRows.length, 2);

      const byName = new Map(inspected.columns.map((c) => [c.name, c]));
      assert.equal(byName.get('a')?.type, 'integer');
      assert.equal(byName.get('b')?.type, 'boolean');
      assert.equal(byName.get('c')?.type, 'null');
      assert.equal(byName.get('d')?.type, 'real');
      assert.equal(byName.get('e')?.type, 'mixed');
      assert.equal(byName.get('value')?.type, 'string');

      await assert.rejects(
        () =>
          parseTabularBuffer({
            buffer: Buffer.from('abc', 'utf8'),
            format: /** @type {any} */ ('xml'),
          }),
        /Unsupported tabular format/i
      );
    });

    it('covers dataQuery SQL validation, invalid table name, empty table, maxRows, and maxOutputBytes truncation', async () => {
      const csv = Buffer.from('id,flag,label\n1,true,alpha\n2,false,beta\n3,true,gamma\n', 'utf8');

      // Reject non-read-only SQL
      await assert.rejects(
        () =>
          dataQuery({
            tables: [{ name: 'items', buffer: csv, format: 'csv' }],
            sql: 'DELETE FROM items',
          }),
        /only SELECT|read-only|not allowed/i
      );

      // Reject invalid table name
      await assert.rejects(
        () =>
          dataQuery({
            tables: [{ name: 'bad-table-name!', buffer: csv, format: 'csv' }],
            sql: 'SELECT 1',
          }),
        /Invalid SQL table name/i
      );

      // Query with maxRows truncation & empty companion table
      const res = await dataQuery({
        tables: [
          { name: 'items', buffer: csv, format: 'csv' },
          { name: 'empty_tbl', buffer: Buffer.from('', 'utf8'), format: 'csv' },
        ],
        sql: 'SELECT id, flag, label FROM items ORDER BY id',
        maxRows: 2,
      });
      assert.equal(res.engine, 'sqlite-memory');
      assert.equal(res.rowCount, 2);
      assert.equal(res.truncated, true);
      assert.equal(res.tables.length, 2);

      // Query with maxOutputBytes truncation
      const bigRows = ['id,payload'];
      for (let i = 0; i < 40; i += 1) {
        bigRows.push(`${i},${'x'.repeat(120)}`);
      }
      const byteTrunc = await dataQuery({
        tables: [{ name: 'big', buffer: Buffer.from(bigRows.join('\n'), 'utf8'), format: 'csv' }],
        sql: 'SELECT id, payload FROM big',
        maxRows: 100,
        maxOutputBytes: 1024,
      });
      assert.equal(byteTrunc.truncated, true);
      assert.ok(byteTrunc.rowCount < 40);
    });
  });
}

// Merged from tests/shared/workers-branches.test.js
{
  /**
   * Builds an in-memory PDF with all AcroForm field types (text, checkbox, dropdown, radio, option list, button).
   *
   * @returns {Promise<Uint8Array>}
   */
  async function buildSampleFormPdf() {
    const doc = await PDFDocument.create();
    doc.setTitle('Sample Form');
    doc.setAuthor('Local MCP');
    const page1 = doc.addPage([400, 600]);
    doc.addPage([400, 600]);
    const form = doc.getForm();

    const textField = form.createTextField('full_name');
    textField.setText('Alice');
    textField.addToPage(page1, { x: 20, y: 500, width: 150, height: 20 });

    const cb = form.createCheckBox('agree');
    cb.addToPage(page1, { x: 20, y: 460, width: 20, height: 20 });

    const dd = form.createDropdown('country');
    dd.addOptions(['AU', 'US', 'UK']);
    dd.addToPage(page1, { x: 20, y: 420, width: 100, height: 20 });

    const radio = form.createRadioGroup('plan');
    radio.addOptionToPage('free', page1, { x: 20, y: 380, width: 15, height: 15 });
    radio.addOptionToPage('pro', page1, { x: 50, y: 380, width: 15, height: 15 });

    const optList = form.createOptionList('tags');
    optList.addOptions(['alpha', 'beta', 'gamma']);
    optList.addToPage(page1, { x: 20, y: 300, width: 120, height: 60 });

    const btn = form.createButton('submit_btn');
    btn.addToPage('Submit', page1, { x: 20, y: 240, width: 80, height: 25 });

    return await doc.save();
  }

  describe('pdf-worker-tasks and cpu-worker branch coverage', () => {
    it('covers pdfInspectForm and pdfFillForm across all field types, ArrayBuffer input, skipped fields, and flatten', async () => {
      const pdfBytes = await buildSampleFormPdf();
      const ab = /** @type {ArrayBuffer} */ (
        pdfBytes.buffer.slice(pdfBytes.byteOffset, pdfBytes.byteOffset + pdfBytes.byteLength)
      );

      const inspected = await pdfInspectForm({ buffer: ab });
      assert.equal(inspected.pageCount, 2);
      assert.equal(inspected.metadata.title, 'Sample Form');
      const types = new Set(inspected.fields.map((f) => f.type));
      assert.ok(types.has('text'));
      assert.ok(types.has('checkbox'));
      assert.ok(types.has('dropdown'));
      assert.ok(types.has('radio'));
      assert.ok(types.has('option_list'));

      // Fill with scalar values + uncheck + missing field + button field
      const filled1 = await pdfFillForm({
        buffer: pdfBytes,
        fields: {
          full_name: 'Bob',
          agree: false,
          country: ['AU'],
          plan: 'pro',
          tags: 'beta',
          submit_btn: 'ignored',
          nonexistent: 'x',
        },
        flatten: false,
      });
      assert.ok(filled1.filledFields.includes('full_name'));
      assert.ok(filled1.filledFields.includes('plan'));
      assert.ok(filled1.filledFields.includes('tags'));
      assert.ok(filled1.skippedFields.includes('submit_btn'));
      assert.ok(filled1.skippedFields.includes('nonexistent'));
      assert.equal(filled1.flattened, false);

      // Fill with array option_list, checked checkbox, scalar dropdown, and flatten=true
      const filled2 = await pdfFillForm({
        buffer: pdfBytes,
        fields: {
          agree: 'yes',
          country: 'US',
          tags: ['alpha', 'gamma'],
        },
        flatten: true,
      });
      assert.equal(filled2.flattened, true);
      assert.ok(filled2.buffer.byteLength > 0);
    });

    it('covers pdfMerge and pdfStamp error, range, and position branches', async () => {
      const pdfBytes = await buildSampleFormPdf();

      await assert.rejects(() => pdfMerge({ inputs: [{ buffer: pdfBytes }] }), /at least 2 input PDFs/);

      const merged = await pdfMerge({
        inputs: [
          { buffer: pdfBytes, pageStart: 5, pageEnd: 1 }, // start > end -> 0 pages
          { buffer: pdfBytes, pageStart: 1, pageEnd: 2 },
        ],
      });
      assert.deepEqual(merged.sourcePages, [0, 2]);
      assert.equal(merged.totalPages, 2);

      await assert.rejects(() => pdfStamp({ buffer: pdfBytes, text: '   ' }), /must not be empty/);

      for (const position of /** @type {const} */ ([
        'center',
        'top-left',
        'top-right',
        'bottom-left',
        'bottom-right',
      ])) {
        const stamped = await pdfStamp({
          buffer: pdfBytes,
          text: 'CONFIDENTIAL',
          position,
          pages: [1],
          fontSize: 16,
          opacity: 0.5,
          rotation: 10,
        });
        assert.equal(stamped.stampedPages, 1);
        assert.equal(stamped.totalPages, 2);
      }
    });

    it('covers cpu-worker dispatch for sharpOptimize formats, computeDiff, extractDocument error, astScanFiles, and unknown task', async () => {
      const rawPng = await sharp({
        create: { width: 4, height: 4, channels: 3, background: { r: 200, g: 100, b: 50 } },
      })
        .png()
        .toBuffer();
      const ab = /** @type {ArrayBuffer} */ (
        rawPng.buffer.slice(rawPng.byteOffset, rawPng.byteOffset + rawPng.byteLength)
      );

      const jpg = /** @type {any} */ (
        await runWorkerTask({
          task: 'sharpOptimize',
          payload: { buffer: ab, format: 'jpeg', maxWidth: 4, quality: 70 },
        })
      );
      assert.equal(jpg.mimeType, 'image/jpeg');

      const png = /** @type {any} */ (
        await runWorkerTask({ task: 'sharpOptimize', payload: { buffer: rawPng, format: 'png' } })
      );
      assert.equal(png.mimeType, 'image/png');

      const webp = /** @type {any} */ (
        await runWorkerTask({ task: 'sharpOptimize', payload: { buffer: rawPng, format: 'webp' } })
      );
      assert.equal(webp.mimeType, 'image/webp');

      const diff = /** @type {string} */ (
        await runWorkerTask({
          task: 'computeDiff',
          payload: { fileName: 'a.txt', oldText: 'hello\n', newText: 'world\n' },
        })
      );
      assert.match(diff, /-hello/);
      assert.match(diff, /\+world/);

      // extractDocument invalid page range
      const pdfBytes = await buildSampleFormPdf();
      await assert.rejects(
        () =>
          runWorkerTask({
            task: 'extractDocument',
            payload: { kind: 'pdf', buffer: pdfBytes, pageStart: 2, pageEnd: 1, maxChars: 1000 },
          }),
        /Invalid page range/
      );

      // astScanFiles search + multi-capture $$$ replacement
      const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-cpuw-')));
      try {
        const jsPath = path.join(tmpDir, 'sample.js');
        await writeFile(jsPath, 'console.log(1, 2);\n', 'utf8');

        const searchRes = /** @type {any} */ (
          await runWorkerTask({
            task: 'astScanFiles',
            payload: {
              files: [
                { absPath: jsPath, relPath: 'sample.js', langKey: 'javascript' },
                { absPath: path.join(tmpDir, 'missing.js'), relPath: 'missing.js', langKey: 'javascript' },
              ],
              pattern: 'console.log($$$ARGS)',
              maxResults: 5,
            },
          })
        );
        assert.equal(searchRes.matches.length, 1);

        const replaceRes = /** @type {any} */ (
          await runWorkerTask({
            task: 'astScanFiles',
            payload: {
              files: [{ absPath: jsPath, relPath: 'sample.js', langKey: 'javascript' }],
              pattern: 'console.log($$$ARGS)',
              replacement: 'logger.info($$$ARGS)',
            },
          })
        );
        assert.equal(replaceRes.edits.length, 1);
        assert.match(replaceRes.edits[0].afterContent, /logger\.info\(1, ?2\)/);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }

      // Unknown task
      await assert.rejects(
        () => runWorkerTask(/** @type {any} */ ({ task: 'does_not_exist', payload: {} })),
        /Unknown CPU worker task/
      );
    });
  });
}

describe('worker-pool edge and error handling', () => {
  after(async () => {
    await destroyWorkerPool();
  });

  it('rejects unknown worker task names cleanly', async () => {
    await assert.rejects(
      () => runCpuTask(/** @type {any} */ ('__nonexistent_task__'), {}),
      /unknown|unsupported|task/i
    );
  });

  it('destroys pool cleanly when called multiple times', async () => {
    await runCpuTask('computeDiff', { fileName: 'x.js', oldText: 'a\n', newText: 'b\n' });
    await destroyWorkerPool();
    await destroyWorkerPool();
    // Pool transparently recreates on subsequent task
    const diff = await runCpuTask('computeDiff', { fileName: 'y.js', oldText: '1\n', newText: '2\n' });
    assert.ok(String(diff).includes('+2'));
  });
});
