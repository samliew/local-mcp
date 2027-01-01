// @ts-check
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createTempDir, getFreePort } from '../helpers/test-utils.js';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'local-mcp.js');

/**
 * Spawns `node bin/local-mcp.js ...` in an isolated `LOCAL_MCP_DATA_DIR`.
 *
 * @param {string[]} args
 * @param {string} dataDir
 */
async function runCli(args, dataDir) {
  return execFileAsync(process.execPath, [CLI_PATH, ...args], {
    env: {
      ...process.env,
      LOCAL_MCP_DATA_DIR: dataDir,
      LOCAL_MCP_NO_UPDATE_CHECK: '1',
    },
    timeout: 15_000,
    windowsHide: true,
  });
}

describe('Phase 3.2: non-interactive init --yes --json', () => {
  it('emits pure valid JSON on stdout, defaults to local-only, supports ssh/--surface, and merges mounts', async (t) => {
    const dataDir = await createTempDir('lmcp-init-data-', t);
    const mountsRoot = await createTempDir('lmcp-init-mounts-', t);
    const mountA = path.join(mountsRoot, 'proj-a');
    const mountB = path.join(mountsRoot, 'proj-b');
    const mountC = path.join(mountsRoot, 'proj-c');
    await Promise.all([
      mkdir(mountA, { recursive: true }),
      mkdir(mountB, { recursive: true }),
      mkdir(mountC, { recursive: true }),
    ]);

    const port = await getFreePort();

    // First run: safe local-only default, ssh included, --tool-profile minimal_coding
    const run1 = await runCli(
      [
        'init',
        '--yes',
        '--services',
        'folder,ssh',
        '--mounts',
        mountA,
        '--port',
        String(port),
        '--read-only',
        '--tool-profile',
        'minimal_coding',
        '--json',
      ],
      dataDir
    );
    const parsed1 = JSON.parse(run1.stdout.trim());
    assert.equal(parsed1.ok, true);
    assert.equal(parsed1.exposureMode, 'local-only');
    assert.deepEqual(parsed1.services, ['folder', 'ssh']);
    assert.equal(parsed1.proxyPort, port);
    assert.equal(parsed1.readOnlyMode, true);
    assert.equal(parsed1.toolProfile, 'minimal_coding');
    assert.equal(parsed1.mounts.length, 1);
    assert.equal(parsed1.mounts[0].allowRemoteMcp, false);

    // Second run WITHOUT --reset merges mountB and accepts --surface alias
    const run2 = await runCli(
      ['init', '--yes', '--services', 'folder,terminal', '--mounts', mountB, '--surface', 'codex_compat', '--json'],
      dataDir
    );
    const parsed2 = JSON.parse(run2.stdout.trim());
    assert.equal(parsed2.ok, true);
    assert.equal(parsed2.exposureMode, 'local-only');
    assert.equal(parsed2.toolProfile, 'codex_compat');
    assert.equal(parsed2.mounts.length, 2, 're-run without --reset must merge/append mounts');

    const cfgAfterMerge = JSON.parse(await readFile(path.join(dataDir, 'config.json'), 'utf8'));
    assert.equal(cfgAfterMerge.funnelEnabled, false);
    assert.equal(cfgAfterMerge.services.folder.enabled, true);
    assert.equal(cfgAfterMerge.services.terminal.enabled, true);
    assert.equal(cfgAfterMerge.services.folder.mounts.length, 2);

    // Third run WITH --reset replaces mounts cleanly
    const run3 = await runCli(
      ['init', '--yes', '--services', 'folder', '--mounts', mountC, '--reset', '--json'],
      dataDir
    );
    const parsed3 = JSON.parse(run3.stdout.trim());
    assert.equal(parsed3.mounts.length, 1);
    assert.equal(path.resolve(parsed3.mounts[0].path), path.resolve(mountC));
  });

  it('fails fast on invalid --services or --tool-profile in non-interactive mode', async (t) => {
    const dataDir = await createTempDir('lmcp-init-err-', t);
    await assert.rejects(() => runCli(['init', '--yes', '--services', 'nonexistent', '--json'], dataDir));
    await assert.rejects(() => runCli(['init', '--yes', '--tool-profile', 'invalid_preset', '--json'], dataDir));
  });
});
