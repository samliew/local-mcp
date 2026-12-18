// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  DEFAULT_MDM_VERSION,
  parseMdmSelfCheckOutput,
  parseSha256Sums,
  resolveDefaultMdmBinDir,
  resolveMdmAssetName,
  resolveMdmBinaries,
} from '../../src/local-download/mdm-installer.js';
import { buildMdmSpawnArgs, buildMdmSpawnEnv, MdmManager, redactMdmLog } from '../../src/local-download/mdm-manager.js';

describe('mdm-installer.js and mdm-manager.js unit coverage', () => {
  /** @type {string} */
  let tmpDir;

  before(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mdm-cov-'));
  });

  after(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('resolveDefaultMdmBinDir, resolveMdmAssetName, and parseSha256Sums work', () => {
    const dir = resolveDefaultMdmBinDir({ LOCALAPPDATA: tmpDir });
    assert.ok(dir.includes('mdm'));

    const winAsset = resolveMdmAssetName(DEFAULT_MDM_VERSION, 'win32', 'x64');
    assert.ok(winAsset.endsWith('.zip') || winAsset.endsWith('.tar.gz'));

    assert.throws(() => resolveMdmAssetName(DEFAULT_MDM_VERSION, 'sunos', 'x64'), /No official portable/i);

    const hash = 'a'.repeat(64);
    const sums = `${hash}  ${winAsset}\n`;
    assert.equal(parseSha256Sums(sums, winAsset), hash);
    assert.equal(parseSha256Sums(sums, 'other.zip'), null);
  });

  it('resolveMdmBinaries and parseMdmSelfCheckOutput handle missing binaries and output parsing', async () => {
    const bins = await resolveMdmBinaries({ binDir: tmpDir });
    assert.equal(bins.installed, false);

    const ok = parseMdmSelfCheckOutput(JSON.stringify({ ok: true, version: '0.6.0' }), 0);
    assert.equal(ok.ok, true);

    const bad = parseMdmSelfCheckOutput('not-json', 1);
    assert.equal(bad.ok, false);
  });

  it('redactMdmLog, buildMdmSpawnArgs, buildMdmSpawnEnv, and MdmManager work', () => {
    const redacted = redactMdmLog('token=secret123', ['secret123']);
    assert.ok(!redacted.includes('secret123'));
    assert.ok(redacted.includes('[REDACTED]'));

    const args = buildMdmSpawnArgs({ dataDir: tmpDir, downloadDir: tmpDir });
    assert.ok(Array.isArray(args));

    const env = buildMdmSpawnEnv({ dataDir: tmpDir, downloadDir: tmpDir });
    assert.ok(env && typeof env === 'object');

    const mgr = new MdmManager({ settings: { enabled: false } });
    assert.ok(mgr);
  });
});
