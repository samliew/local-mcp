// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  extractArchiveSafely,
  listArchiveEntries,
  parseTarVerboseLine,
  validateArchiveEntryPath,
} from '../../src/local-download/archive.js';

describe('archive.js coverage', () => {
  /** @type {string} */
  let tmpDir;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-arch-cov-'));
  });

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('listArchiveEntries and extractArchiveSafely reject unsupported formats and missing files', async () => {
    const badFile = path.join(tmpDir, 'file.unknown');
    await writeFile(badFile, 'hello');

    await assert.rejects(() => listArchiveEntries(badFile), /unsupported|format/i);
    await assert.rejects(() => extractArchiveSafely(badFile, tmpDir), /unsupported|format/i);
    await assert.rejects(() => listArchiveEntries(path.join(tmpDir, 'missing.zip')));
  });

  it('validateArchiveEntryPath and parseTarVerboseLine cover edge cases', () => {
    assert.equal(validateArchiveEntryPath('').safe, false);
    assert.equal(validateArchiveEntryPath('C:\\evil.txt').safe, false);
    assert.equal(validateArchiveEntryPath('a\\b\\c.txt').safe, true);

    assert.equal(parseTarVerboseLine(''), null);
    const dirEntry = parseTarVerboseLine('drwxr-xr-x 0/0 0 2025-01-01 12:00 mydir/');
    assert.ok(dirEntry);
    assert.equal(dirEntry.type, 'directory');

    const linkEntry = parseTarVerboseLine('lrwxrwxrwx 0/0 0 2025-01-01 12:00 link -> target');
    assert.ok(linkEntry);
    assert.equal(linkEntry.type, 'symlink');
  });
});
