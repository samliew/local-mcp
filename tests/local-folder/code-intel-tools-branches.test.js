// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  createAstTools,
  extractAstOutline,
  extractSymbolBodies,
  invalidateCodeIntelCache,
  searchWithRipgrep,
} from '../../src/local-folder/tools/code-intel.js';
import { destroyWorkerPool } from '../../src/shared/worker-pool.js';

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
});
