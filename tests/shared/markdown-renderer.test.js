// @ts-check
import assert from 'node:assert/strict';
import { rm, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import {
  clearReadmeCache,
  loadReadmeHtml,
  renderMarkdownToHtml,
  slugifyHeading,
} from '../../src/shared/markdown-renderer.js';

describe('markdown-renderer', () => {
  it('generates GitHub-compatible heading slugs and suffixes duplicates', () => {
    /** @type {Map<string, number>} */
    const seen = new Map();
    assert.equal(slugifyHeading('Configuration & Data Locations', seen), 'configuration--data-locations');
    assert.equal(slugifyHeading('Local Browser (`/browser/mcp`)', seen), 'local-browser-browsermcp');
    assert.equal(slugifyHeading('Setup', seen), 'setup');
    assert.equal(slugifyHeading('Setup', seen), 'setup-1');
    assert.equal(slugifyHeading('Setup', seen), 'setup-2');
  });

  it('renders headings, lists, blockquotes, horizontal rules, tables, and fenced code blocks', () => {
    const md = [
      '# Title',
      '',
      'Intro with **bold**, *italic*, ~~strike~~, and `inline_code`.',
      '',
      '## Features',
      '',
      '- Item one with [Docs](https://modelcontextprotocol.io)',
      '- Item two with [Anchor](#features)',
      '',
      '1. Step one',
      '2. Step two',
      '',
      '> Quoted note with **emphasis**.',
      '',
      '---',
      '',
      '| Service | Path | Notes |',
      '| :--- | :---: | ---: |',
      '| **Browser** | `/browser/mcp` | A \\| B |',
      '',
      '```bash',
      'npm run start',
      'echo "<tag>"',
      '```',
    ].join('\n');

    const { html, headings } = renderMarkdownToHtml(md);

    assert.deepEqual(headings, [
      { level: 1, text: 'Title', id: 'title' },
      { level: 2, text: 'Features', id: 'features' },
    ]);

    assert.ok(html.includes('<h1 id="title">Title</h1>'));
    assert.ok(html.includes('<h2 id="features">Features</h2>'));
    assert.ok(html.includes('<strong>bold</strong>'));
    assert.ok(html.includes('<em>italic</em>'));
    assert.ok(html.includes('<del>strike</del>'));
    assert.ok(html.includes('<code>inline_code</code>'));
    assert.ok(
      html.includes('<a href="https://modelcontextprotocol.io" target="_blank" rel="noopener noreferrer">Docs</a>')
    );
    assert.ok(html.includes('<a href="#features">Anchor</a>'));
    assert.ok(html.includes('<ul><li>Item one'));
    assert.ok(html.includes('<ol><li>Step one</li><li>Step two</li></ol>'));
    assert.ok(html.includes('<blockquote><p>Quoted note with <strong>emphasis</strong>.</p></blockquote>'));
    assert.ok(html.includes('<hr />'));
    assert.match(
      html,
      /<div class="table-wrap" tabindex="0" role="region" aria-label="Data table"><table aria-label="Data table">/
    );
    assert.ok(html.includes('style="text-align:center"'));
    assert.ok(html.includes('A | B'));
    assert.ok(html.includes('class="md-code-block"'));
    assert.ok(html.includes('data-md-copy'));
    assert.ok(html.includes('echo &quot;&lt;tag&gt;&quot;'));
  });

  it('escapes raw HTML and strips dangerous URI schemes to prevent XSS', () => {
    const md = [
      '<script>alert("xss")</script>',
      '',
      '<img src=x onerror="alert(1)" />',
      '',
      '[Bad JS](javascript:alert(1))',
      '[Bad Data](data:text/html,<script>alert(1)</script>)',
      '[Safe Relative](./spec/architecture.md)',
    ].join('\n');

    const { html } = renderMarkdownToHtml(md);

    assert.ok(!html.includes('<script>'));
    assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));
    assert.ok(!html.includes('<img '));
    assert.ok(!html.includes('javascript:'));
    assert.ok(!html.includes('data:text/html'));
    assert.ok(html.includes('Bad JS'));
    assert.ok(html.includes('<a href="./spec/architecture.md">Safe Relative</a>'));
  });

  it('rewrites relative repository file and directory links to GitHub when repoBaseUrl is provided', () => {
    const repo = 'https://github.com/samliew/local-mcp';
    const md = [
      'See [`spec/architecture.md`](spec/architecture.md) and [`spec/`](spec/).',
      'Also [`AGENTS.md`](./AGENTS.md#rules), [MIT](LICENCE), [Anchor](#features), and [API](/hub?tab=api).',
    ].join('\n');

    const { html } = renderMarkdownToHtml(md, {
      repoBaseUrl: repo,
      repoBranch: 'main',
    });

    assert.ok(
      html.includes(
        `<a href="${repo}/blob/main/spec/architecture.md" target="_blank" rel="noopener noreferrer"><code>spec/architecture.md</code></a>`
      )
    );
    assert.ok(
      html.includes(`<a href="${repo}/tree/main/spec" target="_blank" rel="noopener noreferrer"><code>spec/</code></a>`)
    );
    assert.ok(
      html.includes(
        `<a href="${repo}/blob/main/AGENTS.md#rules" target="_blank" rel="noopener noreferrer"><code>AGENTS.md</code></a>`
      )
    );
    assert.ok(html.includes(`<a href="${repo}/blob/main/LICENCE" target="_blank" rel="noopener noreferrer">MIT</a>`));
    assert.ok(html.includes('<a href="#features">Anchor</a>'));
    assert.ok(html.includes('<a href="/hub?tab=api">API</a>'));
  });

  it('caches rendered README by mtimeMs and re-parses when file changes', async (t) => {
    clearReadmeCache();
    const tmpDir = await createTempDir('lmcp-md-', t);
    const mdPath = path.join(tmpDir, 'README.md');
    try {
      await writeFile(mdPath, '# First Version\n\n## Alpha\n', 'utf8');
      const first = await loadReadmeHtml(mdPath);
      assert.ok(first.html.includes('First Version'));
      assert.equal(first.headings.length, 2);

      // Second call with unchanged mtimeMs hits cache and returns same references
      const cached = await loadReadmeHtml(mdPath);
      assert.equal(cached.html, first.html);

      // Modify file and advance mtimeMs by 5 seconds to avoid coarse FS timestamp resolution
      await writeFile(mdPath, '# Second Version\n\n## Beta\n', 'utf8');
      const future = new Date(Date.now() + 5000);
      await utimes(mdPath, future, future);

      const updated = await loadReadmeHtml(mdPath);
      assert.ok(updated.html.includes('Second Version'));
      assert.equal(updated.headings[1].id, 'beta');

      // Missing file returns graceful fallback
      const missing = await loadReadmeHtml(path.join(tmpDir, 'DOES_NOT_EXIST.md'));
      assert.ok(missing.html.includes('could not be loaded'));
      assert.deepEqual(missing.headings, []);
    } finally {
      clearReadmeCache();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
