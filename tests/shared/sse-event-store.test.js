// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { McpSseSessionManager, SseEventStore } from '../../src/shared/mcp-transport.js';

function createMockStream() {
  /** @type {string[]} */
  const writes = [];
  const res = /** @type {any} */ (new EventEmitter());
  res.writableEnded = false;
  res.destroyed = false;
  res.writableLength = 0;
  res.write = (/** @type {string} */ chunk) => {
    writes.push(chunk);
    return true;
  };
  res.destroy = () => {
    res.destroyed = true;
  };
  res.end = () => {
    res.writableEnded = true;
  };
  return { res, writes };
}

describe('SseEventStore & McpSseSessionManager Last-Event-ID resumption', () => {
  it('assigns monotonic IDs, enforces ring-buffer cap, and rejects cross-session/cross-owner replay', () => {
    const store = new SseEventStore({ maxEventsPerSession: 3, maxSessions: 4, ttlMs: 60_000 });
    store.registerSession('sess-a', 'owner-1');
    const e1 = store.append('sess-a', 'message', { n: 1 }, 'owner-1');
    const e2 = store.append('sess-a', 'message', { n: 2 }, 'owner-1');
    const e3 = store.append('sess-a', 'message', { n: 3 }, 'owner-1');
    assert.equal(e1.eventId, 'sess-a:1');
    assert.equal(e2.eventId, 'sess-a:2');
    assert.equal(e3.eventId, 'sess-a:3');
    assert.match(e2.frame, /^id: sess-a:2\nevent: message\n/);

    const missed = store.getEventsAfter('sess-a', 'sess-a:1', 'owner-1');
    assert.equal(missed?.length, 2);
    assert.match(missed?.[0] ?? '', /"n":2/);
    assert.match(missed?.[1] ?? '', /"n":3/);

    // Cross-owner, null-owner on owned session, and cross-session rejected fail-closed
    assert.equal(store.getEventsAfter('sess-a', 'sess-a:1', 'owner-2'), null);
    assert.equal(store.getEventsAfter('sess-a', 'sess-a:1', null), null);
    assert.equal(store.getEventsAfter('sess-b', 'sess-a:1', 'owner-1'), null);

    // Ring buffer eviction drops sess-a:1 after appending 4th event
    store.append('sess-a', 'message', { n: 4 }, 'owner-1');
    assert.equal(store.getEventsAfter('sess-a', 'sess-a:1', 'owner-1'), null);
    assert.equal(store.getEventsAfter('sess-a', 'sess-a:2', 'owner-1')?.length, 2);
  });

  it('retains owner & buffer across socket disconnect and replays missed frames on reconnect', () => {
    const mgr = new McpSseSessionManager({ keepaliveIntervalMs: 60_000 });
    const req1 = /** @type {any} */ (new EventEmitter());
    const { res: res1, writes: w1 } = createMockStream();
    mgr.add('s1', res1, req1, { owner: 'key-1' });
    mgr.sendMessage('s1', { seq: 1 });
    mgr.sendMessage('s1', { seq: 2 });
    assert.equal(w1.length, 2);

    // Disconnect client (remove drops socket but retains owner + buffer in eventStore)
    mgr.remove('s1');
    assert.equal(mgr.has('s1'), false);
    assert.equal(mgr.getRetainedOwner('s1'), 'key-1');

    // Event emitted while disconnected or missed before reconnect
    mgr.eventStore.append('s1', 'message', { seq: 3 }, 'key-1');

    const req2 = /** @type {any} */ (new EventEmitter());
    const { res: res2, writes: w2 } = createMockStream();
    mgr.add('s1', res2, req2, { owner: 'key-1' });
    const count = mgr.replaySince('s1', 's1:1', res2, 'key-1');
    assert.equal(count, 2);
    assert.match(w2[0], /"seq":2/);
    assert.match(w2[1], /"seq":3/);

    // DELETE /mcp clears both socket and event store
    mgr.deleteSession('s1');
    assert.equal(mgr.getRetainedOwner('s1'), undefined);
    mgr.closeAll();
  });

  it('replaces caller-supplied id: lines, avoids ghost entries, and buffers broadcasts for disconnected sessions', () => {
    const store = new SseEventStore({ maxEventsPerSession: 5, maxSessions: 4, ttlMs: 60_000 });
    store.registerSession('s-id', 'owner-1');
    const raw = store.appendRawFrame('s-id', 'id: spoofed\nevent: message\ndata: {}\n\n', 'owner-1');
    assert.equal(raw.eventId, 's-id:1');
    assert.match(raw.frame, /^id: s-id:1\nevent: message\n/);
    assert.ok(!raw.frame.includes('spoofed'));

    const mgr = new McpSseSessionManager({ keepaliveIntervalMs: 60_000 });
    assert.equal(mgr.sendMessage('ghost-session', { ok: true }), false);
    assert.equal(mgr.eventStore.hasSession('ghost-session'), false);

    const req1 = /** @type {any} */ (new EventEmitter());
    const { res: res1 } = createMockStream();
    mgr.add('s-disc', res1, req1, { owner: 'owner-1' });
    mgr.sendMessage('s-disc', { n: 1 });
    mgr.remove('s-disc');
    mgr.broadcastMessage({ n: 2 });

    const req2 = /** @type {any} */ (new EventEmitter());
    const { res: res2, writes: w2 } = createMockStream();
    mgr.add('s-disc', res2, req2, { owner: 'owner-1' });
    const replayed = mgr.replaySince('s-disc', 's-disc:1', res2, 'owner-1');
    assert.equal(replayed, 1);
    assert.match(w2[0], /"n":2/);
    mgr.closeAll();
  });
  it('rejects cross-owner registerSession conflicts and strips embedded id: lines', () => {
    const store = new SseEventStore();
    assert.deepEqual(store.registerSession('s-own', 'owner-a'), { ok: true });
    assert.deepEqual(store.registerSession('s-own', 'owner-b'), { ok: false, conflict: true });
    assert.equal(store.getOwner('s-own'), 'owner-a');
    const { frame: tagged } = store.appendRawFrame(
      's-own',
      'event: message\nid: spoofed\ndata: {"ok":true}\n\n',
      'owner-a'
    );
    assert.ok(tagged.startsWith('id: s-own:1\n'));
    assert.ok(!tagged.includes('id: spoofed'));
  });
});
