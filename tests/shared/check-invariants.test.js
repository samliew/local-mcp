// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkInvariants, hasStandaloneBtnAndSmClass } from '../../scripts/check-invariants.mjs';

describe('check-invariants', () => {
  it('passes all repository invariants with zero issues', async () => {
    const issues = await checkInvariants();
    assert.deepEqual(issues, []);
  });

  it('detects standalone btn + sm classes without flagging btn-sm or btn-label-hide-sm', () => {
    assert.equal(hasStandaloneBtnAndSmClass('btn sm'), true);
    assert.equal(hasStandaloneBtnAndSmClass('sm primary btn'), true);
    assert.equal(hasStandaloneBtnAndSmClass('btn ${active ? "primary" : ""} sm'), true);

    assert.equal(hasStandaloneBtnAndSmClass('btn btn-sm'), false);
    assert.equal(hasStandaloneBtnAndSmClass('btn primary btn-sm'), false);
    assert.equal(hasStandaloneBtnAndSmClass('btn btn-label-hide-sm'), false);
    assert.equal(hasStandaloneBtnAndSmClass('sm danger hidden'), false);
  });
});
