// @ts-check
import assert from 'node:assert/strict';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { MountWatcherManager } from '../../src/local-folder/mount-watcher.js';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { IGNORED_DIRS } from '../../src/local-folder/tools/fs-tools.js';
import { buildResourceUri } from '../../src/local-folder/resources.js';
import { createTempDir, waitFor } from '../helpers/test-utils.js';

/**
 * @param {string} prefix
 */
async function makeTempDir(prefix) {
  return createTempDir(prefix);
}

/**
 * Short settle pause only for verifying negative assertions (no event fired).
 * @param {number} ms
 */
function settle(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {() => boolean | Promise<boolean>} predicate
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
async function waitUntil(predicate, timeoutMs = 4000) {
  try {
    await waitFor(predicate, { timeoutMs, intervalMs: 20 });
    return true;
  } catch {
    return false;
  }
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
  const dirA = await makeTempDir('lmcp-mw-a-');
  const dirB = await makeTempDir('lmcp-mw-b-');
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
  const dir = await makeTempDir('lmcp-mw-idx-');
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
    await settle(60);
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
    await waitFor(() => listChangedCount === 1 && updated.length === 1, { timeoutMs: 2000, intervalMs: 10 });
    assert.equal(listChangedCount, 1);
    assert.deepEqual(updated, [aUri]);
    assert.deepEqual(await mgr.getIndexedFiles('proj'), ['.gitignore', 'a.js', 'b.js', 'index.js']);

    // Delete removes from index
    rmSync(bPath);
    sub.callback(null, [{ type: 'delete', path: bPath }]);
    await waitFor(async () => (await mgr.getIndexedFiles('proj'))?.length === 3, { timeoutMs: 2000, intervalMs: 10 });
    assert.deepEqual(await mgr.getIndexedFiles('proj'), ['.gitignore', 'a.js', 'index.js']);

    // .gitignore reload invalidates index
    writeFileSync(path.join(dir, '.gitignore'), '*.log\na.js\n');
    sub.callback(null, [{ type: 'update', path: path.join(dir, '.gitignore') }]);
    await waitFor(async () => (await mgr.getIndexedFiles('proj'))?.length === 2, { timeoutMs: 2000, intervalMs: 10 });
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
  const dir = await makeTempDir('lmcp-mw-fb-');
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
  const dir = await makeTempDir('lmcp-mw-real-');
  const mountName = path.basename(dir);
  const aPath = path.join(dir, 'a.js');
  writeFileSync(aPath, 'export const v = 1;\n');

  const svc = new LocalFolderService({
    enabled: true,
    initialMounts: [
      { name: mountName, rootPath: dir, readOnly: false, allowRemoteMcp: true, addedAt: new Date().toISOString() },
    ],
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

    // Allow native @parcel/watcher inotify/FSEvents subscription to settle under CI load
    await settle(100);

    // Atomic save via temp file + rename (retry once if first event raced native attach)
    const tmpPath = path.join(dir, 'a.js.tmp');
    let gotUpdated = false;
    for (let attempt = 1; attempt <= 3 && !gotUpdated; attempt++) {
      writeFileSync(tmpPath, `export const v = ${attempt + 1};\n`);
      renameSync(tmpPath, aPath);
      gotUpdated = await waitUntil(
        () => broadcasts.some((m) => m.method === 'notifications/resources/updated' && m.params?.uri === aUri),
        3000
      );
    }
    assert.equal(gotUpdated, true, 'expected notifications/resources/updated after atomic rename');

    // Warm index via find_files
    const before = /** @type {{ matches: string[] }} */ (
      await svc.callTool('find_files', { mount: mountName, pattern: 'new-file' }, { scopes: ['folder:read'] })
    );
    assert.deepEqual(before.matches, []);

    // Create new file and verify list_changed + indexed find_files sees it
    const newPath = path.join(dir, 'new-file.js');
    writeFileSync(newPath, 'export const added = true;\n');

    const gotListChanged = await waitUntil(
      () => broadcasts.some((m) => m.method === 'notifications/resources/list_changed'),
      6000
    );
    assert.equal(gotListChanged, true, 'expected notifications/resources/list_changed after file create');

    let after = /** @type {{ matches: string[] }} */ ({ matches: [] });
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      after = /** @type {{ matches: string[] }} */ (
        await svc.callTool('find_files', { mount: mountName, pattern: 'new-file' }, { scopes: ['folder:read'] })
      );
      if (after.matches.includes('new-file.js')) break;
      await settle(30);
    }
    assert.deepEqual(after.matches, ['new-file.js']);
  } finally {
    await svc.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MountWatcherManager unit: concurrent getIndexedFiles decouples caller AbortSignal from shared build', async () => {
  const dir = await makeTempDir('lmcp-mw-abort-');
  try {
    writeFileSync(path.join(dir, 'one.js'), '1');
    writeFileSync(path.join(dir, 'two.js'), '2');
    const mock = createMockWatcher();
    const mgr = new MountWatcherManager({
      getMounts: () => [{ name: 'proj', rootPath: dir, readOnly: false, addedAt: new Date().toISOString() }],
      getSecretGuardEnabled: () => true,
      onResourceUpdated: () => {},
      onResourcesListChanged: () => {},
      watcherModule: mock.module,
    });
    await mgr.syncMounts();

    const acA = new AbortController();
    const acB = new AbortController();
    const pA = mgr.getIndexedFiles('proj', { signal: acA.signal });
    const pB = mgr.getIndexedFiles('proj', { signal: acB.signal });
    acA.abort();

    await assert.rejects(() => pA, /Request cancelled/i);
    assert.deepEqual(await pB, ['one.js', 'two.js']);

    // Already-aborted signal rejects immediately even when cache is warm
    const acWarm = new AbortController();
    acWarm.abort();
    await assert.rejects(() => mgr.getIndexedFiles('proj', { signal: acWarm.signal }), /Request cancelled/i);

    await mgr.stopAll();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MountWatcherManager unit: in-flight index invalidation, moved-in directory create, and top-level list_changed', async () => {
  const dir = await makeTempDir('lmcp-mw-race-');
  try {
    writeFileSync(path.join(dir, 'root.js'), 'root');
    mkdirSync(path.join(dir, 'nested'), { recursive: true });
    writeFileSync(path.join(dir, 'nested', 'inner.js'), 'inner');

    const mock = createMockWatcher();
    let listChangedCount = 0;
    const mgr = new MountWatcherManager({
      getMounts: () => [{ name: 'proj', rootPath: dir, readOnly: false, addedAt: new Date().toISOString() }],
      getSecretGuardEnabled: () => true,
      onResourceUpdated: () => {},
      onResourcesListChanged: () => {
        listChangedCount += 1;
      },
      watcherModule: mock.module,
      listChangedDebounceMs: 25,
    });
    await mgr.syncMounts();
    const sub = mock.subscriptions[0];

    // Invalidate while an index build is in flight: stale build must not commit
    const inFlight = mgr.getIndexedFiles('proj');
    mgr.invalidateMount('proj');
    const staleResult = await inFlight;
    assert.equal(staleResult, null);

    // Subsequent call rebuilds cleanly
    assert.deepEqual(await mgr.getIndexedFiles('proj'), ['nested/inner.js', 'root.js']);

    // Nested file create updates index but does NOT trigger resources/list_changed
    const nestedNew = path.join(dir, 'nested', 'extra.js');
    writeFileSync(nestedNew, 'extra');
    sub.callback(null, [{ type: 'create', path: nestedNew }]);
    await settle(50);
    assert.equal(listChangedCount, 0);
    assert.deepEqual(await mgr.getIndexedFiles('proj'), ['nested/extra.js', 'nested/inner.js', 'root.js']);

    // Directory create (e.g. moved-in folder) invalidates index so nested children appear on next query
    const movedDir = path.join(dir, 'moved');
    mkdirSync(movedDir, { recursive: true });
    writeFileSync(path.join(movedDir, 'child.js'), 'child');
    sub.callback(null, [{ type: 'create', path: movedDir }]);
    await settle(50);
    assert.deepEqual(await mgr.getIndexedFiles('proj'), [
      'moved/child.js',
      'nested/extra.js',
      'nested/inner.js',
      'root.js',
    ]);

    // Out-of-root event paths are ignored and maxSubscribedUris is enforced
    sub.callback(null, [{ type: 'create', path: path.join(dir, '..', 'outside.js') }]);
    await settle(40);
    assert.equal(listChangedCount, 1); // only from top-level 'moved' dir create

    await mgr.stopAll();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MountWatcherManager unit: stopAll prevents queued syncMounts from reopening watchers until restart', async () => {
  const dir = await makeTempDir('lmcp-mw-stop-');
  try {
    const mock = createMockWatcher();
    const mgr = new MountWatcherManager({
      getMounts: () => [{ name: 'proj', rootPath: dir, readOnly: false, addedAt: new Date().toISOString() }],
      getSecretGuardEnabled: () => true,
      onResourceUpdated: () => {},
      onResourcesListChanged: () => {},
      watcherModule: mock.module,
      maxSubscribedUris: 2,
    });

    await mgr.syncMounts();
    assert.equal(mock.subscriptions.length, 1);

    // Enforce maxSubscribedUris cap
    mgr.subscribeUri('lmcp-folder:///proj/a.js', 'proj', 'a.js');
    mgr.subscribeUri('lmcp-folder:///proj/b.js', 'proj', 'b.js');
    assert.throws(
      () => mgr.subscribeUri('lmcp-folder:///proj/c.js', 'proj', 'c.js'),
      /Too many resource subscriptions/i
    );

    // Queue syncMounts alongside stopAll: watcher must stay stopped
    const stopP = mgr.stopAll();
    const straySyncP = mgr.syncMounts();
    await Promise.all([stopP, straySyncP]);
    assert.equal(mgr.isWatchingMount('proj'), false);
    assert.equal(mgr.getStatus().backend, 'inactive');
    assert.equal(mock.subscriptions.length, 1);
    assert.equal(mock.subscriptions[0].unsubscribed, true);

    // Explicit restart re-enables watching
    await mgr.syncMounts({ restart: true });
    assert.equal(mgr.isWatchingMount('proj'), true);
    assert.equal(mock.subscriptions.length, 2);

    await mgr.stopAll();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LocalFolderService find_files indexed fast path throws Request cancelled on aborted signal', async () => {
  const dir = await makeTempDir('lmcp-mw-find-abort-');
  const mountName = path.basename(dir);
  writeFileSync(path.join(dir, 'alpha.js'), 'export const a = 1;\n');
  const mock = createMockWatcher();
  const svc = new LocalFolderService({
    enabled: true,
    initialMounts: [{ name: mountName, rootPath: dir, readOnly: false, addedAt: new Date().toISOString() }],
    watcherModule: mock.module,
  });
  try {
    await svc.start();
    // Warm index
    const warm = /** @type {{ matches: string[] }} */ (
      await svc.callTool('find_files', { mount: mountName, pattern: 'alpha' }, { scopes: ['folder:read'] })
    );
    assert.deepEqual(warm.matches, ['alpha.js']);

    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () =>
        svc.callTool(
          'find_files',
          { mount: mountName, pattern: 'alpha' },
          { scopes: ['folder:read'] },
          { signal: ac.signal }
        ),
      /Request cancelled/i
    );
  } finally {
    await svc.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LocalFolderService find_files emits strictly monotonic progress on cold index', async () => {
  const dir = await makeTempDir('lmcp-mw-find-progress-');
  const mountName = path.basename(dir);
  for (let i = 0; i < 1100; i += 1) {
    writeFileSync(path.join(dir, `f${i}.txt`), 'x');
  }
  const mock = createMockWatcher();
  const svc = new LocalFolderService({
    enabled: true,
    initialMounts: [{ name: mountName, rootPath: dir, readOnly: false, addedAt: new Date().toISOString() }],
    watcherModule: mock.module,
  });
  try {
    await svc.start();
    /** @type {number[]} */
    const seen = [];
    await svc.callTool(
      'find_files',
      { mount: mountName, pattern: 'zzz-no-match' },
      { scopes: ['folder:read'] },
      { progress: (p) => seen.push(p) }
    );
    assert.deepEqual(seen, [500, 1000]);
  } finally {
    await svc.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
