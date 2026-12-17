// @ts-check
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createDocTools } from '../../src/local-folder/tools/doc-tools.js';
import { createGitTools } from '../../src/local-folder/tools/git-tools.js';

describe('local-folder doc-tools & git-tools branch coverage', () => {
  it('read_document covers text, truncation, binary, directory, and secret-guard branches', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-doc-'));
    try {
      await writeFile(path.join(tmpDir, 'notes.txt'), 'hello '.repeat(100), 'utf8');
      await writeFile(path.join(tmpDir, 'bin.dat'), Buffer.from([0, 1, 2, 3]));
      await writeFile(path.join(tmpDir, '.env'), 'SECRET=123', 'utf8');
      await mkdir(path.join(tmpDir, 'subdir'));

      const readDoc = /** @type {any} */ (createDocTools()[0]);
      const makeCtx = (secretGuardEnabled = true) => ({
        mounts: {
          resolvePath: async (/** @type {{ mount: string, path: string }} */ p) => ({
            mount: { name: 'test' },
            absPath: path.join(tmpDir, p.path),
            relPath: p.path,
          }),
        },
        getSecurity: () => ({ secretGuardEnabled }),
      });

      const txt = await readDoc.handler({ path: 'notes.txt', maxChars: 200 }, makeCtx());
      assert.equal(txt.format, 'txt');
      assert.equal(txt.truncated, true);
      assert.equal(txt.text.length, 200);

      await assert.rejects(() => readDoc.handler({ path: '.env' }, makeCtx(true)), /Secret Guard/);
      await assert.rejects(() => readDoc.handler({ path: 'subdir' }, makeCtx()), /not a file/);
      await assert.rejects(() => readDoc.handler({ path: 'bin.dat' }, makeCtx()), /Binary file/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('git tools cover status, diff (staged/ref/path/invalid), log, show, branches, and Secret Guard filtering', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-git-'));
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

      const gitTools = createGitTools();
      const byName = (/** @type {string} */ n) => /** @type {any} */ (gitTools.find((t) => t.name === n));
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

      const statusSg = await byName('git_status').handler({ mount: 'repo' }, makeCtx(true));
      assert.ok(statusSg.output.includes('a.txt'));
      assert.ok(!statusSg.output.includes('.env'));

      const statusRaw = await byName('git_status').handler({ mount: 'repo' }, makeCtx(false));
      assert.ok(statusRaw.output.includes('.env'));

      const diffSg = await byName('git_diff').handler({ mount: 'repo', path: 'a.txt' }, makeCtx(true));
      assert.ok(diffSg.output.includes('line2'));

      await byName('git_diff').handler({ mount: 'repo', staged: true, ref: 'HEAD' }, makeCtx(true));
      await assert.rejects(
        () => byName('git_diff').handler({ mount: 'repo', ref: '--evil' }, makeCtx()),
        /Invalid git ref/
      );
      await assert.rejects(
        () => byName('git_diff').handler({ mount: 'repo', ref: 'HEAD:.env' }, makeCtx(true)),
        /Secret Guard/
      );
      await assert.rejects(
        () => byName('git_diff').handler({ mount: 'repo', path: ':(glob)*.txt' }, makeCtx()),
        /pathspec magic/
      );
      await assert.rejects(
        () => byName('git_diff').handler({ mount: 'repo', path: '.env' }, makeCtx(true)),
        /Secret Guard/
      );

      const logRes = await byName('git_log').handler({ mount: 'repo', limit: 5 }, makeCtx());
      assert.ok(logRes.output.includes('init'));

      const showRes = await byName('git_show').handler({ mount: 'repo', ref: 'HEAD' }, makeCtx(true));
      assert.ok(showRes.output.includes('a.txt'));
      assert.ok(!showRes.output.includes('KEY=1'));
      await assert.rejects(
        () => byName('git_show').handler({ mount: 'repo', ref: '--bad' }, makeCtx()),
        /Invalid git ref/
      );
      await assert.rejects(
        () => byName('git_show').handler({ mount: 'repo', ref: 'HEAD:.env' }, makeCtx(true)),
        /Secret Guard/
      );

      const branches = await byName('git_branches').handler({ mount: 'repo' }, makeCtx());
      assert.ok(typeof branches.output === 'string');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
