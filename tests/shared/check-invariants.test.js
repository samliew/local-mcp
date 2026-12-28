// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  checkInvariants,
  findUnlabeledTables,
  hasStandaloneBtnAndSmClass,
  isEdgeTestFilename,
} from '../../scripts/check-invariants.mjs';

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

  it('detects dashboard tables missing aria-label, aria-labelledby, or caption outside script blocks', () => {
    assert.deepEqual(findUnlabeledTables('<table aria-label="Tools"><tbody></tbody></table>'), []);
    assert.deepEqual(findUnlabeledTables('<table aria-labelledby="hdr"><tbody></tbody></table>'), []);
    assert.deepEqual(findUnlabeledTables('<table><caption>Summary</caption><tbody></tbody></table>'), []);
    assert.deepEqual(findUnlabeledTables('<script>const html = "<table></table>";</script>'), []);

    const missing = findUnlabeledTables('<table class="data-table"><tbody><tr><td>1</td></tr></tbody></table>');
    assert.equal(missing.length, 1);
    assert.match(missing[0], /^<table class="data-table">/);
  });

  it('flags *-edge.test.js filenames without flagging primary or *-edge-cases.test.js suites', () => {
    assert.equal(isEdgeTestFilename('tests/local-terminal/pty-manager-edge.test.js'), true);
    assert.equal(isEdgeTestFilename('tests/shared/foo-edge.test.js'), true);
    assert.equal(isEdgeTestFilename('tests/local-terminal/pty-manager.test.js'), false);
    assert.equal(isEdgeTestFilename('tests/shared/config-edge-cases.test.js'), false);
  });
});
