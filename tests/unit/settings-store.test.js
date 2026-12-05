// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseConfig } from '../../src/config.js';
import { SettingsStore } from '../../src/settings-store.js';

describe('SettingsStore and config.json precedence', () => {
  it('persists settings atomically and applies CLI > env > config.json > defaults precedence', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-settings-'));
    try {
      const configFile = path.join(tmpDir, 'config.json');
      const store = new SettingsStore(configFile);
      await store.update({
        readOnlyMode: true,
        blockedDomains: ['*.bank.com', '1password.com'],
        idleTimeoutMs: 12 * 60_000,
        trayEnabled: false,
      });

      const reloaded = new SettingsStore(configFile);
      const loaded = await reloaded.load();
      assert.equal(loaded.readOnlyMode, true);
      assert.deepEqual(loaded.blockedDomains, ['*.bank.com', '1password.com']);
      assert.equal(loaded.idleTimeoutMs, 12 * 60_000);
      assert.equal(loaded.trayEnabled, false);

      // parseConfig picks up config.json
      const fromFile = parseConfig(['--data-dir', tmpDir], {});
      assert.equal(fromFile.readOnlyMode, true);
      assert.equal(fromFile.idleTimeoutMs, 12 * 60_000);
      assert.equal(fromFile.trayEnabled, false);

      // env overrides config.json
      const fromEnv = parseConfig(['--data-dir', tmpDir], { LBM_READ_ONLY: '0', LBM_TRAY: '1' });
      assert.equal(fromEnv.readOnlyMode, false);
      assert.equal(fromEnv.trayEnabled, true);

      // CLI overrides env and config.json
      const fromCli = parseConfig(['--data-dir', tmpDir, '--read-only', '--no-tray'], {
        LBM_READ_ONLY: '0',
        LBM_TRAY: '1',
      });
      assert.equal(fromCli.readOnlyMode, true);
      assert.equal(fromCli.trayEnabled, false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
