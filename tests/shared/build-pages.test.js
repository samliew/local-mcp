// @ts-check
import assert from 'node:assert/strict';
import { readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildPages } from '../../scripts/build-pages.mjs';
import { createTempDir } from '../helpers/test-utils.js';

const TEST_PAGES_URL = ['https://', 'samliew', '.github.io', '/local-mcp/'].join('');
const TEST_REPO_URL = ['https://', 'github', '.com', '/samliew/local-mcp'].join('');

describe('scripts/build-pages.mjs', () => {
  it('generates index.html, CSS assets, robots.txt, sitemap.xml, llms.txt, and .nojekyll', async (t) => {
    const tmpDir = await createTempDir('local-mcp-pages-', t);
    try {
      const result = await buildPages({
        outDir: tmpDir,
        pagesUrl: TEST_PAGES_URL,
        repoUrl: TEST_REPO_URL,
        googleSiteVerification: 'test-token-123',
      });

      assert.equal(result.pagesUrl, TEST_PAGES_URL);
      assert.equal(result.repoUrl, TEST_REPO_URL);
      assert.ok(result.headingCount > 0, 'Expected headings parsed from README.md');

      const expectedFiles = [
        'index.html',
        'assets/common.css',
        'assets/docs.css',
        'robots.txt',
        'sitemap.xml',
        'llms.txt',
        '.nojekyll',
      ];
      for (const rel of expectedFiles) {
        const info = await stat(path.join(tmpDir, rel));
        assert.ok(info.isFile(), `Expected file ${rel} to exist`);
      }

      const [html, robots, sitemap, llms] = await Promise.all([
        readFile(path.join(tmpDir, 'index.html'), 'utf8'),
        readFile(path.join(tmpDir, 'robots.txt'), 'utf8'),
        readFile(path.join(tmpDir, 'sitemap.xml'), 'utf8'),
        readFile(path.join(tmpDir, 'llms.txt'), 'utf8'),
      ]);

      assert.ok(html.includes(`<link rel="canonical" href="${TEST_PAGES_URL}">`));
      assert.ok(html.includes('"@type": "SoftwareApplication"'));
      assert.ok(html.includes(`href="${TEST_REPO_URL}"`));
      assert.ok(html.includes('name="google-site-verification" content="test-token-123"'));
      assert.ok(html.includes('class="docs-toc"'));
      assert.ok(html.includes('id="local-browser-browsermcp"') || html.includes('id="features"'));

      assert.ok(robots.includes(`Sitemap: ${TEST_PAGES_URL}sitemap.xml`));
      assert.ok(sitemap.includes(`<loc>${TEST_PAGES_URL}</loc>`));
      assert.ok(llms.includes('# Local MCP'));
      assert.ok(llms.includes(TEST_PAGES_URL));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('omits google-site-verification meta tag when no token is provided', async (t) => {
    const tmpDir = await createTempDir('local-mcp-pages-notok-', t);
    try {
      await buildPages({
        outDir: tmpDir,
        pagesUrl: TEST_PAGES_URL,
        repoUrl: TEST_REPO_URL,
        googleSiteVerification: '',
      });
      const html = await readFile(path.join(tmpDir, 'index.html'), 'utf8');
      assert.ok(!html.includes('google-site-verification'));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
