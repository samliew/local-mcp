// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { RecipeStore } from '../../src/local-browser/recipe-store.js';

describe('RecipeStore — secret-free self-healing semantic recipe cache', () => {
  it('persists, reloads, enforces LRU cap, and refuses to save raw secret values', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-recipes-'));
    try {
      const file = path.join(tmpDir, 'recipes.json');
      const store = new RecipeStore(file, 2);
      await store.load();

      // Refuses if a raw secret value leaked into steps
      const rejected = await store.saveRecipe(
        'https://billing.example.com/login',
        'Login with {{password}}',
        [{ tool: 'browser_type', match: { role: 'textbox', text: 'Password' }, arguments: { text: 'RawSecret123!' } }],
        { password: 'RawSecret123!' }
      );
      assert.equal(rejected, false);

      // Saves cleanly when only {{placeholder}} is used
      const saved = await store.saveRecipe(
        'https://billing.example.com/login',
        'Login with {{password}}',
        [{ tool: 'browser_type', match: { role: 'textbox', text: 'Password' }, arguments: { text: '{{password}}' } }],
        { password: 'RawSecret123!' }
      );
      assert.equal(saved, true);

      const diskText = await readFile(file, 'utf8');
      assert.equal(diskText.includes('RawSecret123!'), false);

      const reloaded = new RecipeStore(file, 2);
      await reloaded.load();
      const found = reloaded.find('https://billing.example.com/other', 'login with {{password}}.');
      assert.ok(found);
      assert.equal(found.steps[0].match?.text, 'Password');

      // LRU cap of 2 evicts oldest
      await reloaded.saveRecipe('https://a.example', 'task a', [{ tool: 'browser_click', arguments: {} }]);
      await reloaded.saveRecipe('https://b.example', 'task b', [{ tool: 'browser_click', arguments: {} }]);
      assert.equal(reloaded.list().length, 2);
      assert.equal(reloaded.find('https://billing.example.com', 'login with {{password}}'), null);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
