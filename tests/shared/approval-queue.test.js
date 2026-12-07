// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';

describe('ApprovalQueue', () => {
  it('approves and denies pending tool calls cleanly', async () => {
    const queue = new ApprovalQueue();
    /** @type {string[]} */
    const requestedIds = [];
    queue.on('requested', (item) => requestedIds.push(item.id));

    const p1 = queue.requestApproval({
      toolName: 'browser_evaluate',
      argsSummary: '{"fn":"document.title"}',
      clientIp: '198.51.100.5',
      timeoutMs: 5_000,
    });
    assert.equal(queue.getPending().length, 1);
    assert.equal(queue.decide(requestedIds[0], true), true);
    const r1 = await p1;
    assert.equal(r1.approved, true);
    assert.equal(queue.getPending().length, 0);

    const p2 = queue.requestApproval({
      toolName: 'browser_file_upload',
      argsSummary: '{"paths":["a.txt"]}',
      clientIp: '198.51.100.5',
      timeoutMs: 5_000,
    });
    assert.equal(queue.decide(requestedIds[1], false, 'Nope'), true);
    const r2 = await p2;
    assert.equal(r2.approved, false);
    assert.equal(r2.reason, 'Nope');
  });

  it('rejects pending requests on rejectAll() and on timeout', async () => {
    const queue = new ApprovalQueue();
    const p1 = queue.requestApproval({
      toolName: 'browser_fill_form',
      argsSummary: null,
      clientIp: '127.0.0.1',
      timeoutMs: 5_000,
    });
    queue.rejectAll('Kill-Switch engaged');
    const r1 = await p1;
    assert.equal(r1.approved, false);
    assert.match(r1.reason, /Kill-Switch/);

    const p2 = queue.requestApproval({
      toolName: 'browser_evaluate',
      argsSummary: null,
      clientIp: '127.0.0.1',
      timeoutMs: 80,
    });
    const r2 = await p2;
    assert.equal(r2.approved, false);
    assert.match(r2.reason, /timed out/i);

    // AbortSignal cancels pending approval immediately on client disconnect
    const ac = new AbortController();
    const p3 = queue.requestApproval({
      toolName: 'browser_evaluate',
      argsSummary: null,
      clientIp: '127.0.0.1',
      timeoutMs: 5_000,
      signal: ac.signal,
    });
    assert.equal(queue.getPending().length, 1);
    ac.abort();
    const r3 = await p3;
    assert.equal(r3.approved, false);
    assert.match(r3.reason, /disconnected/i);
    assert.equal(queue.getPending().length, 0);
  });
});
