// @ts-check
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickFolderNative } from '../../src/local-folder/folder-picker.js';

test('pickFolderNative: returns null when native picker binary is unavailable', async () => {
  const prevPath = process.env.PATH;
  process.env.PATH = '';
  try {
    const result = await pickFolderNative();
    assert.equal(result, null);
  } finally {
    process.env.PATH = prevPath;
  }
});
