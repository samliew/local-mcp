// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { extractReadableContent } from '../../src/local-folder/tools/web-tools.js';

describe('web-tools GFM Markdown extraction (turndown-plugin-gfm)', () => {
  it('preserves GFM tables and strikethrough in readable articles', () => {
    const html = `<!doctype html>
<html>
  <head><title>GFM Test</title></head>
  <body>
    <article>
      <h1>Release Matrix</h1>
      <p>Old behaviour <del>deprecated</del> is now replaced with streaming.</p>
      <table>
        <thead>
          <tr><th>Service</th><th>Port</th></tr>
        </thead>
        <tbody>
          <tr><td>Gateway</td><td>8932</td></tr>
          <tr><td>Dashboard</td><td>8933</td></tr>
        </tbody>
      </table>
    </article>
  </body>
</html>`;

    const res = extractReadableContent(html, { format: 'markdown' });
    assert.match(res.text, /\|\s*Service\s*\|\s*Port\s*\|/);
    assert.match(res.text, /\|\s*Gateway\s*\|\s*8932\s*\|/);
    assert.match(res.text, /~deprecated~/);
  });

  it('preserves GFM task list checkboxes on HTML fragments', () => {
    const html = `<ul>
      <li><input type="checkbox" checked> Enable Brotli</li>
      <li><input type="checkbox"> Enable Webhooks</li>
    </ul>`;

    const res = extractReadableContent(html, { format: 'markdown' });
    assert.match(res.text, /\[x\]\s+Enable Brotli/i);
    assert.match(res.text, /\[\s\]\s+Enable Webhooks/i);
  });
});
