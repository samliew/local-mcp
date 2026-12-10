// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import { forceKillPort, parseNetstatListeners } from '../../src/shared/force-stop.js';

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
