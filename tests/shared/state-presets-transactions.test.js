// @ts-check
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { RecipeStore } from '../../src/local-browser/recipe-store.js';
import { executeBrowserStateRecipeTool } from '../../src/local-browser/state-recipe-tools.js';
import { LocalDbService } from '../../src/local-db/service.js';
import { SettingsStore } from '../../src/shared/settings-store.js';
import { LocalTerminalService } from '../../src/local-terminal/service.js';
import { createTempDir } from '../helpers/test-utils.js';

const AUTO_APPROVE = /** @type {any} */ ({ requestApproval: async () => ({ approved: true }) });

test('Phase 6: local-browser state & recipe tools enforce PROFILE_NAME_RE and block remote secret export', async (t) => {
  const dir = await createTempDir('lmcp-p6-browser-', t);
  try {
    const recipeStore = new RecipeStore(path.join(dir, 'recipes.json'));
    await recipeStore.saveRecipe('https://example.com/login', 'Click sign in', [
      { tool: 'browser_click', arguments: { ref: 'e1' } },
    ]);

    const saveRes = await executeBrowserStateRecipeTool(
      'browser_state_save',
      {
        name: 'work-auth',
        state: {
          cookies: [{ name: 'sid', value: 'super-secret', domain: 'example.com' }],
          origins: [{ origin: 'https://example.com', localStorage: [{ name: 'k', value: 'v' }] }],
        },
      },
      { dataDir: dir, requestApproval: async () => ({ approved: true }) }
    );
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.cookieCount, 1);

    const listRes = await executeBrowserStateRecipeTool('browser_state_list', {}, { dataDir: dir });
    assert.equal(listRes.count, 1);

    // Default export is redacted
    const redactedExport = await executeBrowserStateRecipeTool(
      'browser_state_export',
      { name: 'work-auth' },
      { dataDir: dir, isRemoteClient: true }
    );
    assert.equal(redactedExport.redacted, true);
    assert.equal('state' in redactedExport, false);

    // Remote secret export is blocked
    await assert.rejects(
      () =>
        executeBrowserStateRecipeTool(
          'browser_state_export',
          { name: 'work-auth', include_secrets: true },
          { dataDir: dir, isRemoteClient: true }
        ),
      /blocked for remote AI/i
    );

    // Invalid profile name rejected
    await assert.rejects(
      () => executeBrowserStateRecipeTool('browser_state_save', { name: '../evil' }, { dataDir: dir }),
      /Invalid storage state name/
    );

    // Recipe list + delete
    const recipes = await executeBrowserStateRecipeTool('browser_recipe_list', {}, { dataDir: dir, recipeStore });
    assert.equal(recipes.count, 1);
    const key = /** @type {any[]} */ (recipes.recipes)[0].key;
    const del = await executeBrowserStateRecipeTool(
      'browser_recipe_delete',
      { key },
      { dataDir: dir, recipeStore, requestApproval: async () => ({ approved: true }) }
    );
    assert.equal(del.deleted, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 6: local-terminal preset CRUD, scrollback search redaction & asciicast export', async () => {
  const svc = new LocalTerminalService({
    presets: [{ id: 'p1', name: 'Greet', command: 'echo', args: ['hello {{who:world}}'] }],
    approvalQueue: AUTO_APPROVE,
    approvalRequired: false,
  });
  await svc.start();
  try {
    const auth = { scopes: ['terminal:read', 'terminal:write'], isLocalhost: true };
    const listed = /** @type {any} */ (await svc.callTool('terminal_list_presets', {}, auth));
    assert.equal(listed.count, 1);
    assert.equal(listed.presets[0].params[0].name, 'who');

    // Create a mock session buffer entry by stubbing readOutput on pty
    const origRead = svc.pty.readSession.bind(svc.pty);
    svc.pty.readSession = /** @type {any} */ (
      () => ({
        output: 'boot ok\nAuthorization: Bearer sk-secret1234567890abcdef\ndone\n',
        nextOffset: 60,
      })
    );
    try {
      const search = /** @type {any} */ (
        await svc.callTool('terminal_search_scrollback', { session_id: 's1', query: 'Bearer' }, auth)
      );
      assert.equal(search.matchCount, 1);
      assert.doesNotMatch(search.matches[0].text, /sk-secret1234567890abcdef/);

      const cast = /** @type {any} */ (
        await svc.callTool('terminal_export_transcript', { session_id: 's1', format: 'asciicast' }, auth)
      );
      const firstLine = JSON.parse(cast.transcript.split('\n')[0]);
      assert.equal(firstLine.version, 2);
      assert.doesNotMatch(cast.transcript, /sk-secret1234567890abcdef/);
    } finally {
      svc.pty.readSession = origRead;
    }

    const del = /** @type {any} */ (await svc.callTool('terminal_delete_preset', { preset_id: 'p1' }, auth));
    assert.equal(del.deleted, true);
    const after = /** @type {any} */ (await svc.callTool('terminal_list_presets', {}, auth));
    assert.equal(after.count, 0);
  } finally {
    await svc.stop();
  }
});

test('Phase 6: local-db transaction commit/rollback, saved queries & Mermaid schema ER diff', async (t) => {
  const dir = await createTempDir('lmcp-p6-db-', t);
  try {
    const dbFile = path.join(dir, 'test.sqlite');
    const db = new DatabaseSync(dbFile);
    db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL);');
    db.close();

    const settingsStore = new SettingsStore(path.join(dir, 'settings.json'));
    const svc = new LocalDbService({
      enabled: true,
      settingsStore,
      approvalQueue: AUTO_APPROVE,
    });
    await svc.start();
    const auth = { scopes: ['db:read', 'db:write'], isLocalhost: true };
    const added = /** @type {any} */ (
      await svc.callTool(
        'db_connection_add',
        { id: 'main', name: 'Main SQLite', driver: 'sqlite', file_path: dbFile, allow_writes: true },
        auth
      )
    );
    assert.equal(added.ok, true);

    // Commit transaction
    const txOk = /** @type {any} */ (
      await svc.callTool(
        'db_transaction',
        {
          connection_id: 'main',
          statements: [
            { sql: 'INSERT INTO items (id, name) VALUES (?, ?)', params: [1, 'alpha'] },
            { sql: 'INSERT INTO items (id, name) VALUES (?, ?)', params: [2, 'beta'] },
          ],
        },
        auth
      )
    );
    assert.equal(txOk.committed, true);
    assert.equal(txOk.statementCount, 2);

    // Mid-transaction failure rolls back completely
    await assert.rejects(() =>
      svc.callTool(
        'db_transaction',
        {
          connection_id: 'main',
          statements: [
            { sql: 'INSERT INTO items (id, name) VALUES (?, ?)', params: [3, 'gamma'] },
            { sql: 'INSERT INTO items (id, name) VALUES (?, ?)', params: [4, 'alpha'] }, // UNIQUE violation
          ],
        },
        auth
      )
    );

    // Saved query round-trip verifies gamma was rolled back (only 2 rows)
    const saved = /** @type {any} */ (
      await svc.callTool(
        'db_saved_query_save',
        { id: 'count-items', connection_id: 'main', name: 'Count', sql: 'SELECT COUNT(*) AS cnt FROM items' },
        auth
      )
    );
    assert.equal(saved.ok, true);
    const ran = /** @type {any} */ (await svc.callTool('db_saved_query_run', { id: 'count-items' }, auth));
    assert.equal(ran.rows[0].cnt, 2);

    // Schema diff / Mermaid ER diagram
    const er = /** @type {any} */ (await svc.callTool('db_schema_diff', { connection_id: 'main' }, auth));
    assert.match(er.mermaid, /^erDiagram/);
    assert.match(er.mermaid, /items/);

    await svc.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
