// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, it } from 'node:test';
import { resolveDataDir } from '../../src/shared/config.js';
import { computeKeyFingerprint } from '../../src/shared/keyring-store.js';
import { getDefaultDataDir, resolveEnvDataDir } from '../../src/shared/runtime-info.js';
import { buildDeterministicDevSecret, resetDevState, seedDevState } from '../../scripts/dev-state.mjs';
import { createTempDir } from '../helpers/test-utils.js';

/** @type {string[]} */
const cleanupDirs = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('resolveDataDir precedence', () => {
  it('enforces --data-dir > LOCAL_MCP_DATA_DIR > LBM_DATA_DIR > LOCAL_MCP_HOME > ~/.local-mcp', async () => {
    const installRoot = await createTempDir('lmcp-install-');
    cleanupDirs.push(installRoot);
    const cliDir = path.join(installRoot, 'cli');
    const canonicalDir = path.join(installRoot, 'canonical');
    const lbmDir = path.join(installRoot, 'lbm');
    const homeAliasDir = path.join(installRoot, 'home-alias');

    assert.equal(
      resolveDataDir({
        mainArgs: ['--data-dir', cliDir],
        env: { LOCAL_MCP_DATA_DIR: canonicalDir, LBM_DATA_DIR: lbmDir, LOCAL_MCP_HOME: homeAliasDir },
        installRoot,
      }).dataDir,
      path.resolve(cliDir)
    );

    assert.equal(
      resolveDataDir({
        env: { LOCAL_MCP_DATA_DIR: canonicalDir, LBM_DATA_DIR: lbmDir, LOCAL_MCP_HOME: homeAliasDir },
        installRoot,
      }).dataDir,
      path.resolve(canonicalDir)
    );

    assert.equal(
      resolveDataDir({
        env: { LBM_DATA_DIR: lbmDir, LOCAL_MCP_HOME: homeAliasDir },
        installRoot,
      }).dataDir,
      path.resolve(lbmDir)
    );

    assert.equal(
      resolveDataDir({
        env: { LOCAL_MCP_HOME: homeAliasDir },
        installRoot,
      }).dataDir,
      path.resolve(homeAliasDir)
    );

    assert.equal(resolveDataDir({ env: {}, installRoot }).dataDir, path.resolve(path.join(os.homedir(), '.local-mcp')));
  });

  it('resolveEnvDataDir and getDefaultDataDir respect runtime env overrides dynamically', () => {
    const prevData = process.env.LOCAL_MCP_DATA_DIR;
    const prevHome = process.env.LOCAL_MCP_HOME;
    try {
      const target = path.join(os.tmpdir(), 'lmcp-dynamic-env-test');
      process.env.LOCAL_MCP_DATA_DIR = '';
      process.env.LOCAL_MCP_HOME = target;
      assert.equal(resolveEnvDataDir(), path.resolve(target));
      assert.equal(getDefaultDataDir(), path.resolve(target));

      const override = path.join(os.tmpdir(), 'lmcp-dynamic-override-test');
      process.env.LOCAL_MCP_DATA_DIR = override;
      assert.equal(getDefaultDataDir(), path.resolve(override));
    } finally {
      if (prevData === undefined) delete process.env.LOCAL_MCP_DATA_DIR;
      else process.env.LOCAL_MCP_DATA_DIR = prevData;
      if (prevHome === undefined) delete process.env.LOCAL_MCP_HOME;
      else process.env.LOCAL_MCP_HOME = prevHome;
    }
  });
});

describe('dev-state seed and reset', () => {
  it('copies only whitelisted files, folds SQLite WAL safely, scrubs all secrets, and leaves source untouched', async () => {
    const src = await createTempDir('lmcp-dev-src-');
    const dest = await createTempDir('lmcp-dev-dest-');
    cleanupDirs.push(src, dest);

    // Non-whitelisted heavy/sensitive dirs that must NOT be copied
    for (const forbidden of ['chrome-profile', 'bin/mdm', 'meshcentral', 'cache/folder-index']) {
      const dir = path.join(src, forbidden);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'marker.txt'), 'must-not-copy', 'utf8');
    }

    // Whitelisted workflow dir
    const wfDir = path.join(src, 'automation', 'workflows');
    fs.mkdirSync(wfDir, { recursive: true });
    fs.writeFileSync(path.join(wfDir, 'daily.yaml'), 'name: daily\nsteps: []\n', 'utf8');

    // Whitelisted recipes.json
    fs.writeFileSync(path.join(src, 'recipes.json'), JSON.stringify({ recipes: [{ id: 'r1' }] }), 'utf8');

    // config.json with every reversible secret family from backup-manager.js
    const originalConfig = {
      agentSecrets: { openai: 'sk-live-openai', anthropic: 'sk-ant-live' },
      tunnelSecrets: { cloudflareToken: 'cf-live-token' },
      cloudflareToken: 'cf-legacy-token',
      playwrightExtensionToken: 'pw-live-ext',
      services: {
        browser: { enabled: true, extensionToken: 'pw-legacy-ext' },
        db: { connections: [{ id: 'pg1', name: 'Main DB', secrets: { password: 'db-live-password' } }] },
        connector: {
          connections: [{ id: 'c1', name: 'API', secrets: { token: 'api-live', env: { SECRET: 'env-live' } } }],
        },
        ssh: { hosts: [{ id: 'h1', name: 'Box', secrets: { password: 'ssh-legacy-password' } }] },
      },
      sshSecrets: { h1: { password: 'ssh-live-password', passphrase: 'ssh-live-passphrase' } },
      webhooks: { targets: [{ id: 'w1', url: 'https://example.com/hook', secret: 'whsec-live' }] },
      readOnlyMode: true,
    };
    fs.writeFileSync(path.join(src, 'config.json'), JSON.stringify(originalConfig, null, 2), 'utf8');

    // keys.json with live secret
    const liveKeySecret = 'LIVE_SECRET_VALUE_THAT_MUST_BE_SCRUBBED_12345';
    fs.writeFileSync(
      path.join(src, 'keys.json'),
      JSON.stringify({
        version: 1,
        keys: [
          {
            id: 'k1',
            label: 'Primary',
            secret: liveKeySecret,
            fingerprint: computeKeyFingerprint(liveKeySecret),
            scope: 'full',
          },
        ],
      }),
      'utf8'
    );

    // oauth.json with live client & tokens
    fs.writeFileSync(
      path.join(src, 'oauth.json'),
      JSON.stringify({
        version: 1,
        clients: [{ clientId: 'client-live', name: 'Live Client' }],
        accessTokens: [{ token: 'lmcp_at_live', expiresAt: Date.now() + 60_000 }],
        refreshTokens: [{ token: 'lmcp_rt_live', expiresAt: Date.now() + 60_000 }],
      }),
      'utf8'
    );

    // SQLite WAL database
    const srcDbPath = path.join(src, 'audit.db');
    const srcDb = new DatabaseSync(srcDbPath);
    srcDb.exec('PRAGMA journal_mode = WAL;');
    srcDb.exec('CREATE TABLE events (id INTEGER PRIMARY KEY, msg TEXT NOT NULL);');
    srcDb.exec("INSERT INTO events (msg) VALUES ('wal-row-1'), ('wal-row-2');");
    // Leave WAL active while seeding to prove source is untouched & WAL rows are preserved
    const srcConfigBefore = fs.readFileSync(path.join(src, 'config.json'), 'utf8');

    const result = seedDevState({ from: src, to: dest });
    assert.ok(result.copied.includes('config.json'));
    assert.ok(result.copied.includes('keys.json'));
    assert.ok(result.copied.includes('oauth.json'));
    assert.ok(result.copied.includes('recipes.json'));
    assert.ok(result.copied.includes('audit.db'));
    assert.ok(result.copied.includes('automation/workflows/'));

    // Forbidden directories must not exist in dest
    for (const forbidden of ['chrome-profile', 'bin/mdm', 'meshcentral', 'cache/folder-index']) {
      assert.equal(fs.existsSync(path.join(dest, forbidden)), false, `${forbidden} must not be copied`);
    }

    // Workflow and recipes copied
    assert.equal(fs.existsSync(path.join(dest, 'automation', 'workflows', 'daily.yaml')), true);
    assert.equal(fs.existsSync(path.join(dest, 'recipes.json')), true);

    // Config secrets scrubbed, non-secret settings preserved
    const destCfg = JSON.parse(fs.readFileSync(path.join(dest, 'config.json'), 'utf8'));
    assert.equal(destCfg.readOnlyMode, true);
    assert.deepEqual(destCfg.agentSecrets, {});
    assert.equal(destCfg.tunnelSecrets.cloudflareToken, '');
    assert.equal(destCfg.cloudflareToken, '');
    assert.equal(destCfg.playwrightExtensionToken, '');
    assert.equal(destCfg.services.browser.extensionToken, '');
    assert.deepEqual(destCfg.services.db.connections[0].secrets, {});
    assert.deepEqual(destCfg.services.connector.connections[0].secrets, {});
    assert.deepEqual(destCfg.services.ssh.hosts[0].secrets, {});
    assert.deepEqual(destCfg.sshSecrets, {});
    assert.equal(destCfg.webhooks.targets[0].secret, '');

    // keys.json replaced with deterministic dev secret
    const destKeys = JSON.parse(fs.readFileSync(path.join(dest, 'keys.json'), 'utf8'));
    const expectedDevSecret = buildDeterministicDevSecret('k1', 0);
    assert.notEqual(destKeys.keys[0].secret, liveKeySecret);
    assert.equal(destKeys.keys[0].secret, expectedDevSecret);
    assert.equal(destKeys.keys[0].fingerprint, computeKeyFingerprint(expectedDevSecret));

    // oauth.json stripped
    const destOauth = JSON.parse(fs.readFileSync(path.join(dest, 'oauth.json'), 'utf8'));
    assert.deepEqual(destOauth.clients, []);
    assert.deepEqual(destOauth.accessTokens, []);
    assert.deepEqual(destOauth.refreshTokens, []);

    // SQLite WAL data preserved cleanly with no lingering sidecars
    assert.equal(fs.existsSync(path.join(dest, 'audit.db-wal')), false);
    assert.equal(fs.existsSync(path.join(dest, 'audit.db-shm')), false);
    const destDb = new DatabaseSync(path.join(dest, 'audit.db'));
    try {
      const rows = destDb.prepare('SELECT msg FROM events ORDER BY id').all();
      assert.deepEqual(
        rows.map((r) => /** @type {{ msg: string }} */ (r).msg),
        ['wal-row-1', 'wal-row-2']
      );
    } finally {
      destDb.close();
      srcDb.close();
    }

    // Source untouched
    assert.equal(fs.readFileSync(path.join(src, 'config.json'), 'utf8'), srcConfigBefore);
  });

  it('creates minimal valid defaults when source directory is empty or missing', async () => {
    const emptySrc = path.join(os.tmpdir(), `lmcp-empty-src-${Date.now()}`);
    const dest = await createTempDir('lmcp-dev-defaults-');
    cleanupDirs.push(dest);

    const res = seedDevState({ from: emptySrc, to: dest });
    assert.deepEqual(res.copied, []);
    assert.deepEqual(res.createdDefaults, ['config.json', 'keys.json', 'oauth.json']);
    assert.equal(fs.existsSync(path.join(dest, 'config.json')), true);
    assert.equal(fs.existsSync(path.join(dest, 'keys.json')), true);
    assert.equal(fs.existsSync(path.join(dest, 'oauth.json')), true);

    const keys = JSON.parse(fs.readFileSync(path.join(dest, 'keys.json'), 'utf8'));
    assert.equal(keys.keys.length, 1);
    assert.equal(keys.keys[0].id, 'dev-primary');
  });

  it('reset wipes target dir and --reseed recreates defaults', async () => {
    const emptySrc = path.join(os.tmpdir(), `lmcp-reset-src-${Date.now()}`);
    const dest = await createTempDir('lmcp-dev-reset-');
    cleanupDirs.push(dest);

    fs.writeFileSync(path.join(dest, 'mutated.txt'), 'temp', 'utf8');
    const wiped = resetDevState({ to: dest, reseed: false });
    assert.equal(wiped.reseeded, false);
    assert.equal(fs.existsSync(dest), false);

    const reseeded = resetDevState({ from: emptySrc, to: dest, reseed: true });
    assert.equal(reseeded.reseeded, true);
    assert.equal(fs.existsSync(path.join(dest, 'config.json')), true);
    assert.equal(fs.existsSync(path.join(dest, 'mutated.txt')), false);
  });
});
