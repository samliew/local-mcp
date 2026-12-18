// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MCP_APP_BUNDLES,
  buildScssAssets,
  buildMcpAppHtml,
  buildInspectorHtml,
  buildAllMcpAppHtmls,
  buildXtermAssets,
} from '../../scripts/build-assets.mjs';

test('build-assets: exports expected bundle definitions and builder functions', () => {
  assert.ok(Array.isArray(MCP_APP_BUNDLES));
  assert.ok(MCP_APP_BUNDLES.length > 0);
  for (const bundle of MCP_APP_BUNDLES) {
    assert.equal(typeof bundle.id, 'string');
    assert.equal(typeof bundle.templatePath, 'string');
    assert.equal(typeof bundle.entryPath, 'string');
    assert.equal(typeof bundle.outPath, 'string');
    assert.equal(typeof bundle.injectBaseCss, 'boolean');
  }
  assert.equal(typeof buildScssAssets, 'function');
  assert.equal(typeof buildMcpAppHtml, 'function');
  assert.equal(typeof buildInspectorHtml, 'function');
  assert.equal(typeof buildAllMcpAppHtmls, 'function');
  assert.equal(typeof buildXtermAssets, 'function');
});
