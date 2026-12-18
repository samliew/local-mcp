// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { extractAstOutline, extractSymbolBodies, searchWithRipgrep } from '../../src/local-folder/tools/code-intel.js';
import { createDocTools } from '../../src/local-folder/tools/doc-tools.js';

describe('code-intel.js coverage3', () => {
  /** @type {string} */
  let tmpDir;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-ci3-'));
    await writeFile(path.join(tmpDir, 'sample.ts'), 'export function FooBar() { return 123; }\n');
  });

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('searchWithRipgrep handles regex + case-insensitive and extractSymbolBodies handles Markdown', async () => {
    const hits = await searchWithRipgrep({
      mountRoot: tmpDir,
      searchRoot: tmpDir,
      query: 'foobar\\(\\)',
      isRegex: true,
      caseSensitive: false,
      contextLines: 0,
      maxResults: 5,
      secretGuardEnabled: true,
    });
    assert.ok(Array.isArray(hits));
    assert.equal(hits.length, 1);

    const md = '# Intro\nHello\n## Details\nWorld\n';
    const bodies = extractSymbolBodies(md, 'doc.md', 'Details');
    assert.equal(bodies.length, 1);
    assert.ok(bodies[0].content.includes('World'));

    const goOutline = extractAstOutline('func main() {}\nfunc helper(x int) int { return x }\n', 'main.go');
    assert.deepEqual(
      goOutline.map((e) => e.name),
      ['main', 'helper']
    );

    const docTools = createDocTools();
    assert.ok(docTools.some((t) => t.name === 'read_document'));
  });
});
