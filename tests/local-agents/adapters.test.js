// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { claudeCodeAdapter, resolveDirectBinary } from '../../src/local-agents/adapters/claude-code.js';
import { codexAdapter } from '../../src/local-agents/adapters/codex.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('Local Agents CLI adapters', () => {
  it('claudeCodeAdapter builds safe argv with -- separator and --append-system-prompt=...', async (t) => {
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
      prompt: '--dangerously-skip-permissions inject',
      cwd: dir,
      readOnly: true,
    });
    assert.equal(cmd.bin, fakeBin);
    assert.equal(cmd.cwd, dir);
    assert.ok(cmd.args.includes('--permission-mode'));
    assert.ok(cmd.args.includes('plan'));
    assert.ok(cmd.args.includes('--allowedTools'));
    assert.ok(cmd.args.includes('Read,Grep'));
    assert.ok(cmd.args.includes('--append-system-prompt=Be concise.'));
    const sepIdx = cmd.args.indexOf('--');
    assert.ok(sepIdx > 0, 'expected -- option terminator');
    assert.equal(cmd.args[sepIdx + 1], '--dangerously-skip-permissions inject');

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

  it('codexAdapter builds safe argv with -- separator and sandbox modes', async (t) => {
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

    const cmd = codexAdapter.buildCommand({
      profile: {
        name: 'coder',
        adapter: 'codex',
        read_only: false,
        max_duration_sec: 120,
        allowed_tools: [],
        instructions: 'Follow rules.',
        source: 'data_dir',
        filePath: path.join(dir, 'coder.md'),
      },
      prompt: '--full-auto override',
      cwd: dir,
      readOnly: false,
    });
    assert.equal(cmd.bin, fakeBin);
    assert.ok(cmd.args.includes('workspace-write'));
    const sepIdx = cmd.args.indexOf('--');
    assert.ok(sepIdx > 0, 'expected -- option terminator');
    assert.match(cmd.args[sepIdx + 1], /Follow rules\.\n\nTask:\n--full-auto override/);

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
    assert.equal(roCmd.args[roCmd.args.indexOf('--') + 1], '-c evil');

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
