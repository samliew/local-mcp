// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { PtyManager } from '../../src/local-terminal/pty-manager.js';

describe('pty-manager.js coverage', () => {
  it('PtyManager handles empty sessions and missing session lookup', () => {
    const mgr = new PtyManager({ maxSessions: 4 });
    assert.deepEqual(mgr.listSessions(), []);
    assert.equal(mgr.getSession('missing'), null);
  });
});
