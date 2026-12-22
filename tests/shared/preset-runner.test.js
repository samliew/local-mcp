// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildScrubbedEnv,
  killChildProcessTree,
  resolvePresetExecSpec,
  runChecksBatch,
  runPresetProcess,
  spawnWithTreeTimeout,
} from '../../src/shared/preset-runner.js';

test('buildScrubbedEnv strips sensitive secrets and preserves PATH', () => {
  const prevSecret = process.env.TEST_AUDIT_SECRET;
  const prevToken = process.env.TEST_AUDIT_TOKEN;
  const prevLocalMcp = process.env.LOCAL_MCP_TEST_VAR;
  process.env.TEST_AUDIT_SECRET = 'super-secret';
  process.env.TEST_AUDIT_TOKEN = 'tok-123';
  process.env.LOCAL_MCP_TEST_VAR = 'mcp-val';
  try {
    const env = buildScrubbedEnv();
    assert.equal(env.TEST_AUDIT_SECRET, undefined);
    assert.equal(env.TEST_AUDIT_TOKEN, undefined);
    assert.equal(env.LOCAL_MCP_TEST_VAR, undefined);
    const pathVal = env.PATH ?? env.Path;
    assert.ok(typeof pathVal === 'string' && pathVal.length > 0);
  } finally {
    if (prevSecret === undefined) delete process.env.TEST_AUDIT_SECRET;
    else process.env.TEST_AUDIT_SECRET = prevSecret;
    if (prevToken === undefined) delete process.env.TEST_AUDIT_TOKEN;
    else process.env.TEST_AUDIT_TOKEN = prevToken;
    if (prevLocalMcp === undefined) delete process.env.LOCAL_MCP_TEST_VAR;
    else process.env.LOCAL_MCP_TEST_VAR = prevLocalMcp;
  }
});

test('resolvePresetExecSpec returns direct command on POSIX and rejects Windows cmd metacharacters', () => {
  if (process.platform !== 'win32') {
    const spec = resolvePresetExecSpec('echo', ['hello'], process.env);
    assert.equal(spec.bin, 'echo');
    assert.deepEqual(spec.args, ['hello']);
  } else {
    assert.throws(() => resolvePresetExecSpec('npm.cmd', ['run', 'test&whoami'], process.env), /metacharacters/i);
  }
});

test('killChildProcessTree resolves cleanly for missing PID', async () => {
  await killChildProcessTree(/** @type {any} */ ({}));
});

test('spawnWithTreeTimeout kills a hung child process on timeout', async () => {
  await assert.rejects(
    () =>
      spawnWithTreeTimeout(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
        cwd: process.cwd(),
        env: buildScrubbedEnv(),
        timeoutMs: 250,
        maxBuffer: 64 * 1024,
      }),
    /timed out/i
  );
});

test('spawnWithTreeTimeout runs a quick node one-liner and reports non-zero exit', async () => {
  const res = await spawnWithTreeTimeout(process.execPath, ['-e', 'console.log("ok")'], {
    cwd: process.cwd(),
    env: buildScrubbedEnv(),
    timeoutMs: 10_000,
    maxBuffer: 64 * 1024,
  });
  assert.match(res.stdout, /ok/);

  await assert.rejects(
    () =>
      spawnWithTreeTimeout(process.execPath, ['-e', 'console.error("boom"); process.exit(2)'], {
        cwd: process.cwd(),
        env: buildScrubbedEnv(),
        timeoutMs: 10_000,
        maxBuffer: 64 * 1024,
      }),
    /exited with code 2/
  );
});

test('runChecksBatch preserves full stderr on failed checks in full outputMode', async () => {
  const batch = await runChecksBatch(
    [
      { name: 'pass', bin: process.execPath, args: ['-e', 'console.log("pass")'], cwd: process.cwd() },
      {
        name: 'fail',
        bin: process.execPath,
        args: ['-e', 'console.error("err-detail"); process.exit(3)'],
        cwd: process.cwd(),
      },
    ],
    { concurrency: 2, timeoutMs: 10_000, outputMode: 'full' }
  );
  assert.equal(batch.ok, false);
  assert.equal(batch.passed, 1);
  assert.equal(batch.failed, 1);
  const failed = batch.results.find((r) => r.name === 'fail');
  assert.ok(failed);
  assert.equal(failed.exitCode, 3);
  assert.match(String(failed.stderr || ''), /err-detail|exited with code 3/);
});

test('resolvePresetExecSpec and runPresetProcess support paths with spaces', async () => {
  if (process.platform === 'win32') {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'preset dir '));
    const batPath = path.join(dir, 'hello world.bat');
    try {
      await writeFile(batPath, '@echo off\r\necho spaced-bat-ok\r\n', 'utf8');
      const spec = resolvePresetExecSpec(batPath, [], process.env);
      assert.equal(spec.args.includes('/s'), false);
      assert.equal(spec.args.includes(batPath), true);
      const res = await runPresetProcess({ command: batPath, args: [] }, { cwd: dir, timeoutMs: 10_000 });
      assert.match(res.stdout, /spaced-bat-ok/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  } else {
    const spec = resolvePresetExecSpec('/tmp/Google Drive/my tool', ['--flag'], process.env);
    assert.equal(spec.bin, '/tmp/Google Drive/my tool');
    assert.deepEqual(spec.args, ['--flag']);
  }
});
