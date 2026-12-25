// @ts-check
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { createFolderTaskAgentTools } from '../../src/local-folder/task-agent.js';
import { createBatchTools } from '../../src/local-folder/tools/batch-tools.js';
import { createDocTools } from '../../src/local-folder/tools/doc-tools.js';
import { createGitTools } from '../../src/local-folder/tools/git-tools.js';
import { TOOL_OUTPUT_SCHEMAS } from '../../src/local-folder/tools/output-schemas.js';
import {
  buildScrubbedEnv,
  createPresetAndShellTools,
  suggestPresetsForMount,
} from '../../src/local-folder/tools/preset-shell-tools.js';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { SnapshotStore } from '../../src/local-folder/snapshot-store.js';

describe('local-folder batch tools, git_inspect, create_preset, and run_checks', () => {
  it('defines TOOL_OUTPUT_SCHEMAS entries for all 8 new tools', () => {
    for (const name of [
      'batch_search',
      'read_slices',
      'batch_stat',
      'list_directories',
      'git_inspect',
      'batch_file_ops',
      'folder_create_preset',
      'folder_run_checks',
    ]) {
      assert.ok(TOOL_OUTPUT_SCHEMAS[name], `Missing TOOL_OUTPUT_SCHEMAS entry for ${name}`);
    }
  });

  it('batch_search, read_slices, batch_stat, and list_directories handle valid, secret, binary, and budget cases', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-batch-read-'));
    const svc = new LocalFolderService({
      initialMounts: [{ name: 'ws', rootPath: tmpDir, readOnly: false, addedAt: new Date().toISOString() }],
      secretGuardEnabled: true,
      snapshotDbPath: null,
    });
    const batchTools = createBatchTools();
    const byName = (/** @type {string} */ n) => /** @type {any} */ (batchTools.find((t) => t.name === n));
    const ctx = /** @type {any} */ ({
      mounts: svc.mounts,
      snapshots: svc.snapshots,
      getSecurity: () => ({ readOnly: false, shellEnabled: false, secretGuardEnabled: true }),
    });

    try {
      await mkdir(path.join(tmpDir, 'src'), { recursive: true });
      await writeFile(
        path.join(tmpDir, 'src', 'app.js'),
        [
          'export function alpha() {',
          '  return "needle_one";',
          '}',
          '',
          'export function beta() {',
          '  return "needle_two";',
          '}',
        ].join('\n'),
        'utf8'
      );
      await writeFile(path.join(tmpDir, 'src', 'util.js'), 'export const value = 42;\n', 'utf8');
      await writeFile(path.join(tmpDir, 'src', 'bin.dat'), Buffer.from([0, 1, 2, 3]));
      await writeFile(path.join(tmpDir, '.env'), 'SECRET=top_secret\n', 'utf8');

      // batch_search: text, regex, glob + truncation
      const searchRes = await byName('batch_search').handler(
        {
          mount: 'ws',
          queries: [
            { type: 'text', pattern: 'needle_one' },
            { type: 'regex', pattern: 'needle_(one|two)' },
            { type: 'glob', pattern: 'src/*.js' },
          ],
        },
        ctx
      );
      assert.equal(searchRes.ok, true);
      assert.equal(searchRes.count, 3);
      assert.equal(searchRes.truncated, false);
      assert.ok(searchRes.results.every((/** @type {any} */ r) => r.ok === true));

      const truncatedSearch = await byName('batch_search').handler(
        {
          mount: 'ws',
          maxChars: 200,
          queries: [
            { type: 'text', pattern: 'needle_one' },
            { type: 'text', pattern: 'needle_two' },
            { type: 'glob', pattern: '**/*.js' },
          ],
        },
        ctx
      );
      assert.equal(truncatedSearch.truncated, true);
      assert.ok(truncatedSearch.count < 3);

      // read_slices: outlines, slices[], lineRanges[], symbols[], secret & binary checks
      const slicesRes = await byName('read_slices').handler(
        {
          mount: 'ws',
          outlines: ['src/app.js'],
          slices: [{ path: 'src/app.js', ranges: [[1, 3]] }],
          lineRanges: ['src/app.js:5-7', 'src/bin.dat:1-2', '.env:1-1', 'bad-spec'],
          symbols: [{ path: 'src/app.js', symbol: 'beta' }],
        },
        ctx
      );
      assert.equal(slicesRes.outlines.length, 1);
      assert.equal(slicesRes.outlines[0].ok, true);
      assert.equal(slicesRes.slices[0].ok, true);
      assert.ok(slicesRes.slices[0].excerpts[0].content.includes('needle_one'));
      assert.equal(slicesRes.slices[1].ok, true);
      assert.ok(slicesRes.slices[1].excerpts[0].content.includes('needle_two'));
      assert.equal(slicesRes.slices[2].ok, false);
      assert.match(slicesRes.slices[2].error, /Binary file/);
      assert.equal(slicesRes.slices[3].ok, false);
      assert.match(slicesRes.slices[3].error, /Secret Guard|blocked/i);
      assert.equal(slicesRes.slices[4].ok, false);
      assert.match(slicesRes.slices[4].error, /Invalid line range/);
      assert.equal(slicesRes.symbols[0].ok, true);

      // batch_stat
      const statRes = await byName('batch_stat').handler(
        { mount: 'ws', paths: ['src/app.js', 'src', 'missing.js', '.env'] },
        ctx
      );
      assert.equal(statRes.entries[0].exists, true);
      assert.equal(statRes.entries[0].type, 'file');
      assert.equal(statRes.entries[1].exists, true);
      assert.equal(statRes.entries[1].type, 'dir');
      assert.equal(statRes.entries[2].exists, false);
      assert.equal(statRes.entries[3].secretBlocked, true);

      // list_directories with maxEntriesPerDir cap
      const dirRes = await byName('list_directories').handler(
        { mount: 'ws', paths: ['src', 'missing'], maxEntriesPerDir: 1 },
        ctx
      );
      assert.equal(dirRes.directories[0].entries.length, 1);
      assert.equal(dirRes.directories[0].truncated, true);
      assert.ok(dirRes.directories[1].error);
    } finally {
      await svc.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('batch_file_ops supports sequential mkdir/move/delete, Undo snapshots, continueOnError, and Read-Only/Secret Guard blocks', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-batch-ops-'));
    const svc = new LocalFolderService({
      initialMounts: [{ name: 'ws', rootPath: tmpDir, readOnly: false, addedAt: new Date().toISOString() }],
      secretGuardEnabled: true,
      snapshotDbPath: null,
    });
    const batchFileOps = /** @type {any} */ (createBatchTools().find((t) => t.name === 'batch_file_ops'));
    const makeCtx = (readOnly = false) =>
      /** @type {any} */ ({
        mounts: svc.mounts,
        snapshots: svc.snapshots,
        getSecurity: () => ({ readOnly, shellEnabled: false, secretGuardEnabled: true }),
      });

    try {
      await writeFile(path.join(tmpDir, 'one.txt'), 'hello one\n', 'utf8');
      await writeFile(path.join(tmpDir, '.env'), 'SECRET=1\n', 'utf8');

      // Read-Only guard
      await assert.rejects(
        () => batchFileOps.handler({ ops: [{ op: 'mkdir', mount: 'ws', path: 'x' }] }, makeCtx(true)),
        /Read-Only/
      );

      // Sequential mkdir -> move -> delete
      const okRes = await batchFileOps.handler(
        {
          ops: [
            { op: 'mkdir', mount: 'ws', path: 'nested/sub' },
            { op: 'move', mount: 'ws', path: 'one.txt', destination: 'nested/sub/moved.txt' },
            { op: 'delete', mount: 'ws', path: 'nested/sub/moved.txt' },
          ],
        },
        makeCtx(false)
      );
      assert.equal(okRes.ok, true);
      assert.equal(okRes.applied, 3);
      assert.equal(okRes.failed, 0);
      assert.ok(svc.snapshots.list().length >= 2);

      // Stop on first error by default
      const stopRes = await batchFileOps.handler(
        {
          ops: [
            { op: 'delete', mount: 'ws', path: '.env' },
            { op: 'mkdir', mount: 'ws', path: 'should-not-exist' },
          ],
        },
        makeCtx(false)
      );
      assert.equal(stopRes.ok, false);
      assert.equal(stopRes.failed, 1);
      assert.equal(stopRes.results.length, 1);

      // continueOnError: true proceeds past failure
      const contRes = await batchFileOps.handler(
        {
          continueOnError: true,
          ops: [
            { op: 'delete', mount: 'ws', path: '.env' },
            { op: 'mkdir', mount: 'ws', path: 'after-error' },
          ],
        },
        makeCtx(false)
      );
      assert.equal(contRes.ok, false);
      assert.equal(contRes.applied, 1);
      assert.equal(contRes.failed, 1);
      assert.equal(contRes.results.length, 2);
      const list = await svc.callTool('list_directory', { mount: 'ws' }, { scopes: ['folder:read'] });
      assert.ok(/** @type {any} */ (list).items.some((/** @type {any} */ i) => i.name === 'after-error'));
    } finally {
      await svc.stop();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('git_inspect combines status, diff (stat vs patch), log, branches, and enforces Secret Guard / ref validation', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-git-inspect-'));
    try {
      execFileSync('git', ['init'], { cwd: tmpDir });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir });
      await writeFile(path.join(tmpDir, 'a.txt'), 'line1\n', 'utf8');
      await writeFile(path.join(tmpDir, '.env'), 'KEY=1\n', 'utf8');
      execFileSync('git', ['add', 'a.txt', '.env'], { cwd: tmpDir });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpDir });
      await writeFile(path.join(tmpDir, 'a.txt'), 'line1\nline2\n', 'utf8');
      await writeFile(path.join(tmpDir, '.env'), 'KEY=2\n', 'utf8');

      const gitInspect = /** @type {any} */ (createGitTools().find((t) => t.name === 'git_inspect'));
      const makeCtx = (secretGuardEnabled = true) => ({
        mounts: {
          resolvePath: async (/** @type {{ mount: string, path: string }} */ p) => ({
            mount: { name: 'repo' },
            absPath: path.join(tmpDir, p.path || ''),
            relPath: p.path || '',
          }),
        },
        getSecurity: () => ({ secretGuardEnabled }),
      });

      const res = await gitInspect.handler({ mount: 'repo', logLimit: 3 }, makeCtx(true));
      assert.equal(res.mount, 'repo');
      assert.ok(res.status.includes('a.txt'));
      assert.ok(!res.status.includes('.env'));
      assert.ok(res.diff.includes('a.txt'));
      assert.ok(!res.diff.includes('.env'));
      assert.ok(res.log.includes('init'));
      assert.equal(typeof res.branches, 'string');

      const patchRes = await gitInspect.handler(
        { mount: 'repo', statOnly: false, paths: ['a.txt'], includeBranches: false },
        makeCtx(true)
      );
      assert.ok(patchRes.diff.includes('+line2'));
      assert.equal(patchRes.branches, undefined);

      await assert.rejects(
        () => gitInspect.handler({ mount: 'repo', ref: '--evil' }, makeCtx(true)),
        /Invalid git ref/
      );
      await assert.rejects(
        () => gitInspect.handler({ mount: 'repo', paths: [':(glob)*.txt'] }, makeCtx(true)),
        /pathspec magic/
      );
      await assert.rejects(() => gitInspect.handler({ mount: 'repo', paths: ['.env'] }, makeCtx(true)), /Secret Guard/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('create_preset and run_checks enforce tiered gating, duplicate rejection, persistence, and compact/full output', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-preset-checks-'));
    /** @type {Array<any>} */
    const presets = [];
    const { tools } = createPresetAndShellTools({
      getPresets: () => presets,
      addPreset: async (p) => {
        presets.push(p);
      },
    });
    const byName = (/** @type {string} */ n) => /** @type {any} */ (tools.find((t) => t.name === n));
    const makeCtx = (opts = {}) => ({
      scopes: /** @type {any} */ (opts).scopes ?? ['folder:read', 'folder:write'],
      mounts: {
        resolvePath: async (/** @type {{ mount: string, path: string }} */ p) => ({
          mount: { name: p.mount || 'repo', readOnly: Boolean(/** @type {any} */ (opts).mountReadOnly) },
          absPath: tmpDir,
          relPath: p.path || '',
        }),
      },
      getSecurity: () => ({
        readOnly: Boolean(/** @type {any} */ (opts).readOnly),
        shellEnabled: Boolean(/** @type {any} */ (opts).shellEnabled),
      }),
    });

    try {
      await writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }), 'utf8');

      // Read-Only blocks folder_create_preset
      await assert.rejects(
        () =>
          byName('folder_create_preset').handler(
            { mount: 'repo', fromSuggested: 'npm:test' },
            makeCtx({ readOnly: true })
          ),
        /Read-Only/
      );

      // Suggested preset blocked when shellEnabled: false (prevents folder:write -> package.json -> RCE)
      await assert.rejects(
        () =>
          byName('folder_create_preset').handler(
            { mount: 'repo', fromSuggested: 'npm:test' },
            makeCtx({ shellEnabled: false })
          ),
        /Shell execution enabled/
      );
      // Suggested preset also requires folder:shell scope
      await assert.rejects(
        () =>
          byName('folder_create_preset').handler(
            { mount: 'repo', fromSuggested: 'npm:test' },
            makeCtx({ shellEnabled: true, scopes: ['folder:read', 'folder:write'] })
          ),
        /folder:shell/
      );

      const shellCtx = () => makeCtx({ shellEnabled: true, scopes: ['folder:read', 'folder:write', 'folder:shell'] });
      const created = await byName('folder_create_preset').handler(
        { mount: 'repo', fromSuggested: 'npm:test' },
        shellCtx()
      );
      assert.equal(created.ok, true);
      assert.equal(created.suggested, true);
      assert.equal(created.preset.name, 'npm:test');
      assert.equal(presets.length, 1);

      // Duplicate name rejected (case-insensitive)
      await assert.rejects(
        () =>
          byName('folder_create_preset').handler(
            { mount: 'repo', fromSuggested: 'npm:test', name: 'NPM:TEST' },
            shellCtx()
          ),
        /already exists/
      );

      // Arbitrary preset blocked when shellEnabled: false
      await assert.rejects(
        () =>
          byName('folder_create_preset').handler(
            { mount: 'repo', name: 'node-ver', command: process.execPath, args: ['-v'] },
            makeCtx({ shellEnabled: false })
          ),
        /Shell execution enabled/
      );

      // Arbitrary preset blocked when missing folder:shell scope
      await assert.rejects(
        () =>
          byName('folder_create_preset').handler(
            { mount: 'repo', name: 'node-ver', command: process.execPath, args: ['-v'] },
            makeCtx({ shellEnabled: true, scopes: ['folder:read', 'folder:write'] })
          ),
        /folder:shell/
      );

      // Arbitrary preset succeeds with shellEnabled: true and folder:shell
      const arb = await byName('folder_create_preset').handler(
        { mount: 'repo', name: 'node-ok', command: process.execPath, args: ['-e', 'console.log("ok_out")'] },
        makeCtx({ shellEnabled: true, scopes: ['folder:read', 'folder:write', 'folder:shell'] })
      );
      assert.equal(arb.ok, true);
      assert.equal(arb.suggested, false);

      // folder_run_checks: Read-Only block
      await assert.rejects(
        () =>
          byName('folder_run_checks').handler(
            { mount: 'repo', checks: [{ presetId: 'node-ok' }] },
            makeCtx({ readOnly: true })
          ),
        /Read-Only/
      );

      // folder_run_checks: presetId allowed with shellEnabled: false (compact mode)
      const compact = await byName('folder_run_checks').handler(
        { mount: 'repo', checks: [{ presetId: 'node-ok' }], outputMode: 'compact' },
        makeCtx({ shellEnabled: false })
      );
      assert.equal(compact.ok, true);
      assert.equal(compact.passed, 1);
      assert.equal(compact.failed, 0);
      assert.equal(compact.results[0].summary, 'ok_out');
      assert.equal(compact.results[0].stdout, undefined);

      // folder_run_checks: raw command blocked when shellEnabled: false
      await assert.rejects(
        () =>
          byName('folder_run_checks').handler(
            { mount: 'repo', checks: [{ command: process.execPath, args: ['-v'] }] },
            makeCtx({ shellEnabled: false })
          ),
        /Shell execution enabled/
      );

      // folder_run_checks: raw command blocked when missing folder:shell
      await assert.rejects(
        () =>
          byName('folder_run_checks').handler(
            { mount: 'repo', checks: [{ command: process.execPath, args: ['-v'] }] },
            makeCtx({ shellEnabled: true, scopes: ['folder:read', 'folder:write'] })
          ),
        /folder:shell/
      );

      // folder_run_checks: full mode with raw command
      const full = await byName('folder_run_checks').handler(
        {
          mount: 'repo',
          outputMode: 'full',
          checks: [
            { presetId: 'node-ok' },
            { name: 'fail-check', command: process.execPath, args: ['-e', 'process.exit(3)'] },
          ],
        },
        makeCtx({ shellEnabled: true, scopes: ['folder:read', 'folder:write', 'folder:shell'] })
      );
      assert.equal(full.ok, false);
      assert.equal(full.passed, 1);
      assert.equal(full.failed, 1);
      assert.ok(full.results[0].stdout.includes('ok_out'));
      assert.equal(full.results[1].exitCode, 3);
      assert.ok(readFile);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('read_document and git tools cover truncation, binary/dir/secret guards, non-git errors, and ref/pathspec validation', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-doc-git-'));
    try {
      await writeFile(path.join(tmpDir, 'notes.txt'), 'hello '.repeat(100), 'utf8');
      await writeFile(path.join(tmpDir, 'notes.md'), '# Heading\nSome text\n', 'utf8');
      await writeFile(path.join(tmpDir, 'bin.dat'), Buffer.from([0, 1, 2, 3]));
      await writeFile(path.join(tmpDir, '.env'), 'SECRET=123', 'utf8');
      await mkdir(path.join(tmpDir, 'subdir'));

      const readDoc = /** @type {any} */ (createDocTools()[0]);
      const makeDocCtx = (secretGuardEnabled = true) => ({
        mounts: {
          resolvePath: async (/** @type {{ mount?: string, path?: string }} */ p) => ({
            mount: { name: 'test', rootPath: tmpDir },
            absPath: path.join(tmpDir, p.path || ''),
            relPath: p.path || '',
          }),
        },
        getSecurity: () => ({ secretGuardEnabled }),
      });

      const txt = await readDoc.handler({ path: 'notes.txt', maxChars: 200 }, makeDocCtx());
      assert.equal(txt.format, 'txt');
      assert.equal(txt.truncated, true);
      assert.equal(txt.text.length, 200);
      assert.ok((await readDoc.handler({ path: 'notes.md' }, makeDocCtx())).text.includes('Heading'));
      await assert.rejects(() => readDoc.handler({ path: 'missing.md' }, makeDocCtx()));
      await assert.rejects(() => readDoc.handler({ path: '.env' }, makeDocCtx(true)), /Secret Guard/);
      await assert.rejects(() => readDoc.handler({ path: 'subdir' }, makeDocCtx()), /not a file/);
      await assert.rejects(() => readDoc.handler({ path: 'bin.dat' }, makeDocCtx()), /Binary file/);

      const gitTools = createGitTools();
      const byName = (/** @type {string} */ n) => /** @type {any} */ (gitTools.find((t) => t.name === n));
      // Non-git directory rejects
      await assert.rejects(() => byName('git_status').handler({ mount: 'test' }, makeDocCtx()));

      // Initialize git repo and test status/diff/log/show/branches + Secret Guard
      execFileSync('git', ['init'], { cwd: tmpDir });
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir });
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir });
      await writeFile(path.join(tmpDir, 'a.txt'), 'line1\n', 'utf8');
      execFileSync('git', ['add', 'a.txt', '.env'], { cwd: tmpDir });
      execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpDir });
      await writeFile(path.join(tmpDir, 'a.txt'), 'line1\nline2\n', 'utf8');
      await writeFile(path.join(tmpDir, '.env'), 'SECRET=456\n', 'utf8');

      const statusSg = await byName('git_status').handler({ mount: 'test' }, makeDocCtx(true));
      assert.ok(statusSg.output.includes('a.txt') && !statusSg.output.includes('.env'));
      assert.ok((await byName('git_status').handler({ mount: 'test' }, makeDocCtx(false))).output.includes('.env'));

      assert.ok(
        (await byName('git_diff').handler({ mount: 'test', path: 'a.txt' }, makeDocCtx(true))).output.includes('line2')
      );
      await byName('git_diff').handler({ mount: 'test', staged: true, ref: 'HEAD' }, makeDocCtx(true));
      await assert.rejects(
        () => byName('git_diff').handler({ mount: 'test', ref: '--evil' }, makeDocCtx()),
        /Invalid git ref/
      );
      await assert.rejects(
        () => byName('git_diff').handler({ mount: 'test', ref: 'HEAD:.env' }, makeDocCtx(true)),
        /Secret Guard/
      );
      await assert.rejects(
        () => byName('git_diff').handler({ mount: 'test', path: ':(glob)*.txt' }, makeDocCtx()),
        /pathspec magic/
      );
      await assert.rejects(
        () => byName('git_diff').handler({ mount: 'test', path: '.env' }, makeDocCtx(true)),
        /Secret Guard/
      );

      assert.ok((await byName('git_log').handler({ mount: 'test', limit: 5 }, makeDocCtx())).output.includes('init'));
      const showRes = await byName('git_show').handler({ mount: 'test', ref: 'HEAD' }, makeDocCtx(true));
      assert.ok(showRes.output.includes('a.txt') && !showRes.output.includes('SECRET=123'));
      await assert.rejects(
        () => byName('git_show').handler({ mount: 'test', ref: '--bad' }, makeDocCtx()),
        /Invalid git ref/
      );
      await assert.rejects(
        () => byName('git_show').handler({ mount: 'test', ref: 'HEAD:.env' }, makeDocCtx(true)),
        /blob specifiers|commit references/i
      );
      assert.equal(typeof (await byName('git_branches').handler({ mount: 'test' }, makeDocCtx())).output, 'string');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('preset-shell-tools and folder task-agent cover scrubbed env, suggestions, shell/job lifecycle, and review_diff guards', async () => {
    process.env.LMCP_TEST_SAFE = 'ok';
    process.env.TEST_API_KEY = 'secret';
    process.env.LOCAL_MCP_SECRET = 'secret2';
    try {
      const env = buildScrubbedEnv();
      assert.equal(env.LMCP_TEST_SAFE, 'ok');
      assert.equal(env.TEST_API_KEY, undefined);
      assert.equal(env.LOCAL_MCP_SECRET, undefined);
    } finally {
      delete process.env.LMCP_TEST_SAFE;
      delete process.env.TEST_API_KEY;
      delete process.env.LOCAL_MCP_SECRET;
    }

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-presets-jobs-'));
    const { tools, stopAllJobs, listJobsPublic } = createPresetAndShellTools({
      getPresets: () => [
        { id: 'p-node', name: 'node-ok', command: process.execPath, args: ['-e', 'console.log("hi")'], mount: 'repo' },
        {
          id: 'p-other',
          name: 'other-mount',
          command: process.execPath,
          args: ['-e', 'console.log("x")'],
          mount: 'other',
        },
      ],
    });
    const byName = (/** @type {string} */ n) => /** @type {any} */ (tools.find((t) => t.name === n));
    const makeCtx = (opts = {}) => ({
      mounts: {
        resolvePath: async (/** @type {{ mount: string, path: string }} */ p) => ({
          mount: { name: p.mount || 'repo', readOnly: Boolean(/** @type {any} */ (opts).mountReadOnly) },
          absPath: tmpDir,
          relPath: p.path || '',
        }),
      },
      getSecurity: () => ({
        readOnly: Boolean(/** @type {any} */ (opts).readOnly),
        shellEnabled: Boolean(/** @type {any} */ (opts).shellEnabled),
      }),
    });

    try {
      await writeFile(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({ scripts: { test: 'node --test', lint: 'eslint .' } })
      );
      await writeFile(path.join(tmpDir, 'Cargo.toml'), '[package]\nname = "demo"\n');
      await writeFile(path.join(tmpDir, 'pyproject.toml'), '[project]\nname = "demo"\n');
      await writeFile(path.join(tmpDir, 'Makefile'), 'test:\n\techo ok\n');
      const suggested = await suggestPresetsForMount(tmpDir);
      for (const name of ['npm:test', 'npm:lint', 'cargo:test', 'pytest', 'make:test']) {
        assert.ok(
          suggested.some((s) => s.name === name),
          `Missing suggested preset ${name}`
        );
      }
      const badDir = path.join(tmpDir, 'bad');
      await mkdir(badDir);
      await writeFile(path.join(badDir, 'package.json'), '{not json');
      assert.deepEqual(await suggestPresetsForMount(badDir), []);

      await assert.rejects(
        () => byName('folder_run_preset').handler({ mount: 'repo', presetId: 'p-node' }, makeCtx({ readOnly: true })),
        /Read-Only/
      );
      await assert.rejects(
        () =>
          byName('folder_run_preset').handler({ mount: 'repo', presetId: 'p-node' }, makeCtx({ mountReadOnly: true })),
        /read-only/
      );
      await assert.rejects(
        () => byName('folder_run_preset').handler({ mount: 'repo', presetId: 'missing' }, makeCtx()),
        /Unknown command preset/
      );
      await assert.rejects(
        () => byName('folder_run_preset').handler({ mount: 'repo', presetId: 'p-other' }, makeCtx()),
        /restricted to mount/
      );
      assert.ok(
        (await byName('folder_run_preset').handler({ mount: 'repo', presetId: 'p-node' }, makeCtx())).stdout.includes(
          'hi'
        )
      );

      await assert.rejects(
        () =>
          byName('execute_command').handler(
            { mount: 'repo', command: 'echo 1' },
            makeCtx({ readOnly: true, shellEnabled: true })
          ),
        /Read-Only/
      );
      await assert.rejects(
        () => byName('execute_command').handler({ mount: 'repo', command: 'echo 1' }, makeCtx({ shellEnabled: false })),
        /disabled/
      );
      await assert.rejects(
        () =>
          byName('execute_command').handler(
            { mount: 'repo', command: 'echo 1' },
            makeCtx({ mountReadOnly: true, shellEnabled: true })
          ),
        /read-only/
      );
      await assert.rejects(
        () => byName('execute_command').handler({ mount: 'repo', command: '   ' }, makeCtx({ shellEnabled: true })),
        /required/
      );
      assert.ok(
        (
          await byName('execute_command').handler(
            { mount: 'repo', command: 'echo ok' },
            makeCtx({ shellEnabled: true })
          )
        ).stdout.includes('ok')
      );

      await assert.rejects(
        () => byName('start_job').handler({ mount: 'repo', command: 'echo 1' }, makeCtx({ shellEnabled: false })),
        /Shell enabled/
      );
      await assert.rejects(
        () =>
          byName('start_job').handler(
            { mount: 'repo', command: 'echo 1' },
            makeCtx({ mountReadOnly: true, shellEnabled: true })
          ),
        /read-only/
      );
      await assert.rejects(
        () => byName('start_job').handler({ mount: 'repo', command: '' }, makeCtx({ shellEnabled: true })),
        /required/
      );
      await assert.rejects(() => byName('job_status').handler({ jobId: 'nope' }, makeCtx()), /not found/);
      await assert.rejects(() => byName('stop_job').handler({ jobId: 'nope' }, makeCtx()), /not found/);

      const started = await byName('start_job').handler(
        { mount: 'repo', command: process.platform === 'win32' ? 'Start-Sleep -Seconds 5' : 'sleep 5' },
        makeCtx({ shellEnabled: true })
      );
      assert.equal(started.ok, true);
      assert.equal((await byName('job_status').handler({ jobId: started.jobId }, makeCtx())).id, started.jobId);
      assert.ok(listJobsPublic().length >= 1);
      assert.ok((await byName('list_jobs').handler({}, makeCtx())).jobs.length >= 1);
      assert.equal((await byName('stop_job').handler({ jobId: started.jobId }, makeCtx())).status, 'stopped');
    } finally {
      await stopAllJobs();
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
    }

    // Folder task-agent guards & review_diff
    /** @type {any} */
    let router = null;
    let readOnly = false;
    /** @type {Set<string>} */
    const disabled = new Set();
    /** @type {Map<string, any>} */
    const toolsMap = new Map();
    const makeTaCtx = (scopes = ['folder:read', 'folder:write']) => ({
      scopes,
      mounts: { listMounts: () => [{ name: 'repo' }] },
    });
    const taTools = createFolderTaskAgentTools({
      getLlmRouter: () => router,
      getTaskAgentSettings: () =>
        /** @type {any} */ ({
          enabled: true,
          maxSteps: 2,
          timeoutMs: 1500,
          llmTimeoutMs: 1000,
          approvalMode: 'auto',
          fallbackEnabled: true,
          visionFallback: false,
          localFallbackOrder: [],
          cloudFallbackOrder: [],
        }),
      getReadOnly: () => readOnly,
      getDisabledTools: () => disabled,
      getToolsMap: () => toolsMap,
      buildContext: () => makeTaCtx(),
    });
    const runTask = /** @type {any} */ (taTools.find((t) => t.name === 'folder_run_task'));
    const reviewDiff = /** @type {any} */ (taTools.find((t) => t.name === 'folder_review_diff'));

    await assert.rejects(() => runTask.handler({ task: 'x' }, makeTaCtx()), /not configured/);
    await assert.rejects(() => reviewDiff.handler({}, makeTaCtx()), /not configured/);

    router = {
      completeWithFallback: async () => ({
        text: '{"summary":"looks good","riskLevel":"low","findings":[],"filesChanged":["a.js"]}',
        toolCalls: [],
        providerId: 'mock',
        model: 'm1',
      }),
    };
    await assert.rejects(() => runTask.handler({ task: '   ' }, makeTaCtx()), /task is required/);
    await assert.rejects(
      () => runTask.handler({ task: 'edit', allowWrite: true }, makeTaCtx(['folder:read'])),
      /Insufficient scope/
    );

    toolsMap.set('read_file', {
      name: 'read_file',
      description: 'read',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => ({ content: 'ok' }),
    });
    assert.equal(
      typeof (await runTask.handler({ task: 'inspect repo', mount: 'repo', allowWrite: true }, makeTaCtx())).summary,
      'string'
    );

    disabled.add('git_status');
    await assert.rejects(() => reviewDiff.handler({}, makeTaCtx()), /disabled/);
    disabled.delete('git_status');
    await assert.rejects(() => reviewDiff.handler({}, makeTaCtx()), /not registered/);

    toolsMap.set('git_status', {
      name: 'git_status',
      description: 'status',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => {
        throw new Error('status failed');
      },
    });
    toolsMap.set('git_diff', {
      name: 'git_diff',
      description: 'diff',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => ({ output: '+line' }),
    });
    assert.equal(
      (await reviewDiff.handler({ mount: 'repo', ref: 'HEAD', focus: 'security' }, makeTaCtx())).riskLevel,
      'low'
    );
    readOnly = true;
    assert.equal((await runTask.handler({ task: 'readonly check' }, makeTaCtx())).steps >= 1, true);
  });
});

// Merged from tests/local-folder/batch-tools-branches.test.js
{
  /**
   * Builds a minimal mock context for testing `createBatchTools()` handlers directly.
   *
   * @param {string} rootDir
   * @param {{ readOnly?: boolean }} [opts]
   */
  function makeBatchHarness(rootDir, opts = {}) {
    let readOnly = opts.readOnly ?? false;
    const mounts = new MountManager();
    const mount = mounts.addMount(rootDir, { readOnly: false });
    const snapshots = new SnapshotStore({ dbPath: path.join(rootDir, '.snapshots-batch.db') });
    const tools = createBatchTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    const ctx = {
      mounts,
      snapshots,
      getSecurity: () => ({
        readOnly,
        secretGuardEnabled: true,
        requireWriteApproval: false,
        shellEnabled: false,
      }),
      approvalRequired: false,
      requestApproval: undefined,
      reportProgress: () => {},
      signal: undefined,
    };
    return {
      byName,
      ctx,
      mount,
      snapshots,
      setReadOnly: (/** @type {boolean} */ v) => {
        readOnly = v;
      },
    };
  }

  describe('local-folder batch-tools branch coverage', () => {
    it('covers batch_edit validation, stop-on-error, continueOnError, and abort', async () => {
      const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-bt-edit-')));
      const { byName, ctx, mount, snapshots } = makeBatchHarness(tmpDir);
      try {
        await writeFile(path.join(tmpDir, 'a.txt'), 'foo bar\n', 'utf8');
        await writeFile(path.join(tmpDir, 'b.txt'), 'hello world\n', 'utf8');
        const batchEdit = /** @type {any} */ (byName.get('batch_edit'));

        await assert.rejects(() => batchEdit.handler({ files: [] }, ctx), /non-empty array/i);
        await assert.rejects(
          () => batchEdit.handler({ files: Array.from({ length: 51 }, () => ({ path: 'a.txt' })) }, ctx),
          /at most 50/i
        );

        // Stop on first error
        const stopRes = await batchEdit.handler(
          {
            files: [
              { mount: mount.name, path: 'missing.txt', oldText: 'x', newText: 'y' },
              { mount: mount.name, path: 'a.txt', oldText: 'foo', newText: 'baz' },
            ],
            continueOnError: false,
          },
          ctx
        );
        assert.equal(stopRes.ok, false);
        assert.equal(stopRes.results.length, 1);

        // Continue on error
        const contRes = await batchEdit.handler(
          {
            files: [
              { mount: mount.name, path: 'missing.txt', oldText: 'x', newText: 'y' },
              { mount: mount.name, path: 'a.txt', oldText: 'foo', newText: 'baz' },
            ],
            continueOnError: true,
          },
          ctx
        );
        assert.equal(contRes.ok, false);
        assert.equal(contRes.applied, 1);
        assert.equal(contRes.failed, 1);

        // Abort signal
        const ac = new AbortController();
        ac.abort();
        await assert.rejects(
          () =>
            batchEdit.handler(
              { files: [{ mount: mount.name, path: 'b.txt', oldText: 'hello', newText: 'hi' }] },
              { ...ctx, signal: ac.signal }
            ),
          /cancelled/i
        );
      } finally {
        snapshots.close?.();
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    });

    it('covers batch_search validation, glob/text/regex/unsupported types, budget truncation, and abort', async () => {
      const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-bt-srch-')));
      const { byName, ctx, mount, snapshots } = makeBatchHarness(tmpDir);
      try {
        await writeFile(path.join(tmpDir, 'alpha.js'), 'export function greet() { return "hello"; }\n', 'utf8');
        await writeFile(path.join(tmpDir, 'beta.js'), 'export const val = 42;\n', 'utf8');
        const batchSearch = /** @type {any} */ (byName.get('batch_search'));

        await assert.rejects(() => batchSearch.handler({ queries: [] }, ctx), /non-empty array/i);
        await assert.rejects(
          () =>
            batchSearch.handler({ queries: Array.from({ length: 21 }, () => ({ type: 'text', pattern: 'a' })) }, ctx),
          /at most 20/i
        );

        const res = await batchSearch.handler(
          {
            mount: mount.name,
            maxChars: 200,
            queries: [
              { type: 'glob', pattern: '.js', maxResults: 5 },
              { type: 'text', pattern: 'hello', caseSensitive: true, contextLines: 0 },
              { type: 'regex', pattern: 'val = \\d+' },
              { type: 'bogus', pattern: 'x' },
              { type: 'regex', pattern: '[unclosed' },
            ],
          },
          ctx
        );
        assert.equal(res.ok, true);
        assert.equal(res.truncated, true);

        const ac = new AbortController();
        ac.abort();
        await assert.rejects(
          () =>
            batchSearch.handler(
              { mount: mount.name, queries: [{ type: 'text', pattern: 'hello' }] },
              { ...ctx, signal: ac.signal }
            ),
          /cancelled/i
        );
      } finally {
        snapshots.close?.();
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    });

    it('covers read_slices outlines, slices, lineRanges, symbols, secret/binary/dir errors, batch_stat, list_directories, and batch_file_ops', async () => {
      const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-bt-all-')));
      const { byName, ctx, mount, snapshots, setReadOnly } = makeBatchHarness(tmpDir);
      try {
        await mkdir(path.join(tmpDir, 'sub'), { recursive: true });
        await writeFile(
          path.join(tmpDir, 'sub', 'code.js'),
          'export function add(a, b) {\n  return a + b;\n}\n',
          'utf8'
        );
        await writeFile(path.join(tmpDir, 'bin.dat'), Buffer.from([0x01, 0x00, 0x02]));
        await writeFile(path.join(tmpDir, '.env'), 'SECRET=1\n', 'utf8');

        // read_slices across outlines, slices, lineRanges (valid + invalid), symbols, dir, binary, secret
        const readSlices = /** @type {any} */ (byName.get('read_slices'));
        const sliceRes = await readSlices.handler(
          {
            mount: mount.name,
            outlines: ['sub/code.js', 'missing.js'],
            slices: [
              { path: 'sub/code.js', ranges: [[1, 2]] },
              { path: 'sub', ranges: [[1, 1]] },
              { path: 'bin.dat', ranges: [[1, 1]] },
              { path: '.env', ranges: [[1, 1]] },
            ],
            lineRanges: ['sub/code.js:1-3', 'invalid-spec', 'sub/code.js:bad'],
            symbols: [
              { path: 'sub/code.js', symbol: 'add' },
              { path: 'missing.js', symbol: 'nope' },
            ],
            maxBytes: 4096,
          },
          ctx
        );
        assert.equal(sliceRes.outlines.length, 2);
        assert.ok(sliceRes.slices.some((/** @type {any} */ s) => s.ok === true));
        assert.ok(sliceRes.slices.some((/** @type {any} */ s) => s.ok === false));
        assert.equal(sliceRes.symbols.length, 2);

        // batch_stat validation + mixed results (file, dir, missing, secret, bad mount)
        const batchStat = /** @type {any} */ (byName.get('batch_stat'));
        await assert.rejects(() => batchStat.handler({ paths: [] }, ctx), /non-empty array/i);
        await assert.rejects(
          () => batchStat.handler({ paths: Array.from({ length: 51 }, () => 'sub') }, ctx),
          /at most 50/i
        );
        const statRes = await batchStat.handler(
          { mount: mount.name, paths: ['sub/code.js', 'sub', 'nope.txt', '.env'] },
          ctx
        );
        assert.equal(statRes.entries.length, 4);
        assert.equal(statRes.entries[3].secretBlocked, true);

        // list_directories validation + truncation + error capture
        const listDirs = /** @type {any} */ (byName.get('list_directories'));
        await assert.rejects(() => listDirs.handler({ paths: [] }, ctx), /non-empty array/i);
        await assert.rejects(
          () => listDirs.handler({ paths: Array.from({ length: 21 }, () => '.') }, ctx),
          /at most 20/i
        );
        const dirsRes = await listDirs.handler(
          { mount: mount.name, paths: ['', 'nonexistent'], maxEntriesPerDir: 1 },
          ctx
        );
        assert.equal(dirsRes.directories.length, 2);
        assert.equal(dirsRes.directories[0].truncated, true);
        assert.ok(dirsRes.directories[1].error);

        // batch_file_ops: Read-Only, validation, mkdir/move/delete/unsupported/missing-dest, continueOnError, abort
        const batchOps = /** @type {any} */ (byName.get('batch_file_ops'));
        setReadOnly(true);
        await assert.rejects(() => batchOps.handler({ ops: [{ op: 'mkdir', path: 'd' }] }, ctx), /Read-Only/i);
        setReadOnly(false);

        await assert.rejects(() => batchOps.handler({ ops: [] }, ctx), /non-empty array/i);
        await assert.rejects(
          () => batchOps.handler({ ops: Array.from({ length: 51 }, () => ({ op: 'mkdir', path: 'x' })) }, ctx),
          /at most 50/i
        );

        await writeFile(path.join(tmpDir, 'm.txt'), 'move me', 'utf8');
        const opsRes = await batchOps.handler(
          {
            continueOnError: true,
            ops: [
              { op: 'mkdir', mount: mount.name, path: 'created' },
              { op: 'move', mount: mount.name, path: 'm.txt', destination: 'created/m2.txt' },
              { op: 'move', mount: mount.name, path: 'm.txt' },
              { op: 'delete', mount: mount.name, path: 'created/m2.txt', recursive: false },
              { op: 'bogus', mount: mount.name, path: 'x' },
            ],
          },
          ctx
        );
        assert.equal(opsRes.applied, 3);
        assert.equal(opsRes.failed, 2);

        const ac = new AbortController();
        ac.abort();
        await assert.rejects(
          () =>
            batchOps.handler({ ops: [{ op: 'mkdir', mount: mount.name, path: 'z' }] }, { ...ctx, signal: ac.signal }),
          /cancelled/i
        );
      } finally {
        snapshots.close?.();
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
      }
    });
  });
}
