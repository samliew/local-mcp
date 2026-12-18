// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createBatchTools } from '../../src/local-folder/tools/batch-tools.js';
import { extractReadableContent } from '../../src/local-folder/tools/web-tools.js';

describe('web-tools.js and batch-tools.js coverage', () => {
  it('extractReadableContent converts HTML to markdown and createBatchTools exposes batch_edit', () => {
    const md = extractReadableContent('<html><body><article><h1>Hello</h1><p>World</p></article></body></html>');
    assert.ok(md.text.includes('Hello'));
    assert.ok(md.text.includes('World'));

    const batchTools = createBatchTools();
    assert.ok(batchTools.some((t) => t.name === 'batch_edit'));
  });
});
