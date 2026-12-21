// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createTwoFilesPatch } from 'diff';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { SnapshotStore } from '../../src/local-folder/snapshot-store.js';
import { createFsTools } from '../../src/local-folder/tools/fs-tools.js';

describe('Local Folder write approval diff previews', () => {
  /** @type {string} */
  let tmpDir;
  /** @type {MountManager} */
  let mounts;
  /** @type {SnapshotStore} */
  let snapshots;
  /** @type {Map<string, import('../../src/shared/mcp-service-base.js').McpToolEntry>} */
  let tools;

  beforeEach(async () => {
    tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-diff-approval-')));
    mounts = new MountManager([
      { name: 'ws', rootPath: tmpDir, readOnly: false, addedAt: new Date().toISOString() },
    ]);
    snapshots = new SnapshotStore({ dbPath: null });
    tools = new Map(createFsTools().map((t) => [t.name, t]));
  });

  afterEach(async () => {
    snapshots.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  /**
   * @param {ApprovalQueue} queue
   * @param {boolean} requireWriteApproval
   */
  function makeCtx(queue, requireWriteApproval) {
    return {
      mounts,
      snapshots,
      getSecurity: () => ({
        readOnly: false,
        shellEnabled: false,
        secretGuardEnabled: true,
        requireWriteApproval,
      }),
      /**
       * @param {string} toolName
       * @param {string | null} argsSummary
       * @param {{ scopeKey?: string, grantable?: boolean, preview?: import('../../src/shared/approval-queue.js').ApprovalPreview | null }} [opts]
       */
      requestApproval: (toolName, argsSummary, opts = {}) =>
        queue.requestApproval({
          toolName,
          argsSummary,
          clientIp: '127.0.0.1',
          timeoutMs: 5_000,
          scopeKey: opts.scopeKey,
          grantable: opts.grantable,
          preview: opts.preview ?? null,
        }),
    };
  }

  it('enqueues a diff preview on write_file and blocks disk write when denied', async () => {
    const filePath = path.join(tmpDir, 'hello.js');
    await writeFile(filePath, 'const a = 1;\n', 'utf8');

    const queue = new ApprovalQueue();
    /** @type {import('../../src/shared/approval-queue.js').PendingApprovalSnapshot[]} */
    const capturedList = [];
    queue.on('requested', (snap) => {
      capturedList.push(snap);
      queue.decide(snap.id, false, 'Not now');
    });

    const writeTool = tools.get('write_file');
    assert.ok(writeTool);
    await assert.rejects(
      () => writeTool.handler({ mount: 'ws', path: 'hello.js', content: 'const a = 2;\n' }, makeCtx(queue, true)),
      /Operator denied write_file: Not now/
    );

    assert.equal(capturedList.length, 1);
    const captured = capturedList[0];
    assert.equal(captured.preview?.kind, 'diff');
    assert.equal(captured.preview?.filePath, 'ws/hello.js');
    assert.match(captured.preview?.unifiedDiff || '', /-const a = 1;/);
    assert.match(captured.preview?.unifiedDiff || '', /\+const a = 2;/);
    assert.equal(await readFile(filePath, 'utf8'), 'const a = 1;\n');
  });

  it('applies edit_file and apply_patch after operator approves the diff preview', async () => {
    const filePath = path.join(tmpDir, 'app.js');
    await writeFile(filePath, 'export const version = 1;\n', 'utf8');

    const queue = new ApprovalQueue();
    /** @type {Array<import('../../src/shared/approval-queue.js').PendingApprovalSnapshot>} */
    const seen = [];
    queue.on('requested', (snap) => {
      seen.push(snap);
      queue.decide(snap.id, true);
    });

    const editTool = tools.get('edit_file');
    assert.ok(editTool);
    const editRes = /** @type {{ ok?: boolean }} */ (
      await editTool.handler(
        { mount: 'ws', path: 'app.js', oldText: 'version = 1', newText: 'version = 2' },
        makeCtx(queue, true)
      )
    );
    assert.equal(editRes.ok, true);
    assert.equal(await readFile(filePath, 'utf8'), 'export const version = 2;\n');
    assert.equal(seen.length, 1);
    assert.equal(seen[0].toolName, 'edit_file');
    assert.equal(seen[0].preview?.kind, 'diff');
    assert.match(seen[0].preview?.unifiedDiff || '', /\+export const version = 2;/);

    const patchTool = tools.get('apply_patch');
    assert.ok(patchTool);
    const patch = createTwoFilesPatch('app.js', 'app.js', 'export const version = 2;\n', 'export const version = 3;\n');
    const patchRes = /** @type {{ ok?: boolean }} */ (
      await patchTool.handler({ mount: 'ws', path: 'app.js', patch }, makeCtx(queue, true))
    );
    assert.equal(patchRes.ok, true);
    assert.equal(await readFile(filePath, 'utf8'), 'export const version = 3;\n');
    assert.equal(seen.length, 2);
    assert.equal(seen[1].toolName, 'apply_patch');
    assert.equal(seen[1].preview?.kind, 'diff');
    assert.match(seen[1].preview?.unifiedDiff || '', /\+export const version = 3;/);
  });

  it('writes directly without queueing approval when requireWriteApproval is false', async () => {
    const queue = new ApprovalQueue();
    let requestedCount = 0;
    queue.on('requested', () => {
      requestedCount += 1;
    });

    const writeTool = tools.get('write_file');
    assert.ok(writeTool);
    const res = /** @type {{ ok?: boolean }} */ (
      await writeTool.handler({ mount: 'ws', path: 'direct.txt', content: 'ok\n' }, makeCtx(queue, false))
    );
    assert.equal(res.ok, true);
    assert.equal(requestedCount, 0);
    assert.equal(await readFile(path.join(tmpDir, 'direct.txt'), 'utf8'), 'ok\n');
  });
});
