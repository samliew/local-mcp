// @ts-check
import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it, after, before } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import {
  RecipeStore,
  buildRecipeKey,
  exportTraceAsAutomationYaml,
  exportTraceAsRecipe,
  normalizeRecipeDomain,
} from '../../src/local-browser/recipe-store.js';
import { parseWorkflowDocument, validateWorkflowDefinition } from '../../src/local-automation/schema.js';

describe('RecipeStore — secret-free self-healing semantic recipe cache', () => {
  it('persists, reloads, enforces LRU cap, and refuses to save raw secret values', async (t) => {
    const tmpDir = await createTempDir('lbm-recipes-', t);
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

      // Refuses if taskText contains inline credentials
      const rejectedInline = await store.saveRecipe(
        'https://billing.example.com/login',
        'Login with password=MyPlainPassword99',
        [{ tool: 'browser_click', arguments: {} }]
      );
      assert.equal(rejectedInline, false);

      // Deep clones nested step arguments on saveRecipe() and find()
      const nestedInput = [
        {
          tool: 'browser_fill_form',
          arguments: { fields: [{ name: 'Email', value: 'user@example.com' }] },
        },
      ];
      const savedNested = await store.saveRecipe('https://nested.example', 'fill email form', nestedInput);
      assert.equal(savedNested, true);
      nestedInput[0].arguments.fields[0].value = 'mutated-caller';
      const fetched = store.find('https://nested.example', 'fill email form');
      assert.ok(fetched);
      const fields = /** @type {Array<{ name: string, value: string }>} */ (fetched.steps[0].arguments.fields);
      assert.equal(fields[0].value, 'user@example.com');
      fields[0].value = 'mutated-returned';
      const fetchedAgain = store.find('https://nested.example', 'fill email form');
      assert.ok(fetchedAgain);
      const fieldsAgain = /** @type {Array<{ name: string, value: string }>} */ (
        fetchedAgain.steps[0].arguments.fields
      );
      assert.equal(fieldsAgain[0].value, 'user@example.com');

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

      // LRU cap of 2 evicts oldest entries (nested.example and billing.example.com)
      await reloaded.saveRecipe('https://a.example', 'task a', [{ tool: 'browser_click', arguments: {} }]);
      await reloaded.saveRecipe('https://b.example', 'task b', [{ tool: 'browser_click', arguments: {} }]);
      assert.equal(reloaded.list().length, 2);
      assert.equal(reloaded.find('https://billing.example.com', 'login with {{password}}'), null);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('RecipeStore branch coverage', () => {
  /** @type {string} */
  let tmpDir;

  before(async () => {
    tmpDir = await createTempDir('lmcp-recipe-branches-');
  });

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('normalises domains and builds keys across edge cases', () => {
    assert.equal(normalizeRecipeDomain(null), '*');
    assert.equal(normalizeRecipeDomain(undefined), '*');
    assert.equal(normalizeRecipeDomain('   '), '*');
    assert.equal(normalizeRecipeDomain('*'), '*');
    assert.equal(normalizeRecipeDomain('Example.COM.'), 'example.com');
    assert.equal(normalizeRecipeDomain('https://Sub.Example.COM/foo?bar=1'), 'sub.example.com');
    assert.equal(normalizeRecipeDomain('http://[invalid-host'), '*');

    const built = buildRecipeKey('https://app.example.com/dash', '  Click   Submit!!! ');
    assert.equal(built.domain, 'app.example.com');
    assert.equal(built.taskNormalized, 'click submit');
    assert.equal(built.key, 'app.example.com::click submit');

    const emptyTask = buildRecipeKey('*', '');
    assert.equal(emptyTask.taskNormalized, '');
  });

  it('handles ENOENT, invalid JSON, non-array JSON, and malformed items on load()', async () => {
    const missingFile = path.join(tmpDir, 'does-not-exist.json');
    const store1 = new RecipeStore(missingFile);
    await store1.load();
    assert.deepEqual(store1.list(), []);

    const corruptFile = path.join(tmpDir, 'corrupt.json');
    await writeFile(corruptFile, '{not-json', 'utf8');
    const store2 = new RecipeStore(corruptFile);
    await store2.load();
    assert.deepEqual(store2.list(), []);

    const nonArrayFile = path.join(tmpDir, 'obj.json');
    await writeFile(nonArrayFile, JSON.stringify({ key: 'a' }), 'utf8');
    const store3 = new RecipeStore(nonArrayFile);
    await store3.load();
    assert.deepEqual(store3.list(), []);

    const mixedFile = path.join(tmpDir, 'mixed.json');
    await writeFile(
      mixedFile,
      JSON.stringify([
        null,
        'string-entry',
        { key: 123, steps: [{ tool: 'click', arguments: {} }] },
        { key: 'a::b', steps: [] },
        {
          key: 'example.com::open menu',
          domain: 'example.com',
          taskNormalized: 'open menu',
          steps: [{ tool: 'browser_click', arguments: { ref: 'e1' } }],
          hits: 2,
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ]),
      'utf8'
    );
    const store4 = new RecipeStore(mixedFile);
    await store4.load();
    assert.equal(store4.list().length, 1);
    assert.equal(store4.find('example.com', 'open menu')?.hits, 2);
    assert.equal(store4.find('example.com', 'unknown'), null);
  });

  it('rejects empty/oversized steps, inline credentials, raw/encoded secrets, and empty task', async () => {
    const file = path.join(tmpDir, 'guard.json');
    const store = new RecipeStore(file, 2);

    assert.equal(await store.saveRecipe('example.com', 'task', []), false);
    const tooMany = Array.from({ length: 31 }, (_, i) => ({ tool: `t${i}`, arguments: {} }));
    assert.equal(await store.saveRecipe('example.com', 'task', tooMany), false);

    // Inline credential in taskText
    assert.equal(
      await store.saveRecipe('example.com', 'open https://alice:s3cr3t@example.com', [{ tool: 'go', arguments: {} }]),
      false
    );
    // Inline credential in urlOrDomain
    assert.equal(
      await store.saveRecipe('https://alice:s3cr3t@example.com', 'open page', [{ tool: 'go', arguments: {} }]),
      false
    );
    // Inline credential in steps
    assert.equal(
      await store.saveRecipe('example.com', 'open page', [
        { tool: 'navigate', arguments: { url: 'https://alice:s3cr3t@example.com/home' } },
      ]),
      false
    );

    // Raw secret in taskText
    assert.equal(
      await store.saveRecipe('example.com', 'type MySecretPass!', [{ tool: 'type', arguments: {} }], {
        pwd: 'MySecretPass!',
      }),
      false
    );
    // Raw secret in urlOrDomain
    assert.equal(
      await store.saveRecipe('https://example.com/?tok=MySecretPass!', 'open page', [{ tool: 'go', arguments: {} }], {
        pwd: 'MySecretPass!',
      }),
      false
    );
    // URL-encoded secret inside nested array/object in steps
    assert.equal(
      await store.saveRecipe(
        'example.com',
        'submit form',
        [{ tool: 'type', arguments: { items: [{ text: `val=${encodeURIComponent('s3cr3t/value')}` }] } }],
        { pwd: 's3cr3t/value', tiny: 'x' }
      ),
      false
    );
    // Empty normalized task
    assert.equal(await store.saveRecipe('example.com', '   ...  ', [{ tool: 'go', arguments: {} }]), false);
  });

  it('persists optional/waitMs/match fields, updates hits, enforces LRU eviction, and supports recordHit/delete/clear', async () => {
    const file = path.join(tmpDir, 'lru.json');
    const store = new RecipeStore(file, 2);

    const saved1 = await store.saveRecipe(
      'example.com',
      'first task',
      [
        {
          tool: 'browser_click',
          arguments: { ref: 'e1' },
          match: { role: 'button', name: 'Save' },
          optional: true,
          waitMs: 250,
        },
      ],
      { singleCharIgnored: 'a' }
    );
    assert.equal(saved1, true);

    // Updating existing recipe increments hits.
    const saved1Again = await store.saveRecipe('example.com', 'first task', [
      { tool: 'browser_click', arguments: { ref: 'e2' } },
    ]);
    assert.equal(saved1Again, true);
    assert.equal(store.find('example.com', 'first task')?.hits, 2);

    // Save two more recipes to trigger maxRecipes=2 LRU eviction.
    await store.saveRecipe('example.com', 'second task', [{ tool: 't2', arguments: {} }]);
    await store.saveRecipe('example.com', 'third task', [{ tool: 't3', arguments: {} }]);
    assert.equal(store.list().length, 2);
    assert.equal(store.find('example.com', 'first task'), null);

    // recordHit on missing vs existing
    await store.recordHit('missing::key');
    await store.recordHit('example.com::second task');
    assert.equal(store.find('example.com', 'second task')?.hits, 2);

    // deleteRecipe on missing vs existing
    assert.equal(await store.deleteRecipe('missing::key'), false);
    assert.equal(await store.deleteRecipe('example.com::second task'), true);
    assert.equal(store.list().length, 1);

    // clear()
    await store.clear();
    assert.deepEqual(store.list(), []);
  });

  it('exports traces to parameterized recipes and valid Automation YAML, and round-trips exportAll/importAll', async (t) => {
    const dir = await createTempDir('lbm-export-', t);
    const store = new RecipeStore(path.join(dir, 'recipes.json'));
    await store.load();

    const trace = {
      traceId: 'tr_abc123',
      task: 'Search docs for {{query}}',
      startUrl: 'https://docs.example.com/start',
      status: 'completed',
      createdAt: new Date().toISOString(),
      steps: [
        {
          tool: 'browser_navigate',
          arguments: { url: 'https://docs.example.com/start' },
          urlPattern: 'https://docs.example.com/start*',
        },
        {
          tool: 'browser_type',
          arguments: { text: '{{query}}' },
          match: { role: 'textbox', text: 'Search' },
          waitMs: 1500,
        },
        {
          tool: 'browser_type',
          arguments: { text: '{{api_token}}' },
          match: { role: 'textbox', text: 'API Token' },
          waitMs: 1500,
        },
      ],
    };

    const exported = await exportTraceAsRecipe(trace, {
      name: 'Search Docs Recipe',
      defaultParams: { query: 'getting-started' },
      recipeStore: store,
      recipesDir: dir,
    });
    assert.equal(exported.id, 'search-docs-recipe');
    assert.equal(exported.savedToStore, true);
    assert.ok(exported.filePath && exported.filePath.includes(path.join('browser-recipes', 'search-docs-recipe.json')));
    assert.equal(
      /** @type {Record<string, unknown>} */ (exported.batchSteps[1].args).text,
      '{{query:getting-started}}'
    );
    assert.equal(/** @type {Record<string, unknown>} */ (exported.batchSteps[2].args).text, '{{api_token}}');
    const diskJson = JSON.parse(await readFile(exported.filePath, 'utf8'));
    assert.equal(diskJson.id, 'search-docs-recipe');
    assert.equal(diskJson.steps.length, 3);

    // Refuses raw secrets & inline credentials
    await assert.rejects(
      () =>
        exportTraceAsRecipe(
          {
            ...trace,
            steps: [{ tool: 'browser_type', arguments: { text: 'TopSecret99!' } }],
          },
          { secrets: { token: 'TopSecret99!' } }
        ),
      /raw secret/i
    );
    await assert.rejects(
      () =>
        exportTraceAsRecipe({
          ...trace,
          steps: [{ tool: 'browser_navigate', arguments: { url: 'https://user:pass@example.com/' } }],
        }),
      /inline credentials/i
    );

    // Automation YAML validates against Local Automation schema
    const yamlOut = exportTraceAsAutomationYaml(trace, { id: 'search-docs-wf', name: 'Search Docs' });
    const parsed = parseWorkflowDocument(yamlOut.yaml);
    const validated = validateWorkflowDefinition(parsed);
    assert.equal(validated.id, 'search-docs-wf');
    assert.equal(validated.steps.length, 3);
    assert.deepEqual(validated.steps[1].dependsOn, ['step_1']);

    // Backup/restore round-trip skips malformed and credential-bearing entries
    const backup = store.exportAll();
    assert.equal(backup.length, 1);
    const restoredStore = new RecipeStore(path.join(dir, 'restored.json'));
    const importedCount = await restoredStore.importAll([
      ...backup,
      { key: 'bad::missing-steps' },
      { key: 'bad::creds', steps: [{ tool: 'browser_navigate', arguments: { url: 'https://a:b@example.com' } }] },
    ]);
    assert.equal(importedCount, 1);
    assert.equal(restoredStore.list().length, 1);
    assert.equal(restoredStore.list()[0].key, backup[0].key);
  });
});
