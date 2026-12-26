// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { createPdfTools } from '../../src/local-folder/tools/pdf-tools.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { destroyWorkerPool } from '../../src/shared/worker-pool.js';
import { createDataTools } from '../../src/local-folder/tools/data-tools.js';

describe('local-folder pdf-tools (inspect, fill, merge, stamp)', () => {
  /** @type {string} */
  let tmpDir;
  /** @type {MountManager} */
  let mounts;
  /** @type {Map<string, import('../../src/shared/mcp-service-base.js').McpToolEntry>} */
  let tools;

  before(async () => {
    tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-pdf-tools-')));
    mounts = new MountManager([{ name: 'work', rootPath: tmpDir, readOnly: false, addedAt: new Date().toISOString() }]);
    tools = new Map(createPdfTools().map((t) => [t.name, t]));

    // Build a sample PDF with AcroForm fields
    const formPdf = await PDFDocument.create();
    formPdf.setTitle('Sample Application');
    const page = formPdf.addPage([600, 800]);
    const form = formPdf.getForm();
    const nameField = form.createTextField('applicant_name');
    nameField.setText('');
    nameField.addToPage(page, { x: 50, y: 700, width: 200, height: 24 });
    const agreeField = form.createCheckBox('agree_terms');
    agreeField.addToPage(page, { x: 50, y: 650, width: 18, height: 18 });
    const roleField = form.createDropdown('role');
    roleField.addOptions(['Engineer', 'Designer', 'Manager']);
    roleField.addToPage(page, { x: 50, y: 600, width: 160, height: 24 });
    await writeFile(path.join(tmpDir, 'form.pdf'), await formPdf.save());

    // Build a second 2-page PDF for merging
    const doc2 = await PDFDocument.create();
    doc2.addPage([595, 842]);
    doc2.addPage([595, 842]);
    await writeFile(path.join(tmpDir, 'extra.pdf'), await doc2.save());
  });

  after(async () => {
    await destroyWorkerPool();
    await rm(tmpDir, { recursive: true, force: true });
  });

  function makeCtx(overrides = {}) {
    return {
      mounts,
      getSecurity: () => ({
        readOnly: false,
        secretGuardEnabled: true,
        shellEnabled: false,
        requireWriteApproval: false,
        ...overrides,
      }),
    };
  }

  it('inspects AcroForm fields, fills them, and verifies updated values', async () => {
    const inspect = tools.get('pdf_inspect_form');
    const fill = tools.get('pdf_fill_form');
    assert.ok(inspect && fill);

    const beforeInfo = /** @type {any} */ (await inspect.handler({ mount: 'work', path: 'form.pdf' }, makeCtx()));
    assert.equal(beforeInfo.pageCount, 1);
    assert.equal(beforeInfo.metadata.title, 'Sample Application');
    assert.equal(beforeInfo.fields.length, 3);

    const filled = /** @type {any} */ (
      await fill.handler(
        {
          mount: 'work',
          path: 'form.pdf',
          outputPath: 'filled.pdf',
          fields: { applicant_name: 'Sam Liew', agree_terms: true, role: 'Engineer', unknown_field: 'x' },
          flatten: false,
        },
        makeCtx()
      )
    );
    assert.equal(filled.ok, true);
    assert.deepEqual(filled.filledFields, ['applicant_name', 'agree_terms', 'role']);
    assert.deepEqual(filled.skippedFields, ['unknown_field']);

    const afterInfo = /** @type {any} */ (await inspect.handler({ mount: 'work', path: 'filled.pdf' }, makeCtx()));
    const nameField = afterInfo.fields.find((/** @type {any} */ f) => f.name === 'applicant_name');
    const agreeField = afterInfo.fields.find((/** @type {any} */ f) => f.name === 'agree_terms');
    assert.equal(nameField?.value, 'Sam Liew');
    assert.equal(agreeField?.value, true);
  });

  it('merges PDFs with page ranges and stamps pages', async () => {
    const merge = tools.get('pdf_merge');
    const stamp = tools.get('pdf_stamp');
    const inspect = tools.get('pdf_inspect_form');
    assert.ok(merge && stamp && inspect);

    const merged = /** @type {any} */ (
      await merge.handler(
        {
          mount: 'work',
          inputs: [{ path: 'form.pdf' }, { path: 'extra.pdf', pageStart: 1, pageEnd: 1 }],
          outputPath: 'merged.pdf',
        },
        makeCtx()
      )
    );
    assert.equal(merged.ok, true);
    assert.equal(merged.totalPages, 2);
    assert.deepEqual(merged.sourcePages, [1, 1]);

    const stamped = /** @type {any} */ (
      await stamp.handler(
        {
          mount: 'work',
          path: 'merged.pdf',
          outputPath: 'stamped.pdf',
          text: 'CONFIDENTIAL',
          position: 'top-right',
          pages: [2],
        },
        makeCtx()
      )
    );
    assert.equal(stamped.ok, true);
    assert.equal(stamped.stampedPages, 1);
    assert.equal(stamped.totalPages, 2);

    const info = /** @type {any} */ (await inspect.handler({ mount: 'work', path: 'stamped.pdf' }, makeCtx()));
    assert.equal(info.pageCount, 2);
  });

  it('enforces Read-Only mode and structured ApprovalQueue preview when requireWriteApproval is enabled', async () => {
    const stamp = tools.get('pdf_stamp');
    assert.ok(stamp);

    await assert.rejects(
      () =>
        stamp.handler(
          { mount: 'work', path: 'form.pdf', outputPath: 'blocked.pdf', text: 'DRAFT' },
          makeCtx({ readOnly: true })
        ),
      /Read-Only mode/i
    );

    const queue = new ApprovalQueue();
    /** @type {Array<import('../../src/shared/approval-queue.js').PendingApprovalSnapshot>} */
    const captured = [];
    queue.on('requested', (item) => {
      captured.push(item);
      queue.decide(item.id, false, 'Denied in test');
    });

    const ctxWithApproval = {
      ...makeCtx({ requireWriteApproval: true }),
      requestApproval: (
        /** @type {string} */ toolName,
        /** @type {string | null} */ argsSummary,
        /** @type {{ scopeKey?: string, grantable?: boolean, preview?: import('../../src/shared/approval-queue.js').ApprovalPreview | null }} */ opts = {}
      ) =>
        queue.requestApproval({
          toolName,
          argsSummary,
          clientIp: '127.0.0.1',
          timeoutMs: 5_000,
          scopeKey: opts.scopeKey,
          grantable: opts.grantable,
          preview: opts.preview ?? null,
        }),
    };

    await assert.rejects(
      () =>
        stamp.handler({ mount: 'work', path: 'form.pdf', outputPath: 'denied.pdf', text: 'DRAFT' }, ctxWithApproval),
      /Operator denied pdf_stamp/i
    );
    assert.equal(captured.length, 1);
    assert.equal(captured[0].preview?.kind, 'structured');
    assert.equal(captured[0].preview?.fields?.Text, 'DRAFT');

    // Approved write with real MountManager exercises verifyWithinMount(absPath, mountName)
    const approveQueue = new ApprovalQueue();
    approveQueue.on('requested', (item) => {
      approveQueue.decide(item.id, true, 'Approved in test');
    });
    const ctxApproved = {
      ...makeCtx({ requireWriteApproval: true }),
      requestApproval: (
        /** @type {string} */ toolName,
        /** @type {string | null} */ argsSummary,
        /** @type {{ scopeKey?: string, grantable?: boolean, preview?: import('../../src/shared/approval-queue.js').ApprovalPreview | null }} */ opts = {}
      ) =>
        approveQueue.requestApproval({
          toolName,
          argsSummary,
          clientIp: '127.0.0.1',
          timeoutMs: 5_000,
          scopeKey: opts.scopeKey,
          grantable: opts.grantable,
          preview: opts.preview ?? null,
        }),
    };
    const approvedStamp = /** @type {any} */ (
      await stamp.handler(
        { mount: 'work', path: 'form.pdf', outputPath: 'approved-stamped.pdf', text: 'APPROVED' },
        ctxApproved
      )
    );
    assert.equal(approvedStamp.ok, true);
  });
});

// Merged from tests/local-folder/pdf-and-data-branches.test.js
{
  describe('PDF and Data tools branch coverage', () => {
    /** @type {string} */
    let tmpDir;
    /** @type {MountManager} */
    let mounts;
    /** @type {Map<string, import('../../src/shared/mcp-service-base.js').McpToolEntry>} */
    let pdfTools;
    /** @type {Map<string, import('../../src/shared/mcp-service-base.js').McpToolEntry>} */
    let dataTools;

    before(async () => {
      tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-pdf-data-br-')));
      mounts = new MountManager([
        { name: 'work', rootPath: tmpDir, readOnly: false, addedAt: new Date().toISOString() },
        { name: 'ro', rootPath: tmpDir, readOnly: true, addedAt: new Date().toISOString() },
      ]);
      pdfTools = new Map(createPdfTools().map((t) => [t.name, t]));
      dataTools = new Map(createDataTools().map((t) => [t.name, t]));

      const formPdf = await PDFDocument.create();
      const page = formPdf.addPage([600, 800]);
      const form = formPdf.getForm();
      const nameField = form.createTextField('name');
      nameField.addToPage(page, { x: 50, y: 700, width: 200, height: 24 });
      const radio = form.createRadioGroup('tier');
      radio.addOptionToPage('gold', page, { x: 50, y: 650, width: 16, height: 16 });
      const optList = form.createOptionList('tags');
      optList.addOptions(['a', 'b']);
      optList.addToPage(page, { x: 50, y: 580, width: 120, height: 40 });
      await writeFile(path.join(tmpDir, 'form.pdf'), await formPdf.save());

      const doc2 = await PDFDocument.create();
      doc2.addPage([595, 842]);
      doc2.addPage([595, 842]);
      await writeFile(path.join(tmpDir, 'two.pdf'), await doc2.save());

      await writeFile(path.join(tmpDir, '.env'), 'SECRET=1\n');
      await writeFile(path.join(tmpDir, 'notes.txt'), 'plain text\n');
      await writeFile(path.join(tmpDir, 'NOEXT'), 'no extension\n');
      await writeFile(path.join(tmpDir, 'semi.csv'), 'id;name\n1;Alice\n2;Bob\n');
      await mkdir(path.join(tmpDir, 'dir.pdf'));
      await mkdir(path.join(tmpDir, 'dir.csv'));
    });

    after(async () => {
      await destroyWorkerPool();
      await rm(tmpDir, { recursive: true, force: true });
    });

    /**
     * @param {Record<string, any>} [overrides]
     */
    function makeCtx(overrides = {}) {
      return /** @type {any} */ ({
        mounts,
        getSecurity: () => ({
          readOnly: false,
          secretGuardEnabled: true,
          shellEnabled: false,
          requireWriteApproval: false,
        }),
        ...overrides,
      });
    }

    it('covers pdf-tools validation errors, TOCTOU approval rejections, and stamp/merge/fill options', async () => {
      const inspect = pdfTools.get('pdf_inspect_form');
      const fill = pdfTools.get('pdf_fill_form');
      const merge = pdfTools.get('pdf_merge');
      const stamp = pdfTools.get('pdf_stamp');
      assert.ok(inspect && fill && merge && stamp);

      // loadValidatedPdf error branches
      await assert.rejects(() => inspect.handler({ mount: 'work', path: '.env' }, makeCtx()), /Secret Guard/);
      await assert.rejects(() => inspect.handler({ mount: 'work', path: 'notes.txt' }, makeCtx()), /Expected a \.pdf/);
      await assert.rejects(() => inspect.handler({ mount: 'work', path: 'dir.pdf' }, makeCtx()), /not a file/);

      const ac = new AbortController();
      ac.abort();
      await assert.rejects(
        () => inspect.handler({ mount: 'work', path: 'form.pdf' }, makeCtx({ signal: ac.signal })),
        /cancelled/
      );

      // validatePdfDestination error branches
      await assert.rejects(
        () =>
          stamp.handler(
            { mount: 'work', path: 'form.pdf', outputPath: 'out.pdf', text: 'DRAFT' },
            makeCtx({ getSecurity: () => ({ readOnly: true }) })
          ),
        /Read-Only mode/
      );
      await assert.rejects(
        () => stamp.handler({ mount: 'ro', path: 'form.pdf', outputPath: 'out.pdf', text: 'DRAFT' }, makeCtx()),
        /read-only/
      );
      await assert.rejects(
        () => stamp.handler({ mount: 'work', path: 'form.pdf', outputPath: '.env', text: 'DRAFT' }, makeCtx()),
        /Secret Guard|blocked/i
      );
      await assert.rejects(
        () => stamp.handler({ mount: 'work', path: 'form.pdf', outputPath: 'out.txt', text: 'DRAFT' }, makeCtx()),
        /\.pdf extension/
      );

      // maybeApprovePdfWrite: denied, then TOCTOU readOnly flip, then TOCTOU mount removed
      await assert.rejects(
        () =>
          stamp.handler(
            { mount: 'work', path: 'form.pdf', outputPath: 'out.pdf', text: 'DRAFT' },
            makeCtx({
              getSecurity: () => ({ readOnly: false, requireWriteApproval: true }),
              requestApproval: async () => ({ approved: false, reason: 'nope' }),
            })
          ),
        /Operator denied/
      );

      let callCount = 0;
      await assert.rejects(
        () =>
          stamp.handler(
            { mount: 'work', path: 'form.pdf', outputPath: 'out.pdf', text: 'DRAFT' },
            makeCtx({
              getSecurity: () => {
                callCount++;
                return { readOnly: callCount >= 3, requireWriteApproval: true };
              },
              requestApproval: async () => ({ approved: true }),
            })
          ),
        /switched to Read-Only/
      );

      // pdf_fill_form with radio, optionList, unknown skipped field, and flatten=true (twice for existedBefore=true)
      const f1 = /** @type {any} */ (
        await fill.handler(
          {
            mount: 'work',
            path: 'form.pdf',
            outputPath: 'filled.pdf',
            fields: { name: 'Sam', tier: 'gold', tags: ['a'], unknown_field: 'x' },
            flatten: true,
          },
          makeCtx()
        )
      );
      assert.equal(f1.ok, true);
      assert.equal(f1.flattened, true);
      assert.ok(f1.skippedFields.includes('unknown_field'));

      // Overwrite existing filled.pdf with empty fields
      const f2 = /** @type {any} */ (
        await fill.handler({ mount: 'work', path: 'form.pdf', outputPath: 'filled.pdf', fields: {} }, makeCtx())
      );
      assert.equal(f2.ok, true);

      // pdf_stamp across all placement positions & explicit pages/fontSize/opacity/rotation
      for (const position of ['top-left', 'top-right', 'bottom-left', 'bottom-right', 'center']) {
        const sRes = /** @type {any} */ (
          await stamp.handler(
            {
              mount: 'work',
              path: 'two.pdf',
              outputPath: 'stamped.pdf',
              text: `MARK-${position}`,
              position,
              pages: [1],
              fontSize: 14,
              opacity: 0.5,
              rotation: 15,
            },
            makeCtx()
          )
        );
        assert.equal(sRes.ok, true);
        assert.equal(sRes.stampedPages, 1);
      }

      // pdf_merge with pageStart/pageEnd and overwrite
      const mRes = /** @type {any} */ (
        await merge.handler(
          {
            mount: 'work',
            inputs: [
              { path: 'form.pdf', pageStart: 1, pageEnd: 1 },
              { path: 'two.pdf', pageStart: 2, pageEnd: 2 },
            ],
            outputPath: 'stamped.pdf',
          },
          makeCtx()
        )
      );
      assert.equal(mRes.ok, true);
      assert.equal(mRes.totalPages, 2);
    });

    it('covers data-tools validation errors, custom delimiter, sampleRows=0, maxRows, and abort', async () => {
      const inspect = dataTools.get('data_inspect');
      const query = dataTools.get('data_query');
      assert.ok(inspect && query);

      await assert.rejects(() => inspect.handler({ mount: 'work', path: '.env' }, makeCtx()), /Secret Guard/);
      await assert.rejects(
        () => inspect.handler({ mount: 'work', path: 'notes.txt' }, makeCtx()),
        /Unsupported data file/
      );
      await assert.rejects(() => inspect.handler({ mount: 'work', path: 'NOEXT' }, makeCtx()), /\(none\)/);
      await assert.rejects(() => inspect.handler({ mount: 'work', path: 'dir.csv' }, makeCtx()), /not a file/);

      const ac = new AbortController();
      ac.abort();
      await assert.rejects(
        () => inspect.handler({ mount: 'work', path: 'semi.csv' }, makeCtx({ signal: ac.signal })),
        /cancelled/
      );

      const insp = /** @type {any} */ (
        await inspect.handler({ mount: 'work', path: 'semi.csv', delimiter: ';', sampleRows: 0 }, makeCtx())
      );
      assert.equal(insp.rowCount, 2);
      assert.equal(insp.sampleRows.length, 0);

      await assert.rejects(
        () => query.handler({ sql: 'DELETE FROM data', path: 'semi.csv' }, makeCtx()),
        /read-only|SELECT/i
      );
      await assert.rejects(() => query.handler({ sql: 'SELECT 1' }, makeCtx()), /Provide either/);

      const qRes = /** @type {any} */ (
        await query.handler(
          { mount: 'work', path: 'semi.csv', delimiter: ';', sql: 'SELECT * FROM data ORDER BY id', maxRows: 1 },
          makeCtx()
        )
      );
      assert.equal(qRes.rows.length, 1);
      assert.equal(qRes.truncated, true);
    });
  });
}
