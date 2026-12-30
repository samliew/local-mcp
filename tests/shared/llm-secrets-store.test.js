// @ts-check
import assert from 'node:assert/strict';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { LlmSecretsStore, maskSecret } from '../../src/shared/llm-secrets-store.js';
import { createTempDir } from '../helpers/test-utils.js';

describe('LlmSecretsStore', () => {
  it('masks secrets safely without leaking full strings', () => {
    assert.equal(maskSecret(null), null);
    assert.equal(maskSecret(''), null);
    assert.equal(maskSecret('short'), '••••••');
    assert.equal(maskSecret('sk-or-v1-1234567890abcdef'), 'sk-o...cdef');
  });

  it('persists secrets atomically, applies env precedence, and never exposes plaintext in summaries', async (t) => {
    const tmpDir = await createTempDir('lbm-secrets-', t);
    try {
      const configFile = path.join(tmpDir, 'config.json');
      /** @type {NodeJS.ProcessEnv} */
      const env = {
        GEMINI_API_KEY: 'AIzaSyEnvKey1234567890',
        OPENAI_API_KEY: '',
      };

      const store = new LlmSecretsStore(configFile, env);
      await store.load();

      await store.update({
        openrouter: 'sk-or-file-secret-9999',
        openai: 'sk-openai-file-secret-8888',
        google_ai_studio: 'AIzaSyFileShouldLoseToEnv',
      });

      const rawDisk = await readFile(configFile, 'utf8');
      const parsedDisk = JSON.parse(rawDisk);
      assert.equal(parsedDisk.agentSecrets.openrouter, 'sk-or-file-secret-9999');

      const reloaded = new LlmSecretsStore(configFile, env);
      await reloaded.load();

      assert.deepEqual(reloaded.getSecret('google_ai_studio'), {
        value: 'AIzaSyEnvKey1234567890',
        source: 'env',
      });
      assert.deepEqual(reloaded.getSecret('openrouter'), {
        value: 'sk-or-file-secret-9999',
        source: 'file',
      });
      assert.deepEqual(reloaded.getSecret('openai'), {
        value: 'sk-openai-file-secret-8888',
        source: 'file',
      });

      const summary = reloaded.getMaskedSummary();
      const serialized = JSON.stringify(summary);
      assert.equal(serialized.includes('sk-or-file-secret-9999'), false);
      assert.equal(serialized.includes('AIzaSyEnvKey1234567890'), false);
      assert.equal(summary.google_ai_studio.configured, true);
      assert.equal(summary.google_ai_studio.source, 'env');
      assert.equal(summary.openrouter.masked, 'sk-o...9999');

      // Clearing a secret removes it cleanly
      await reloaded.update({ openrouter: '' });
      assert.deepEqual(reloaded.getSecret('openrouter'), { value: null, source: 'none' });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
