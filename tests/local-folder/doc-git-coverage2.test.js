// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createDocTools } from '../../src/local-folder/tools/doc-tools.js';
import { createGitTools } from '../../src/local-folder/tools/git-tools.js';

describe('doc-tools.js and git-tools.js coverage2', () => {
  /** @type {string} */
  let tmpDir;
  /** @type {any} */
  let mockCtx;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-dg2-'));
    await writeFile(path.join(tmpDir, 'notes.md'), '# Heading\nSome text\n');

    mockCtx = {
      mounts: {
        resolveMount: () => ({ name: 'ws', rootPath: tmpDir }),
        resolvePath: async (/** @type {{ mount?: string, path?: string }} */ { mount, path: p }) => ({
          mount: { name: mount || 'ws', rootPath: tmpDir },
          absPath: path.join(tmpDir, p || ''),
        }),
      },
      getSecurity: () => ({ readOnly: false, secretGuardEnabled: true, shellEnabled: false }),
      recordAudit: () => {},
    };
  });

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('read_document reads markdown and rejects missing files, and git_status handles non-git dir', async () => {
    const docTools = createDocTools();
    const readDoc = docTools.find((t) => t.name === 'read_document');
    assert.ok(readDoc);

    const res = /** @type {any} */ (await readDoc.handler({ mount: 'ws', path: 'notes.md' }, mockCtx));
    assert.ok(res.text.includes('Heading'));

    await assert.rejects(() => readDoc.handler({ mount: 'ws', path: 'missing.md' }, mockCtx));

    const gitTools = createGitTools();
    const gitStatus = gitTools.find((t) => t.name === 'git_status');
    assert.ok(gitStatus);

    await assert.rejects(() => gitStatus.handler({ mount: 'ws' }, mockCtx));
  });
});
