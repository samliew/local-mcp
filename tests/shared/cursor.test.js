// @ts-check
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_PAGE_SIZE, decodeCursor, encodeCursor, paginate } from '../../src/shared/cursor.js';

test('encodeCursor and decodeCursor round-trip non-negative integer offsets', () => {
  assert.equal(DEFAULT_PAGE_SIZE, 100);
  assert.equal(decodeCursor(undefined), 0);
  assert.equal(decodeCursor(null), 0);
  assert.equal(decodeCursor(''), 0);
  assert.equal(decodeCursor(encodeCursor(0)), 0);
  assert.equal(decodeCursor(encodeCursor(42)), 42);
  assert.equal(decodeCursor(encodeCursor(1024)), 1024);
});

test('decodeCursor rejects negative or non-integer cursors', () => {
  assert.throws(() => decodeCursor(encodeCursor(-1)), /Invalid cursor/i);
  assert.throws(() => decodeCursor(Buffer.from('abc').toString('base64url')), /Invalid cursor/i);
  assert.throws(() => decodeCursor(Buffer.from('1.5').toString('base64url')), /Invalid cursor/i);
});

test('paginate walks every element exactly once and omits nextCursor on final page', () => {
  const items = ['a', 'b', 'c', 'd', 'e'];
  const p1 = paginate(items, undefined, 2);
  assert.deepEqual(p1.page, ['a', 'b']);
  assert.ok(p1.nextCursor);

  const p2 = paginate(items, p1.nextCursor, 2);
  assert.deepEqual(p2.page, ['c', 'd']);
  assert.ok(p2.nextCursor);

  const p3 = paginate(items, p2.nextCursor, 2);
  assert.deepEqual(p3.page, ['e']);
  assert.equal(p3.nextCursor, undefined);
});
