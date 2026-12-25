// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createTtlCache } from '../../src/shared/cache.js';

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

  it('supports deleteByPrefix, per-entry ttlMs, and clear', async () => {
    const cache = createTtlCache({ max: 10, ttlMs: 10_000 });
    cache.set('db:c1:schemas', { list: ['public'] });
    cache.set('db:c1:table:users', { cols: 4 });
    cache.set('db:c2:schemas', { list: ['main'] });
    assert.equal(cache.deleteByPrefix('db:c1:'), 2);
    assert.equal(cache.get('db:c1:schemas'), undefined);
    assert.deepEqual(cache.get('db:c2:schemas'), { list: ['main'] });

    cache.set('ephemeral', { ok: true }, { ttlMs: 25 });
    await new Promise((r) => setTimeout(r, 45));
    assert.equal(cache.get('ephemeral'), undefined);

    cache.clear();
    assert.equal(cache.size, 0);
  });
});
