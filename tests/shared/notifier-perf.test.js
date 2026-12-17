// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DesktopNotifier } from '../../src/shared/notifier.js';
import { FrameDeduplicator, LruCache, Semaphore } from '../../src/shared/perf.js';

describe('DesktopNotifier & perf utilities', () => {
  it('DesktopNotifier throttles by key, evicts old keys, and ignores sendFn errors', () => {
    /** @type {Array<{ title: string, message: string }>} */
    const sent = [];
    const notifier = new DesktopNotifier({
      enabled: false,
      cooldownMs: 5_000,
      sendFn: (payload) => {
        sent.push({ title: payload.title, message: payload.message });
      },
    });
    notifier.notify('k1', 'T1', 'M1');
    assert.equal(sent.length, 0);

    notifier.setEnabled(true);
    notifier.notify('k1', 'T1', 'M1');
    notifier.notify('k1', 'T1', 'M2');
    assert.equal(sent.length, 1);

    for (let i = 0; i < 70; i++) {
      notifier.notify(`bulk-${i}`, 'Title', 'Msg');
    }
    assert.equal(sent.length, 71);

    const throwingNotifier = new DesktopNotifier({
      enabled: true,
      sendFn: () => {
        throw new Error('OS toast unavailable');
      },
    });
    assert.doesNotThrow(() => throwingNotifier.notify('err', 'T', 'M'));
  });

  it('LruCache enforces max size, TTL expiration, and clear()', async () => {
    /** @type {string[]} */
    const evicted = [];
    const cache = new LruCache(2, 25, (_v, k) => evicted.push(k));
    cache.set('a', 1);
    cache.set('b', 2);
    assert.equal(cache.get('a'), 1);
    cache.set('c', 3);
    assert.equal(cache.size, 2);
    assert.ok(evicted.includes('b'));

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(cache.get('a'), undefined);
    assert.ok(evicted.includes('a'));
    cache.clear();
    assert.equal(cache.size, 0);
  });

  it('Semaphore bounds concurrency and rejects aborted waiters', async () => {
    const sem = new Semaphore(1);
    let releaseFirst = () => {};
    const first = sem.run(
      () =>
        new Promise((resolve) => {
          releaseFirst = () => resolve('first');
        })
    );
    assert.equal(sem.active, 1);

    const ac = new AbortController();
    const second = sem.run(async () => 'second', ac.signal);
    ac.abort();
    await assert.rejects(() => second, /Request cancelled/);
    await assert.rejects(() => sem.run(async () => 'never', AbortSignal.abort()), /Request cancelled/);

    releaseFirst();
    assert.equal(await first, 'first');
    assert.equal(sem.active, 0);
  });

  it('FrameDeduplicator detects identical vs changed frames and supports reset()', () => {
    const dedup = new FrameDeduplicator(4);
    assert.equal(dedup.check('s1', 'frame-a').changed, true);
    assert.equal(dedup.check('s1', 'frame-a').changed, false);
    assert.equal(dedup.check('s1', 'frame-b').changed, true);
    dedup.reset('s1');
    assert.equal(dedup.check('s1', 'frame-b').changed, true);
    dedup.reset();
    assert.equal(dedup.check('s1', 'frame-b').changed, true);
  });
});
