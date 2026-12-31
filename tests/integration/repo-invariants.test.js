// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkInvariants } from '../../scripts/check-invariants.mjs';

describe('repo invariants (integration)', () => {
  it('passes all repository invariants with zero issues', async () => {
    const issues = await checkInvariants();
    assert.deepEqual(issues, []);
  });
});
