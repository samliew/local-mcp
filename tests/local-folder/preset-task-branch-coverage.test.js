// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildScrubbedEnv,
  createPresetAndShellTools,
  suggestPresetsForMount,
} from '../../src/local-folder/tools/preset-shell-tools.js';
import { createFolderTaskAgentTools } from '../../src/local-folder/task-agent.js';

describe('local-folder preset-shell-tools & task-agent branch coverage', () => {
  it('buildScrubbedEnv strips secret and MCP env vars while keeping safe vars', () => {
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
  });

  it('suggestPresetsForMount detects package.json, Cargo.toml, pyproject.toml, and Makefile', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-presets-'));
    try {
      await writeFile(
        path.join(tmpDir, 'package.json'),
        JSON.stringify({ scripts: { test: 'node --test', lint: 'eslint .' } })
      );
      await writeFile(path.join(tmpDir, 'Cargo.toml'), '[package]\nname = "demo"\n');
      await writeFile(path.join(tmpDir, 'pyproject.toml'), '[project]\nname = "demo"\n');
      await writeFile(path.join(tmpDir, 'Makefile'), 'test:\n\techo ok\n');
      const suggested = await suggestPresetsForMount(tmpDir);
      assert.ok(suggested.some((s) => s.name === 'npm:test'));
      assert.ok(suggested.some((s) => s.name === 'npm:lint'));
      assert.ok(suggested.some((s) => s.name === 'cargo:test'));
      assert.ok(suggested.some((s) => s.name === 'pytest'));
      assert.ok(suggested.some((s) => s.name === 'make:test'));

      // Invalid package.json is ignored gracefully
      const badDir = path.join(tmpDir, 'bad');
      await mkdir(badDir);
      await writeFile(path.join(badDir, 'package.json'), '{not json');
      assert.deepEqual(await suggestPresetsForMount(badDir), []);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('createPresetAndShellTools covers preset errors, execute_command gating, and background job lifecycle', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-jobs-'));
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
      // folder_run_preset guards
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

      const presetOk = await byName('folder_run_preset').handler({ mount: 'repo', presetId: 'p-node' }, makeCtx());
      assert.equal(presetOk.ok, true);
      assert.ok(presetOk.stdout.includes('hi'));

      // execute_command guards + success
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
      const cmdOk = await byName('execute_command').handler(
        { mount: 'repo', command: 'echo ok' },
        makeCtx({ shellEnabled: true })
      );
      assert.equal(cmdOk.ok, true);
      assert.ok(cmdOk.stdout.includes('ok'));

      // start_job / job_status / stop_job / list_jobs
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
      const status = await byName('job_status').handler({ jobId: started.jobId }, makeCtx());
      assert.equal(status.id, started.jobId);
      assert.ok(listJobsPublic().length >= 1);
      const listed = await byName('list_jobs').handler({}, makeCtx());
      assert.ok(listed.jobs.length >= 1);
      const stopped = await byName('stop_job').handler({ jobId: started.jobId }, makeCtx());
      assert.equal(stopped.status, 'stopped');
    } finally {
      stopAllJobs();
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
    }
  });

  it('createFolderTaskAgentTools covers missing router, scope/read-only/disabled guards, and review_diff', async () => {
    /** @type {any} */
    let router = null;
    let readOnly = false;
    /** @type {Set<string>} */
    const disabled = new Set();
    /** @type {Map<string, any>} */
    const toolsMap = new Map();

    const makeCtx = (scopes = ['folder:read', 'folder:write']) => ({
      scopes,
      mounts: { listMounts: () => [{ name: 'repo' }] },
    });

    const tools = createFolderTaskAgentTools({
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
      buildContext: () => makeCtx(),
    });

    const runTask = /** @type {any} */ (tools.find((t) => t.name === 'folder_run_task'));
    const reviewDiff = /** @type {any} */ (tools.find((t) => t.name === 'folder_review_diff'));

    await assert.rejects(() => runTask.handler({ task: 'x' }, makeCtx()), /not configured/);
    await assert.rejects(() => reviewDiff.handler({}, makeCtx()), /not configured/);

    router = {
      completeWithFallback: async () => ({
        text: '{"summary":"looks good","riskLevel":"low","findings":[],"filesChanged":["a.js"]}',
        toolCalls: [],
        providerId: 'mock',
        model: 'm1',
      }),
    };

    await assert.rejects(() => runTask.handler({ task: '   ' }, makeCtx()), /task is required/);
    await assert.rejects(
      () => runTask.handler({ task: 'edit', allowWrite: true }, makeCtx(['folder:read'])),
      /Insufficient scope/
    );

    toolsMap.set('read_file', {
      name: 'read_file',
      description: 'read',
      inputSchema: { type: 'object', properties: {} },
      handler: async () => ({ content: 'ok' }),
    });
    const taskOk = await runTask.handler({ task: 'inspect repo', mount: 'repo', allowWrite: true }, makeCtx());
    assert.ok(typeof taskOk.summary === 'string');

    // review_diff disabled/missing guards
    disabled.add('git_status');
    await assert.rejects(() => reviewDiff.handler({}, makeCtx()), /disabled/);
    disabled.delete('git_status');
    await assert.rejects(() => reviewDiff.handler({}, makeCtx()), /not registered/);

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
    const reviewOk = await reviewDiff.handler({ mount: 'repo', ref: 'HEAD', focus: 'security' }, makeCtx());
    assert.equal(reviewOk.riskLevel, 'low');
    readOnly = true;
    assert.equal((await runTask.handler({ task: 'readonly check' }, makeCtx())).steps >= 1, true);
  });
});
