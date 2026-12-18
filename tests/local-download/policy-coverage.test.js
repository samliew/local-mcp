// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  resolveAllowedDownloadDir,
  resolveAllowedDownloadFile,
  resolveAllowedDownloadRoots,
} from '../../src/local-download/policy.js';

describe('policy.js coverage', () => {
  /** @type {string} */
  let tmpDir;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-pol-cov-'));
    await writeFile(path.join(tmpDir, 'item.bin'), 'data');
  });

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('resolveAllowedDownloadRoots, resolveAllowedDownloadDir, and resolveAllowedDownloadFile enforce containment', async () => {
    const settings = { defaultDownloadDir: tmpDir, allowedDownloadDirs: [tmpDir] };
    const rootsInfo = resolveAllowedDownloadRoots(settings);
    assert.ok(rootsInfo.roots.length >= 1);

    const dirRes = resolveAllowedDownloadDir(tmpDir, settings);
    assert.equal(dirRes.ok, true);

    const outsideRes = resolveAllowedDownloadDir(path.join(tmpDir, '..', 'outside'), settings);
    assert.equal(outsideRes.ok, false);

    const fileRes = resolveAllowedDownloadFile(path.join(tmpDir, 'item.bin'), settings);
    assert.equal(fileRes.ok, true);
  });
});
