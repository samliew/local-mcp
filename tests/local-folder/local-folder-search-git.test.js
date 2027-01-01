// @ts-check
import assert from 'node:assert/strict';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { renderFolderDashboardView } from '../../src/local-folder/dashboard-view.js';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { LocalFolderService } from '../../src/local-folder/service.js';
import {
  createAstTools,
  extractAstOutline,
  extractSymbolBodies,
  invalidateCodeIntelCache,
  searchWithRipgrep,
} from '../../src/local-folder/tools/code-intel.js';
import { createFsTools } from '../../src/local-folder/tools/fs-tools.js';
import { extractReadableContent } from '../../src/local-folder/tools/web-tools.js';
import { createTempDir } from '../helpers/test-utils.js';

test('find_files, search_files, edit_file, and apply_patch support .gitignore negations, globs, and unified diffs', async (t) => {
  const dir = await createTempDir('lmcp-glob-diff-');
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await mkdir(path.join(dir, 'logs'), { recursive: true });
  await writeFile(path.join(dir, '.gitignore'), '*.log\n!logs/keep.log\nignored_dir/\n', 'utf8');
  await writeFile(path.join(dir, 'src', 'app.js'), 'const a = 1;\nconst b = 2;\n', 'utf8');
  await writeFile(path.join(dir, 'src', 'helper.ts'), 'export const helper = true;\n', 'utf8');
  await writeFile(path.join(dir, 'logs', 'drop.log'), 'needle_token_xyz\n', 'utf8');
  await writeFile(path.join(dir, 'logs', 'keep.log'), 'needle_token_xyz\n', 'utf8');

  const svc = new LocalFolderService({ enabled: true, readOnly: false, shellEnabled: false });
  await svc.start();
  t.after(() => svc.stop());
  const mount = svc.mounts.addMount(dir);
  const auth = { scopes: ['folder:read', 'folder:write'] };

  // Dynamic glob matching + .gitignore negation
  const globRes = /** @type {any} */ (
    await svc.callTool('find_files', { mount: mount.name, pattern: 'src/**/*.js' }, auth)
  );
  assert.deepEqual(globRes.matches, ['src/app.js']);

  const logRes = /** @type {any} */ (
    await svc.callTool('find_files', { mount: mount.name, pattern: '**/*.log' }, auth)
  );
  assert.deepEqual(logRes.matches, ['logs/keep.log']);

  // search_files honors .gitignore negation
  const searchRes = /** @type {any} */ (
    await svc.callTool('search_files', { mount: mount.name, query: 'needle_token_xyz' }, auth)
  );
  assert.equal(searchRes.hits.length, 1);
  assert.equal(searchRes.hits[0].path, 'logs/keep.log');

  // edit_file returns unified diff
  const editRes = /** @type {any} */ (
    await svc.callTool(
      'edit_file',
      { mount: mount.name, path: 'src/app.js', old_text: 'const b = 2;', new_text: 'const b = 3;' },
      auth
    )
  );
  assert.match(editRes.diff, /-const b = 2;/);
  assert.match(editRes.diff, /\+const b = 3;/);

  // apply_patch applies unified diff and records snapshot for undo
  const patch = '--- a/src/app.js\n+++ b/src/app.js\n@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 3;\n+const b = 4;\n';
  const patchRes = /** @type {any} */ (
    await svc.callTool('apply_patch', { mount: mount.name, path: 'src/app.js', patch }, auth)
  );
  assert.ok(patchRes.snapshotId);
  assert.match(await readFile(path.join(dir, 'src', 'app.js'), 'utf8'), /const b = 4;/);
  await svc.snapshots.revert(patchRes.snapshotId);
  assert.match(await readFile(path.join(dir, 'src', 'app.js'), 'utf8'), /const b = 3;/);
});

test('extractReadableContent converts HTML articles into clean Markdown and strips scripts/styles', () => {
  const html = `
    <!doctype html>
    <html>
      <head><title>API Docs</title><style>.hidden{display:none}</style></head>
      <body>
        <nav><a href="/home">Home</a></nav>
        <article>
          <h1>Getting Started</h1>
          <p>Install with <code>npm install local-mcp</code> and run it.</p>
          <pre><code>const x = 1;</code></pre>
        </article>
        <script>alert("xss")</script>
      </body>
    </html>
  `;
  const md = extractReadableContent(html, { format: 'markdown' });
  assert.equal(md.title, 'API Docs');
  assert.match(md.text, /Getting Started/);
  assert.match(md.text, /`npm install local-mcp`/);
  assert.match(md.text, /```/);
  assert.doesNotMatch(md.text, /alert\("xss"\)/);
  assert.doesNotMatch(md.text, /display:none/);

  const plain = extractReadableContent(html, { format: 'text' });
  assert.match(plain.text, /Getting Started/);
  assert.doesNotMatch(plain.text, /```/);
});

test('search_files uses ripgrep with Secret Guard and file_outline/read_symbol extract AST symbols', async (t) => {
  const dir = await createTempDir('lmcp-codeintel-');
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(path.join(dir, '.env'), 'API_KEY=secret_needle_123\n', 'utf8');
  await writeFile(
    path.join(dir, 'sample.ts'),
    [
      'export interface User { id: string; }',
      'export class Greeter {',
      '  greet(name: string) {',
      '    return `hello ${name}`;',
      '  }',
      '}',
      'export function sum(a: number, b: number) {',
      '  return a + b;',
      '}',
    ].join('\n'),
    'utf8'
  );
  await writeFile(
    path.join(dir, 'README.md'),
    '# Title\nIntro\n## Setup\nRun npm start\n```js\n# not a heading\n```\n## Usage\nDone\n',
    'utf8'
  );

  const svc = new LocalFolderService({ enabled: true, readOnly: false, shellEnabled: false });
  await svc.start();
  t.after(() => svc.stop());
  const mount = svc.mounts.addMount(dir);
  const auth = { scopes: ['folder:read'] };

  // Ripgrep finds sample.ts and never leaks .env
  const searchRes = /** @type {any} */ (
    await svc.callTool('search_files', { mount: mount.name, query: 'secret_needle_123' }, auth)
  );
  assert.equal(searchRes.engine, 'ripgrep');
  assert.equal(searchRes.hits.length, 0);

  const codeSearch = /** @type {any} */ (
    await svc.callTool('search_files', { mount: mount.name, query: 'greet', context_lines: 1 }, auth)
  );
  assert.equal(codeSearch.engine, 'ripgrep');
  assert.equal(codeSearch.hits.length, 1);
  assert.equal(codeSearch.hits[0].path, 'sample.ts');
  assert.ok(Array.isArray(codeSearch.hits[0].context) && codeSearch.hits[0].context.length >= 2);

  // AST file_outline + read_symbol on TypeScript
  const outlineRes = /** @type {any} */ (
    await svc.callTool('file_outline', { mount: mount.name, path: 'sample.ts' }, auth)
  );
  assert.ok(outlineRes.symbols.some((/** @type {any} */ s) => s.name === 'Greeter.greet' && s.kind === 'method'));

  const symRes = /** @type {any} */ (
    await svc.callTool('read_symbol', { mount: mount.name, path: 'sample.ts', symbol: 'sum' }, auth)
  );
  assert.equal(symRes.matches.length, 1);
  assert.equal(symRes.matches[0].startLine, 7);
  assert.equal(symRes.matches[0].endLine, 9);
  assert.match(symRes.matches[0].content, /return a \+ b;/);

  // Markdown heading outline skips fenced code blocks and read_symbol returns section body
  const mdOutline = /** @type {any} */ (
    await svc.callTool('file_outline', { mount: mount.name, path: 'README.md' }, auth)
  );
  assert.ok(!mdOutline.symbols.some((/** @type {any} */ s) => s.name.includes('not a heading')));
  const mdSection = /** @type {any} */ (
    await svc.callTool('read_symbol', { mount: mount.name, path: 'README.md', symbol: 'Setup' }, auth)
  );
  assert.equal(mdSection.matches.length, 1);
  assert.match(mdSection.matches[0].content, /Run npm start/);
  assert.doesNotMatch(mdSection.matches[0].content, /Done/);
});

test('LocalFolderService exposes folder_run_task and folder_review_diff dynamically when LLM is ready', async () => {
  const tmpDir = await createTempDir('lmcp-folder-ta-');
  try {
    await writeFile(path.join(tmpDir, 'hello.txt'), 'hello world', 'utf8');
    let available = false;
    const mockRouter = /** @type {any} */ ({
      hasAvailableProvider: async () => available,
      completeWithFallback: async (/** @type {any} */ req) => {
        if (req.tools?.length) {
          return {
            text: 'Found hello.txt',
            toolCalls: [],
            providerId: 'ollama',
            providerName: 'Ollama',
            kind: 'local',
            model: 'qwen',
            latencyMs: 5,
            fellBack: false,
            attempts: [],
          };
        }
        return {
          text: '{"summary":"Clean diff","riskLevel":"low","findings":[],"filesChanged":[]}',
          toolCalls: [],
          providerId: 'ollama',
          providerName: 'Ollama',
          kind: 'local',
          model: 'qwen',
          latencyMs: 5,
          fellBack: false,
          attempts: [],
        };
      },
    });
    const svc = new LocalFolderService({
      initialMounts: [{ name: 'ws', rootPath: tmpDir, readOnly: true, addedAt: new Date().toISOString() }],
      readOnly: true,
      llmRouter: mockRouter,
    });
    await svc._beforeListTools();
    assert.equal(
      svc.listActiveTools(['folder:read']).some((t) => t.name === 'folder_run_task'),
      false
    );

    available = true;
    await svc._beforeListTools();
    const names = svc.listActiveTools(['folder:read']).map((t) => t.name);
    assert.ok(names.includes('folder_run_task'));
    assert.ok(names.includes('folder_review_diff'));

    await assert.rejects(
      () =>
        svc.callTool('folder_run_task', { task: 'Inspect workspace', allow_write: true }, { scopes: ['folder:read'] }),
      /Insufficient scope/
    );

    const taskRes = /** @type {any} */ (
      await svc.callTool(
        'folder_run_task',
        { task: 'Inspect workspace', allow_write: true },
        { scopes: ['folder:read', 'folder:write'] }
      )
    );
    assert.equal(taskRes.summary, 'Found hello.txt');

    const diffRes = /** @type {any} */ (
      await svc.callTool('folder_review_diff', { mount: 'ws' }, { scopes: ['folder:read'] })
    );
    assert.equal(diffRes.riskLevel, 'low');

    const html = renderFolderDashboardView({
      services: [svc.getStatus()],
      mounts: svc.mounts.listMounts(),
      snapshots: [],
      presets: [],
      readOnly: true,
      shellEnabled: false,
      audit: [],
    });
    assert.match(html, /id="sec-folder-agent"/);
    assert.match(html, /id="folder-local-fallback-order"/);
    assert.match(html, /id="folder-cloud-fallback-order"/);
    await svc.stop();
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('code-intel.js extractAstOutline, extractSymbolBodies, searchWithRipgrep, and createAstTools cover language & guard branches', async () => {
  const tmpDir = await createTempDir('lmcp-code-intel-');
  try {
    await mkdir(path.join(tmpDir, 'src'), { recursive: true });
    await writeFile(
      path.join(tmpDir, 'src', 'app.js'),
      'export function greet(name) {\n  console.log(name);\n  return `hi ${name}`;\n}\n'
    );
    await writeFile(path.join(tmpDir, 'sample.ts'), 'export function FooBar() { return 123; }\n');
    await writeFile(path.join(tmpDir, '.env'), 'SECRET_KEY=supersecret\n');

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
    assert.strictEqual(extractAstOutline(jsCode, 'sample.js'), jsOutline);

    invalidateCodeIntelCache();
    const jsOutlineAfterClear = extractAstOutline(jsCode, 'sample.js');
    assert.notStrictEqual(jsOutlineAfterClear, jsOutline);
    assert.deepEqual(jsOutlineAfterClear, jsOutline);

    assert.deepEqual(
      extractAstOutline('# Title\n\nBody\n\n## Sub\n\nText\n', 'README.md').map((e) => e.name),
      ['Title', 'Sub']
    );
    assert.deepEqual(
      extractAstOutline('{\n  "name": "pkg",\n  "version": "1.0.0"\n}\n', 'package.json').map((e) => e.name),
      ['name', 'version']
    );
    assert.deepEqual(
      extractAstOutline('def foo(a):\n  return a\n\ndef bar():\n  pass\n', 'mod.py').map((e) => e.name),
      ['foo', 'bar']
    );
    assert.deepEqual(
      extractAstOutline('pub fn run() {}\nstruct Config {}\n', 'main.rs').map((e) => e.name),
      ['run', 'Config']
    );
    assert.deepEqual(
      extractAstOutline('func main() {}\nfunc helper(x int) int { return x }\n', 'main.go').map((e) => e.name),
      ['main', 'helper']
    );
    const tsOutline = extractAstOutline('export interface User { id: string; }\nexport enum Role { Admin }\n', 'a.ts');
    assert.ok(tsOutline.some((s) => s.name === 'User') && tsOutline.some((s) => s.name === 'Role'));
    assert.ok(extractAstOutline('<div class="box"><span>hi</span></div>', 'a.html').length >= 1);
    assert.ok(extractAstOutline('.box { color: red; }', 'a.css').length >= 1);

    const svcCode = [
      'export class Service {',
      '  fetchData() {',
      '    return 42;',
      '  }',
      '}',
      'export function topLevel() {',
      '  return 1;',
      '}',
    ].join('\n');
    assert.deepEqual(extractSymbolBodies(svcCode, 'svc.js', '   '), []);
    assert.deepEqual(extractSymbolBodies(svcCode, 'svc.js', 'nonExistent'), []);
    assert.ok(extractSymbolBodies(svcCode, 'svc.js', 'topLevel')[0].content.includes('return 1;'));
    assert.equal(extractSymbolBodies(svcCode, 'svc.js', 'TOPLEVEL').length, 1);
    assert.ok(extractSymbolBodies(svcCode, 'svc.js', 'fetchData')[0].content.includes('return 42;'));
    assert.ok(
      extractSymbolBodies('# Intro\nHello\n## Details\nWorld\n', 'doc.md', 'Details')[0].content.includes('World')
    );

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
    assert.ok(hits[0].path.endsWith('app.js') && hits[0].line === 2);

    const regexHits = await searchWithRipgrep({
      mountRoot: tmpDir,
      searchRoot: tmpDir,
      query: 'foobar\\(\\)',
      isRegex: true,
      caseSensitive: false,
      contextLines: 0,
      maxResults: 5,
      secretGuardEnabled: true,
    });
    assert.ok(Array.isArray(regexHits));
    assert.equal(regexHits.length, 1);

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

    const tools = createAstTools();
    const astSearch = /** @type {any} */ (tools.find((t) => t.name === 'ast_search'));
    const astReplace = /** @type {any} */ (tools.find((t) => t.name === 'ast_replace'));
    const mockCtx = {
      mounts: {
        resolveMount: () => ({ name: 'ws', root: tmpDir, rootPath: tmpDir }),
        resolvePath: async (/** @type {any} */ { mount, path: p }) => ({
          mount: { name: mount || 'ws', rootPath: tmpDir },
          absPath: path.join(tmpDir, p || ''),
        }),
      },
      getSecurity: () => ({ readOnly: false, secretGuardEnabled: true, shellEnabled: false }),
      snapshots: { record: async () => ({ id: 'snap-1' }), createSnapshot: async () => ({ id: 'snap-1' }) },
      recordAudit: () => {},
    };

    const searchRes = await astSearch.handler(
      { mount: 'ws', pattern: 'console.log($ARG)', language: 'javascript' },
      mockCtx
    );
    assert.equal(searchRes.matches.length, 1);
    const badLangRes = await astSearch.handler({ mount: 'ws', pattern: 'foo', language: 'brainfuck' }, mockCtx);
    assert.equal(badLangRes.matches.length, 0);

    const dryRunRes = await astReplace.handler(
      { mount: 'ws', pattern: 'console.log($ARG)', replacement: 'logger.info($ARG)', dry_run: true },
      mockCtx
    );
    assert.equal(dryRunRes.dryRun, true);
    assert.equal(dryRunRes.filesChanged, 1);

    const roCtx = {
      ...mockCtx,
      getSecurity: () => ({ readOnly: true, secretGuardEnabled: true, shellEnabled: false }),
    };
    await assert.rejects(
      () =>
        astReplace.handler(
          { mount: 'ws', pattern: 'console.log($ARG)', replacement: 'logger.info($ARG)', dry_run: false },
          roCtx
        ),
      /Read-Only mode/
    );

    const appliedRes = await astReplace.handler(
      { mount: 'ws', pattern: 'console.log($ARG)', replacement: 'logger.info($ARG)', dry_run: false },
      mockCtx
    );
    assert.equal(appliedRes.dryRun, false);
    assert.equal(appliedRes.filesChanged, 1);
    assert.ok((await readFile(path.join(tmpDir, 'src', 'app.js'), 'utf8')).includes('logger.info(name)'));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test('createFsTools unit coverage: read/write/edit/dryRun/patch/outline/search, Secret Guard, and Read-Only guards', async () => {
  const tmpDir = await createTempDir('lmcp-fs-tools-');
  try {
    await mkdir(path.join(tmpDir, 'sub'), { recursive: true });
    await writeFile(path.join(tmpDir, 'package.json'), '{"name":"demo","version":"1.0.0"}\n');
    await writeFile(path.join(tmpDir, 'hello.txt'), 'line1\nline2\nline3\nline4\n');
    await writeFile(path.join(tmpDir, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    await writeFile(path.join(tmpDir, '.env'), 'API_KEY=secret\n');

    const toolMap = new Map(createFsTools().map((t) => [t.name, /** @type {any} */ (t)]));
    const rwCtx = {
      mounts: {
        listMounts: () => [{ name: 'ws', rootPath: tmpDir, readOnly: false }],
        resolveMount: (/** @type {string} */ name) => ({ name: name || 'ws', rootPath: tmpDir, readOnly: false }),
        resolvePath: async (/** @type {{ mount?: string, path?: string }} */ { mount, path: p }) => {
          const rel = String(p || '');
          const absPath = path.resolve(tmpDir, rel);
          if (!absPath.startsWith(tmpDir)) throw new Error('Path traversal blocked');
          return { mount: { name: mount || 'ws', rootPath: tmpDir, readOnly: false }, absPath, relPath: rel };
        },
      },
      getSecurity: () => ({ readOnly: false, secretGuardEnabled: true, shellEnabled: false }),
      snapshots: { record: async () => ({ id: 'snap-1' }) },
      cache: { get: () => null, set: () => {}, invalidateMount: () => {} },
      recordAudit: () => {},
    };
    const roCtx = { ...rwCtx, getSecurity: () => ({ readOnly: true, secretGuardEnabled: true, shellEnabled: false }) };

    assert.equal((await toolMap.get('list_mounts').handler({}, rwCtx)).mounts[0].name, 'ws');
    assert.ok(Array.isArray((await toolMap.get('project_summary').handler({ mount: 'ws' }, rwCtx)).topLevel));
    assert.ok(
      (await toolMap.get('list_directory').handler({ mount: 'ws', path: '' }, rwCtx)).items.some(
        (/** @type {any} */ e) => e.name === 'hello.txt'
      )
    );
    assert.equal((await toolMap.get('get_file_info').handler({ mount: 'ws', path: 'hello.txt' }, rwCtx)).type, 'file');
    await assert.rejects(
      () => toolMap.get('get_file_info').handler({ mount: 'ws', path: '.env' }, rwCtx),
      /Secret Guard|blocked/i
    );

    assert.equal(
      (
        await toolMap.get('read_file').handler({ mount: 'ws', path: 'hello.txt', start_line: 2, end_line: 3 }, rwCtx)
      ).content.trim(),
      'line2\nline3'
    );
    await assert.rejects(
      () => toolMap.get('read_file').handler({ mount: 'ws', path: 'bin.dat' }, rwCtx),
      /Binary file/
    );
    const multiRes = await toolMap
      .get('read_files')
      .handler({ mount: 'ws', paths: ['hello.txt', 'missing.txt'] }, rwCtx);
    assert.equal(multiRes.files.length, 2);
    assert.ok(multiRes.files[0].content.includes('line1') && multiRes.files[1].error);

    await assert.rejects(
      () => toolMap.get('write_file').handler({ mount: 'ws', path: 'new.txt', content: 'hi' }, roCtx),
      /Read-Only/
    );
    await assert.rejects(
      () => toolMap.get('move_file').handler({ mount: 'ws', from: 'hello.txt', to: 'b.txt' }, roCtx),
      /Read-Only/i
    );
    await assert.rejects(
      () => toolMap.get('delete_file').handler({ mount: 'ws', path: 'hello.txt' }, roCtx),
      /Read-Only/i
    );

    assert.equal(
      (
        await toolMap
          .get('edit_file')
          .handler({ mount: 'ws', path: 'hello.txt', old_text: 'line1', new_text: 'L1', dry_run: true }, rwCtx)
      ).ok,
      true
    );
    await assert.rejects(
      () =>
        toolMap
          .get('edit_file')
          .handler({ mount: 'ws', path: 'hello.txt', old_text: 'not-present', new_text: 'x' }, rwCtx),
      /not found|match/i
    );

    await toolMap.get('create_directory').handler({ mount: 'ws', path: 'created-dir' }, rwCtx);
    await toolMap
      .get('write_file')
      .handler({ mount: 'ws', path: 'created-dir/a.txt', content: 'alpha\nbeta\n' }, rwCtx);
    assert.equal(
      (
        await toolMap
          .get('edit_file')
          .handler({ mount: 'ws', path: 'created-dir/a.txt', old_text: 'beta', new_text: 'gamma' }, rwCtx)
      ).ok,
      true
    );
    await toolMap.get('move_file').handler({ mount: 'ws', from: 'created-dir/a.txt', to: 'created-dir/b.txt' }, rwCtx);
    assert.ok((await readFile(path.join(tmpDir, 'created-dir/b.txt'), 'utf8')).includes('gamma'));
    assert.equal(
      (await toolMap.get('delete_file').handler({ mount: 'ws', path: 'created-dir/b.txt' }, rwCtx)).ok,
      true
    );

    assert.equal(
      (
        await toolMap
          .get('write_files')
          .handler(
            { mount: 'ws', files: [{ path: 'mod.js', content: 'export function alpha() {\n  return 1;\n}\n' }] },
            rwCtx
          )
      ).ok,
      true
    );
    assert.ok(
      (await toolMap.get('file_outline').handler({ mount: 'ws', path: 'mod.js' }, rwCtx)).symbols.some(
        (/** @type {any} */ s) => s.name === 'alpha'
      )
    );
    assert.ok(
      (await toolMap.get('read_symbol').handler({ mount: 'ws', path: 'mod.js', symbol: 'alpha' }, rwCtx)).matches
        .length >= 1
    );
    assert.ok(
      (await toolMap.get('find_files').handler({ mount: 'ws', pattern: '**/*.js' }, rwCtx)).matches.some(
        (/** @type {string} */ f) => f.endsWith('mod.js')
      )
    );
    assert.ok(await toolMap.get('search_files').handler({ mount: 'ws', query: 'alpha' }, rwCtx));

    const patch = [
      '--- a/mod.js',
      '+++ b/mod.js',
      '@@ -1,3 +1,3 @@',
      ' export function alpha() {',
      '-  return 1;',
      '+  return 42;',
      ' }',
    ].join('\n');
    assert.equal((await toolMap.get('apply_patch').handler({ mount: 'ws', path: 'mod.js', patch }, rwCtx)).ok, true);

    // MountManager removeMount & missing mount edge cases
    const mm = new MountManager();
    const m = mm.addMount(tmpDir, { readOnly: false });
    assert.throws(() => mm.addMount(tmpDir), /already|duplicate/i);
    assert.throws(() => mm.addMount(path.join(tmpDir, 'missing-dir')));
    await assert.rejects(() => mm.resolvePath({ mount: 'unknown', path: 'hello.txt' }), /unknown|not found/i);
    assert.equal(mm.removeMount(m.name), true);
    assert.equal(mm.removeMount(m.name), false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
