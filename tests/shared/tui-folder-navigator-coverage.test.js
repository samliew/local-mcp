// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import stripAnsi from 'strip-ansi';
import { FolderNavigatorState } from '../../src/shared/tui/views/folder-navigator.js';

test('FolderNavigatorState: render, moveUp/moveDown, enterSelected, goParent, and warning', async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'lmcp-fnav-'));
  const subA = path.join(tmpRoot, 'alpha');
  const subB = path.join(tmpRoot, 'beta');
  await fs.mkdir(subA);
  await fs.mkdir(subB);

  try {
    const nav = new FolderNavigatorState({ startDir: tmpRoot });
    assert.equal(nav.entries.length, 2);
    assert.equal(nav.selectedIdx, 0);

    nav.moveDown();
    assert.equal(nav.selectedIdx, 1);
    nav.moveDown();
    assert.equal(nav.selectedIdx, 1); // clamped at end
    nav.moveUp();
    assert.equal(nav.selectedIdx, 0);
    nav.moveUp();
    assert.equal(nav.selectedIdx, 0); // clamped at start

    nav.warning = 'Test warning';
    const rendered = stripAnsi(nav.render({ width: 80, maxRows: 5 }).join('\n'));
    assert.match(rendered, /Folder Navigator/);
    assert.match(rendered, /Blocked: Test warning/);
    assert.match(rendered, /> \[ \] alpha\//);
    assert.match(rendered, / {2}\[ \] beta\//);

    // Enter selected subdir (empty)
    await nav.openSelected();
    assert.equal(nav.currentDir, subA);
    const emptyRendered = stripAnsi(nav.render().join('\n'));
    assert.match(emptyRendered, /\(no subdirectories\)/);

    // Go back to parent
    await nav.goParent();
    assert.equal(nav.currentDir, tmpRoot);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true });
  }
});
