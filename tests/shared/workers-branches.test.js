// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import runWorkerTask from '../../src/shared/workers/cpu-worker.js';
import { pdfFillForm, pdfInspectForm, pdfMerge, pdfStamp } from '../../src/shared/workers/pdf-worker-tasks.js';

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

    for (const position of /** @type {const} */ (['center', 'top-left', 'top-right', 'bottom-left', 'bottom-right'])) {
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
      await runWorkerTask({ task: 'sharpOptimize', payload: { buffer: ab, format: 'jpeg', maxWidth: 4, quality: 70 } })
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
