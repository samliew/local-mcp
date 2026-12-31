// @ts-check
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pickFolderNative } from '../../src/local-folder/folder-picker.js';

test('pickFolderNative: throws when native picker binary is unavailable', async () => {
  await assert.rejects(
    () =>
      pickFolderNative({
        execFileFn: async () => {
          const err = /** @type {NodeJS.ErrnoException} */ (new Error('spawn ENOENT'));
          err.code = 'ENOENT';
          throw err;
        },
      }),
    { code: 'ENOENT' }
  );
});

test('pickFolderNative: invokes PowerShell FolderBrowserDialog on win32 and trims selection', async () => {
  /** @type {Array<{ file: string, args: string[] }>} */
  const calls = [];
  const result = await pickFolderNative({
    platform: 'win32',
    execFileFn: async (file, args) => {
      calls.push({ file, args });
      return { stdout: '  C:\\Users\\Sam\\Projects\r\n' };
    },
  });
  assert.equal(result, 'C:\\Users\\Sam\\Projects');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'powershell.exe');
  assert.ok(calls[0].args.includes('-STA'));
});

test('pickFolderNative: invokes osascript on darwin and returns null on empty cancel output', async () => {
  /** @type {string[]} */
  const files = [];
  const selected = await pickFolderNative({
    platform: 'darwin',
    execFileFn: async (file) => {
      files.push(file);
      return { stdout: '/Users/sam/Work\n' };
    },
  });
  assert.equal(selected, '/Users/sam/Work');

  const cancelled = await pickFolderNative({
    platform: 'darwin',
    execFileFn: async (file) => {
      files.push(file);
      return { stdout: '   \n' };
    },
  });
  assert.equal(cancelled, null);
  assert.deepEqual(files, ['osascript', 'osascript']);
});

test('pickFolderNative: invokes zenity on linux and returns null on rejection', async () => {
  /** @type {string[]} */
  const files = [];
  const selected = await pickFolderNative({
    platform: 'linux',
    execFileFn: async (file, args) => {
      files.push(file);
      assert.ok(args.includes('--directory'));
      return { stdout: '/home/sam/docs\n' };
    },
  });
  assert.equal(selected, '/home/sam/docs');

  const failed = await pickFolderNative({
    platform: 'linux',
    execFileFn: async () => {
      const err = /** @type {Error & { code?: unknown }} */ (new Error('zenity cancelled'));
      err.code = 1;
      throw err;
    },
  });
  assert.equal(failed, null);
  assert.deepEqual(files, ['zenity']);
});
