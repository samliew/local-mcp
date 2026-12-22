// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runPresetProcess } from '../../src/shared/preset-runner.js';
import { normalizeProcessName, ProcessRegistry, processRegistry } from '../../src/shared/process-registry.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('ProcessRegistry', () => {
  it('normalizes Windows and POSIX executable paths to lowercase substrings', () => {
    assert.equal(normalizeProcessName('C:\\Windows\\System32\\cmd.exe'), 'cmd');
    assert.equal(normalizeProcessName('powershell.exe'), 'powershell');
    assert.equal(normalizeProcessName('/usr/local/bin/cloudflared'), 'cloudflared');
    assert.equal(normalizeProcessName('npm.cmd'), 'npm');
    assert.equal(normalizeProcessName('script.BAT'), 'script');
    assert.equal(normalizeProcessName(''), '');
    assert.equal(normalizeProcessName(null), '');
  });

  it('registers, lists, unregisters PIDs, ignores invalid/self PIDs, and notifies listeners', () => {
    const reg = new ProcessRegistry({ killFn: async () => {} });
    let changes = 0;
    const unsub = reg.onChange(() => {
      changes += 1;
    });

    // Invalid and self PIDs are ignored
    reg.registerPid(0, { name: 'cmd' });
    reg.registerPid(-5, { name: 'cmd' });
    reg.registerPid(process.pid, { name: 'node' });
    reg.registerPid(null, { name: 'node' });
    assert.equal(reg.size, 0);
    assert.equal(changes, 0);

    const unreg1 = reg.registerPid(999901, { name: 'C:\\Windows\\System32\\cmd.exe', label: 'preset' });
    const unreg2 = reg.registerPid(999902, { name: 'powershell.exe', label: 'folder-job' });
    assert.equal(reg.size, 2);
    assert.equal(changes, 2);

    const list = reg.listActive();
    assert.equal(list.length, 2);
    assert.equal(list[0].pid, 999901);
    assert.equal(list[0].name, 'cmd');
    assert.equal(list[0].label, 'preset');
    assert.equal(list[1].pid, 999902);
    assert.equal(list[1].name, 'powershell');

    unreg1();
    assert.equal(reg.size, 1);
    assert.equal(changes, 3);

    // Calling unregister again is a no-op
    unreg1();
    assert.equal(changes, 3);

    unsub();
    unreg2();
    assert.equal(reg.size, 0);
    assert.equal(changes, 3);
  });

  it('auto-unregisters ChildProcess instances on exit, close, or error', () => {
    const reg = new ProcessRegistry({ killFn: async () => {} });

    const c1 = Object.assign(new EventEmitter(), { pid: 888801, spawnfile: 'C:\\Windows\\System32\\cmd.exe' });
    const c2 = Object.assign(new EventEmitter(), { pid: 888802, spawnfile: '/bin/sh' });
    const c3 = Object.assign(new EventEmitter(), { pid: 888803, spawnfile: 'node.exe' });

    reg.registerChild(c1, { label: 'preset' });
    reg.registerChild(c2, { label: 'terminal-exec' });
    reg.registerChild(c3, { label: 'playwright' });
    assert.equal(reg.size, 3);
    assert.equal(reg.listActive().find((e) => e.pid === 888801)?.name, 'cmd');

    c1.emit('exit', 0);
    assert.equal(reg.size, 2);
    c2.emit('close', 0);
    assert.equal(reg.size, 1);
    c3.emit('error', new Error('boom'));
    assert.equal(reg.size, 0);
  });

  it('killAll() terminates every tracked PID via killFn and clears the registry', async () => {
    /** @type {number[]} */
    const killed = [];
    const reg = new ProcessRegistry({
      killFn: async (pid) => {
        killed.push(pid);
      },
    });

    reg.registerPid(777701, { name: 'cmd', label: 'preset' });
    reg.registerPid(777702, { name: 'node', label: 'meshcentral' });

    const targeted = await reg.killAll();
    assert.deepEqual(targeted.sort(), [777701, 777702]);
    assert.deepEqual(killed.sort(), [777701, 777702]);
    assert.equal(reg.size, 0);

    // Second killAll() is a clean no-op
    assert.deepEqual(await reg.killAll(), []);
  });

  it('runPresetProcess registers its child in the singleton processRegistry and unregisters on exit', async () => {
    const beforePids = new Set(processRegistry.listActive().map((e) => e.pid));
    /** @type {number[]} */
    const observedPids = [];
    const unsub = processRegistry.onChange(() => {
      for (const entry of processRegistry.listActive()) {
        if (entry.label === 'preset' && !beforePids.has(entry.pid)) {
          observedPids.push(entry.pid);
        }
      }
    });
    try {
      const res = await runPresetProcess(
        { command: process.execPath, args: ['-e', 'console.log("tracked_ok")'] },
        { cwd: process.cwd(), timeoutMs: 15_000 }
      );
      assert.ok(res.stdout.includes('tracked_ok'));
      assert.ok(observedPids.length > 0, 'Expected preset subprocess PID to be registered while running');
      for (const pid of observedPids) {
        assert.equal(
          processRegistry.listActive().some((e) => e.pid === pid),
          false,
          `Expected PID ${pid} to be unregistered after exit`
        );
      }
    } finally {
      unsub();
    }
  });

  it('stop.bat reads trackedProcesses from state.json and uses taskkill /T /F', async () => {
    const bat = await readFile(path.join(ROOT_DIR, 'stop.bat'), 'utf8');
    assert.match(bat, /trackedProcesses/);
    assert.match(bat, /taskkill \/PID \$t\.pid \/T \/F/);
    assert.match(bat, /taskkill \/PID \$_\.OwningProcess \/T \/F/);
  });

  it('killAll() invokes gracefulStop hook first and falls back to killFn only on failure/timeout', async () => {
    /** @type {number[]} */
    const forceKilled = [];
    let gracefulCalls = 0;
    const reg = new ProcessRegistry({
      gracefulStopTimeoutMs: 40,
      killFn: async (pid) => {
        forceKilled.push(pid);
      },
    });

    reg.registerPid(666601, {
      name: 'node',
      label: 'elevated-worker',
      gracefulStop: async () => {
        gracefulCalls += 1;
      },
    });
    reg.registerPid(666602, {
      name: 'node',
      label: 'elevated-worker-fail',
      gracefulStop: async () => {
        throw new Error('pipe dead');
      },
    });
    reg.registerPid(666603, {
      name: 'node',
      label: 'elevated-worker-slow',
      gracefulStop: () => new Promise(() => {}),
    });

    // listActive() strips internal _gracefulStop
    assert.equal('_gracefulStop' in reg.listActive()[0], false);

    const targeted = await reg.killAll();
    assert.equal(targeted.length, 3);
    assert.equal(gracefulCalls, 1);
    assert.deepEqual(forceKilled.sort(), [666602, 666603]);
  });
});
