// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { runFolderPickerTui, runTui } from '../../src/shared/tui/index.js';

test('runFolderPickerTui: returns null in non-TTY stream', async () => {
  const stdin = /** @type {any} */ (new PassThrough());
  const stdout = /** @type {any} */ (new PassThrough());
  stdin.isTTY = false;
  stdout.isTTY = false;

  let output = '';
  stdout.on('data', (/** @type {Buffer} */ chunk) => {
    output += chunk.toString('utf8');
  });

  const result = await runFolderPickerTui({ stdin, stdout });
  assert.equal(result, null);
  assert.match(output, /Non-interactive terminal detected/);
});

test('runTui: rejects cleanly when dashboard port is unreachable', async () => {
  const stdin = /** @type {any} */ (new PassThrough());
  const stdout = /** @type {any} */ (new PassThrough());
  stdin.isTTY = false;
  stdout.isTTY = false;

  await assert.rejects(() => runTui({ stdin, stdout, port: 1 }));
});
