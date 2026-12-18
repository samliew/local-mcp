// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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

describe('code-intel.js unit coverage', () => {
  /** @type {string} */
  let tmpDir;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-code-intel-'));
    await mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await writeFile(
      path.join(tmpDir, 'src', 'app.js'),
      'export function greet(name) {\n  console.log(name);\n  return `hi ${name}`;\n}\n'
    );
    await writeFile(path.join(tmpDir, '.env'), 'SECRET_KEY=supersecret\n');
  });

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('extractAstOutline handles TS/JS, Markdown, JSON, Python/Go/Rust, and cache invalidation', () => {
    invalidateCodeIntelCache();

    const jsCode = [
      'export class Greeter {',
      '  sayHello(who) {',
      '    return who;',
      '  }',
      '}',
      'export const helper = (x) => x + 1;',
    ].join('\n');
    const jsOutline = extractAstOutline(jsCode, 'sample.js');
    assert.ok(jsOutline.some((s) => s.name === 'Greeter' && s.kind === 'class'));
    assert.ok(jsOutline.some((s) => s.name.includes('sayHello')));
    assert.ok(jsOutline.some((s) => s.name === 'helper'));

    // Cache hit returns identical reference
    const jsOutlineCached = extractAstOutline(jsCode, 'sample.js');
    assert.strictEqual(jsOutlineCached, jsOutline);

    invalidateCodeIntelCache();
    const jsOutlineAfterClear = extractAstOutline(jsCode, 'sample.js');
    assert.notStrictEqual(jsOutlineAfterClear, jsOutline);
    assert.deepEqual(jsOutlineAfterClear, jsOutline);

    const mdOutline = extractAstOutline('# Title\n\nBody\n\n## Sub\n\nText\n', 'README.md');
    assert.equal(mdOutline.length, 2);
    assert.equal(mdOutline[0].name, 'Title');
    assert.equal(mdOutline[1].name, 'Sub');

    const jsonOutline = extractAstOutline('{\n  "name": "pkg",\n  "version": "1.0.0"\n}\n', 'package.json');
    assert.deepEqual(
      jsonOutline.map((e) => e.name),
      ['name', 'version']
    );

    const pyOutline = extractAstOutline('def foo(a):\n  return a\n\ndef bar():\n  pass\n', 'mod.py');
    assert.deepEqual(
      pyOutline.map((e) => e.name),
      ['foo', 'bar']
    );

    const rsOutline = extractAstOutline('pub fn run() {}\nstruct Config {}\n', 'main.rs');
    assert.deepEqual(
      rsOutline.map((e) => e.name),
      ['run', 'Config']
    );
  });

  it('extractSymbolBodies matches exact, case-insensitive, dotted method, and missing symbols', () => {
    const code = [
      'export class Service {',
      '  fetchData() {',
      '    return 42;',
      '  }',
      '}',
      'export function topLevel() {',
      '  return 1;',
      '}',
    ].join('\n');

    assert.deepEqual(extractSymbolBodies(code, 'svc.js', '   '), []);
    assert.deepEqual(extractSymbolBodies(code, 'svc.js', 'nonExistent'), []);

    const exact = extractSymbolBodies(code, 'svc.js', 'topLevel');
    assert.equal(exact.length, 1);
    assert.ok(exact[0].content.includes('return 1;'));

    const ci = extractSymbolBodies(code, 'svc.js', 'TOPLEVEL');
    assert.equal(ci.length, 1);

    const method = extractSymbolBodies(code, 'svc.js', 'fetchData');
    assert.equal(method.length, 1);
    assert.ok(method[0].content.includes('return 42;'));
  });

  it('searchWithRipgrep finds literal/regex matches and respects Secret Guard', async () => {
    const hits = await searchWithRipgrep({
      mountRoot: tmpDir,
      searchRoot: tmpDir,
      query: 'console.log',
      isRegex: false,
      caseSensitive: true,
      contextLines: 1,
      maxResults: 10,
      secretGuardEnabled: true,
    });
    assert.ok(Array.isArray(hits));
    assert.equal(hits.length, 1);
    assert.ok(hits[0].path.endsWith('app.js'));
    assert.equal(hits[0].line, 2);

    // Secret Guard blocks .env
    const secretHits = await searchWithRipgrep({
      mountRoot: tmpDir,
      searchRoot: tmpDir,
      query: 'supersecret',
      isRegex: false,
      caseSensitive: true,
      contextLines: 0,
      maxResults: 10,
      secretGuardEnabled: true,
    });
    assert.ok(Array.isArray(secretHits));
    assert.equal(secretHits.length, 0);
  });

  it('createAstTools handles ast_search and ast_replace readOnly/dryRun/language guards', async () => {
    const tools = createAstTools();
    const astSearch = tools.find((t) => t.name === 'ast_search');
    const astReplace = tools.find((t) => t.name === 'ast_replace');
    assert.ok(astSearch && astReplace);

    const mockCtx = {
      mounts: {
        resolveMount: () => ({ name: 'ws', root: tmpDir }),
        resolvePath: async (/** @type {any} */ { mount, path: p }) => ({
          mount: { name: mount || 'ws', rootPath: tmpDir },
          absPath: path.join(tmpDir, p || ''),
        }),
      },
      getSecurity: () => ({ readOnly: false, secretGuardEnabled: true, shellEnabled: false }),
      snapshots: {
        createSnapshot: async () => ({ id: 'snap-1' }),
      },
      recordAudit: () => {},
    };

    /** @type {any} */
    const searchRes = await astSearch.handler(
      { mount: 'ws', pattern: 'console.log($ARG)', language: 'javascript' },
      /** @type {any} */ (mockCtx)
    );
    assert.ok(!searchRes.isError);
    assert.equal(searchRes.matches.length, 1);

    /** @type {any} */
    const badLangRes = await astSearch.handler(
      { mount: 'ws', pattern: 'foo', language: 'brainfuck' },
      /** @type {any} */ (mockCtx)
    );
    assert.equal(badLangRes.matches.length, 0);

    /** @type {any} */
    const dryRunRes = await astReplace.handler(
      { mount: 'ws', pattern: 'console.log($ARG)', replacement: 'logger.info($ARG)', dryRun: true },
      /** @type {any} */ (mockCtx)
    );
    assert.ok(!dryRunRes.isError);
    assert.equal(dryRunRes.dryRun, true);
    assert.equal(dryRunRes.filesChanged, 1);

    const roCtx = {
      ...mockCtx,
      getSecurity: () => ({ readOnly: true, secretGuardEnabled: true, shellEnabled: false }),
    };
    await assert.rejects(
      () =>
        astReplace.handler(
          { mount: 'ws', pattern: 'console.log($ARG)', replacement: 'logger.info($ARG)', dryRun: false },
          /** @type {any} */ (roCtx)
        ),
      /Read-Only mode/
    );
  });
});
