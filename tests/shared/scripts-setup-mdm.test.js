// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSetupMdmArgs } from '../../scripts/setup-mdm.mjs';

test('parseSetupMdmArgs: parses defaults and flags', () => {
  const defaults = parseSetupMdmArgs([], {});
  assert.equal(defaults.force, false);
  assert.equal(defaults.checkOnly, false);
  assert.equal(typeof defaults.binDir, 'string');
  assert.equal(typeof defaults.version, 'string');

  const parsed = parseSetupMdmArgs(['--force', '--check', '--version', '1.2.3'], {});
  assert.equal(parsed.force, true);
  assert.equal(parsed.checkOnly, true);
  assert.equal(parsed.version, '1.2.3');
});

test('parseSetupMdmArgs: supports --latest and --bin-dir', () => {
  const parsed = parseSetupMdmArgs(['--latest', '--bin-dir', '/tmp/mdm-bin'], {});
  assert.equal(parsed.version, 'latest');
  assert.ok(parsed.binDir.endsWith('mdm-bin'));
});
