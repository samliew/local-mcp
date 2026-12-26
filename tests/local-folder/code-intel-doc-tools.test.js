// @ts-check
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { OfficeGenerator } from 'officeparser';
import { LocalFolderService } from '../../src/local-folder/service.js';
import {
  createAstTools,
  extractAstOutline,
  extractSymbolBodies,
  invalidateCodeIntelCache,
  searchWithRipgrep,
} from '../../src/local-folder/tools/code-intel.js';
import { createDocTools } from '../../src/local-folder/tools/doc-tools.js';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { destroyWorkerPool } from '../../src/shared/worker-pool.js';
import { MountManager } from '../../src/local-folder/mount-manager.js';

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

// Merged from tests/local-folder/code-intel-branches.test.js
{
  describe('code-intel AST outline and symbol extraction branch coverage', () => {
    it('extracts outlines and symbol bodies across JS, TS, Markdown, HTML, CSS, Python, and fallback languages', () => {
      invalidateCodeIntelCache();

      const jsSrc = [
        'import fs from "node:fs";',
        'export class Greeter {',
        '  hello(name) {',
        '    return `hi ${name}`;',
        '  }',
        '}',
        'export async function compute(x) {',
        '  return x * 2;',
        '}',
        'const arrowFn = (a) => {',
        '  return a + 1;',
        '};',
      ].join('\n');

      const jsOutline = extractAstOutline(jsSrc, 'app.js');
      assert.ok(jsOutline.length >= 2);
      // Second call hits OUTLINE_CACHE
      assert.equal(extractAstOutline(jsSrc, 'app.js'), jsOutline);

      const jsBodies = extractSymbolBodies(jsSrc, 'app.js', 'compute');
      assert.ok(jsBodies.length >= 1);
      assert.match(jsBodies[0].content, /return x \* 2/);

      // Case-insensitive match & empty needle
      assert.ok(extractSymbolBodies(jsSrc, 'app.js', 'COMPUTE').length >= 1);
      assert.deepEqual(extractSymbolBodies(jsSrc, 'app.js', '   '), []);
      assert.deepEqual(extractSymbolBodies(jsSrc, 'app.js', 'nonExistentSymbol'), []);

      const tsSrc = [
        'export interface User { id: string; }',
        'export type UserId = string;',
        'export enum Role { Admin, Guest }',
        'export function getUser(id: UserId): User { return { id }; }',
      ].join('\n');
      const tsOutline = extractAstOutline(tsSrc, 'types.ts');
      assert.ok(tsOutline.length >= 3);
      assert.ok(extractSymbolBodies(tsSrc, 'types.ts', 'getUser').length >= 1);

      const mdOutline = extractAstOutline('# Heading 1\n\nSome text\n\n## Section 2\n', 'README.md');
      assert.ok(mdOutline.length >= 2);

      const htmlOutline = extractAstOutline('<section id="hero"><h1>Title</h1></section>', 'index.html');
      assert.ok(htmlOutline.length >= 1);

      const cssOutline = extractAstOutline('.card { color: red; }\n#main { padding: 4px; }\n', 'styles.css');
      assert.ok(cssOutline.length >= 2);

      const pySrc = [
        'class Worker:',
        '    def run(self):',
        '        return 1',
        '',
        'async def fetch_data(url):',
        '    return url',
      ].join('\n');
      const pyOutline = extractAstOutline(pySrc, 'worker.py');
      assert.ok(pyOutline.length >= 2);
      assert.ok(extractSymbolBodies(pySrc, 'worker.py', 'fetch_data').length >= 1);

      const txtOutline = extractAstOutline('plain text only', 'notes.txt');
      assert.ok(Array.isArray(txtOutline));
    });
  });
}

// Merged from tests/local-folder/code-intel-tools-branches.test.js
{
  describe('code-intel ripgrep and AST tools branch coverage', () => {
    /** @type {string} */
    let rootDir;

    before(async () => {
      const raw = await mkdtemp(path.join(os.tmpdir(), 'lmcp-code-intel-tools-'));
      rootDir = await realpath(raw);

      // Create 7 JS/TS/TSX/HTML/CSS files (>= AST_WORKER_MIN_FILES=6) plus JSON, Markdown, and .env
      for (let i = 1; i <= 6; i++) {
        await writeFile(
          path.join(rootDir, `mod${i}.js`),
          `export function fn${i}(x) {\n  console.log("item", x, ${i});\n  return x + ${i};\n}\n`,
          'utf8'
        );
      }
      await writeFile(
        path.join(rootDir, 'widget.tsx'),
        'export const Widget = () => <div className="box">hello</div>;\n',
        'utf8'
      );
      await writeFile(path.join(rootDir, 'page.html'), '<div class="hero"><span>Hi</span></div>\n', 'utf8');
      await writeFile(path.join(rootDir, 'theme.css'), '.hero { color: blue; }\n', 'utf8');
      await writeFile(path.join(rootDir, '.env'), 'console.log("secret_match");\n', 'utf8');
    });

    after(async () => {
      await destroyWorkerPool();
      await rm(rootDir, { recursive: true, force: true });
    });

    /**
     * @param {{ readOnly?: boolean, mountReadOnly?: boolean, secretGuardEnabled?: boolean, signal?: AbortSignal, snapshots?: Array<unknown> }} [opts]
     */
    function makeCtx(opts = {}) {
      return {
        mounts: {
          resolvePath: async (/** @type {{ mount?: string, path?: string }} */ spec) => {
            const rel = spec.path || '';
            return {
              mount: {
                name: spec.mount || 'work',
                rootPath: rootDir,
                readOnly: Boolean(opts.mountReadOnly),
              },
              absPath: rel ? path.join(rootDir, rel) : rootDir,
              relPath: rel,
            };
          },
        },
        getSecurity: () => ({
          readOnly: Boolean(opts.readOnly),
          secretGuardEnabled: opts.secretGuardEnabled !== false,
          shellEnabled: false,
        }),
        signal: opts.signal,
        snapshots: opts.snapshots
          ? {
              record: (/** @type {unknown} */ entry) => opts.snapshots?.push(entry),
            }
          : undefined,
      };
    }

    it('extracts JSON keys, Markdown fences/headings, and TS accessors/exports', () => {
      invalidateCodeIntelCache();
      const tsSrc = [
        'export const VERSION = 1;',
        'export class Box {',
        '  get size() { return 1; }',
        '  set size(v: number) {}',
        '  ["computed"]() { return 2; }',
        '}',
      ].join('\n');
      const tsOut = extractAstOutline(tsSrc, 'box.ts');
      assert.ok(tsOut.some((e) => e.name === 'VERSION' && e.kind === 'variable'));
      assert.ok(tsOut.some((e) => e.name === 'Box.size' && e.kind === 'method'));
      assert.ok(extractSymbolBodies(tsSrc, 'box.ts', 'size').length >= 1);

      const mdSrc = [
        '# Top',
        '```js',
        '# Ignored Heading Inside Backtick Fence',
        '```',
        '~~~',
        '## Ignored Inside Tilde Fence',
        '~~~',
        '## Real Child',
        '# Second Top',
      ].join('\n');
      const mdOut = extractAstOutline(mdSrc, 'doc.md');
      assert.equal(mdOut.length, 3);
      assert.equal(mdOut[0].name, 'Top');
      assert.equal(mdOut[1].name, 'Real Child');
      assert.equal(mdOut[2].name, 'Second Top');

      const jsonSrc = '{\n  "name": "demo",\n  "version": "1.0.0"\n}\n';
      const jsonOut = extractAstOutline(jsonSrc, 'pkg.json');
      assert.equal(jsonOut.length, 2);
      assert.equal(jsonOut[0].kind, 'key');
      assert.equal(jsonOut[0].name, 'name');
    });

    it('searches with ripgrep across literal, regex, context, maxResults, Secret Guard, and invalid regex', async () => {
      const literalHits = await searchWithRipgrep({
        mountRoot: rootDir,
        searchRoot: rootDir,
        query: 'console.log',
        isRegex: false,
        caseSensitive: true,
        contextLines: 1,
        maxResults: 3,
        secretGuardEnabled: true,
      });
      if (literalHits !== null) {
        assert.equal(literalHits.length, 3);
        assert.ok(literalHits.every((h) => h.path !== '.env'));
        assert.ok(Array.isArray(literalHits[0].context));

        const regexHits = await searchWithRipgrep({
          mountRoot: rootDir,
          searchRoot: rootDir,
          query: 'return\\s+x\\s+\\+\\s+[12]',
          isRegex: true,
          caseSensitive: false,
          contextLines: 0,
          maxResults: 10,
          secretGuardEnabled: false,
          ignoredDirs: ['node_modules'],
        });
        assert.ok(regexHits && regexHits.length >= 2);

        await assert.rejects(
          () =>
            searchWithRipgrep({
              mountRoot: rootDir,
              searchRoot: rootDir,
              query: '[unclosed',
              isRegex: true,
              caseSensitive: false,
              contextLines: 0,
              maxResults: 5,
              secretGuardEnabled: true,
            }),
          /Invalid regex/
        );
      }
    });

    it('runs ast_search on single file, language overrides, worker pool (>=6 files), and aborted signal', async () => {
      const tools = createAstTools();
      const searchTool = tools.find((t) => t.name === 'ast_search');
      assert.ok(searchTool);

      // Single file search (inline path < 6 files)
      const singleRes = /** @type {Record<string, any>} */ (
        await searchTool.handler(
          { mount: 'work', path: 'mod1.js', pattern: 'console.log($$$ARGS)', maxResults: 5 },
          makeCtx()
        )
      );
      assert.equal(singleRes.count, 1);

      // Language override checks for tsx, html, css
      const tsxRes = /** @type {Record<string, any>} */ (
        await searchTool.handler({ path: 'widget.tsx', pattern: '<div $$$A>$$$B</div>', language: 'tsx' }, makeCtx())
      );
      assert.equal(tsxRes.count, 1);

      const htmlRes = /** @type {Record<string, any>} */ (
        await searchTool.handler({ path: 'page.html', pattern: '<span>$TEXT</span>', language: 'html' }, makeCtx())
      );
      assert.equal(htmlRes.count, 1);

      const cssRes = /** @type {Record<string, any>} */ (
        await searchTool.handler({ path: 'theme.css', pattern: '.hero { color: $VAL; }', language: 'css' }, makeCtx())
      );
      assert.ok(Array.isArray(cssRes.matches));

      // Directory search with >= 6 candidate files exercises the worker chunk path
      const dirRes = /** @type {Record<string, any>} */ (
        await searchTool.handler({ pattern: 'console.log($$$ARGS)', maxResults: 4 }, makeCtx())
      );
      assert.equal(dirRes.count, 4);

      // Aborted signal throws
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(
        () => searchTool.handler({ path: 'mod1.js', pattern: 'console.log($$$ARGS)' }, makeCtx({ signal: ac.signal })),
        /Operation aborted/
      );
    });

    it('runs ast_replace with Read-Only guards, dryRun, single-file inline edits, worker edits, and snapshots', async () => {
      const tools = createAstTools();
      const replaceTool = tools.find((t) => t.name === 'ast_replace');
      assert.ok(replaceTool);

      // Blocked in Read-Only mode
      await assert.rejects(
        () =>
          replaceTool.handler(
            { path: 'mod1.js', pattern: 'console.log($$$ARGS)', replacement: 'logger.info($$$ARGS)' },
            makeCtx({ readOnly: true })
          ),
        /blocked in Read-Only mode/
      );

      // Blocked on Read-Only mount
      await assert.rejects(
        () =>
          replaceTool.handler(
            { path: 'mod1.js', pattern: 'console.log($$$ARGS)', replacement: 'logger.info($$$ARGS)' },
            makeCtx({ mountReadOnly: true })
          ),
        /is Read-Only/
      );

      // dryRun allowed even on Read-Only mount (inline single-file path with $$$MULTI and $SINGLE)
      const dryRes = /** @type {Record<string, any>} */ (
        await replaceTool.handler(
          {
            path: 'mod1.js',
            pattern: 'console.log($MSG, $$$REST)',
            replacement: 'logger.debug($MSG, $$$REST)',
            dryRun: true,
          },
          makeCtx({ mountReadOnly: true })
        )
      );
      assert.equal(dryRes.dryRun, true);
      assert.equal(dryRes.filesChanged, 1);

      // dryRun on directory (>= 6 files -> worker chunk path)
      const dirDry = /** @type {Record<string, any>} */ (
        await replaceTool.handler(
          {
            path: '.',
            pattern: 'console.log($$$ARGS)',
            replacement: 'logger.info($$$ARGS)',
            dryRun: true,
          },
          makeCtx()
        )
      );
      assert.equal(dirDry.filesChanged, 6);

      // Live single-file replace writes atomically and records snapshot
      /** @type {Array<unknown>} */
      const snapshots = [];
      const liveRes = /** @type {Record<string, any>} */ (
        await replaceTool.handler(
          {
            path: 'mod1.js',
            pattern: 'console.log($MSG, $$$REST)',
            replacement: 'logger.info($MSG, $$$REST)',
            dryRun: false,
          },
          makeCtx({ snapshots })
        )
      );
      assert.equal(liveRes.filesChanged, 1);
      assert.equal(snapshots.length, 1);
      const updatedText = await readFile(path.join(rootDir, 'mod1.js'), 'utf8');
      assert.match(updatedText, /logger\.info\("item"/);
    });

    it('succeeds on approval-gated ast_replace with a real MountManager (verifyWithinMount arg order)', async () => {
      const realMounts = new MountManager();
      const mount = realMounts.addMount(rootDir, { readOnly: false });
      const astTools = new Map(createAstTools().map((t) => [t.name, t]));
      const replaceTool = /** @type {any} */ (astTools.get('ast_replace'));
      let approvalCalls = 0;
      const res = /** @type {Record<string, any>} */ (
        await replaceTool.handler(
          {
            mount: mount.name,
            path: 'mod2.js',
            pattern: 'console.log($MSG, $$$REST)',
            replacement: 'logger.warn($MSG, $$$REST)',
            dryRun: false,
          },
          {
            mounts: realMounts,
            getSecurity: () => ({
              readOnly: false,
              secretGuardEnabled: true,
              shellEnabled: false,
              requireWriteApproval: true,
            }),
            requestApproval: async () => {
              approvalCalls += 1;
              return { approved: true, reason: 'ok' };
            },
          }
        )
      );
      assert.equal(approvalCalls, 1);
      assert.equal(res.filesChanged, 1);
      const updatedText = await readFile(path.join(rootDir, 'mod2.js'), 'utf8');
      assert.match(updatedText, /logger\.warn\("item"/);
    });
  });
}

// Merged from tests/local-folder/doc-tools-branches.test.js
{
  describe('local-folder doc-tools branch coverage', () => {
    it('covers read_document Secret Guard, directory rejection, plain text reading/truncation, and aborted signal', async () => {
      const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-doctools-')));
      try {
        await writeFile(path.join(tmpDir, '.env'), 'SECRET=1\n', 'utf8');
        await mkdir(path.join(tmpDir, 'subdir'), { recursive: true });
        await writeFile(path.join(tmpDir, 'notes.md'), 'Hello world!\n'.repeat(50), 'utf8');
        await writeFile(path.join(tmpDir, 'sample.docx'), 'not-a-real-docx', 'utf8');

        const mounts = new MountManager();
        const mount = await mounts.addMount(tmpDir, { readOnly: false });
        const readDoc = createDocTools()[0];
        const ctx = {
          mounts,
          getSecurity: () => ({ secretGuardEnabled: true }),
        };

        // Secret Guard block
        await assert.rejects(() => readDoc.handler({ mount: mount.name, path: '.env' }, ctx), /Secret Guard/);

        // Directory rejection
        await assert.rejects(() => readDoc.handler({ mount: mount.name, path: 'subdir' }, ctx), /not a file/);

        // Plain text / Markdown with truncation
        const mdRes = /** @type {any} */ (
          await readDoc.handler({ mount: mount.name, path: 'notes.md', maxChars: 200 }, ctx)
        );
        assert.equal(mdRes.truncated, true);
        assert.ok(mdRes.text.length <= 200);

        // Aborted signal on Office document
        const ac = new AbortController();
        ac.abort();
        await assert.rejects(
          () => readDoc.handler({ mount: mount.name, path: 'sample.docx' }, { ...ctx, signal: ac.signal }),
          /Request cancelled/
        );
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });
  });
}
