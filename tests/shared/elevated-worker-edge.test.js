// @ts-check
import assert from 'node:assert/strict';
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import {
  createWin32KillOnCloseJob,
  defaultIsParentAlive,
  isValidWorkerPipeName,
  readAndUnlinkBootstrap,
  splitBoundedChunks,
} from '../../src/shared/elevated-worker.js';

describe('elevated-worker helper validation and edge cases', () => {
  it('validates win32 pipe names and posix socket paths strictly', () => {
    const hex = 'a'.repeat(32);
    assert.equal(isValidWorkerPipeName(`\\\\.\\pipe\\local-mcp-elevated-${hex}`, 'win32'), true);
    assert.equal(isValidWorkerPipeName('\\\\.\\pipe\\evil-pipe', 'win32'), false);
    assert.equal(isValidWorkerPipeName('', 'win32'), false);

    assert.equal(isValidWorkerPipeName(`/tmp/local-mcp-elevated-${hex}.sock`, 'linux'), true);
    assert.equal(isValidWorkerPipeName('/tmp/not-matching.sock', 'linux'), false);
    assert.equal(isValidWorkerPipeName('/tmp/evil\0.sock', 'linux'), false);
  });

  it('handles defaultIsParentAlive for valid, current, and invalid pids', () => {
    assert.equal(defaultIsParentAlive(99999999), false);
    assert.equal(defaultIsParentAlive(process.pid), true);
  });

  it('returns a no-op job handle from createWin32KillOnCloseJob on non-win32 platforms', async () => {
    const job = await createWin32KillOnCloseJob(async () => {
      throw new Error('should not be called');
    }, 'linux');
    assert.equal(typeof job.assignPid, 'function');
    assert.equal(typeof job.close, 'function');
    job.assignPid(process.pid);
    job.close();
  });

  it('splits multibyte UTF-8 text into byte-bounded chunks without corrupting characters', () => {
    const text = 'hello 😀 world 🚀 test';
    const chunks = splitBoundedChunks(text, 8);
    assert.ok(chunks.length > 1);
    assert.equal(chunks.join(''), text);
    for (const chunk of chunks) {
      assert.ok(Buffer.byteLength(chunk, 'utf8') <= 8);
    }
    assert.deepEqual(splitBoundedChunks('', 16), []);
  });

  it('readAndUnlinkBootstrap rejects missing or malformed bootstrap files', async (t) => {
    const dir = await createTempDir('lmcp-ew-boot-', t);
    await assert.rejects(() => readAndUnlinkBootstrap(path.join(dir, 'missing.json')));

    const badFile = path.join(dir, 'bad.json');
    await writeFile(badFile, '{not valid json', 'utf8');
    await assert.rejects(() => readAndUnlinkBootstrap(badFile));
  });
});
