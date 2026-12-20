// @ts-check
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { OfficeGenerator } from 'officeparser';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { extractAstOutline } from '../../src/local-folder/tools/code-intel.js';
import { createDocTools } from '../../src/local-folder/tools/doc-tools.js';

/**
 * Builds a minimal valid 1-page PDF containing the given ASCII text.
 *
 * @param {string} text
 * @returns {Buffer}
 */
function buildMinimalPdf(text) {
  const safe = text.replace(/[()\\]/g, '\\$&');
  const stream = `BT /F1 12 Tf 72 720 Td (${safe}) Tj ET`;
  const objs = [
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n',
    '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n',
    '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj\n',
    `4 0 obj << /Length ${Buffer.byteLength(stream)} >> stream\n${stream}\nendstream endobj\n`,
    '5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objs) {
    offsets.push(Buffer.byteLength(pdf));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf);
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, 'utf8');
}

describe('Wave 2: Local Folder @ast-grep/napi & unpdf Tools', () => {
  it('extracts HTML and CSS AST outlines via @ast-grep/napi', () => {
    const htmlOutline = extractAstOutline('<div id="app"><span>Hi</span></div>', 'index.html');
    assert.ok(htmlOutline.some((e) => e.kind === 'html_element' && e.text.includes('<div')));

    const cssOutline = extractAstOutline('.btn { color: red; }\n#main { display: flex; }', 'app.css');
    assert.ok(cssOutline.some((e) => e.kind === 'css_rule' && e.text.includes('.btn')));
  });

  it('supports ast_search, ast_replace with snapshots, and read_document for PDFs', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'lmcp-w2-folder-'));
    try {
      writeFileSync(path.join(tmpDir, 'sample.js'), 'console.log("hello");\nconsole.log(123);\n', 'utf8');
      writeFileSync(path.join(tmpDir, 'note.pdf'), buildMinimalPdf('Hello Local MCP PDF'));

      const svc = new LocalFolderService({
        initialMounts: [{ name: 'ws', rootPath: tmpDir, readOnly: false, addedAt: new Date().toISOString() }],
        secretGuardEnabled: true,
        snapshotDbPath: null,
      });

      const searchRes = await svc._dispatchRpc(
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'ast_search', arguments: { mount: 'ws', pattern: 'console.log($ARG)' } },
        },
        { method: 'token', scopes: ['folder:read', 'folder:write'] },
        '127.0.0.1',
        'POST',
        '/mcp'
      );
      const searchParsed = JSON.parse(
        /** @type {{ result: { content: Array<{ text: string }> } }} */ (searchRes).result.content[0].text
      );
      assert.equal(searchParsed.count, 2);

      const replaceRes = await svc._dispatchRpc(
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'ast_replace',
            arguments: {
              mount: 'ws',
              path: 'sample.js',
              pattern: 'console.log($ARG)',
              replacement: 'logger.info($ARG)',
            },
          },
        },
        { method: 'token', scopes: ['folder:read', 'folder:write'] },
        '127.0.0.1',
        'POST',
        '/mcp'
      );
      const replaceParsed = JSON.parse(
        /** @type {{ result: { content: Array<{ text: string }> } }} */ (replaceRes).result.content[0].text
      );
      assert.equal(replaceParsed.filesChanged, 1);
      assert.ok(readFileSync(path.join(tmpDir, 'sample.js'), 'utf8').includes('logger.info("hello")'));

      const pdfRes = await svc._dispatchRpc(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'read_document', arguments: { mount: 'ws', path: 'note.pdf' } },
        },
        { method: 'token', scopes: ['folder:read'] },
        '127.0.0.1',
        'POST',
        '/mcp'
      );
      const pdfParsed = JSON.parse(
        /** @type {{ result: { content: Array<{ text: string }> } }} */ (pdfRes).result.content[0].text
      );
      assert.equal(pdfParsed.format, 'pdf');
      assert.ok(pdfParsed.text.includes('Hello Local MCP PDF'));

      // Office document (.docx) extraction + metadata + maxChars truncation + Secret Guard + abort
      const genDocx = await OfficeGenerator.generate(
        /** @type {any} */ ({
          type: 'docx',
          content: [{ type: 'paragraph', text: 'Hello Office Quick Wins ' + 'word '.repeat(60) }],
          metadata: { title: 'Quick Wins Report' },
        }),
        'docx'
      );
      writeFileSync(path.join(tmpDir, 'report.docx'), /** @type {Buffer} */ (genDocx.value));
      writeFileSync(path.join(tmpDir, '.env.docx'), /** @type {Buffer} */ (genDocx.value));
      writeFileSync(path.join(tmpDir, 'corrupt.docx'), Buffer.from('not-a-valid-zip-docx'));

      const docxRes = await svc._dispatchRpc(
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'read_document', arguments: { mount: 'ws', path: 'report.docx', maxChars: 200 } },
        },
        { method: 'token', scopes: ['folder:read'] },
        '127.0.0.1',
        'POST',
        '/mcp'
      );
      const docxParsed = JSON.parse(
        /** @type {{ result: { content: Array<{ text: string }> } }} */ (docxRes).result.content[0].text
      );
      assert.equal(docxParsed.format, 'docx');
      assert.equal(docxParsed.truncated, true);
      assert.equal(docxParsed.text.length, 200);
      assert.ok(docxParsed.text.includes('Hello Office Quick Wins'));
      assert.equal(docxParsed.metadata?.title, 'Quick Wins Report');

      await assert.rejects(
        () => svc.callTool('read_document', { mount: 'ws', path: '.env.docx' }, { scopes: ['folder:read'] }),
        /Secret Guard/i
      );
      await assert.rejects(
        () => svc.callTool('read_document', { mount: 'ws', path: 'corrupt.docx' }, { scopes: ['folder:read'] }),
        Error
      );
      const ac = new AbortController();
      ac.abort();
      const readDocTool = createDocTools()[0];
      await assert.rejects(
        () =>
          readDocTool.handler(
            { mount: 'ws', path: 'report.docx' },
            {
              mounts: svc.mounts,
              getSecurity: () => ({ secretGuardEnabled: true }),
              signal: ac.signal,
            }
          ),
        /cancelled/i
      );
      await svc.stop();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});
