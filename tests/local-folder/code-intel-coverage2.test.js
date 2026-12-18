// @ts-check
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createAstTools, extractAstOutline } from '../../src/local-folder/tools/code-intel.js';
import { createGitTools } from '../../src/local-folder/tools/git-tools.js';

describe('code-intel.js and git-tools.js coverage2', () => {
  /** @type {string} */
  let tmpDir;
  /** @type {any} */
  let mockCtx;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-ci2-'));
    await writeFile(path.join(tmpDir, 'index.js'), 'console.log("hello");\n');

    execFileSync('git', ['init'], { cwd: tmpDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpDir });
    execFileSync('git', ['add', '.'], { cwd: tmpDir });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpDir });

    await writeFile(path.join(tmpDir, 'index.js'), 'console.log("world");\n');

    mockCtx = {
      mounts: {
        resolveMount: () => ({ name: 'ws', rootPath: tmpDir }),
        resolvePath: async (/** @type {{ mount?: string, path?: string }} */ { mount, path: p }) => ({
          mount: { name: mount || 'ws', rootPath: tmpDir },
          absPath: path.join(tmpDir, p || ''),
        }),
      },
      getSecurity: () => ({ readOnly: false, secretGuardEnabled: true, shellEnabled: false }),
      snapshots: {
        record: async () => ({ id: 'snap-1' }),
      },
      recordAudit: () => {},
    };
  });

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('extractAstOutline handles TS interfaces/enums, HTML, and CSS', () => {
    const tsOutline = extractAstOutline('export interface User { id: string; }\nexport enum Role { Admin }\n', 'a.ts');
    assert.ok(tsOutline.some((s) => s.name === 'User'));
    assert.ok(tsOutline.some((s) => s.name === 'Role'));

    const htmlOutline = extractAstOutline('<div class="box"><span>hi</span></div>', 'a.html');
    assert.ok(htmlOutline.length >= 1);

    const cssOutline = extractAstOutline('.box { color: red; }', 'a.css');
    assert.ok(cssOutline.length >= 1);
  });

  it('ast_replace applies actual edits and records snapshots', async () => {
    const tools = createAstTools();
    const astReplace = tools.find((t) => t.name === 'ast_replace');
    assert.ok(astReplace);

    const res = /** @type {any} */ (
      await astReplace.handler(
        { mount: 'ws', pattern: 'console.log($ARG)', replacement: 'logger.info($ARG)', dryRun: false },
        mockCtx
      )
    );
    assert.equal(res.dryRun, false);
    assert.equal(res.filesChanged, 1);

    const updated = await readFile(path.join(tmpDir, 'index.js'), 'utf8');
    assert.ok(updated.includes('logger.info("world")'));
  });

  it('createGitTools handles status, diff, log, show, and branches', async () => {
    const tools = createGitTools();
    const map = new Map(tools.map((t) => [t.name, t]));
    /** @param {string} name */
    const getTool = (name) => {
      const t = map.get(name);
      assert.ok(t, `Missing tool ${name}`);
      return t;
    };

    const status = /** @type {any} */ (await getTool('git_status').handler({ mount: 'ws' }, mockCtx));
    assert.ok(status);

    const diff = /** @type {any} */ (await getTool('git_diff').handler({ mount: 'ws' }, mockCtx));
    assert.ok(diff);

    const log = /** @type {any} */ (await getTool('git_log').handler({ mount: 'ws', limit: 5 }, mockCtx));
    assert.ok(log);

    const show = /** @type {any} */ (await getTool('git_show').handler({ mount: 'ws', ref: 'HEAD' }, mockCtx));
    assert.ok(show);

    const branches = /** @type {any} */ (await getTool('git_branches').handler({ mount: 'ws' }, mockCtx));
    assert.ok(branches);
  });
});
