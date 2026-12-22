// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  compactAriaSnapshot,
  extractEmbeddedSnapshot,
  isSnapshotSparseForVision,
  redactSecretsInText,
  redactSecretsInValue,
  selectCompactToolSpecs,
  substituteSecrets,
} from '../../src/local-browser/browser-agent.js';

describe('browser-agent pure helpers branch coverage', () => {
  it('covers substituteSecrets, redactSecretsInText, and redactSecretsInValue across nested types', () => {
    assert.equal(substituteSecrets('plain {{x}}', {}), 'plain {{x}}');
    assert.deepEqual(
      substituteSecrets(
        { a: 'user={{u}}&missing={{m}}', list: ['{{p}}', 42, null], ok: true },
        { u: 'alice', p: 's3cr3t!' }
      ),
      { a: 'user=alice&missing={{m}}', list: ['s3cr3t!', 42, null], ok: true }
    );

    const redText = redactSecretsInText(
      'pw=s3cr3t%20val&raw=s3cr3t val&tok=tok_abc123',
      { p: 's3cr3t val', short: 'x' },
      'tok_abc123'
    );
    assert.equal(redText.includes('s3cr3t'), false);
    assert.equal(redText.includes('tok_abc123'), false);

    const redVal = redactSecretsInValue(
      { nested: ['s3cr3t val', { k: 'tok_abc123', n: 5 }], flag: false },
      { p: 's3cr3t val' },
      'tok_abc123'
    );
    assert.equal(redVal.nested[0], '[REDACTED]');
    assert.equal(redVal.flag, false);
  });

  it('covers extractEmbeddedSnapshot, compactAriaSnapshot, isSnapshotSparseForVision, and selectCompactToolSpecs', () => {
    assert.equal(extractEmbeddedSnapshot(''), null);
    assert.equal(extractEmbeddedSnapshot('### Page state\nshort'), null);
    assert.ok(extractEmbeddedSnapshot('### Page state\n```yaml\n- button "Go" [ref=e1]\n```'));
    assert.ok(extractEmbeddedSnapshot('- link "Home" [ref=e2]'));
    assert.equal(extractEmbeddedSnapshot('just plain text without refs'), null);

    const longSnap = [
      '### Ran Playwright code',
      '```js',
      'await page.click();',
      '```',
      '',
      '- generic:',
      '- generic:',
      '- none:',
      '```yaml',
      '- button "Submit" [ref=e1]',
      '```',
      ...Array.from({ length: 40 }, (_, i) => `- item ${i} with some extra text content here`),
    ].join('\n');
    const compacted = compactAriaSnapshot(longSnap, 180);
    assert.match(compacted, /truncated/);
    assert.equal(compacted.includes('await page.click'), false);

    assert.equal(isSnapshotSparseForVision('short'), true);
    assert.equal(isSnapshotSparseForVision(`${'a'.repeat(160)} canvas element only`), true);
    assert.equal(isSnapshotSparseForVision(`${'a'.repeat(160)} canvas with button inside`), false);

    const allTools = [
      { name: 'browser_navigate', description: 'Nav'.repeat(60), parameters: {} },
      { name: 'browser_pdf_save', description: 'Save PDF', parameters: {} },
      { name: 'browser_console_messages', description: 'Console logs', parameters: {} },
      { name: 'browser_network_requests', description: 'Network reqs', parameters: {} },
      { name: 'browser_drag', description: 'Drag drop', parameters: {} },
      { name: 'browser_resize', description: 'Resize viewport', parameters: {} },
      { name: 'browser_other_unused', description: 'Other', parameters: {} },
    ];
    const selectedAll = selectCompactToolSpecs(
      allTools,
      'Save invoice pdf, check console error, inspect network api, drag slider, resize mobile viewport',
      { supportsPdf: true }
    );
    const names = selectedAll.map((t) => t.name);
    assert.ok(names.includes('browser_pdf_save'));
    assert.ok(names.includes('browser_console_messages'));
    assert.ok(names.includes('browser_network_requests'));
    assert.ok(names.includes('browser_drag'));
    assert.ok(names.includes('browser_resize'));
    assert.equal(names.includes('browser_other_unused'), false);
    assert.ok(selectedAll[0].description.endsWith('...'));

    const noPdf = selectCompactToolSpecs(allTools, 'print pdf receipt', { supportsPdf: false });
    assert.equal(
      noPdf.some((t) => t.name === 'browser_pdf_save'),
      false
    );
  });
});
