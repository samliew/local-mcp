// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTtlCache } from '../../src/shared/cache.js';
import { LruCache } from '../../src/shared/perf.js';

describe('createTtlCache (lru-cache wrapper)', () => {
  it('stores values, tracks hits/misses, and evicts oldest entry beyond max', () => {
    const cache = createTtlCache({ max: 2, ttlMs: 10_000 });
    assert.equal(cache.get('missing'), undefined);
    cache.set('a', { v: 1 });
    cache.set('b', { v: 2 });
    assert.deepEqual(cache.get('a'), { v: 1 });
    // 'a' is now MRU, so inserting 'c' evicts 'b'
    cache.set('c', { v: 3 });
    assert.equal(cache.get('b'), undefined);
    assert.deepEqual(cache.get('a'), { v: 1 });
    assert.deepEqual(cache.get('c'), { v: 3 });

    const stats = cache.getStats();
    assert.equal(stats.size, 2);
    assert.equal(stats.hits, 3);
    assert.equal(stats.misses, 2);
    assert.equal(stats.sets, 3);
  });

  it('supports deleteByPrefix, per-entry ttlMs, keys, entries, dispose, and clear', async () => {
    /** @type {Array<[string, string]>} */
    const disposed = [];
    const cache = createTtlCache({
      max: 10,
      ttlMs: 10_000,
      dispose: (_value, key, reason) => disposed.push([key, reason]),
    });
    cache.set('db:c1:schemas', { list: ['public'] });
    cache.set('db:c1:table:users', { cols: 4 });
    cache.set('db:c2:schemas', { list: ['main'] });
    assert.deepEqual([...cache.keys()].sort(), ['db:c1:schemas', 'db:c1:table:users', 'db:c2:schemas']);
    assert.equal([...cache.entries()].length, 3);

    assert.equal(cache.deleteByPrefix('db:c1:'), 2);
    assert.equal(cache.get('db:c1:schemas'), undefined);
    assert.deepEqual(cache.get('db:c2:schemas'), { list: ['main'] });
    assert.equal(disposed.filter(([k]) => k.startsWith('db:c1:')).length, 2);

    cache.set('ephemeral', { ok: true }, { ttlMs: 25 });
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(cache.get('ephemeral'), undefined);

    cache.clear();
    assert.equal(cache.size, 0);
  });
});

describe('LruCache public iteration and predicate deletion', () => {
  it('exposes keys(), entries(), and deleteWhere(pred) while pruning expired entries', async () => {
    /** @type {Array<[string, number]>} */
    const evicted = [];
    const lru = new LruCache(10, 30, (value, key) => evicted.push([key, value]));
    lru.set('k1', 1);
    lru.set('k2', 2);
    await new Promise((r) => setTimeout(r, 45));
    lru.set('k3', 3);
    lru.set('k4', 4);

    assert.deepEqual([...lru.keys()], ['k3', 'k4']);
    assert.deepEqual(
      [...lru.entries()],
      [
        ['k3', 3],
        ['k4', 4],
      ]
    );
    assert.deepEqual(evicted.map(([k]) => k).sort(), ['k1', 'k2']);

    const removed = lru.deleteWhere((val, key) => val === 3 && key === 'k3');
    assert.equal(removed, 1);
    assert.deepEqual([...lru.keys()], ['k4']);
    assert.ok(evicted.some(([k, v]) => k === 'k3' && v === 3));
  });
});
