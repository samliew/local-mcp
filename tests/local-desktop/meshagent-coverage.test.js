// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  buildManualAgentCommand,
  buildWindowsElevatedCommand,
  findLocalMeshAgentBinary,
} from '../../src/local-desktop/meshagent-installer.js';

describe('meshagent-installer.js coverage', () => {
  /** @type {string} */
  let tmpDir;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-ma-cov-'));
  });

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('buildWindowsElevatedCommand, buildManualAgentCommand, and findLocalMeshAgentBinary work', async () => {
    const cmd = buildWindowsElevatedCommand('C:\\MeshAgent\\MeshAgent.exe', '-fullinstall');
    assert.ok(cmd.includes('Start-Process'));
    assert.ok(cmd.includes('-fullinstall'));

    const manual = buildManualAgentCommand({
      action: 'install',
      installersDir: tmpDir,
    });
    assert.ok(typeof manual === 'string' && manual.length > 0);

    const found = await findLocalMeshAgentBinary({
      installersDir: tmpDir,
      platform: 'win32',
      existsSyncFn: () => false,
    });
    assert.equal(found, null);
  });
});
