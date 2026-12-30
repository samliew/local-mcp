// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { describe, it } from 'node:test';
import vm from 'node:vm';
import zlib from 'node:zlib';
import { renderFolderDashboardView } from '../../src/local-folder/dashboard-view.js';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { checkSecretGuard } from '../../src/local-folder/secret-guard.js';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { SnapshotStore } from '../../src/local-folder/snapshot-store.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { expandDashboardClientBundles } from '../helpers/dom-harness.js';
import {
  createAstTools,
  extractAstOutline,
  extractSymbolBodies,
  invalidateCodeIntelCache,
  searchWithRipgrep,
} from '../../src/local-folder/tools/code-intel.js';
import { createFsTools, inspectSafeChild, loadGitignoreFilter } from '../../src/local-folder/tools/fs-tools.js';
import { buildScrubbedEnv, suggestPresetsForMount } from '../../src/local-folder/tools/preset-shell-tools.js';
import { createWebTools, extractReadableContent } from '../../src/local-folder/tools/web-tools.js';
import {
  buildResourceUri,
  completeArgument,
  listAllResources,
  mimeFor,
  parseResourceUri,
  readResourceContents,
} from '../../src/local-folder/resources.js';

test('MountManager starts empty, rejects duplicate basenames, and blocks traversal', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mounts-'));
  try {
    const dirA = path.join(tmpRoot, 'alpha', 'project');
    const dirB = path.join(tmpRoot, 'beta', 'project');
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });

    const mm = new MountManager();
    assert.equal(mm.listMounts().length, 0);
    await assert.rejects(() => mm.resolvePath({ path: 'project/file.txt' }), /No folders are currently mounted/i);

    const added = mm.addMount(dirA);
    assert.equal(added.name, 'project');

    // Duplicate folder basename must be rejected
    assert.throws(() => mm.addMount(dirB), /already mounted/i);

    // Path traversal must be rejected
    await assert.rejects(() => mm.resolvePath({ mount: 'project', path: '../escape.txt' }), /traversal/i);

    const resolved = await mm.resolvePath({ path: 'project/sub/a.txt' });
    assert.equal(resolved.mount.name, 'project');
    assert.equal(resolved.relPath, 'sub/a.txt');
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('SecretGuard blocks .env, private keys, .ssh, and .git writes when shell is disabled', () => {
  assert.equal(checkSecretGuard('.env').blocked, true);
  assert.equal(checkSecretGuard('.env.local').blocked, true);
  assert.equal(checkSecretGuard('.env.example').blocked, false);
  assert.equal(checkSecretGuard('certs/server.key').blocked, true);
  assert.equal(checkSecretGuard('.ssh/id_rsa').blocked, true);
  assert.equal(checkSecretGuard('.git/config', { isWrite: true, shellEnabled: false }).blocked, true);
  assert.equal(checkSecretGuard('src/index.js').blocked, false);
});

test('LocalFolderService supports read/write/edit, 1-click Undo snapshots, and shell gating', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'lmcp-folder-svc-'));
  try {
    const repoDir = path.join(tmpRoot, 'my-repo');
    await mkdir(repoDir, { recursive: true });
    await writeFile(path.join(repoDir, 'hello.txt'), 'hello world\nline 2\n', 'utf8');
    await writeFile(path.join(repoDir, '.env'), 'SECRET=123\n', 'utf8');

    const svc = new LocalFolderService({ enabled: true, readOnly: false, shellEnabled: false });
    await svc.start();
    try {
      svc.mounts.addMount(repoDir);

      const auth = { scopes: ['folder:read', 'folder:write', 'folder:shell'] };

      // Shell tools must not be listed when shellEnabled is false
      const listed = svc.listActiveTools(auth.scopes).map((t) => t.name);
      assert.ok(listed.includes('read_file'));
      assert.ok(!listed.includes('execute_command'));

      // Read works, .env is blocked by Secret Guard
      const readRes = /** @type {any} */ (
        await svc.callTool('read_file', { mount: 'my-repo', path: 'hello.txt' }, auth)
      );
      assert.match(readRes.content, /hello world/);
      await assert.rejects(() => svc.callTool('read_file', { mount: 'my-repo', path: '.env' }, auth), /Secret Guard/i);

      // Edit creates a snapshot and 1-click Undo restores original content
      const editRes = /** @type {any} */ (
        await svc.callTool(
          'edit_file',
          { mount: 'my-repo', path: 'hello.txt', oldText: 'hello world', newText: 'hello local-mcp' },
          auth
        )
      );
      assert.ok(editRes.snapshotId);
      assert.match(await readFile(path.join(repoDir, 'hello.txt'), 'utf8'), /hello local-mcp/);

      const undoRes = await svc.snapshots.revert(editRes.snapshotId);
      assert.equal(undoRes.action, 'restored');
      assert.match(await readFile(path.join(repoDir, 'hello.txt'), 'utf8'), /hello world/);

      // Shell execution is blocked while shellEnabled is false
      await assert.rejects(
        () => svc.callTool('execute_command', { mount: 'my-repo', command: 'echo hi' }, auth),
        /Shell execution is disabled/i
      );

      // Telemetry counters track requests, reads, writes, and snapshots
      const tel = svc.getTelemetry();
      assert.equal(tel.totalRequests, 3);
      assert.equal(tel.filesRead, 1);
      assert.equal(tel.filesWritten, 1);
      assert.equal(tel.snapshotsCreated, 1);
      assert.equal(tel.snapshotsReverted, 1);
      assert.equal(tel.commandsRun, 0);
      tel.totalRequests = 999;
      assert.equal(svc.getTelemetry().totalRequests, 3);
    } finally {
      await svc.stop();
    }
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('MountManager and SecretGuard block trailing-dot/space bypasses, dangling symlinks, and intra-mount symlinks to .env', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'lmcp-symlink-'));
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

test('LocalFolderService supports 3-pass edit_file, batch edits[], move_file undo, SnapshotStore limits, and HTTP/SSE MCP transport', async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'lmcp-folder-adv-'));
  try {
    const repoDir = path.join(tmpRoot, 'app');
    await mkdir(repoDir, { recursive: true });
    await writeFile(
      path.join(repoDir, 'package.json'),
      JSON.stringify({ scripts: { test: 'node --test', lint: 'eslint .' } }),
      'utf8'
    );
    await writeFile(path.join(repoDir, 'code.js'), 'function demo() {\n  const x = 1;\n  return x;\n}\n', 'utf8');

    // Preset suggestions & scrubbed env
    const suggested = await suggestPresetsForMount(repoDir);
    assert.ok(suggested.some((p) => p.name === 'npm:test'));
    process.env.LBM_TEST_API_KEY = 'sk-secret';
    try {
      const scrubbed = buildScrubbedEnv();
      assert.equal(scrubbed.LBM_TEST_API_KEY, undefined);
      assert.equal(scrubbed.PATH ?? scrubbed.Path, process.env.PATH);
    } finally {
      delete process.env.LBM_TEST_API_KEY;
    }

    // SnapshotStore 30-entry cap & conflict force revert
    const store = new SnapshotStore({ maxEntries: 2 });
    const f1 = path.join(repoDir, 'a.txt');
    const f2 = path.join(repoDir, 'b.txt');
    const f3 = path.join(repoDir, 'c.txt');
    await writeFile(f1, 'v1-now', 'utf8');
    const s1 = store.record({
      mountName: 'app',
      relPath: 'a.txt',
      absPath: f1,
      tool: 'edit_file',
      existedBefore: true,
      beforeContent: 'v1-orig',
      afterContent: 'v1-now',
    });
    store.record({
      mountName: 'app',
      relPath: 'b.txt',
      absPath: f2,
      tool: 'edit_file',
      existedBefore: true,
      beforeContent: 'v2',
      afterContent: 'v2-now',
    });
    store.record({
      mountName: 'app',
      relPath: 'c.txt',
      absPath: f3,
      tool: 'edit_file',
      existedBefore: true,
      beforeContent: 'v3',
      afterContent: 'v3-now',
    });
    assert.equal(store.list().length, 2);
    assert.equal(
      store.list().some((x) => x.id === s1.id),
      false
    );

    // LocalFolderService edit_file 3-pass + move_file undo + HTTP/SSE MCP
    const svc = new LocalFolderService({ enabled: true, readOnly: false, shellEnabled: false });
    await svc.start();
    svc.mounts.addMount(repoDir);
    const auth = { scopes: ['folder:read', 'folder:write'] };

    // Line-trimmed fallback match in edit_file
    await svc.callTool(
      'edit_file',
      {
        mount: 'app',
        path: 'code.js',
        oldText: 'const x = 1;\nreturn x;',
        newText: 'const x = 42;\n  return x;',
      },
      auth
    );
    assert.match(await readFile(path.join(repoDir, 'code.js'), 'utf8'), /const x = 42/);

    // move_file + undo restores original location
    const moveRes = /** @type {any} */ (
      await svc.callTool('move_file', { mount: 'app', from: 'code.js', to: 'code-moved.js' }, auth)
    );
    assert.ok(moveRes.snapshotId);
    const undoMove = await svc.snapshots.revert(moveRes.snapshotId);
    assert.equal(undoMove.action, 'moved_back');
    assert.match(await readFile(path.join(repoDir, 'code.js'), 'utf8'), /const x = 42/);

    // HTTP/SSE MCP transport on /folder/mcp & /folder/sse
    const srv = http.createServer((req, res) => {
      const subPath = (req.url || '/').replace(/^\/folder/, '') || '/';
      void svc.handleMcpRequest(req, res, subPath, { method: 'oauth', scopes: ['folder:read', 'folder:write'] });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', () => r(undefined)));
    const addr = srv.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    try {
      const pingRes = await fetch(`http://127.0.0.1:${port}/folder/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
      });
      assert.equal(pingRes.status, 200);
      const notifRes = await fetch(`http://127.0.0.1:${port}/folder/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      });
      assert.equal(notifRes.status, 202);
    } finally {
      await new Promise((r) => srv.close(() => r(undefined)));
      await svc.stop();
    }
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test('renderFolderDashboardView extracts tool names without [object Object] and renders Setup/Overview/Telemetry/Connector', () => {
  const html = renderFolderDashboardView({
    services: [
      {
        id: 'folder',
        name: 'Local Folder',
        enabled: true,
        state: 'running',
        port: null,
        routePrefix: '/folder',
        dashboardPath: '/folder',
        trayEnabled: true,
        lastError: null,
      },
    ],
    mounts: [{ name: 'repo', rootPath: 'C:\\Projects\\repo', readOnly: false, addedAt: '2026-01-01T00:00:00Z' }],
    snapshots: [],
    presets: [],
    readOnly: false,
    secretGuardEnabled: true,
    shellEnabled: false,
    disabledTools: ['write_file'],
    availableTools: [{ name: 'read_file' }, { name: 'edit_file' }, 'write_file'],
    jobs: [],
    audit: [],
    settings: { dashboardSetupDismissed: false },
    telemetry: {
      totalRequests: 10,
      filesRead: 5,
      filesWritten: 2,
      commandsRun: 1,
      snapshotsCreated: 2,
      snapshotsReverted: 1,
      sampleCount: 4,
      p50Ms: 12,
      p95Ms: 34,
      topTools: [{ tool: 'read_file', count: 5 }],
    },
    urls: {
      localUrl: 'http://127.0.0.1:8932/folder/mcp',
      publicUrl: 'https://demo.ts.net/folder/mcp',
    },
    linkMode: 'oauth',
  });

  assert.match(html, /^<!doctype html>/i);
  assert.ok(!html.includes('[object Object]'), 'Tool names must not render as [object Object]');
  assert.match(html, /data-tool="read_file"/);
  assert.match(html, /data-tool="edit_file"/);
  assert.match(html, /data-tool="write_file"/);

  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/gi)];
  assert.ok(scriptMatches.length >= 2, 'Expected shell and folder-view <script> blocks');
  for (let i = 0; i < scriptMatches.length; i++) {
    assert.doesNotThrow(() => {
      new vm.Script(scriptMatches[i][1], { filename: `folder-dashboard-view.inline.${i}.js` });
    });
  }

  // Setup, Overview, Telemetry, and Connector sections
  assert.match(html, /id="sec-setup" class="card setup-card" data-setup-page="folder"/);
  assert.match(html, /1\. Mount a Local Folder/);
  assert.match(html, /2\. Review Security &amp; Presets/);
  assert.match(html, /3\. Connect AI Services/);
  assert.match(html, /href="\/#sec-shared-connector"/);
  assert.match(expandDashboardClientBundles(html), /dashboardSetupDismissedPages/);
  assert.match(html, /id="sec-overview"/);
  assert.match(html, /id="folder-svc-status"[^>]*>RUNNING</);
  assert.match(html, /id="folder-mounts-count">1</);
  assert.match(html, /id="folder-sec-posture">PROTECTED</);
  assert.match(html, /id="btn-folder-overview-readonly"/);
  assert.match(html, /id="btn-folder-overview-readonly"[^>]*data-action="toggle-readonly-btn"/);
  assert.doesNotMatch(html, /toggle-field danger-state">\s*<label class="toggle-row" for="set-folder-secret-guard"/);
  assert.match(html, /html:\s*data\.html\s*\|\|\s*''/);
  assert.match(html, /mode:\s*data\.mode\s*\|\|\s*'split'/);
  assert.match(html, /id="sec-telemetry"/);
  assert.match(html, /id="tel-total-requests">10</);
  assert.match(html, /id="tel-folder-latency">12ms \/ 34ms</);
  assert.match(html, /id="tel-folder-tools".*read_file/);
  assert.match(html, /id="tel-files-read">5</);
  assert.match(html, /id="tel-files-written">2</);
  assert.match(html, /id="tel-commands-run">1</);
  assert.match(html, /id="tel-snapshots-created">2</);
  assert.match(html, /id="tel-snapshots-reverted">1</);
  assert.doesNotMatch(html, /id="sec-connector"/);
  assert.doesNotMatch(html, /id="folder-url-local"/);
  assert.doesNotMatch(html, /id="folder-url-public"/);
  assert.doesNotMatch(html, /\/api\/qr\?target=folderPublicMcp/);
  assert.doesNotMatch(html, /id="folder-snippet-box"/);
  assert.doesNotMatch(html, /id="btn-copy-folder-snippet"/);
  assert.match(html, /id="btn-reopen-setup"/);
  assert.doesNotMatch(html, /id="btn-folder-reveal"/);
  assert.doesNotMatch(html, /id="btn-folder-rotate"/);
  assert.match(html, /Clear Log/);
  assert.match(html, /data-section-id="sec-folder-overview"/);
  assert.doesNotMatch(html, /data-section-id="sec-folder-connector"/);
  assert.match(html, /lmcpInitCollapsibleSections/);
  assert.match(html, /Folder selection cancelled/);

  // Read-Only Mode hides write tools (even unchecked ones in disabledTools) and Secret Guard OFF uses danger button
  const roHtml = renderFolderDashboardView({
    services: [],
    mounts: [],
    snapshots: [],
    presets: [],
    readOnly: true,
    secretGuardEnabled: false,
    shellEnabled: false,
    disabledTools: ['write_file', 'edit_file'],
    availableTools: [{ name: 'read_file' }],
    registeredTools: [
      { name: 'read_file', category: 'read' },
      { name: 'write_file', category: 'write' },
      { name: 'edit_file', category: 'write' },
    ],
  });
  assert.match(roHtml, /data-tool="read_file"/);
  assert.match(roHtml, /data-tool="write_file"[^>]*disabled/);
  assert.match(roHtml, /data-tool="edit_file"[^>]*disabled/);
  assert.match(roHtml, /Per-Tool Access/);
  assert.match(roHtml, /Turn individual tools on or off without restarting the service\./);
  assert.match(roHtml, />Read \(\d+\)<\/span>/);
  assert.match(roHtml, />Write \(\d+\)<\/span>/);
  assert.match(roHtml, /toggle-field danger-state[\s\S]*?id="set-folder-secret-guard"/);
  assert.match(roHtml, /id="set-folder-readonly"/);
  assert.match(roHtml, /id="set-folder-shell"/);
  assert.match(roHtml, /id="search-folder-audit"/);
  assert.match(roHtml, /id="filter-folder-outcome"/);
  assert.match(roHtml, /\/api\/audit\/export\?format=jsonl/);
  assert.match(roHtml, /id="btn-clear-folder-audit"/);
  assert.match(
    roHtml,
    /<th scope="col" class="col-md">RPC Method \/ Tool<\/th>[\s\S]*?<th scope="col" class="nowrap text-right">Latency<\/th>/
  );
});

test('LocalFolderService getTelemetry tracks latency percentiles and topTools', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-telemetry-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(path.join(dir, 'hello.txt'), 'world\n', 'utf8');

  const svc = new LocalFolderService({
    initialMounts: [{ name: 'ws', rootPath: dir, readOnly: false, addedAt: new Date().toISOString() }],
  });
  await svc.start();
  t.after(() => svc.stop());

  const res = await svc._dispatchRpc(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'ws/hello.txt' } } },
    { method: 'token', scopes: ['folder:read', 'folder:write'] },
    '127.0.0.1',
    'POST',
    '/folder/mcp'
  );
  assert.ok(res);

  const tel = svc.getTelemetry();
  assert.equal(tel.totalRequests, 1);
  assert.equal(tel.filesRead, 1);
  assert.equal(tel.sampleCount, 1);
  assert.equal(typeof tel.p50Ms, 'number');
  assert.equal(typeof tel.p95Ms, 'number');
  assert.deepEqual(tel.topTools, [{ tool: 'read_file', count: 1 }]);
});

test('find_files, search_files, edit_file, and apply_patch support .gitignore negations, globs, and unified diffs', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-glob-diff-'));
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
      { mount: mount.name, path: 'src/app.js', oldText: 'const b = 2;', newText: 'const b = 3;' },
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
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-codeintel-'));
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
    await svc.callTool('search_files', { mount: mount.name, query: 'greet', contextLines: 1 }, auth)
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

test('SnapshotStore persists snapshots in node:sqlite across restarts and LocalFolderService compresses large JSON responses', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-sqlite-zlib-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const dbPath = path.join(dir, 'snapshots.db');
  const filePath = path.join(dir, 'note.txt');
  await writeFile(filePath, 'v1\n', 'utf8');

  const store1 = new SnapshotStore({ dbPath });
  const rec = store1.record({
    tool: 'write_file',
    mountName: 'ws',
    relPath: 'note.txt',
    absPath: filePath,
    existedBefore: true,
    beforeContent: 'v1\n',
    afterContent: 'v2\n',
  });
  await writeFile(filePath, 'v2\n', 'utf8');
  store1.close();

  // Re-open with same SQLite file and revert
  const store2 = new SnapshotStore({ dbPath });
  t.after(() => store2.close());
  assert.equal(store2.list().length, 1);
  assert.equal(store2.list()[0].id, rec.id);
  const reverted = await store2.revert(rec.id);
  assert.equal(reverted.action, 'restored');
  assert.equal(await readFile(filePath, 'utf8'), 'v1\n');

  // Verify persistence of reverted=true
  store2.close();
  const store3 = new SnapshotStore({ dbPath });
  t.after(() => store3.close());
  assert.equal(store3.list()[0].reverted, true);
  store3.close();

  // Verify Brotli compression on LocalFolderService HTTP MCP endpoint
  const svc = new LocalFolderService({ enabled: true, readOnly: false, shellEnabled: false });
  await svc.start();
  const server = http.createServer((req, res) => {
    void svc.handleMcpRequest(req, res, '/mcp', { method: 'token', scopes: ['folder:read'] });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve(undefined)));
    await svc.stop();
  });
  const addr = /** @type {import('node:net').AddressInfo} */ (server.address());

  const rpcPayload = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const brRes = await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: addr.port,
        path: '/mcp',
        method: 'POST',
        agent: false,
        headers: {
          'content-type': 'application/json',
          'accept-encoding': 'br',
          'content-length': Buffer.byteLength(rpcPayload),
        },
      },
      (res) => {
        /** @type {Buffer[]} */
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
      }
    );
    req.on('error', reject);
    req.end(rpcPayload);
  });
  assert.equal(brRes.headers['content-encoding'], 'br');
  const decoded = JSON.parse(zlib.brotliDecompressSync(brRes.body).toString('utf8'));
  assert.ok(Array.isArray(decoded.result.tools) && decoded.result.tools.length > 5);
});

test('LocalFolderService exposes folder_run_task and folder_review_diff dynamically when LLM is ready', async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-folder-ta-'));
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
        svc.callTool('folder_run_task', { task: 'Inspect workspace', allowWrite: true }, { scopes: ['folder:read'] }),
      /Insufficient scope/
    );

    const taskRes = /** @type {any} */ (
      await svc.callTool(
        'folder_run_task',
        { task: 'Inspect workspace', allowWrite: true },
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
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-code-intel-'));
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
      { mount: 'ws', pattern: 'console.log($ARG)', replacement: 'logger.info($ARG)', dryRun: true },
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
          { mount: 'ws', pattern: 'console.log($ARG)', replacement: 'logger.info($ARG)', dryRun: false },
          roCtx
        ),
      /Read-Only mode/
    );

    const appliedRes = await astReplace.handler(
      { mount: 'ws', pattern: 'console.log($ARG)', replacement: 'logger.info($ARG)', dryRun: false },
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
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-fs-tools-'));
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
        await toolMap.get('read_file').handler({ mount: 'ws', path: 'hello.txt', startLine: 2, endLine: 3 }, rwCtx)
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
          .handler({ mount: 'ws', path: 'hello.txt', oldText: 'line1', newText: 'L1', dryRun: true }, rwCtx)
      ).ok,
      true
    );
    await assert.rejects(
      () =>
        toolMap
          .get('edit_file')
          .handler({ mount: 'ws', path: 'hello.txt', oldText: 'not-present', newText: 'x' }, rwCtx),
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
          .handler({ mount: 'ws', path: 'created-dir/a.txt', oldText: 'beta', newText: 'gamma' }, rwCtx)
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
      const rawTmp = await mkdtemp(path.join(os.tmpdir(), 'lmcp-fs-br-'));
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
      const rawTmp = await mkdtemp(path.join(os.tmpdir(), 'lmcp-fs-srch-'));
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
          () => searchTool.handler({ mount: mount.name, query: '(a+)+', isRegex: true }, ctx),
          /nested-quantifier|rejected/i
        );

        // Adjacent unbounded quantifiers rejection
        await assert.rejects(
          () => searchTool.handler({ mount: mount.name, query: 'a++', isRegex: true }, ctx),
          /Adjacent unbounded|rejected/i
        );

        // Invalid regex syntax
        await assert.rejects(
          () => searchTool.handler({ mount: mount.name, query: '[unclosed', isRegex: true }, ctx),
          /Invalid regex/i
        );

        // Literal search with contextLines and pagination
        const page1 = await searchTool.handler(
          { mount: mount.name, query: 'needle hit', contextLines: 1, maxResults: 1 },
          ctx
        );
        assert.equal(page1.hits.length, 1);
        assert.ok(page1.nextCursor);

        const page2 = await searchTool.handler(
          { mount: mount.name, query: 'needle hit', contextLines: 1, maxResults: 1, cursor: page1.nextCursor },
          ctx
        );
        assert.equal(page2.hits.length, 1);
        assert.equal(page2.nextCursor, undefined);

        // Case-sensitive regex search
        const rxRes = await searchTool.handler(
          { mount: mount.name, query: 'needle hit (alpha|beta)', isRegex: true, caseSensitive: true },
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
      const rawTmp = await mkdtemp(path.join(os.tmpdir(), 'lmcp-fs-walk-'));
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
          { mount: mount.name, path: 'src/app.js', startLine: 1, endLine: 2 },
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
          { mount: mount.name, pattern: '.js', maxResults: 1 },
          ctx
        );
        assert.equal(findPage1.matches.length, 1);
        assert.ok(findPage1.nextCursor);

        const findPage2 = await /** @type {any} */ (byName.get('find_files')).handler(
          { mount: mount.name, pattern: '.js', maxResults: 5, cursor: findPage1.nextCursor },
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
          { mount: mount.name, path: 'out/a.txt', oldText: 'hello', newText: 'hi' },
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
      const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-res-br-')));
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
        { url: 'https://example.com/page?x=1', format: 'markdown', maxChars: 600 },
        {}
      );
      assert.equal(r1.status, 200);
      assert.equal(calls, 1);

      // Immediate second fetch (fresh cache hit)
      const r2 = await fetchTool.handler(
        { url: 'https://example.com/page?x=1', format: 'markdown', maxChars: 600 },
        {}
      );
      assert.equal(r2.cached, true);
      assert.equal(calls, 1);

      // Wait for TTL expiry -> 304 revalidation
      await new Promise((r) => setTimeout(r, 15));
      const r3 = await fetchTool.handler(
        { url: 'https://example.com/page?x=1', format: 'markdown', maxChars: 600 },
        {}
      );
      assert.equal(r3.revalidated, true);
      assert.equal(calls, 2);

      // Raw format + plain text
      const r4 = await fetchTool.handler({ url: 'https://example.com/plain', format: 'raw' }, {});
      assert.equal(r4.text, 'raw plain text');
    });
  });
}

describe('MountManager remote opt-in defaults, scoped verifyWithinMount, and clientIp propagation', () => {
  it('defaults allowRemoteMcp to false in addMount/replaceMounts and gates createScopedView.verifyWithinMount', async () => {
    const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-mm-w5-')));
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
    const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-ip-w5-')));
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
