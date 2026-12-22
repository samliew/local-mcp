// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { createDocTools } from '../../src/local-folder/tools/doc-tools.js';

describe('local-folder doc-tools branch coverage', () => {
  it('covers read_document Secret Guard, directory rejection, plain text reading/truncation, and aborted signal', async () => {
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-doctools-')));
    try {
      await writeFile(path.join(tmpDir, '.env'), 'SECRET=1\n', 'utf8');
      await mkdir(path.join(tmpDir, 'subdir'), { recursive: true });
      await writeFile(path.join(tmpDir, 'notes.md'), 'Hello world!\n'.repeat(50), 'utf8');
      await writeFile(path.join(tmpDir, 'sample.docx'), 'not-a-real-docx', 'utf8');

      const mounts = new MountManager();
      const mount = await mounts.addMount(tmpDir, { readOnly: false });
      const readDoc = createDocTools()[0];
      const ctx = {
        mounts,
        getSecurity: () => ({ secretGuardEnabled: true }),
      };

      // Secret Guard block
      await assert.rejects(() => readDoc.handler({ mount: mount.name, path: '.env' }, ctx), /Secret Guard/);

      // Directory rejection
      await assert.rejects(() => readDoc.handler({ mount: mount.name, path: 'subdir' }, ctx), /not a file/);

      // Plain text / Markdown with truncation
      const mdRes = /** @type {any} */ (
        await readDoc.handler({ mount: mount.name, path: 'notes.md', maxChars: 200 }, ctx)
      );
      assert.equal(mdRes.truncated, true);
      assert.ok(mdRes.text.length <= 200);

      // Aborted signal on Office document
      const ac = new AbortController();
      ac.abort();
      await assert.rejects(
        () => readDoc.handler({ mount: mount.name, path: 'sample.docx' }, { ...ctx, signal: ac.signal }),
        /Request cancelled/
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
