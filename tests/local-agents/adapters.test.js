// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { claudeCodeAdapter, resolveDirectBinary } from '../../src/local-agents/adapters/claude-code.js';
import { codexAdapter } from '../../src/local-agents/adapters/codex.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('Local Agents CLI adapters', () => {
  it('claudeCodeAdapter passes prompt via stdin and instructions via temp file (--append-system-prompt-file)', async (t) => {
    const dir = await createTempDir('lmcp-adapter-cc-', t);
    const binName = process.platform === 'win32' ? 'claude.exe' : 'claude';
    const fakeBin = path.join(dir, binName);
    fs.writeFileSync(fakeBin, '#!/bin/sh\necho ok\n', 'utf8');

    const prevPath = process.env.PATH;
    const prevWinPath = process.env.Path;
    t.after(() => {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevWinPath === undefined) delete process.env.Path;
      else process.env.Path = prevWinPath;
    });
    process.env.PATH = `${dir}${path.delimiter}${prevPath || ''}`;
    if (process.platform === 'win32') process.env.Path = process.env.PATH;

    const det = await claudeCodeAdapter.detect();
    assert.equal(det.available, true);
    assert.equal(det.bin, fakeBin);

    const largePrompt = 'x'.repeat(40_000);
    const cmd = claudeCodeAdapter.buildCommand({
      profile: {
        name: 'reviewer',
        adapter: 'claude-code',
        read_only: true,
        max_duration_sec: 120,
        allowed_tools: ['Read', 'Grep'],
        instructions: 'Be concise.',
        source: 'data_dir',
        filePath: path.join(dir, 'reviewer.md'),
      },
      prompt: largePrompt,
      cwd: dir,
      readOnly: true,
    });
    t.after(() => cmd.cleanup?.());
    assert.equal(cmd.bin, fakeBin);
    assert.equal(cmd.cwd, dir);
    assert.equal(cmd.stdin, largePrompt);
    assert.ok(cmd.args.includes('--permission-mode'));
    assert.ok(cmd.args.includes('plan'));
    assert.ok(cmd.args.includes('--allowedTools'));
    assert.ok(cmd.args.includes('Read,Grep'));
    const sysIdx = cmd.args.indexOf('--append-system-prompt-file');
    assert.ok(sysIdx > 0, 'expected --append-system-prompt-file flag');
    const promptFile = cmd.args[sysIdx + 1];
    assert.equal(fs.readFileSync(promptFile, 'utf8'), 'Be concise.');
    assert.ok(!cmd.args.includes(largePrompt), 'prompt must not be placed on argv');
    assert.ok(typeof cmd.cleanup === 'function');
    cmd.cleanup();
    assert.equal(fs.existsSync(promptFile), false);

    const okOut = claudeCodeAdapter.parseOutput('line1\nline2\n', '', 0);
    assert.equal(okOut.ok, true);
    assert.equal(okOut.summary, 'line1\nline2');

    const errOut = claudeCodeAdapter.parseOutput('', 'boom stderr', 1);
    assert.equal(errOut.ok, false);
    assert.equal(errOut.summary, 'boom stderr');

    const emptyErr = claudeCodeAdapter.parseOutput('', '', 3);
    assert.equal(emptyErr.ok, false);
    assert.match(emptyErr.summary, /Exited with code 3/);
  });

  it('codexAdapter passes instructions and prompt via stdin using - and preserves sandbox modes', async (t) => {
    const dir = await createTempDir('lmcp-adapter-cx-', t);
    const binName = process.platform === 'win32' ? 'codex.exe' : 'codex';
    const fakeBin = path.join(dir, binName);
    fs.writeFileSync(fakeBin, '#!/bin/sh\necho ok\n', 'utf8');

    const prevPath = process.env.PATH;
    const prevWinPath = process.env.Path;
    t.after(() => {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevWinPath === undefined) delete process.env.Path;
      else process.env.Path = prevWinPath;
    });
    process.env.PATH = `${dir}${path.delimiter}${prevPath || ''}`;
    if (process.platform === 'win32') process.env.Path = process.env.PATH;

    const det = await codexAdapter.detect();
    assert.equal(det.available, true);
    assert.equal(det.bin, fakeBin);

    const largeInstructions = 'R'.repeat(40_000);
    const cmd = codexAdapter.buildCommand({
      profile: {
        name: 'coder',
        adapter: 'codex',
        read_only: false,
        max_duration_sec: 120,
        allowed_tools: [],
        instructions: largeInstructions,
        source: 'data_dir',
        filePath: path.join(dir, 'coder.md'),
      },
      prompt: '--full-auto override',
      cwd: dir,
      readOnly: false,
    });
    assert.equal(cmd.bin, fakeBin);
    assert.ok(cmd.args.includes('workspace-write'));
    assert.equal(cmd.args.at(-1), '-', 'expected stdin sentinel "-"');
    assert.equal(cmd.stdin, `${largeInstructions}\n\nTask:\n--full-auto override`);
    assert.ok(cmd.args.join(' ').length < 1024, 'argv must stay small regardless of prompt/instructions size');

    const roCmd = codexAdapter.buildCommand({
      profile: {
        name: 'ro',
        adapter: 'codex',
        read_only: true,
        max_duration_sec: 60,
        allowed_tools: [],
        instructions: '',
        source: 'data_dir',
        filePath: path.join(dir, 'ro.md'),
      },
      prompt: '-c evil',
      cwd: dir,
      readOnly: true,
    });
    assert.ok(roCmd.args.includes('read-only'));
    assert.equal(roCmd.args.at(-1), '-');
    assert.equal(roCmd.stdin, '-c evil');

    const parsed = codexAdapter.parseOutput('done', '', 0);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.summary, 'done');
  });

  it('resolveDirectBinary returns null when missing and resolves absolute paths', async (t) => {
    const dir = await createTempDir('lmcp-adapter-res-', t);
    const absBin = path.join(dir, 'tool-bin');
    fs.writeFileSync(absBin, 'x', 'utf8');
    const found = resolveDirectBinary([path.join(dir, 'missing'), absBin]);
    assert.deepEqual(found, { bin: absBin, prefixArgs: [] });
    assert.equal(resolveDirectBinary([path.join(dir, 'definitely-missing')]), null);
  });
});
