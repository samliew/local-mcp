// @ts-check
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import {
  buildResourceUri,
  completeArgument,
  listAllResources,
  mimeFor,
  parseResourceUri,
  readResourceContents,
} from '../../src/local-folder/resources.js';
import { createWebTools, extractReadableContent } from '../../src/local-folder/tools/web-tools.js';

describe('local-folder resources and web-tools branch coverage', () => {
  it('covers mimeFor, buildResourceUri, parseResourceUri, listAllResources, readResourceContents, and completeArgument', async () => {
    const tmpDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'lmcp-res-br-')));
    try {
      await mkdir(path.join(tmpDir, 'sub'), { recursive: true });
      await mkdir(path.join(tmpDir, 'node_modules'), { recursive: true });
      await writeFile(path.join(tmpDir, 'hello.md'), '# Title\nBody', 'utf8');
      await writeFile(path.join(tmpDir, 'sub', 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
      await writeFile(path.join(tmpDir, 'sub', 'raw.bin'), Buffer.from([0x01, 0x00, 0x02]));
      await writeFile(path.join(tmpDir, '.env'), 'SECRET=1', 'utf8');

      assert.equal(mimeFor('a.ts'), 'text/typescript');
      assert.equal(mimeFor('a.unknown'), 'text/plain');

      assert.throws(() => parseResourceUri('https://example.com/a'), /Unsupported resource URI scheme/i);
      assert.throws(() => parseResourceUri('not a uri'), /Invalid resource URI/i);
      assert.throws(() => parseResourceUri('lmcp-folder:///'), /missing a mount name/i);
      assert.deepEqual(parseResourceUri(buildResourceUri('proj', 'sub/icon.png')), {
        mount: 'proj',
        path: 'sub/icon.png',
      });

      const mounts = new MountManager();
      const mount = mounts.addMount(tmpDir, { readOnly: false });

      const listed = await listAllResources(mounts);
      assert.ok(listed.some((r) => r.name === `${mount.name}/hello.md`));
      assert.equal(
        listed.some((r) => r.name.includes('.env')),
        false
      );

      // Directory read
      const dirRes = await readResourceContents(mounts, buildResourceUri(mount.name, ''));
      assert.equal(dirRes.mimeType, 'application/json');
      assert.match(String(dirRes.text), /hello\.md/);

      // Text read
      const txtRes = await readResourceContents(mounts, buildResourceUri(mount.name, 'hello.md'));
      assert.equal(txtRes.mimeType, 'text/markdown');
      assert.match(String(txtRes.text), /# Title/);

      // Binary reads (known mime + fallback octet-stream)
      const pngRes = await readResourceContents(mounts, buildResourceUri(mount.name, 'sub/icon.png'));
      assert.equal(pngRes.mimeType, 'image/png');
      assert.ok(pngRes.blob);
      const binRes = await readResourceContents(mounts, buildResourceUri(mount.name, 'sub/raw.bin'));
      assert.equal(binRes.mimeType, 'application/octet-stream');
      assert.ok(binRes.blob);

      // SecretGuard block
      await assert.rejects(() => readResourceContents(mounts, buildResourceUri(mount.name, '.env')), /Secret|Blocked/i);

      // completeArgument branches: mount, unknown arg, path at root, path in subdir, missing dir
      assert.deepEqual(await completeArgument(mounts, 'mount', mount.name.slice(0, 2)), [mount.name]);
      assert.deepEqual(await completeArgument(mounts, 'other', 'x'), []);
      const rootComp = await completeArgument(mounts, 'path', 'h', { mount: mount.name });
      assert.deepEqual(rootComp, ['hello.md']);
      const subComp = await completeArgument(mounts, 'path', 'sub/i', { mount: mount.name });
      assert.deepEqual(subComp, ['sub/icon.png']);
      const missComp = await completeArgument(mounts, 'path', 'nope/x', { mount: mount.name });
      assert.deepEqual(missComp, []);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers extractReadableContent (markdown, text, script/style stripping) and fetch_url caching & 304 revalidation', async () => {
    const html = `
      <html><head><title>Doc</title><style>body{color:red}</style></head>
      <body><script>alert(1)</script><scriptable>ok</scriptable>
      <article><h1>Hello</h1><p>Paragraph text for readability extraction testing.</p></article>
      <script>unterminated</body></html>
    `;
    const md = extractReadableContent(html, { format: 'markdown' });
    assert.match(md.text, /Hello/);
    const txt = extractReadableContent(html, { format: 'text' });
    assert.match(txt.text, /Paragraph text/);
    const emptyFallback = extractReadableContent('<div>plain</div>', { format: 'markdown' });
    assert.match(emptyFallback.text, /plain/);

    let calls = 0;
    const tools = createWebTools({
      ttlMs: 5,
      fetchFn: /** @type {any} */ (
        async (/** @type {string} */ url, /** @type {any} */ opts) => {
          calls += 1;
          if (opts?.headers?.['if-none-match'] === '"v1"') {
            return {
              finalUrl: url,
              status: 304,
              contentType: 'text/html',
              body: Buffer.from(''),
              etag: '"v1"',
            };
          }
          return {
            finalUrl: url,
            status: 200,
            contentType: url.includes('plain') ? 'text/plain' : 'text/html; charset=utf-8',
            body: Buffer.from(url.includes('plain') ? 'raw plain text' : html, 'utf8'),
            etag: '"v1"',
          };
        }
      ),
    });
    const fetchTool = /** @type {any} */ (tools[0]);

    // First fetch (cache miss -> 200)
    const r1 = await fetchTool.handler({ url: 'https://example.com/page?x=1', format: 'markdown', maxChars: 600 }, {});
    assert.equal(r1.status, 200);
    assert.equal(calls, 1);

    // Immediate second fetch (fresh cache hit)
    const r2 = await fetchTool.handler({ url: 'https://example.com/page?x=1', format: 'markdown', maxChars: 600 }, {});
    assert.equal(r2.cached, true);
    assert.equal(calls, 1);

    // Wait for TTL expiry -> 304 revalidation
    await new Promise((r) => setTimeout(r, 15));
    const r3 = await fetchTool.handler({ url: 'https://example.com/page?x=1', format: 'markdown', maxChars: 600 }, {});
    assert.equal(r3.revalidated, true);
    assert.equal(calls, 2);

    // Raw format + plain text
    const r4 = await fetchTool.handler({ url: 'https://example.com/plain', format: 'raw' }, {});
    assert.equal(r4.text, 'raw plain text');
  });
});
