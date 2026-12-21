// @ts-check
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { MountWatcherManager } from '../../src/local-folder/mount-watcher.js';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { IGNORED_DIRS } from '../../src/local-folder/tools/fs-tools.js';
import { buildResourceUri } from '../../src/local-folder/resources.js';

/**
 * @param {string} prefix
 */
function makeTempDir(prefix) {
  return realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/**
 * @param {number} ms
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {() => boolean} predicate
 * @param {number} [timeoutMs]
 */
async function waitFor(predicate, timeoutMs = 4000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await sleep(25);
  }
  return false;
}

/**
 * Creates a deterministic in-memory watcher test double.
 */
function createMockWatcher() {
  /** @type {Array<{ dir: string, ignore: string[], callback: (err: Error | null, events: Array<{ type: 'create' | 'update' | 'delete', path: string }>) => void, unsubscribed: boolean }>} */
  const subscriptions = [];
  return {
    subscriptions,
    module: {
      /**
       * @param {string} dir
       * @param {(err: Error | null, events: Array<{ type: 'create' | 'update' | 'delete', path: string }>) => void} callback
       * @param {{ ignore?: string[] }} [opts]
       */
      async subscribe(dir, callback, opts) {
        const rec = { dir, ignore: opts?.ignore ?? [], callback, unsubscribed: false };
        subscriptions.push(rec);
        return {
          async unsubscribe() {
            rec.unsubscribed = true;
          },
        };
      },
    },
  };
}

test('MountWatcherManager unit: syncMounts subscribes with IGNORED_DIRS and unsubscribes removed mounts', async () => {
  const dirA = makeTempDir('lmcp-mw-a-');
  const dirB = makeTempDir('lmcp-mw-b-');
  try {
    let mounts = [{ name: 'a', rootPath: dirA, readOnly: false, addedAt: new Date().toISOString() }];
    const mock = createMockWatcher();
    const mgr = new MountWatcherManager({
      getMounts: () => mounts,
      getSecretGuardEnabled: () => true,
      onResourceUpdated: () => {},
      onResourcesListChanged: () => {},
      watcherModule: mock.module,
    });

    await mgr.syncMounts();
    assert.equal(mock.subscriptions.length, 1);
    assert.equal(mock.subscriptions[0].dir, dirA);
    assert.deepEqual(new Set(mock.subscriptions[0].ignore), IGNORED_DIRS);
    assert.equal(mgr.isWatchingMount('a'), true);
    assert.equal(mgr.getStatus().backend, 'parcel');
    assert.equal(mgr.getStatus().watchedMounts, 1);

    mounts = [{ name: 'b', rootPath: dirB, readOnly: false, addedAt: new Date().toISOString() }];
    await mgr.syncMounts();
    assert.equal(mock.subscriptions[0].unsubscribed, true);
    assert.equal(mock.subscriptions.length, 2);
    assert.equal(mock.subscriptions[1].dir, dirB);
    assert.equal(mgr.isWatchingMount('a'), false);
    assert.equal(mgr.isWatchingMount('b'), true);

    await mgr.stopAll();
    assert.equal(mock.subscriptions[1].unsubscribed, true);
    assert.equal(mgr.getStatus().backend, 'inactive');
    assert.equal(mgr.getStatus().watchedMounts, 0);
  } finally {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

test('MountWatcherManager unit: incremental index updates, Secret Guard, .gitignore reload, overflow, and debounce', async () => {
  const dir = makeTempDir('lmcp-mw-idx-');
  try {
    writeFileSync(path.join(dir, 'index.js'), 'export const x = 1;\n');
    writeFileSync(path.join(dir, '.gitignore'), '*.log\n');
    mkdirSync(path.join(dir, '.ssh'), { recursive: true });
    writeFileSync(path.join(dir, '.ssh', 'id_rsa'), 'secret');
    writeFileSync(path.join(dir, '.env'), 'SECRET=1');
    writeFileSync(path.join(dir, 'debug.log'), 'ignored');

    const mock = createMockWatcher();
    /** @type {string[]} */
    const updated = [];
    let listChangedCount = 0;
    const mgr = new MountWatcherManager({
      getMounts: () => [{ name: 'proj', rootPath: dir, readOnly: false, addedAt: new Date().toISOString() }],
      getSecretGuardEnabled: () => true,
      onResourceUpdated: (uri) => updated.push(uri),
      onResourcesListChanged: () => {
        listChangedCount += 1;
      },
      watcherModule: mock.module,
      maxIndexedFiles: 4,
      updateDebounceMs: 30,
      listChangedDebounceMs: 40,
    });

    await mgr.syncMounts();
    const initial = await mgr.getIndexedFiles('proj');
    assert.deepEqual(initial, ['.gitignore', 'index.js']);

    // Secret Guard blocks .env and .ssh events from index and list_changed
    const sub = mock.subscriptions[0];
    sub.callback(null, [
      { type: 'create', path: path.join(dir, '.env') },
      { type: 'update', path: path.join(dir, '.ssh', 'id_rsa') },
    ]);
    await sleep(60);
    assert.equal(listChangedCount, 0);
    assert.deepEqual(await mgr.getIndexedFiles('proj'), ['.gitignore', 'index.js']);

    // Create + update burst debounces into one notification
    const aPath = path.join(dir, 'a.js');
    const bPath = path.join(dir, 'b.js');
    writeFileSync(aPath, 'a');
    writeFileSync(bPath, 'b');
    const aUri = buildResourceUri('proj', 'a.js');
    mgr.subscribeUri(aUri, 'proj', 'a.js');

    sub.callback(null, [
      { type: 'create', path: aPath },
      { type: 'update', path: aPath },
      { type: 'update', path: aPath },
      { type: 'create', path: bPath },
    ]);
    await sleep(80);
    assert.equal(listChangedCount, 1);
    assert.deepEqual(updated, [aUri]);
    assert.deepEqual(await mgr.getIndexedFiles('proj'), ['.gitignore', 'a.js', 'b.js', 'index.js']);

    // Delete removes from index
    rmSync(bPath);
    sub.callback(null, [{ type: 'delete', path: bPath }]);
    await sleep(60);
    assert.deepEqual(await mgr.getIndexedFiles('proj'), ['.gitignore', 'a.js', 'index.js']);

    // .gitignore reload invalidates index
    writeFileSync(path.join(dir, '.gitignore'), '*.log\na.js\n');
    sub.callback(null, [{ type: 'update', path: path.join(dir, '.gitignore') }]);
    await sleep(60);
    assert.deepEqual(await mgr.getIndexedFiles('proj'), ['.gitignore', 'index.js']);

    // Overflow disables index and returns null
    writeFileSync(path.join(dir, 'c.js'), 'c');
    writeFileSync(path.join(dir, 'd.js'), 'd');
    writeFileSync(path.join(dir, 'e.js'), 'e');
    writeFileSync(path.join(dir, 'f.js'), 'f');
    mgr.invalidateMount('proj');
    const overflowed = await mgr.getIndexedFiles('proj');
    assert.equal(overflowed, null);

    await mgr.stopAll();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MountWatcherManager unit: falls back cleanly when watcher module is unavailable', async () => {
  const dir = makeTempDir('lmcp-mw-fb-');
  try {
    const mgr = new MountWatcherManager({
      getMounts: () => [{ name: 'proj', rootPath: dir, readOnly: false, addedAt: new Date().toISOString() }],
      getSecretGuardEnabled: () => true,
      onResourceUpdated: () => {},
      onResourcesListChanged: () => {},
      watcherModule: null,
    });
    await mgr.syncMounts();
    assert.equal(mgr.getStatus().backend, 'fallback');
    assert.equal(mgr.isWatchingMount('proj'), false);
    assert.equal(await mgr.getIndexedFiles('proj'), null);
    await mgr.stopAll();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MountWatcherManager real @parcel/watcher: atomic save rename triggers resources/updated and new file triggers list_changed + find_files', async () => {
  const dir = makeTempDir('lmcp-mw-real-');
  const mountName = path.basename(dir);
  const aPath = path.join(dir, 'a.js');
  writeFileSync(aPath, 'export const v = 1;\n');

  const svc = new LocalFolderService({
    enabled: true,
    initialMounts: [{ name: mountName, rootPath: dir, readOnly: false, addedAt: new Date().toISOString() }],
  });
  /** @type {Array<{ method?: string, params?: Record<string, unknown> }>} */
  const broadcasts = [];
  const origBroadcast = svc._broadcast.bind(svc);
  svc._broadcast = (msg) => {
    broadcasts.push(msg);
    origBroadcast(msg);
  };

  try {
    await svc.start();
    const status = svc.getStatus();
    if (status.details?.watcherBackend !== 'parcel') {
      // Graceful fallback on platforms where native binary is unavailable
      return;
    }

    const aUri = buildResourceUri(mountName, 'a.js');
    const subRes = await svc._dispatchResourceSubscription(
      1,
      'resources/subscribe',
      { uri: aUri },
      { scopes: ['folder:read'] }
    );
    assert.ok(!subRes.error, `subscribe failed: ${JSON.stringify(subRes.error)}`);

    // Atomic save via temp file + rename
    const tmpPath = path.join(dir, 'a.js.tmp');
    writeFileSync(tmpPath, 'export const v = 2;\n');
    renameSync(tmpPath, aPath);

    const gotUpdated = await waitFor(() =>
      broadcasts.some((m) => m.method === 'notifications/resources/updated' && m.params?.uri === aUri)
    );
    assert.equal(gotUpdated, true, 'expected notifications/resources/updated after atomic rename');

    // Warm index via find_files
    const before = /** @type {{ matches: string[] }} */ (
      await svc.callTool('find_files', { mount: mountName, pattern: 'new-file' }, { scopes: ['folder:read'] })
    );
    assert.deepEqual(before.matches, []);

    // Create new file and verify list_changed + indexed find_files sees it
    const newPath = path.join(dir, 'new-file.js');
    writeFileSync(newPath, 'export const added = true;\n');

    const gotListChanged = await waitFor(() =>
      broadcasts.some((m) => m.method === 'notifications/resources/list_changed')
    );
    assert.equal(gotListChanged, true, 'expected notifications/resources/list_changed after file create');

    let after = /** @type {{ matches: string[] }} */ ({ matches: [] });
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      after = /** @type {{ matches: string[] }} */ (
        await svc.callTool('find_files', { mount: mountName, pattern: 'new-file' }, { scopes: ['folder:read'] })
      );
      if (after.matches.includes('new-file.js')) break;
      await sleep(30);
    }
    assert.deepEqual(after.matches, ['new-file.js']);
  } finally {
    await svc.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
