// @ts-check
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { createTempDir } from '../helpers/test-utils.js';

const AUTO_APPROVE_QUEUE = /** @type {any} */ ({ requestApproval: async () => ({ approved: true }) });
const DENY_APPROVE_QUEUE = /** @type {any} */ ({
  requestApproval: async () => ({ approved: false, reason: 'denied in test' }),
});
const FULL_AUTH = { scopes: ['folder:read', 'folder:write'], isLocalhost: true };
const READ_AUTH = { scopes: ['folder:read'], isLocalhost: true };

/**
 * Creates a sample multi-page PDF buffer with the specified page count.
 *
 * @param {number} pageCount
 * @returns {Promise<Uint8Array>}
 */
async function makeSamplePdf(pageCount) {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pageCount; i++) {
    const page = doc.addPage([200 + i * 20, 300]);
    page.drawText(`Page ${i + 1}`);
  }
  return doc.save();
}

describe('local-folder Wave 4 tools (archive_list, pdf_split)', () => {
  it('archive_list lists zip and tar.gz entries safely without extraction and flags secrets', async (t) => {
    const dir = await createTempDir('lmcp-w4-arch-', t);
    await writeFile(path.join(dir, 'readme.txt'), 'hello world\n', 'utf8');
    await writeFile(path.join(dir, 'notes.md'), '# notes\n', 'utf8');
    await writeFile(path.join(dir, '.env'), 'SECRET=123\n', 'utf8');

    const svc = new LocalFolderService({
      initialMounts: [{ name: 'ws', rootPath: dir, readOnly: false, addedAt: new Date().toISOString() }],
      enableWatcher: false,
      approvalQueue: AUTO_APPROVE_QUEUE,
      secretGuardEnabled: true,
    });
    await svc.start();
    t.after(async () => {
      await svc.stop();
    });

    // Create a zip via archive_create (which skips .env)
    await svc.callTool(
      'archive_create',
      { mount: 'ws', paths: ['readme.txt', 'notes.md'], outputPath: 'bundle.zip', format: 'zip' },
      FULL_AUTH
    );

    const zipList = /** @type {any} */ (
      await svc.callTool('archive_list', { mount: 'ws', archivePath: 'bundle.zip' }, READ_AUTH)
    );
    assert.equal(zipList.ok, true);
    assert.equal(zipList.format, 'zip');
    assert.equal(zipList.entryCount, 2);
    assert.deepEqual(zipList.entries.map((/** @type {any} */ e) => e.path).sort(), ['notes.md', 'readme.txt']);
    assert.equal(zipList.unsafeEntries.length, 0);

    // Create a tar.gz containing a Secret Guard entry (.env) directly via tar
    execFileSync('tar', ['-czf', path.join(dir, 'with-secret.tar.gz'), '-C', dir, 'readme.txt', '.env']);
    const tgzList = /** @type {any} */ (
      await svc.callTool('archive_list', { mount: 'ws', archivePath: 'with-secret.tar.gz' }, READ_AUTH)
    );
    assert.equal(tgzList.ok, true);
    assert.equal(tgzList.format, 'tar.gz');
    assert.equal(tgzList.entryCount, 2);
    const envEntry = tgzList.entries.find((/** @type {any} */ e) => e.path === '.env');
    assert.ok(envEntry);
    assert.equal(envEntry.safe, false);
    assert.match(envEntry.reason, /Secret Guard/);
    assert.ok(tgzList.unsafeEntries.some((/** @type {any} */ u) => u.path === '.env'));

    // Trailing symlink rejected
    const linkPath = path.join(dir, 'link.zip');
    await symlink(path.join(dir, 'bundle.zip'), linkPath);
    await assert.rejects(() => svc.callTool('archive_list', { mount: 'ws', archivePath: 'link.zip' }, READ_AUTH));
  });

  it('archive_list works in read-only mode', async (t) => {
    const dir = await createTempDir('lmcp-w4-arch-ro-', t);
    await writeFile(path.join(dir, 'a.txt'), 'a\n', 'utf8');
    execFileSync('tar', ['-cf', path.join(dir, 'a.tar'), '-C', dir, 'a.txt']);

    const svc = new LocalFolderService({
      initialMounts: [{ name: 'ro', rootPath: dir, readOnly: true, addedAt: new Date().toISOString() }],
      enableWatcher: false,
      readOnly: true,
    });
    await svc.start();
    t.after(async () => {
      await svc.stop();
    });

    const res = /** @type {any} */ (
      await svc.callTool('archive_list', { mount: 'ro', archivePath: 'a.tar' }, READ_AUTH)
    );
    assert.equal(res.ok, true);
    assert.equal(res.format, 'tar');
    assert.equal(res.entryCount, 1);
  });

  it('pdf_split splits PDFs by pages string and startPage/endPage', async (t) => {
    const dir = await createTempDir('lmcp-w4-pdf-', t);
    await writeFile(path.join(dir, 'src.pdf'), await makeSamplePdf(5));

    const svc = new LocalFolderService({
      initialMounts: [{ name: 'ws', rootPath: dir, readOnly: false, addedAt: new Date().toISOString() }],
      enableWatcher: false,
      approvalQueue: AUTO_APPROVE_QUEUE,
      requireWriteApproval: false,
    });
    await svc.start();
    t.after(async () => {
      await svc.stop();
    });

    const rangeRes = /** @type {any} */ (
      await svc.callTool(
        'pdf_split',
        { mount: 'ws', path: 'src.pdf', outputPath: 'part1.pdf', pages: '1-3' },
        FULL_AUTH
      )
    );
    assert.equal(rangeRes.ok, true);
    assert.equal(rangeRes.sourcePages, 5);
    assert.equal(rangeRes.pageCount, 3);
    assert.deepEqual(rangeRes.pages, [1, 2, 3]);

    const discreteRes = /** @type {any} */ (
      await svc.callTool(
        'pdf_split',
        { mount: 'ws', path: 'src.pdf', outputPath: 'part2.pdf', startPage: 4, endPage: 5 },
        FULL_AUTH
      )
    );
    assert.equal(discreteRes.ok, true);
    assert.equal(discreteRes.pageCount, 2);
    assert.deepEqual(discreteRes.pages, [4, 5]);

    const inspectOut = /** @type {any} */ (
      await svc.callTool('pdf_inspect_form', { mount: 'ws', path: 'part1.pdf' }, READ_AUTH)
    );
    assert.equal(inspectOut.pageCount, 3);

    // Invalid range rejected
    await assert.rejects(
      () => svc.callTool('pdf_split', { mount: 'ws', path: 'src.pdf', outputPath: 'bad.pdf', pages: '2-9' }, FULL_AUTH),
      /Invalid page range/
    );

    // Symlink source rejected
    await symlink(path.join(dir, 'src.pdf'), path.join(dir, 'src-link.pdf'));
    await assert.rejects(() =>
      svc.callTool(
        'pdf_split',
        { mount: 'ws', path: 'src-link.pdf', outputPath: 'fromlink.pdf', pages: '1' },
        FULL_AUTH
      )
    );
  });

  it('pdf_split enforces mount.readOnly and requireWriteApproval', async (t) => {
    const dir = await createTempDir('lmcp-w4-pdf-guard-', t);
    await writeFile(path.join(dir, 'src.pdf'), await makeSamplePdf(3));

    const roSvc = new LocalFolderService({
      initialMounts: [{ name: 'ro', rootPath: dir, readOnly: true, addedAt: new Date().toISOString() }],
      enableWatcher: false,
      approvalQueue: AUTO_APPROVE_QUEUE,
    });
    await roSvc.start();
    t.after(async () => {
      await roSvc.stop();
    });
    await assert.rejects(
      () => roSvc.callTool('pdf_split', { mount: 'ro', path: 'src.pdf', outputPath: 'out.pdf', pages: '1' }, FULL_AUTH),
      /read-only/i
    );

    const approvalSvc = new LocalFolderService({
      initialMounts: [{ name: 'ws', rootPath: dir, readOnly: false, addedAt: new Date().toISOString() }],
      enableWatcher: false,
      approvalQueue: DENY_APPROVE_QUEUE,
      requireWriteApproval: true,
    });
    await approvalSvc.start();
    t.after(async () => {
      await approvalSvc.stop();
    });
    await assert.rejects(
      () =>
        approvalSvc.callTool(
          'pdf_split',
          { mount: 'ws', path: 'src.pdf', outputPath: 'out.pdf', pages: '1' },
          FULL_AUTH
        ),
      /denied/i
    );
  });
});
