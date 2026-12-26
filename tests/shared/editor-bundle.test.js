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

test('lintYamlText flags leading tabs outside blocks and skips literal/folded block scalars', async () => {
  const { lintYamlText } = await import('../../src/shared/editor-client.js');

  const withTab = lintYamlText('name: demo\n\tbad: true\n');
  assert.equal(withTab.length, 1);
  assert.match(withTab[0].message, /spaces, not tabs/i);

  const literalBlock = lintYamlText('script: |\n\techo one\n  echo two\n\t  echo three\nnext: ok\n\tbad: true\n');
  assert.equal(literalBlock.length, 1, 'should skip literal block tabs and catch tab after block ends');

  const indentedLiteral = lintYamlText('steps:\n  - run: |-\n      echo a\n      \techo b\n\tbad: 1\n');
  assert.equal(indentedLiteral.length, 1);

  const foldedBlock = lintYamlText('desc: >\n  line 1\n  \tline 2\n  \n  line 3\n\tbad: 2\n');
  assert.equal(foldedBlock.length, 1);

  const reversedChomp = lintYamlText('script: |2-   \n  \tok\nnext: 1\n\tbad: 3\n');
  assert.equal(reversedChomp.length, 1);
});
