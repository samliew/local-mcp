// @ts-check
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { destroyWorkerPool, runCpuTask } from '../../src/shared/worker-pool.js';

describe('worker-pool edge and error handling', () => {
  after(async () => {
    await destroyWorkerPool();
  });

  it('rejects unknown worker task names cleanly', async () => {
    await assert.rejects(
      () => runCpuTask(/** @type {any} */ ('__nonexistent_task__'), {}),
      /unknown|unsupported|task/i
    );
  });

  it('destroys pool cleanly when called multiple times', async () => {
    await runCpuTask('computeDiff', { fileName: 'x.js', oldText: 'a\n', newText: 'b\n' });
    await destroyWorkerPool();
    await destroyWorkerPool();
    // Pool transparently recreates on subsequent task
    const diff = await runCpuTask('computeDiff', { fileName: 'y.js', oldText: '1\n', newText: '2\n' });
    assert.ok(String(diff).includes('+2'));
  });
});
