// @ts-check
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { PDFDocument } from 'pdf-lib';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { isOptionalPackageInstalled } from '../../src/shared/optional-runtime.js';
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
      { mount: 'ws', paths: ['readme.txt', 'notes.md'], output_path: 'bundle.zip', format: 'zip' },
      FULL_AUTH
    );

    const zipList = /** @type {any} */ (
      await svc.callTool('archive_list', { mount: 'ws', archive_path: 'bundle.zip' }, READ_AUTH)
    );
    assert.equal(zipList.ok, true);
    assert.equal(zipList.format, 'zip');
    assert.equal(zipList.entryCount, 2);
    assert.deepEqual(zipList.entries.map((/** @type {any} */ e) => e.path).sort(), ['notes.md', 'readme.txt']);
    assert.equal(zipList.unsafeEntries.length, 0);

    // Create a tar.gz containing a Secret Guard entry (.env) directly via tar
    execFileSync('tar', ['-czf', path.join(dir, 'with-secret.tar.gz'), '-C', dir, 'readme.txt', '.env']);
    const tgzList = /** @type {any} */ (
      await svc.callTool('archive_list', { mount: 'ws', archive_path: 'with-secret.tar.gz' }, READ_AUTH)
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
    await assert.rejects(() => svc.callTool('archive_list', { mount: 'ws', archive_path: 'link.zip' }, READ_AUTH));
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
      await svc.callTool('archive_list', { mount: 'ro', archive_path: 'a.tar' }, READ_AUTH)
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
        { mount: 'ws', path: 'src.pdf', output_path: 'part1.pdf', pages: '1-3' },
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
        { mount: 'ws', path: 'src.pdf', output_path: 'part2.pdf', start_page: 4, end_page: 5 },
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
      () =>
        svc.callTool('pdf_split', { mount: 'ws', path: 'src.pdf', output_path: 'bad.pdf', pages: '2-9' }, FULL_AUTH),
      /Invalid page range/
    );

    // Symlink source rejected
    await symlink(path.join(dir, 'src.pdf'), path.join(dir, 'src-link.pdf'));
    await assert.rejects(() =>
      svc.callTool(
        'pdf_split',
        { mount: 'ws', path: 'src-link.pdf', output_path: 'fromlink.pdf', pages: '1' },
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
      () =>
        roSvc.callTool('pdf_split', { mount: 'ro', path: 'src.pdf', output_path: 'out.pdf', pages: '1' }, FULL_AUTH),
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
          { mount: 'ws', path: 'src.pdf', output_path: 'out.pdf', pages: '1' },
          FULL_AUTH
        ),
      /denied/i
    );
  });
});

describe('Phase 4.2 — DuckDB fast path & fallback', () => {
  it('routes Parquet and >5 MiB CSV queries through DuckDB and falls back transparently to SQLite on failure', async (t) => {
    const { DUCKDB_FAST_PATH_BYTES, dataQuery, shouldUseDuckDbFastPath } =
      await import('../../src/shared/workers/data-worker-tasks.js');
    const dir = await createTempDir('lmcp-w4-duckdb-', t);
    const csvPath = path.join(dir, 'small.csv');
    await writeFile(csvPath, 'id,region,amount\n1,APAC,100\n2,EMEA,50\n3,APAC,200\n', 'utf8');

    // Routing predicate checks
    assert.equal(
      shouldUseDuckDbFastPath([{ format: 'csv', filePath: csvPath, mountRoot: dir, sizeBytes: 1024 }]),
      false
    );
    assert.equal(
      shouldUseDuckDbFastPath([
        { format: 'csv', filePath: csvPath, mountRoot: dir, sizeBytes: DUCKDB_FAST_PATH_BYTES + 1 },
      ]),
      true
    );
    assert.equal(
      shouldUseDuckDbFastPath([{ format: 'parquet', filePath: csvPath, mountRoot: dir, sizeBytes: 100 }]),
      true
    );
    assert.equal(
      shouldUseDuckDbFastPath([
        { format: 'xlsx', filePath: csvPath, mountRoot: dir, sizeBytes: DUCKDB_FAST_PATH_BYTES + 1 },
      ]),
      false
    );

    // Explicitly invoke DuckDB engine on CSV (same code path as >5 MiB CSV)
    const duckRes = await dataQuery({
      tables: [
        { name: 'data', filePath: csvPath, mountRoot: dir, format: 'csv', sizeBytes: DUCKDB_FAST_PATH_BYTES + 1 },
      ],
      sql: 'SELECT region, SUM(amount) AS total FROM data GROUP BY region ORDER BY total DESC',
    });
    assert.equal(duckRes.engine, isOptionalPackageInstalled('@duckdb/node-api') ? 'duckdb-memory' : 'sqlite-memory');
    assert.equal(duckRes.rowCount, 2);
    assert.equal(duckRes.rows[0].region, 'APAC');
    assert.equal(duckRes.rows[0].total, 300);

    // Transparent fallback to SQLite when DuckDB fails (e.g. buffer-only table)
    const fallbackRes = await dataQuery({
      engine: 'duckdb',
      tables: [
        {
          name: 'data',
          buffer: Buffer.from('id,region,amount\n1,APAC,100\n', 'utf8'),
          format: 'csv',
        },
      ],
      sql: 'SELECT region, amount FROM data',
    });
    assert.equal(fallbackRes.engine, 'sqlite-memory');
    assert.equal(fallbackRes.rowCount, 1);
    assert.equal(fallbackRes.rows[0].region, 'APAC');
  });
});

describe('Phase 4.3 — read_document upgrades', () => {
  it('supports bounded plain-text reads, markdown format, early PDF page slicing, and opt-in OCR handling', async (t) => {
    const dir = await createTempDir('lmcp-w4-doc-', t);
    const bigTxt = 'A'.repeat(20_000);
    await writeFile(path.join(dir, 'big.txt'), bigTxt, 'utf8');
    await writeFile(path.join(dir, 'multi.pdf'), await makeSamplePdf(4));
    // Blank PDF (no text) to exercise opt-in ocr handling
    const blankDoc = await PDFDocument.create();
    blankDoc.addPage([200, 200]);
    await writeFile(path.join(dir, 'blank.pdf'), await blankDoc.save());

    const svc = new LocalFolderService({
      initialMounts: [{ name: 'ws', rootPath: dir, readOnly: true, addedAt: new Date().toISOString() }],
      enableWatcher: false,
      readOnly: true,
    });
    await svc.start();
    t.after(async () => {
      await svc.stop();
    });

    // Bounded plain-text read
    const txtRes = /** @type {any} */ (
      await svc.callTool(
        'read_document',
        { mount: 'ws', path: 'big.txt', max_chars: 250, format: 'markdown' },
        READ_AUTH
      )
    );
    assert.equal(txtRes.outputFormat, 'markdown');
    assert.equal(txtRes.truncated, true);
    assert.equal(txtRes.text.length, 250);

    // PDF early page slicing + markdown headings
    const pdfRes = /** @type {any} */ (
      await svc.callTool(
        'read_document',
        { mount: 'ws', path: 'multi.pdf', page_start: 2, page_end: 3, format: 'markdown' },
        READ_AUTH
      )
    );
    assert.equal(pdfRes.outputFormat, 'markdown');
    assert.equal(pdfRes.totalPages, 4);
    assert.deepEqual(pdfRes.pageRange, [2, 3]);
    assert.match(pdfRes.text, /## Page 2/);
    assert.match(pdfRes.text, /## Page 3/);
    assert.doesNotMatch(pdfRes.text, /## Page 1/);
    assert.doesNotMatch(pdfRes.text, /## Page 4/);

    // Opt-in OCR on empty PDF does not crash even if canvas/traineddata unavailable
    const ocrRes = /** @type {any} */ (
      await svc.callTool('read_document', { mount: 'ws', path: 'blank.pdf', ocr: true }, READ_AUTH)
    );
    assert.equal(ocrRes.format, 'pdf');
    assert.equal(ocrRes.ocrAttempted, true);
  });
});

describe('Phase 4.5 — MCP App browse metadata, preview & search', () => {
  it('enriches folder_app_list_dir with size/mtime, exposes indexStatus, preview, and search', async (t) => {
    const dir = await createTempDir('lmcp-w4-app-', t);
    await writeFile(path.join(dir, 'hello.md'), '# Hello\nsearchable token xyzzy123\n', 'utf8');
    await writeFile(path.join(dir, '.env'), 'SECRET=1\n', 'utf8');

    const svc = new LocalFolderService({
      initialMounts: [{ name: 'ws', rootPath: dir, readOnly: true, addedAt: new Date().toISOString() }],
      enableWatcher: false,
      readOnly: true,
      secretGuardEnabled: true,
    });
    await svc.start();
    t.after(async () => {
      await svc.stop();
    });

    const state = /** @type {any} */ (await svc.callTool('folder_app_get_state', {}, READ_AUTH));
    assert.ok(state.indexStatus);
    assert.equal(typeof state.indexStatus.mode, 'string');
    assert.equal(typeof state.indexStatus.files, 'number');

    const listing = /** @type {any} */ (await svc.callTool('folder_app_list_dir', { mount: 'ws' }, READ_AUTH));
    const hello = listing.items.find((/** @type {any} */ i) => i.name === 'hello.md');
    assert.ok(hello);
    assert.equal(typeof hello.size, 'number');
    assert.ok(hello.size > 0);
    assert.equal(typeof hello.mtime, 'string');

    const preview = /** @type {any} */ (
      await svc.callTool('folder_app_preview_file', { mount: 'ws', path: 'hello.md' }, READ_AUTH)
    );
    assert.equal(preview.truncated, false);
    assert.match(preview.content, /xyzzy123/);

    await assert.rejects(
      () => svc.callTool('folder_app_preview_file', { mount: 'ws', path: '.env' }, READ_AUTH),
      /Secret Guard/
    );

    const searchRes = /** @type {any} */ (
      await svc.callTool('folder_app_search', { query: 'xyzzy123', mount: 'ws' }, READ_AUTH)
    );
    assert.ok(searchRes);
    assert.ok(Array.isArray(searchRes.results));
  });
});

describe('Phase 4.6 — file_outline / read_symbol coverage', () => {
  it('extracts structured outlines for JSONC, YAML, Python, Go, and Rust', async () => {
    const { extractAstOutline, extractSymbolBodies } = await import('../../src/local-folder/tools/code-intel.js');

    const jsonc = '{\n  // comment\n  "name": "demo",\n  "scripts": {\n    "test": "node --test"\n  }\n}\n';
    const jsoncOut = extractAstOutline(jsonc, 'config.jsonc');
    assert.ok(jsoncOut.some((e) => e.name === 'name' && e.kind === 'key'));
    assert.ok(jsoncOut.some((e) => e.name === 'scripts.test' && e.kind === 'key'));

    const yaml = 'service: api\ndatabase:\n  host: localhost\n  port: 5432\n';
    const yamlOut = extractAstOutline(yaml, 'config.yaml');
    assert.ok(yamlOut.some((e) => e.name === 'service' && e.kind === 'key'));
    assert.ok(yamlOut.some((e) => e.name === 'database.host' && e.kind === 'key'));

    const py = 'class Worker:\n    def run(self):\n        return 1\n\nasync def main():\n    pass\n';
    const pyOut = extractAstOutline(py, 'app.py');
    assert.ok(pyOut.some((e) => e.name === 'Worker' && e.kind === 'class'));
    assert.ok(pyOut.some((e) => e.name === 'Worker.run' && e.kind === 'method'));
    assert.ok(pyOut.some((e) => e.name === 'main' && e.kind === 'function'));

    const go =
      'type Server struct {\n\tPort int\n}\n\nfunc (s *Server) Start() error {\n\treturn nil\n}\n\nfunc NewServer() *Server {\n\treturn &Server{}\n}\n';
    const goOut = extractAstOutline(go, 'server.go');
    assert.ok(goOut.some((e) => e.name === 'Server' && e.kind === 'struct'));
    assert.ok(goOut.some((e) => e.name === 'Server.Start' && e.kind === 'method'));
    assert.ok(goOut.some((e) => e.name === 'NewServer' && e.kind === 'function'));
    const goSym = extractSymbolBodies(go, 'server.go', 'NewServer');
    assert.equal(goSym.length, 1);
    assert.match(goSym[0].content, /return &Server\{\}/);

    const rs =
      'pub struct Config {\n    pub port: u16,\n}\n\npub async fn start(cfg: Config) {\n    println!("{}", cfg.port);\n}\n';
    const rsOut = extractAstOutline(rs, 'lib.rs');
    assert.ok(rsOut.some((e) => e.name === 'Config' && e.kind === 'struct'));
    assert.ok(rsOut.some((e) => e.name === 'start' && e.kind === 'function'));
  });
});

describe('Audit fixes — Secret Guard write protection, DuckDB lockdown, and schema alignment', () => {
  it('blocks .git/hooks writes when shellEnabled=false and always blocks browser states/*.json', async (t) => {
    const dir = await createTempDir('lmcp-audit-sg-', t);
    const svc = new LocalFolderService({
      initialMounts: [{ name: 'ws', rootPath: dir, readOnly: false, addedAt: new Date().toISOString() }],
      enableWatcher: false,
      readOnly: false,
      secretGuardEnabled: false,
      shellEnabled: false,
    });
    await svc.start();
    t.after(async () => {
      await svc.stop();
    });

    // batch_file_ops schema no longer exposes ignored recursive option
    const batchOps = svc._tools.get('batch_file_ops');
    assert.ok(batchOps);
    const schemaProps = /** @type {any} */ (batchOps.inputSchema?.properties);
    assert.equal('recursive' in (schemaProps?.ops?.items?.properties || {}), false);

    // SnapshotStore default maxEntries aligns with snapshot_list (100)
    assert.equal(svc.snapshots.maxEntries, 100);

    // git_diff_apply blocks writing browser states/*.json even when secretGuardEnabled=false
    const statePatch = [
      'diff --git a/profiles/chrome/states/auth.json b/profiles/chrome/states/auth.json',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/profiles/chrome/states/auth.json',
      '@@ -0,0 +1 @@',
      '+{}',
    ].join('\n');
    await assert.rejects(
      () =>
        svc.callTool(
          'git_diff_apply',
          { mount: 'ws', patch: statePatch, check_only: true },
          { scopes: ['folder:read', 'folder:write'] }
        ),
      /storageState|Secret Guard/i
    );

    // git_diff_apply blocks .git/hooks/* when secretGuardEnabled=true and shellEnabled=false
    svc.secretGuardEnabled = true;
    const hookPatch = [
      'diff --git a/.git/hooks/pre-commit b/.git/hooks/pre-commit',
      'new file mode 100755',
      '--- /dev/null',
      '+++ b/.git/hooks/pre-commit',
      '@@ -0,0 +1 @@',
      '+#!/bin/sh',
    ].join('\n');
    await assert.rejects(
      () =>
        svc.callTool(
          'git_diff_apply',
          { mount: 'ws', patch: hookPatch, check_only: true },
          { scopes: ['folder:read', 'folder:write'] }
        ),
      /\.git\/|Secret Guard/i
    );

    // DuckDB replacement scan on raw path string fails closed
    const { dataQuery, DUCKDB_FAST_PATH_BYTES } = await import('../../src/shared/workers/data-worker-tasks.js');
    const csvPath = path.join(dir, 'ok.csv');
    await writeFile(csvPath, 'id,name\n1,a\n', 'utf8');
    await assert.rejects(
      () =>
        dataQuery({
          engine: 'duckdb',
          tables: [
            { name: 'ok', filePath: csvPath, mountRoot: dir, format: 'csv', sizeBytes: DUCKDB_FAST_PATH_BYTES + 1 },
          ],
          sql: `SELECT * FROM '${csvPath.replace(/'/g, "''")}'`,
        }),
      /Error|no such table|syntax|external|blocked/i
    );
  });
});
