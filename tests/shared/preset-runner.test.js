// @ts-check
import assert from 'node:assert/strict';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import {
  MAX_PRESET_STEPS,
  buildScrubbedEnv,
  killChildProcessTree,
  normalizePresetSteps,
  parseMultiLinePresetCommands,
  parsePresetCommandLineTokens,
  parsePresetStepPlaceholders,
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
    /exited with code 2: boom/
  );

  await assert.rejects(
    () =>
      spawnWithTreeTimeout(process.execPath, ['-e', 'console.log("stdout-fail"); process.exit(4)'], {
        cwd: process.cwd(),
        env: buildScrubbedEnv(),
        timeoutMs: 10_000,
        maxBuffer: 64 * 1024,
      }),
    /exited with code 4: stdout-fail/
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

test('resolvePresetExecSpec and runPresetProcess support paths with spaces', async (t) => {
  if (process.platform === 'win32') {
    const dir = await createTempDir('preset dir ', t);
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

test('resolvePresetExecSpec handles Windows .ahk and .ps1 scripts with spaces and special path chars', () => {
  const ahkSpec = resolvePresetExecSpec(
    'C:\\Google Drive\\Programs\\!SCRIPTS\\AutoHotKey\\scripts\\shutdown.ahk',
    [],
    process.env,
    'win32'
  );
  assert.equal(ahkSpec.bin, 'powershell.exe');
  assert.equal(ahkSpec.args[0], '-NoProfile');
  assert.equal(ahkSpec.args[2], '-Command');
  assert.match(ahkSpec.args[3], /\$ErrorActionPreference = 'Stop'/);
  assert.match(
    ahkSpec.args[3],
    /Test-Path -LiteralPath 'C:\\Google Drive\\Programs\\!SCRIPTS\\AutoHotKey\\scripts\\shutdown\.ahk'/
  );
  assert.match(
    ahkSpec.args[3],
    /Start-Process -FilePath 'C:\\Google Drive\\Programs\\!SCRIPTS\\AutoHotKey\\scripts\\shutdown\.ahk' -WindowStyle Normal -PassThru -Wait/
  );
  assert.match(ahkSpec.args[3], /\[Console\]::Error\.WriteLine\(\$_\.Exception\.Message\); exit 1/);

  const ps1Spec = resolvePresetExecSpec(
    'C:\\Google Drive\\Programs\\!SCRIPTS\\deploy.ps1',
    ['--dry-run'],
    process.env,
    'win32'
  );
  assert.equal(ps1Spec.bin, 'powershell.exe');
  assert.deepEqual(ps1Spec.args, [
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    'C:\\Google Drive\\Programs\\!SCRIPTS\\deploy.ps1',
    '--dry-run',
  ]);

  assert.throws(
    () => resolvePresetExecSpec('C:\\bad\npath.ahk', [], process.env, 'win32'),
    /control characters|newline/i
  );
});

test('parsePresetCommandLineTokens and parseMultiLinePresetCommands handle quotes, comments, and step cap', () => {
  assert.deepEqual(parsePresetCommandLineTokens('git commit -m "hello world"'), ['git', 'commit', '-m', 'hello world']);
  assert.deepEqual(parsePresetCommandLineTokens("node -e 'console.log(1)'"), ['node', '-e', 'console.log(1)']);
  assert.throws(() => parsePresetCommandLineTokens('echo "unterminated'), /unclosed quote/i);

  const steps = parseMultiLinePresetCommands(`
    # comment line
    echo "step one"

    node -e "console.log('two')"
  `);
  assert.equal(steps.length, 2);
  assert.equal(steps[0].command, 'echo');
  assert.deepEqual(steps[0].args, ['step one']);
  assert.equal(steps[1].command, 'node');
  assert.deepEqual(steps[1].args, ['-e', "console.log('two')"]);

  const tooMany = Array.from({ length: MAX_PRESET_STEPS + 1 }, (_, i) => `echo ${i}`).join('\n');
  assert.throws(() => parseMultiLinePresetCommands(tooMany), /exceeds maximum of 20 steps/i);
});

test('normalizePresetSteps and parsePresetStepPlaceholders support single-step and multi-step presets', () => {
  const single = normalizePresetSteps({ command: 'npm', args: ['run', '{{script:test}}'] });
  assert.equal(single.length, 1);
  assert.deepEqual(parsePresetStepPlaceholders({ command: 'npm', args: ['run', '{{script:test}}'] }), [
    { name: 'script', defaultValue: 'test', required: false },
  ]);

  const multi = normalizePresetSteps({
    steps: [
      { command: 'git', args: ['checkout', '{{branch:main}}'] },
      { command: 'npm', args: ['run', '{{script:build}}', '{{branch:main}}'] },
    ],
  });
  assert.equal(multi.length, 2);
  assert.deepEqual(parsePresetStepPlaceholders({ steps: multi }), [
    { name: 'branch', defaultValue: 'main', required: false },
    { name: 'script', defaultValue: 'build', required: false },
  ]);
});

test('runPresetProcess executes multi-step presets sequentially, substitutes params, and stops on first failure', async () => {
  const okRes = await runPresetProcess(
    {
      command: process.execPath,
      args: ['-e', 'console.log("step1:" + process.argv[1])', '{{tag:v1}}'],
      steps: [
        { command: process.execPath, args: ['-e', 'console.log("step1:" + process.argv[1])', '{{tag:v1}}'] },
        { command: process.execPath, args: ['-e', 'console.log("step2:" + process.argv[1])', '{{tag:v1}}'] },
      ],
    },
    { cwd: process.cwd(), timeoutMs: 10_000, params: { tag: 'release' } }
  );
  assert.match(okRes.stdout, /step1:release/);
  assert.match(okRes.stdout, /step2:release/);
  assert.equal(okRes.steps?.length, 2);
  assert.equal(okRes.steps?.[0].ok, true);
  assert.equal(okRes.steps?.[1].ok, true);

  let caught =
    /** @type {(Error & { failedStepIndex?: number, steps?: Array<{ ok: boolean, exitCode: number | null }> }) | null} */ (
      null
    );
  try {
    await runPresetProcess(
      {
        command: process.execPath,
        args: ['-e', 'console.log("one")'],
        steps: [
          { command: process.execPath, args: ['-e', 'console.log("one")'] },
          { command: process.execPath, args: ['-e', 'console.error("step2-boom"); process.exit(5)'] },
          { command: process.execPath, args: ['-e', 'console.log("never-runs")'] },
        ],
      },
      { cwd: process.cwd(), timeoutMs: 10_000 }
    );
  } catch (err) {
    caught = /** @type {any} */ (err);
  }
  assert.ok(caught, 'expected multi-step failure to reject');
  assert.match(caught.message, /Step 2\/3 .*failed/i);
  assert.equal(caught.failedStepIndex, 1);
  assert.equal(caught.steps?.length, 2);
  assert.equal(caught.steps?.[0].ok, true);
  assert.equal(caught.steps?.[1].ok, false);
  assert.equal(caught.steps?.[1].exitCode, 5);
});
