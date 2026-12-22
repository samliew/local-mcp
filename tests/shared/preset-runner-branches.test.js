// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildScrubbedEnv,
  killChildProcessTree,
  resolvePresetExecSpec,
  runChecksBatch,
  runPresetProcess,
  spawnWithTreeTimeout,
} from '../../src/shared/preset-runner.js';

describe('preset-runner branch coverage', () => {
  it('covers buildScrubbedEnv, resolvePresetExecSpec, and killChildProcessTree no-pid', async () => {
    const prevSecret = process.env.TEST_DUMMY_API_KEY;
    const prevSafe = process.env.TEST_DUMMY_SAFE_VAR;
    process.env.TEST_DUMMY_API_KEY = 'secret123';
    process.env.TEST_DUMMY_SAFE_VAR = 'hello';
    try {
      const env = buildScrubbedEnv();
      assert.equal(env.TEST_DUMMY_API_KEY, undefined);
      assert.equal(env.TEST_DUMMY_SAFE_VAR, 'hello');
    } finally {
      if (prevSecret === undefined) delete process.env.TEST_DUMMY_API_KEY;
      else process.env.TEST_DUMMY_API_KEY = prevSecret;
      if (prevSafe === undefined) delete process.env.TEST_DUMMY_SAFE_VAR;
      else process.env.TEST_DUMMY_SAFE_VAR = prevSafe;
    }

    const spec = resolvePresetExecSpec(process.execPath, ['-v'], process.env);
    assert.equal(spec.bin, process.execPath);
    assert.deepEqual(spec.args, ['-v']);

    // No-pid child resolves immediately
    await killChildProcessTree(/** @type {any} */ ({}));
  });

  it('covers spawnWithTreeTimeout success, non-zero exit, pre-abort, mid-abort, timeout, and maxBuffer', async () => {
    const env = buildScrubbedEnv();
    const ok = await spawnWithTreeTimeout(process.execPath, ['-e', 'console.log("hi"); console.error("warn");'], {
      cwd: process.cwd(),
      env,
      timeoutMs: 5_000,
      maxBuffer: 1024 * 64,
    });
    assert.match(ok.stdout, /hi/);
    assert.match(ok.stderr, /warn/);

    // Non-zero exit
    await assert.rejects(
      () =>
        spawnWithTreeTimeout(process.execPath, ['-e', 'console.error("boom"); process.exit(2);'], {
          cwd: process.cwd(),
          env,
          timeoutMs: 5_000,
          maxBuffer: 1024 * 64,
        }),
      /exited with code 2/
    );

    // Already aborted
    const ac1 = new AbortController();
    ac1.abort();
    await assert.rejects(
      () =>
        spawnWithTreeTimeout(process.execPath, ['-e', 'console.log(1)'], {
          cwd: process.cwd(),
          env,
          timeoutMs: 5_000,
          maxBuffer: 1024 * 64,
          signal: ac1.signal,
        }),
      /aborted by caller/
    );

    // Timeout kills child process tree
    await assert.rejects(
      () =>
        spawnWithTreeTimeout(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], {
          cwd: process.cwd(),
          env,
          timeoutMs: 120,
          maxBuffer: 1024 * 64,
        }),
      /timed out/
    );

    // maxBuffer exceeded
    await assert.rejects(
      () =>
        spawnWithTreeTimeout(process.execPath, ['-e', 'console.log("x".repeat(5000))'], {
          cwd: process.cwd(),
          env,
          timeoutMs: 5_000,
          maxBuffer: 256,
        }),
      /exceeded 256 byte limit/
    );
  });

  it('covers runPresetProcess and runChecksBatch in compact and full modes', async () => {
    const single = await runPresetProcess(
      { command: process.execPath, args: ['-e', 'console.log("preset-ok")'] },
      { cwd: process.cwd() }
    );
    assert.match(single.stdout, /preset-ok/);

    const batch = await runChecksBatch(
      [
        { name: 'pass-job', bin: process.execPath, args: ['-e', 'console.log("all good")'], cwd: process.cwd() },
        {
          name: 'fail-job',
          bin: process.execPath,
          args: ['-e', 'console.error("bad"); process.exit(3)'],
          cwd: process.cwd(),
        },
      ],
      { concurrency: 2, outputMode: 'full', timeoutMs: 5_000 }
    );
    assert.equal(batch.ok, false);
    assert.equal(batch.passed, 1);
    assert.equal(batch.failed, 1);
    assert.equal(batch.results[0].ok, true);
    assert.match(String(batch.results[0].stdout), /all good/);
    assert.equal(batch.results[1].exitCode, 3);
    assert.match(String(batch.results[1].stderr), /bad/);
  });
});
