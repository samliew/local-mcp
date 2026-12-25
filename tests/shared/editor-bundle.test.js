// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import zlib from 'node:zlib';

const EDITOR_SRC_PATH = path.resolve('src', 'shared', 'editor-client.js');
const EDITOR_BUNDLE_PATH = path.resolve('src', 'shared', 'dist', 'editor.bundle.js');

test('editor.bundle.js exists, parses cleanly, and stays within size budgets', async () => {
  const [src, code] = await Promise.all([
    fs.readFile(EDITOR_SRC_PATH, 'utf8'),
    fs.readFile(EDITOR_BUNDLE_PATH, 'utf8'),
  ]);
  const rawBytes = Buffer.byteLength(code, 'utf8');
  const brotliBytes = zlib.brotliCompressSync(Buffer.from(code, 'utf8')).length;

  assert.ok(rawBytes > 50_000, `expected non-trivial bundle, got ${rawBytes} bytes`);
  assert.ok(rawBytes < 460_000, `expected raw bundle < 460 KB, got ${rawBytes} bytes`);
  assert.ok(brotliBytes < 145_000, `expected brotli bundle < 145 KB, got ${brotliBytes} bytes`);

  // Ensure valid JS syntax
  assert.doesNotThrow(() => new vm.Script(code, { filename: 'editor.bundle.js' }));

  // Ensure our custom theme in editor-client.js never exceeds font-weight 500
  assert.equal(/fontWeight\s*:\s*['"]?(?:600|700|800|900|bold|bolder)/i.test(src), false);
});
