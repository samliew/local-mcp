// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  findListeningPids,
  forceKillPidIfNameMatches,
  forceKillPort,
  killProcessTree,
  parseNetstatListeners,
} from '../../src/shared/force-stop.js';

const NETSTAT = [
  '  Proto  Local Address          Foreign Address        State           PID',
  '  TCP    127.0.0.1:8933         0.0.0.0:0              LISTENING       37224',
  '  TCP    127.0.0.1:18933        0.0.0.0:0              LISTENING       99',
  '  TCP    127.0.0.1:8933         127.0.0.1:50000        ESTABLISHED     11',
].join('\r\n');

test('parseNetstatListeners matches exact listening port only', () => {
  assert.deepEqual(parseNetstatListeners(NETSTAT, 8933), [37224]);
  assert.deepEqual(parseNetstatListeners(NETSTAT, 1234), []);
});

test('forceKillPort taskkills process trees on win32', async () => {
  /** @type {string[][]} */
  const calls = [];
  const pids = await forceKillPort(
    8933,
    async (file, args) => {
      calls.push([file, ...args]);
      return file === 'netstat' ? NETSTAT : '';
    },
    'win32'
  );
  assert.deepEqual(pids, [37224]);
  assert.deepEqual(calls[1], ['taskkill', '/PID', '37224', '/T', '/F']);
});

test('forceKillPidIfNameMatches kills matching win32 process and skips reused PIDs', async () => {
  /** @type {string[][]} */
  const calls = [];
  const matched = await forceKillPidIfNameMatches(
    41234,
    'misterdownloadmanager',
    async (file, args) => {
      calls.push([file, ...args]);
      if (file === 'tasklist') {
        return '"misterdownloadmanager.exe","41234","Console","1","25,000 K"\r\n';
      }
      return '';
    },
    'win32'
  );
  assert.equal(matched, true);
  assert.deepEqual(calls[0], ['tasklist', '/FI', 'PID eq 41234', '/FO', 'CSV', '/NH']);
  assert.deepEqual(calls[1], ['taskkill', '/PID', '41234', '/T', '/F']);

  /** @type {string[][]} */
  const mismatchCalls = [];
  const skipped = await forceKillPidIfNameMatches(
    41235,
    'misterdownloadmanager',
    async (file, args) => {
      mismatchCalls.push([file, ...args]);
      return '"notepad.exe","41235","Console","1","5,000 K"\r\n';
    },
    'win32'
  );
  assert.equal(skipped, false);
  assert.equal(mismatchCalls.length, 1);
});

test('findListeningPids parses lsof output on POSIX', async () => {
  const pids = await findListeningPids(
    8933,
    async (file, args) => {
      assert.equal(file, 'lsof');
      assert.deepEqual(args, ['-t', '-iTCP:8933', '-sTCP:LISTEN']);
      return '101\n202\ninvalid\n0\n';
    },
    'linux'
  );
  assert.deepEqual(pids, [101, 202]);
});

test('forceKillPidIfNameMatches handles invalid PIDs, self PID, empty name, and POSIX mismatch', async () => {
  const noopExec = async () => '';
  assert.equal(await forceKillPidIfNameMatches(0, 'node', noopExec, 'win32'), false);
  assert.equal(await forceKillPidIfNameMatches(-5, 'node', noopExec, 'win32'), false);
  assert.equal(await forceKillPidIfNameMatches(process.pid, 'node', noopExec, 'win32'), false);
  assert.equal(await forceKillPidIfNameMatches(99999, '   ', noopExec, 'win32'), false);
  assert.equal(await forceKillPidIfNameMatches(99999, 'node', async () => 'INFO: No tasks', 'win32'), false);
  assert.equal(await forceKillPidIfNameMatches(99999, 'node', async () => 'python3\n', 'linux'), false);
});

test('killProcessTree uses hidden taskkill on win32 and ignores invalid or self PIDs', async () => {
  /** @type {string[][]} */
  const calls = [];
  const mockExec = async (/** @type {string} */ file, /** @type {string[]} */ args) => {
    calls.push([file, ...args]);
    return '';
  };

  await killProcessTree(0, { exec: mockExec, platform: 'win32' });
  await killProcessTree(-1, { exec: mockExec, platform: 'win32' });
  await killProcessTree(process.pid, { exec: mockExec, platform: 'win32' });
  assert.equal(calls.length, 0);

  await killProcessTree(54321, { exec: mockExec, platform: 'win32' });
  assert.deepEqual(calls, [['taskkill', '/PID', '54321', '/T', '/F']]);
});

test('forceKillPidIfNameMatches handles Linux >15-char comm= truncation', async () => {
  const matched = await forceKillPidIfNameMatches(
    9999999,
    'misterdownloadmanager',
    async (file, args) => {
      if (file === 'ps' && args.includes('comm=')) return 'misterdownloadm\n';
      return '';
    },
    'linux'
  );
  assert.equal(matched, true);
});
