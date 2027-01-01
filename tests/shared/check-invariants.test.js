// @ts-check
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  checkActivePlans,
  checkOptionalApprovalGuards,
  checkUntrustedContentWiring,
  findUnlabeledTables,
  hasStandaloneBtnAndSmClass,
  isEdgeTestFilename,
  isFragmentedCoverageOrWaveTestFilename,
} from '../../scripts/check-invariants.mjs';
import { createTempDir } from '../helpers/test-utils.js';

describe('check-invariants', () => {
  it('checks active plan count and versioned filenames against a temp fixture', async (t) => {
    const dir = await createTempDir('lmcp-plans-test-', t);
    await mkdir(path.join(dir, 'done'), { recursive: true });
    await writeFile(path.join(dir, 'implementation-plan-alpha.md'), '# alpha\n');
    await writeFile(path.join(dir, 'implementation-plan-beta.md'), '# beta\n');
    await writeFile(path.join(dir, 'done', 'implementation-plan-old-v1.0.md'), '# archived\n');

    assert.deepEqual(await checkActivePlans(dir, 2), []);

    const overCap = await checkActivePlans(dir, 1);
    assert.equal(overCap.length, 1);
    assert.equal(overCap[0].rule, 'active-plan-count');

    await writeFile(path.join(dir, 'implementation-plan-foo-v2.md'), '# versioned\n');
    const versioned = await checkActivePlans(dir, 5);
    assert.equal(versioned.length, 1);
    assert.equal(versioned[0].rule, 'no-versioned-plan-filename');
    assert.equal(versioned[0].file, 'spec/implementation-plan-foo-v2.md');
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

  it('flags new *-coverage.test.js and waveN-*.test.js filenames without flagging primary suites', () => {
    assert.equal(isFragmentedCoverageOrWaveTestFilename('tests/shared/foo-coverage.test.js'), true);
    assert.equal(isFragmentedCoverageOrWaveTestFilename('tests/local-db/wave5-extra.test.js'), true);
    assert.equal(isFragmentedCoverageOrWaveTestFilename('tests/local-folder/archive-tools.test.js'), false);
    assert.equal(isFragmentedCoverageOrWaveTestFilename('tests/local-agents/daemon.test.js'), false);
  });

  it('flags bare optional requestApproval guards while respecting comments and allowlists', () => {
    const issues = checkOptionalApprovalGuards(
      [
        {
          file: 'src/local-foo/tools.js',
          content: [
            '// if (ctx?.requestApproval) ignored comment',
            'if (ctx?.requestApproval) {',
            '  await ctx.requestApproval("op", {});',
            '}',
            'if (deps.requestApproval) {',
            '  await deps.requestApproval("op", {});',
            '}',
            'if (ctx.requestApproval) {',
            '  await ctx.requestApproval("op", {});',
            '}',
            'if (context?.requestApproval) {',
            '  await context.requestApproval("op", {});',
            '}',
            'if (ctx && ctx.requestApproval) {',
            '  await ctx.requestApproval("op", {});',
            '}',
            'if (',
            '  ctx?.requestApproval',
            ') {',
            '  await ctx.requestApproval("op", {});',
            '}',
          ].join('\n'),
        },
        {
          file: 'src/local-safe/tools.js',
          content: 'if (typeof ctx?.requestApproval !== "function") throw new Error("missing");',
        },
        {
          file: 'src/local-legacy/tools.js',
          content: 'if (ctx?.requestApproval) {}',
        },
      ],
      new Set(['src/local-legacy/tools.js'])
    );
    assert.equal(issues.length, 6);
    assert.deepEqual(
      issues.map((i) => i.line),
      [2, 5, 8, 11, 14, 17]
    );
    assert.ok(issues.every((i) => i.rule === 'no-optional-approval-guard'));
  });

  it('checkUntrustedContentWiring flags missing untrusted-content import or call', () => {
    const okIssues = checkUntrustedContentWiring([
      {
        file: 'src/local-browser/mcp-transform.js',
        content:
          "import { wrapUntrustedContent } from '../shared/untrusted-content.js';\nwrapUntrustedContent('x', {});",
      },
      {
        file: 'src/local-folder/tools/web-tools.js',
        content:
          "import { wrapUntrustedContent } from '../../shared/untrusted-content.js';\nwrapUntrustedContent('x', {});",
      },
    ]);
    assert.equal(okIssues.length, 0);

    const badIssues = checkUntrustedContentWiring([
      { file: 'src/local-browser/mcp-transform.js', content: 'export const x = 1;' },
      {
        file: 'src/local-folder/tools/web-tools.js',
        content: "import { wrapUntrustedContent } from '../../shared/untrusted-content.js';",
      },
    ]);
    assert.equal(badIssues.length, 2);
    assert.ok(badIssues.every((i) => i.rule === 'untrusted-content-wrapping-required'));
  });
});
