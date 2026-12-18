// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  killProcessTree,
  MdmCliClient,
  MdmIpcClient,
  MdmIpcError,
  readIpcEndpoint,
} from '../../src/local-download/mdm-client.js';

describe('mdm-client.js unit coverage', () => {
  /** @type {string} */
  let tmpDir;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mdm-client-'));
  });

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('MdmIpcError stores message, code, and retryable', () => {
    const err = new MdmIpcError('Not found', 'ENOENT', true);
    assert.equal(err.name, 'MdmIpcError');
    assert.equal(err.code, 'ENOENT');
    assert.equal(err.message, 'Not found');
    assert.equal(err.retryable, true);
  });

  it('readIpcEndpoint rejects on missing files and reads valid ipc.json + ipc.token', async () => {
    await assert.rejects(() => readIpcEndpoint(tmpDir), /ENOENT/);

    await writeFile(path.join(tmpDir, 'ipc.json'), 'not-json');
    await assert.rejects(() => readIpcEndpoint(tmpDir));

    await writeFile(path.join(tmpDir, 'ipc.json'), JSON.stringify({ port: 0, token: 'tok-123' }));
    await assert.rejects(() => readIpcEndpoint(tmpDir));

    await writeFile(path.join(tmpDir, 'ipc.json'), JSON.stringify({ port: 49999, token: 'tok-123' }));
    const ep = await readIpcEndpoint(tmpDir);
    assert.equal(ep.port, 49999);
    assert.equal(ep.token, 'tok-123');
  });

  it('killProcessTree safely ignores invalid and self PIDs', async () => {
    await assert.doesNotReject(() => killProcessTree(0));
    await assert.doesNotReject(() => killProcessTree(-1));
    await assert.doesNotReject(() => killProcessTree(process.pid));
  });

  it('MdmIpcClient and MdmCliClient initialize cleanly', () => {
    const ipc = new MdmIpcClient({ dataDir: tmpDir });
    assert.ok(ipc);

    const cli = new MdmCliClient({ cliBin: 'mdm', dataDir: tmpDir });
    assert.ok(cli);
  });
});
