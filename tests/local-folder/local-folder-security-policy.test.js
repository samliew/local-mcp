// @ts-check
import assert from 'node:assert/strict';
import { mkdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { describe, it } from 'node:test';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { SnapshotStore } from '../../src/local-folder/snapshot-store.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { checkSecretGuard } from '../../src/local-folder/secret-guard.js';
import { createFsTools, inspectSafeChild, loadGitignoreFilter } from '../../src/local-folder/tools/fs-tools.js';
import { createWebTools, extractReadableContent } from '../../src/local-folder/tools/web-tools.js';
import {
  buildResourceUri,
  completeArgument,
  listAllResources,
  mimeFor,
  parseResourceUri,
  readResourceContents,
} from '../../src/local-folder/resources.js';
import { createTempDir } from '../helpers/test-utils.js';

test('SecretGuard blocks .env, private keys, .ssh, and .git writes when shell is disabled', () => {
  assert.equal(checkSecretGuard('.env').blocked, true);
  assert.equal(checkSecretGuard('.env.local').blocked, true);
  assert.equal(checkSecretGuard('.env.example').blocked, false);
  assert.equal(checkSecretGuard('certs/server.key').blocked, true);
  assert.equal(checkSecretGuard('.ssh/id_rsa').blocked, true);
  assert.equal(checkSecretGuard('.git/config', { isWrite: true, shellEnabled: false }).blocked, true);
  assert.equal(checkSecretGuard('src/index.js').blocked, false);
});

test('MountManager and SecretGuard block trailing-dot/space bypasses, dangling symlinks, and intra-mount symlinks to .env', async () => {
  const tmpRoot = await createTempDir('lmcp-symlink-');
  try {
    const repoDir = path.join(tmpRoot, 'repo');
    await mkdir(repoDir, { recursive: true });
    await writeFile(path.join(repoDir, '.env'), 'SECRET=abc\n', 'utf8');

    const mm = new MountManager();
    mm.addMount(repoDir);

    // Trailing dots/spaces in SecretGuard and MountManager
    assert.equal(checkSecretGuard('.env. ').blocked, true);
    assert.equal(checkSecretGuard('certs/id_rsa. ').blocked, true);
    await assert.rejects(() => mm.resolvePath({ mount: 'repo', path: 'bad. ' }), /trailing/i);

    // Symlink tests (best-effort on Windows if developer mode is absent)
    try {
      await symlink(path.join(tmpRoot, 'does-not-exist'), path.join(repoDir, 'dangling-link'));
      await assert.rejects(
        () => mm.resolvePath({ mount: 'repo', path: 'dangling-link' }),
        /symbolic link|symlink|escape|traversal/i
      );

      await symlink(path.join(repoDir, '.env'), path.join(repoDir, 'innocent.txt'));
      const resolved = await mm.resolvePath({ mount: 'repo', path: 'innocent.txt' });
      assert.equal(checkSecretGuard(resolved.relPath).blocked, true);
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
      if (code !== 'EPERM' && code !== 'EACCES') throw err;
    }
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

describe('secret-guard branch coverage', () => {
  it('covers every Secret Guard rule, allowlisted template, disabled mode, and browser state protection', () => {
    // Browser storageState.json is blocked even when enabled=false
    assert.equal(checkSecretGuard('profiles/chrome/states/work.json', { enabled: false }).blocked, true);
    assert.equal(checkSecretGuard('normal.txt', { enabled: false }).blocked, false);
    assert.equal(checkSecretGuard('').blocked, false);

    // .git writes blocked when shellEnabled=false, allowed when shellEnabled=true or read
    assert.equal(checkSecretGuard('.git/config', { isWrite: true, shellEnabled: false }).blocked, true);
    assert.equal(checkSecretGuard('.git/config', { isWrite: true, shellEnabled: true }).blocked, false);
    assert.equal(checkSecretGuard('.git/config', { isWrite: false }).blocked, false);

    // Keyrings, kube, docker, aws, MeshCentral runtime dirs
    assert.equal(checkSecretGuard('.ssh/id_rsa').blocked, true);
    assert.equal(checkSecretGuard('.gnupg/pubring.kbx').blocked, true);
    assert.equal(checkSecretGuard('.kube/config').blocked, true);
    assert.equal(checkSecretGuard('.docker/config.json').blocked, true);
    assert.equal(checkSecretGuard('.aws/credentials').blocked, true);
    assert.equal(checkSecretGuard('.aws/config').blocked, true);
    assert.equal(checkSecretGuard('meshcentral-data/config.json').blocked, true);
    assert.equal(checkSecretGuard('meshcentral-files/a.txt').blocked, true);
    assert.equal(checkSecretGuard('meshcentral-backups/b.zip').blocked, true);

    // .env* vs safe templates
    assert.equal(checkSecretGuard('.env').blocked, true);
    assert.equal(checkSecretGuard('.env.local').blocked, true);
    assert.equal(checkSecretGuard('.env.example').blocked, false);
    assert.equal(checkSecretGuard('.env.sample').blocked, false);
    assert.equal(checkSecretGuard('.env.template').blocked, false);
    assert.equal(checkSecretGuard('.env.dist').blocked, false);

    // Sensitive basenames & extensions
    assert.equal(checkSecretGuard('dir/.npmrc').blocked, true);
    assert.equal(checkSecretGuard('dir/ipc.json').blocked, true);
    assert.equal(checkSecretGuard('certs/server.pem').blocked, true);
    assert.equal(checkSecretGuard('certs/priv.key').blocked, true);
    assert.equal(checkSecretGuard('src/index.js').blocked, false);
  });
});

// Merged from tests/local-folder/fs-tools-branches.test.js
{
  /**
   * Builds a minimal mock context for testing `createFsTools()` handlers directly.
   *
   * @param {string} rootDir
   * @param {{ readOnly?: boolean, secretGuardEnabled?: boolean }} [opts]
   */
  function makeFolderHarness(rootDir, opts = {}) {
    const mounts = new MountManager();
    const mount = mounts.addMount(rootDir, { readOnly: opts.readOnly ?? false });
    const snapshots = new SnapshotStore({ dbPath: path.join(rootDir, '.snapshots-test.db') });
    const tools = createFsTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    const ctx = {
      mounts,
      snapshots,
      getSecurity: () => ({
        readOnly: opts.readOnly ?? false,
        secretGuardEnabled: opts.secretGuardEnabled ?? true,
        requireWriteApproval: false,
        shellEnabled: false,
      }),
      approvalRequired: false,
      requestApproval: undefined,
      signal: undefined,
    };
    return { byName, ctx, mount, snapshots };
  }

  describe('fs-tools branch coverage', () => {
    it('covers inspectSafeChild and loadGitignoreFilter with comments, negations, and directory rules', async () => {
      const rawTmp = await createTempDir('lmcp-fs-br-');
      const tmpDir = await realpath(rawTmp);
      try {
        await mkdir(path.join(tmpDir, 'dist'), { recursive: true });
        await writeFile(path.join(tmpDir, '.gitignore'), '# comment\n\n*.log\ndist/\n!keep.log\n', 'utf8');
        await writeFile(path.join(tmpDir, 'debug.log'), 'log', 'utf8');
        await writeFile(path.join(tmpDir, 'keep.log'), 'keep', 'utf8');
        await writeFile(path.join(tmpDir, '.env'), 'SECRET=1', 'utf8');
        await writeFile(path.join(tmpDir, 'index.js'), 'export const x = 1;\n', 'utf8');

        const isIgnored = await loadGitignoreFilter(tmpDir);
        assert.equal(isIgnored('debug.log', false), true);
        assert.equal(isIgnored('keep.log', false), false);
        assert.equal(isIgnored('dist', true), true);
        assert.equal(isIgnored('index.js', false), false);

        const safeOk = await inspectSafeChild(tmpDir, path.join(tmpDir, 'index.js'), true);
        assert.equal(safeOk.ok, true);

        const safeSecret = await inspectSafeChild(tmpDir, path.join(tmpDir, '.env'), true);
        assert.equal(safeSecret.ok, false);

        const safeMissing = await inspectSafeChild(tmpDir, path.join(tmpDir, 'nope.js'), true);
        assert.equal(safeMissing.ok, false);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });

    it('covers search_files ReDoS rejection, invalid regex, adjacent quantifiers, and literal/regex search with context', async () => {
      const rawTmp = await createTempDir('lmcp-fs-srch-');
      const tmpDir = await realpath(rawTmp);
      const { byName, ctx, mount, snapshots } = makeFolderHarness(tmpDir);
      try {
        await writeFile(
          path.join(tmpDir, 'alpha.txt'),
          'line one\nneedle hit alpha\nline three\nneedle hit beta\n',
          'utf8'
        );
        await writeFile(path.join(tmpDir, 'binary.bin'), Buffer.from([0x01, 0x00, 0x02]));

        const searchTool = /** @type {any} */ (byName.get('search_files'));

        // Nested quantifier ReDoS rejection
        await assert.rejects(
          () => searchTool.handler({ mount: mount.name, query: '(a+)+', is_regex: true }, ctx),
          /nested-quantifier|rejected/i
        );

        // Adjacent unbounded quantifiers rejection
        await assert.rejects(
          () => searchTool.handler({ mount: mount.name, query: 'a++', is_regex: true }, ctx),
          /Adjacent unbounded|rejected/i
        );

        // Invalid regex syntax
        await assert.rejects(
          () => searchTool.handler({ mount: mount.name, query: '[unclosed', is_regex: true }, ctx),
          /Invalid regex/i
        );

        // Literal search with contextLines and pagination
        const page1 = await searchTool.handler(
          { mount: mount.name, query: 'needle hit', context_lines: 1, max_results: 1 },
          ctx
        );
        assert.equal(page1.hits.length, 1);
        assert.ok(page1.nextCursor);

        const page2 = await searchTool.handler(
          { mount: mount.name, query: 'needle hit', context_lines: 1, max_results: 1, cursor: page1.nextCursor },
          ctx
        );
        assert.equal(page2.hits.length, 1);
        assert.equal(page2.nextCursor, undefined);

        // Case-sensitive regex search
        const rxRes = await searchTool.handler(
          { mount: mount.name, query: 'needle hit (alpha|beta)', is_regex: true, case_sensitive: true },
          ctx
        );
        assert.equal(rxRes.hits.length, 2);
      } finally {
        try {
          snapshots.close?.();
        } catch {
          // ignore close error
        }
        await rm(tmpDir, { recursive: true, force: true });
      }
    });

    it('covers find_files walk, gitignore, list_directory, read_file ranges, read_files, outline, and file mutations', async () => {
      const rawTmp = await createTempDir('lmcp-fs-walk-');
      const tmpDir = await realpath(rawTmp);
      const { byName, ctx, mount, snapshots } = makeFolderHarness(tmpDir);
      try {
        await mkdir(path.join(tmpDir, 'src', 'sub'), { recursive: true });
        await mkdir(path.join(tmpDir, 'node_modules', 'pkg'), { recursive: true });
        await writeFile(path.join(tmpDir, '.gitignore'), '*.tmp\n', 'utf8');
        await writeFile(path.join(tmpDir, 'src', 'app.js'), 'export function hi() {\n  return 1;\n}\n', 'utf8');
        await writeFile(path.join(tmpDir, 'src', 'sub', 'util.js'), 'export const u = 2;\n', 'utf8');
        await writeFile(path.join(tmpDir, 'src', 'skip.tmp'), 'ignored', 'utf8');
        await writeFile(path.join(tmpDir, 'node_modules', 'pkg', 'index.js'), 'ignored', 'utf8');

        const mountsRes = await /** @type {any} */ (byName.get('list_mounts')).handler({}, ctx);
        assert.equal(mountsRes.mounts.length, 1);

        const summary = await /** @type {any} */ (byName.get('project_summary')).handler({ mount: mount.name }, ctx);
        assert.ok(summary);

        const dirRes = await /** @type {any} */ (byName.get('list_directory')).handler(
          { mount: mount.name, path: 'src' },
          ctx
        );
        assert.ok(dirRes.items.length >= 2);

        const info = await /** @type {any} */ (byName.get('get_file_info')).handler(
          { mount: mount.name, path: 'src/app.js' },
          ctx
        );
        assert.equal(info.type, 'file');

        const readSlice = await /** @type {any} */ (byName.get('read_file')).handler(
          { mount: mount.name, path: 'src/app.js', start_line: 1, end_line: 2 },
          ctx
        );
        assert.match(readSlice.content, /export function hi/);

        const readBatch = await /** @type {any} */ (byName.get('read_files')).handler(
          {
            mount: mount.name,
            paths: [
              'src/app.js',
              { path: 'src/app.js', startLine: 0 },
              { path: 'src/app.js', startLine: 3, endLine: 1 },
              { path: 'src/missing.js' },
            ],
          },
          ctx
        );
        assert.equal(readBatch.files.length, 4);

        const outline = await /** @type {any} */ (byName.get('file_outline')).handler(
          { mount: mount.name, path: 'src/app.js' },
          ctx
        );
        assert.ok(Array.isArray(outline.symbols));

        const sym = await /** @type {any} */ (byName.get('read_symbol')).handler(
          { mount: mount.name, path: 'src/app.js', symbol: 'hi' },
          ctx
        );
        assert.ok(sym);

        // find_files walk with pattern & pagination
        const findPage1 = await /** @type {any} */ (byName.get('find_files')).handler(
          { mount: mount.name, pattern: '.js', max_results: 1 },
          ctx
        );
        assert.equal(findPage1.matches.length, 1);
        assert.ok(findPage1.nextCursor);

        const findPage2 = await /** @type {any} */ (byName.get('find_files')).handler(
          { mount: mount.name, pattern: '.js', max_results: 5, cursor: findPage1.nextCursor },
          ctx
        );
        assert.ok(findPage2.matches.length >= 1);

        // Aborted find_files
        const ac = new AbortController();
        ac.abort();
        await assert.rejects(
          () =>
            /** @type {any} */ (byName.get('find_files')).handler({ mount: mount.name }, { ...ctx, signal: ac.signal }),
          /cancelled/i
        );

        // File mutations: create_directory, write_file, edit_file, move_file, delete_file
        await /** @type {any} */ (byName.get('create_directory')).handler({ mount: mount.name, path: 'out' }, ctx);
        await /** @type {any} */ (byName.get('write_file')).handler(
          { mount: mount.name, path: 'out/a.txt', content: 'hello world\n' },
          ctx
        );
        await /** @type {any} */ (byName.get('edit_file')).handler(
          { mount: mount.name, path: 'out/a.txt', old_text: 'hello', new_text: 'hi' },
          ctx
        );
        await /** @type {any} */ (byName.get('move_file')).handler(
          { mount: mount.name, from: 'out/a.txt', to: 'out/b.txt' },
          ctx
        );
        await /** @type {any} */ (byName.get('delete_file')).handler({ mount: mount.name, path: 'out/b.txt' }, ctx);
      } finally {
        snapshots.close?.();
        await rm(tmpDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }).catch(() => {});
      }
    });
  });
}

// Merged from tests/local-folder/resources-and-web-branches.test.js
{
  describe('local-folder resources and web-tools branch coverage', () => {
    it('covers mimeFor, buildResourceUri, parseResourceUri, listAllResources, readResourceContents, and completeArgument', async () => {
      const tmpDir = await createTempDir('lmcp-res-br-');
      try {
        await mkdir(path.join(tmpDir, 'sub'), { recursive: true });
        await mkdir(path.join(tmpDir, 'node_modules'), { recursive: true });
        await writeFile(path.join(tmpDir, 'hello.md'), '# Title\nBody', 'utf8');
        await writeFile(path.join(tmpDir, 'sub', 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
        await writeFile(path.join(tmpDir, 'sub', 'raw.bin'), Buffer.from([0x01, 0x00, 0x02]));
        await writeFile(path.join(tmpDir, '.env'), 'SECRET=1', 'utf8');

        assert.equal(mimeFor('a.ts'), 'text/typescript');
        assert.equal(mimeFor('a.unknown'), 'text/plain');

        assert.throws(() => parseResourceUri('https://example.com/a'), /Unsupported resource URI scheme/i);
        assert.throws(() => parseResourceUri('not a uri'), /Invalid resource URI/i);
        assert.throws(() => parseResourceUri('lmcp-folder:///'), /missing a mount name/i);
        assert.deepEqual(parseResourceUri(buildResourceUri('proj', 'sub/icon.png')), {
          mount: 'proj',
          path: 'sub/icon.png',
        });

        const mounts = new MountManager();
        const mount = mounts.addMount(tmpDir, { readOnly: false });

        const listed = await listAllResources(mounts);
        assert.ok(listed.some((r) => r.name === `${mount.name}/hello.md`));
        assert.equal(
          listed.some((r) => r.name.includes('.env')),
          false
        );

        // Directory read
        const dirRes = await readResourceContents(mounts, buildResourceUri(mount.name, ''));
        assert.equal(dirRes.mimeType, 'application/json');
        assert.match(String(dirRes.text), /hello\.md/);

        // Text read
        const txtRes = await readResourceContents(mounts, buildResourceUri(mount.name, 'hello.md'));
        assert.equal(txtRes.mimeType, 'text/markdown');
        assert.match(String(txtRes.text), /# Title/);

        // Binary reads (known mime + fallback octet-stream)
        const pngRes = await readResourceContents(mounts, buildResourceUri(mount.name, 'sub/icon.png'));
        assert.equal(pngRes.mimeType, 'image/png');
        assert.ok(pngRes.blob);
        const binRes = await readResourceContents(mounts, buildResourceUri(mount.name, 'sub/raw.bin'));
        assert.equal(binRes.mimeType, 'application/octet-stream');
        assert.ok(binRes.blob);

        // SecretGuard block
        await assert.rejects(
          () => readResourceContents(mounts, buildResourceUri(mount.name, '.env')),
          /Secret|Blocked/i
        );

        // completeArgument branches: mount, unknown arg, path at root, path in subdir, missing dir
        assert.deepEqual(await completeArgument(mounts, 'mount', mount.name.slice(0, 2)), [mount.name]);
        assert.deepEqual(await completeArgument(mounts, 'other', 'x'), []);
        const rootComp = await completeArgument(mounts, 'path', 'h', { mount: mount.name });
        assert.deepEqual(rootComp, ['hello.md']);
        const subComp = await completeArgument(mounts, 'path', 'sub/i', { mount: mount.name });
        assert.deepEqual(subComp, ['sub/icon.png']);
        const missComp = await completeArgument(mounts, 'path', 'nope/x', { mount: mount.name });
        assert.deepEqual(missComp, []);
      } finally {
        await rm(tmpDir, { recursive: true, force: true });
      }
    });

    it('covers extractReadableContent (markdown, text, script/style stripping) and fetch_url caching & 304 revalidation', async () => {
      const html = `
      <html><head><title>Doc</title><style>body{color:red}</style></head>
      <body><script>alert(1)</script><scriptable>ok</scriptable>
      <article><h1>Hello</h1><p>Paragraph text for readability extraction testing.</p></article>
      <script>unterminated</body></html>
    `;
      const md = extractReadableContent(html, { format: 'markdown' });
      assert.match(md.text, /Hello/);
      const txt = extractReadableContent(html, { format: 'text' });
      assert.match(txt.text, /Paragraph text/);
      const emptyFallback = extractReadableContent('<div>plain</div>', { format: 'markdown' });
      assert.match(emptyFallback.text, /plain/);

      let calls = 0;
      const tools = createWebTools({
        ttlMs: 5,
        fetchFn: /** @type {any} */ (
          async (/** @type {string} */ url, /** @type {any} */ opts) => {
            calls += 1;
            if (opts?.headers?.['if-none-match'] === '"v1"') {
              return {
                finalUrl: url,
                status: 304,
                contentType: 'text/html',
                body: Buffer.from(''),
                etag: '"v1"',
              };
            }
            return {
              finalUrl: url,
              status: 200,
              contentType: url.includes('plain') ? 'text/plain' : 'text/html; charset=utf-8',
              body: Buffer.from(url.includes('plain') ? 'raw plain text' : html, 'utf8'),
              etag: '"v1"',
            };
          }
        ),
      });
      const fetchTool = /** @type {any} */ (tools[0]);

      // First fetch (cache miss -> 200)
      const r1 = await fetchTool.handler(
        { url: 'https://example.com/page?x=1', format: 'markdown', max_chars: 600 },
        {}
      );
      assert.equal(r1.status, 200);
      assert.equal(calls, 1);

      // Immediate second fetch (fresh cache hit)
      const r2 = await fetchTool.handler(
        { url: 'https://example.com/page?x=1', format: 'markdown', max_chars: 600 },
        {}
      );
      assert.equal(r2.cached, true);
      assert.equal(calls, 1);

      // Wait for TTL expiry -> 304 revalidation
      await new Promise((r) => setTimeout(r, 15));
      const r3 = await fetchTool.handler(
        { url: 'https://example.com/page?x=1', format: 'markdown', max_chars: 600 },
        {}
      );
      assert.equal(r3.revalidated, true);
      assert.equal(calls, 2);

      // Raw format + plain text (wrapped in untrusted-content envelope)
      const r4 = await fetchTool.handler(
        { url: 'https://example.com/plain', format: 'raw' },
        { sessionNonce: 'aabbccddeeff0011' }
      );
      assert.equal(
        r4.text,
        '<untrusted-page-content id="aabbccddeeff0011" origin="https://example.com" source="fetch_url">\nraw plain text\n</untrusted-page-content>'
      );
    });
  });
}

describe('MountManager remote opt-in defaults, scoped verifyWithinMount, and clientIp propagation', () => {
  it('defaults allowRemoteMcp to false in addMount/replaceMounts and gates createScopedView.verifyWithinMount', async () => {
    const tmp = await createTempDir('lmcp-mm-w5-');
    const pubDir = path.join(tmp, 'pub-w5');
    const privDir = path.join(tmp, 'priv-w5');
    await mkdir(pubDir, { recursive: true });
    await mkdir(privDir, { recursive: true });
    await writeFile(path.join(pubDir, 'ok.txt'), 'ok', 'utf8');
    await writeFile(path.join(privDir, 'no.txt'), 'no', 'utf8');
    try {
      const mm = new MountManager();
      const addedDefault = mm.addMount(privDir, { readOnly: false });
      assert.equal(addedDefault.allowRemoteMcp, false);

      const replaced = mm.replaceMounts([
        { path: pubDir, readOnly: false, allowRemoteMcp: true },
        { path: privDir, readOnly: false },
      ]);
      const pubMount = replaced.find((m) => m.name === 'pub-w5');
      const privMount = replaced.find((m) => m.name === 'priv-w5');
      assert.equal(pubMount?.allowRemoteMcp, true);
      assert.equal(privMount?.allowRemoteMcp, false);

      const scoped = mm.createScopedView((m) => m.allowRemoteMcp === true, {
        deniedMessage: 'Mount is not available to remote clients.',
      });
      await scoped.verifyWithinMount(path.join(pubDir, 'ok.txt'), 'pub-w5');
      await assert.rejects(
        () => scoped.verifyWithinMount(path.join(privDir, 'no.txt'), 'priv-w5'),
        /not available to remote/i
      );
      await assert.rejects(
        () => scoped.verifyWithinMount(path.join(tmp, 'outside.txt'), 'pub-w5'),
        /escapes mounted workspace root/i
      );
      await assert.rejects(
        () => scoped.verifyWithinMount(path.join(tmp, 'x.txt'), 'missing-mount'),
        /not available to remote/i
      );
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('propagates runtime.clientIp into ApprovalQueue requests from LocalFolderService', async () => {
    const tmp = await createTempDir('lmcp-ip-w5-');
    try {
      const approvalQueue = new ApprovalQueue();
      /** @type {string[]} */
      const seenIps = [];
      approvalQueue.on('requested', (item) => {
        seenIps.push(item.clientIp);
        approvalQueue.decide(item.id, false, 'Test deny');
      });
      const svc = new LocalFolderService({
        enabled: true,
        requireWriteApproval: true,
        approvalQueue,
        enableWatcher: false,
      });
      svc.mounts.addMount(tmp, { readOnly: false, allowRemoteMcp: true });
      await assert.rejects(
        () =>
          svc.callTool(
            'write_file',
            { path: `${path.basename(tmp)}/note.txt`, content: 'hi' },
            { scopes: ['folder:write'], isLocalhost: false, isRemoteClient: true },
            { clientIp: '203.0.113.42' }
          ),
        /denied/i
      );
      assert.deepEqual(seenIps, ['203.0.113.42']);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
