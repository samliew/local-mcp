// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  getToolLaymanDescription,
  pickToolDescriptions,
  TOOL_LAYMAN_DESCRIPTIONS,
} from '../../src/shared/tool-descriptions.js';

describe('tool-descriptions', () => {
  it('defines non-empty single-sentence curated layman descriptions', () => {
    const entries = Object.entries(TOOL_LAYMAN_DESCRIPTIONS);
    assert.ok(entries.length >= 100, `Expected at least 100 curated descriptions, got ${entries.length}`);
    for (const [name, desc] of entries) {
      assert.ok(name.trim() === name && name.length > 0, `Invalid tool key: ${JSON.stringify(name)}`);
      assert.equal(typeof desc, 'string');
      assert.ok(desc.trim().length > 10, `Description too short for ${name}`);
      assert.match(desc, /[.!?]$/, `Description for ${name} should end with sentence punctuation`);
    }
  });

  it('returns curated descriptions for known tools and trims whitespace', () => {
    assert.equal(getToolLaymanDescription('browser_click'), TOOL_LAYMAN_DESCRIPTIONS.browser_click);
    assert.equal(getToolLaymanDescription('  read_file  '), TOOL_LAYMAN_DESCRIPTIONS.read_file);
  });

  it('falls back to the trimmed first sentence when a tool has no curated entry', () => {
    assert.equal(
      getToolLaymanDescription('custom_unknown_tool', '  Runs a custom check.\nSecond sentence ignored.  '),
      'Runs a custom check.'
    );
    assert.equal(getToolLaymanDescription('custom_unknown_tool', 'No terminal punctuation'), 'No terminal punctuation');
    assert.equal(getToolLaymanDescription('custom_unknown_tool', 'Question? Follow-up.'), 'Question?');
    assert.equal(getToolLaymanDescription('custom_unknown_tool', ''), '');
    assert.equal(getToolLaymanDescription('custom_unknown_tool'), '');
  });

  it('does not leak Object.prototype properties as descriptions', () => {
    assert.equal(getToolLaymanDescription('toString', 'Fallback sentence. Extra.'), 'Fallback sentence.');
    assert.equal(getToolLaymanDescription('constructor', ''), '');
  });

  it('picks a safe subset map for requested tool names', () => {
    const picked = pickToolDescriptions(['browser_click', ' read_file ', 'unknown_tool', 'toString', '']);
    assert.deepEqual(picked, {
      browser_click: TOOL_LAYMAN_DESCRIPTIONS.browser_click,
      read_file: TOOL_LAYMAN_DESCRIPTIONS.read_file,
    });
    assert.equal('unknown_tool' in picked, false);
    assert.equal(Object.prototype.hasOwnProperty.call(picked, 'toString'), false);
  });
});
