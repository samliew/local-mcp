// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { createPdfTools } from '../../src/local-folder/tools/pdf-tools.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { destroyWorkerPool } from '../../src/shared/worker-pool.js';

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
  });
});
