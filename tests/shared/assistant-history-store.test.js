// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { describe, it } from 'node:test';
import { AssistantHistoryStore } from '../../src/shared/assistant-history-store.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('AssistantHistoryStore', () => {
  it('persists entries atomically with 0o600 permissions and reloads them', async () => {
    const dir = await createTempDir('lmcp-asst-hist-');
    const store = new AssistantHistoryStore(dir);
    await store.append({ role: 'user', content: 'Hello assistant' });
    await store.append({
      role: 'assistant',
      content: 'Hi operator!',
      provider: 'ollama',
      model: 'qwen2.5',
      kind: 'local',
      proposals: [
        {
          actionId: 'act_1',
          tool: 'restart_service',
          summary: 'Restart browser',
          risk: 'normal',
          requiresMaintenance: false,
          status: 'pending',
        },
      ],
    });

    if (process.platform !== 'win32') {
      const st = await fs.stat(store.getFilePath());
      assert.equal(st.mode & 0o777, 0o600);
    }

    const updated = await store.updateProposalStatus('act_1', 'executed', 'Restarted browser');
    assert.equal(updated, true);

    const reloaded = new AssistantHistoryStore(dir);
    const entries = await reloaded.load();
    assert.equal(entries.length, 2);
    assert.equal(entries[0].content, 'Hello assistant');
    assert.equal(entries[1].proposals?.[0].status, 'executed');
    assert.equal(entries[1].proposals?.[0].resultSummary, 'Restarted browser');

    const recent = reloaded.getRecentForLlm(4);
    assert.equal(recent.length, 2);
    assert.equal(recent[1].role, 'assistant');
  });

  it('enforces maxEntries and maxBytes caps and supports clear()', async () => {
    const dir = await createTempDir('lmcp-asst-cap-');
    const store = new AssistantHistoryStore(dir, { maxEntries: 4, maxBytes: 4096 });
    for (let i = 0; i < 8; i++) {
      await store.append({ role: i % 2 === 0 ? 'user' : 'assistant', content: `msg-${i}` });
    }
    const entries = store.getEntries();
    assert.equal(entries.length, 4);
    assert.equal(entries[0].content, 'msg-4');

    await store.clear();
    assert.equal(store.getEntries().length, 0);
  });

  it('recovers _writeQueue after a transient persistence failure', async () => {
    const dir = await createTempDir('lmcp-asst-recover-');
    const store = new AssistantHistoryStore(dir, { maxEntries: 10, maxBytes: 8192 });
    const origDir = /** @type {any} */ (store)._dataDir;
    const origFile = /** @type {any} */ (store)._filePath;
    // Force a single transient failure by pointing _filePath at a non-existent nested dir under a file.
    /** @type {any} */ (store)._filePath = `${dir}/nonexistent-subdir/history.json`;
    await assert.rejects(() => store.append({ role: 'user', content: 'fails once' }));

    /** @type {any} */ (store)._dataDir = origDir;
    /** @type {any} */ (store)._filePath = origFile;
    await store.append({ role: 'assistant', content: 'succeeds after transient error' });
    assert.equal(store.getEntries().at(-1)?.content, 'succeeds after transient error');
  });
});
