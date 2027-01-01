// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import {
  RecipeStore,
  exportTraceAsRecipe,
  readExportedBrowserRecipeFiles,
  restoreExportedBrowserRecipeFiles,
} from '../../src/local-browser/recipe-store.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  buildBackupInspectManifest,
  decryptBackupBundle,
  encryptBackupBundle,
  extractBackupSecrets,
  mergeBackupKnownHosts,
  prepareBackupRestoreSettings,
} from '../../src/shared/backup-manager.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';

describe('Phase 3 — Encrypted Backup & Restore Bundle (AES-256-GCM + scrypt)', () => {
  const samplePayload = {
    exportedAt: '2026-12-25T15:00:00.000Z',
    appVersion: '2.1.0',
    settings: {
      cloudflareToken: 'cf-secret-token-123456',
      agentSecrets: { gemini: 'AIzaSyTestSecretKey123456' },
      services: {
        db: {
          enabled: true,
          connections: [{ id: 'pg1', name: 'Prod PG', secrets: { password: 'pg-super-secret-password' } }],
        },
        connector: {
          enabled: true,
          connections: [{ id: 'gh', name: 'GitHub', secrets: { apiKey: 'ghp_1234567890abcdef' } }],
        },
        ssh: {
          knownHostKeys: { 'example.com:22': 'SHA256:oldkey' },
        },
      },
    },
  };

  it('round-trips encrypt/decrypt and extracts masked & revealable reversible secrets', async () => {
    const bundle = await encryptBackupBundle(samplePayload, 'correct-horse-battery-staple', {
      scryptParams: { N: 16384, r: 8, p: 1, keyLen: 32 },
    });
    assert.equal(bundle.format, BACKUP_FORMAT);
    assert.equal(bundle.version, BACKUP_VERSION);
    assert.equal(bundle.kdf.name, 'scrypt');
    assert.equal(bundle.cipher.name, 'aes-256-gcm');
    assert.ok(!JSON.stringify(bundle).includes('AIzaSyTestSecretKey123456'));
    assert.ok(!JSON.stringify(bundle).includes('pg-super-secret-password'));

    const decrypted = await decryptBackupBundle(bundle, 'correct-horse-battery-staple');
    assert.deepEqual(decrypted.settings, samplePayload.settings);

    const secrets = extractBackupSecrets(decrypted);
    assert.equal(secrets.length, 4);
    const pgSec = secrets.find((s) => s.path === 'services.db.pg1.password');
    assert.ok(pgSec);
    assert.equal(pgSec.value, 'pg-super-secret-password');
    assert.ok(!pgSec.masked.includes('super-secret'));

    const manifest = buildBackupInspectManifest(decrypted, { includeValues: false });
    assert.equal(manifest.counts.reversibleSecrets, 4);
    assert.equal('value' in manifest.secrets[0], false);
  });

  it('rejects short passphrases, wrong passphrases, and tampered ciphertext/IV/tag', async () => {
    await assert.rejects(() => encryptBackupBundle(samplePayload, 'short'), /at least 10 characters/i);

    const bundle = await encryptBackupBundle(samplePayload, 'strong-passphrase-1234', {
      scryptParams: { N: 16384, r: 8, p: 1, keyLen: 32 },
    });

    await assert.rejects(
      () => decryptBackupBundle(bundle, 'wrong-passphrase-1234'),
      /wrong passphrase or tampered archive/i
    );

    // Tamper ciphertext
    const tamperedCt = structuredClone(bundle);
    const ctBuf = Buffer.from(tamperedCt.ciphertext, 'base64');
    ctBuf[0] ^= 0xff;
    tamperedCt.ciphertext = ctBuf.toString('base64');
    await assert.rejects(
      () => decryptBackupBundle(tamperedCt, 'strong-passphrase-1234'),
      /wrong passphrase or tampered archive/i
    );

    // Tamper auth tag
    const tamperedTag = structuredClone(bundle);
    const tagBuf = Buffer.from(tamperedTag.cipher.tag, 'base64');
    tagBuf[0] ^= 0x01;
    tamperedTag.cipher.tag = tagBuf.toString('base64');
    await assert.rejects(
      () => decryptBackupBundle(tamperedTag, 'strong-passphrase-1234'),
      /wrong passphrase or tampered archive/i
    );
  });

  it('preserves existing knownHostKeys additively without overwriting target pins', () => {
    const merged = mergeBackupKnownHosts(
      { 'prod.example.com:22': 'SHA256:existing-pin', 'local.lan:22': 'SHA256:local-pin' },
      { 'prod.example.com:22': 'SHA256:older-backup-pin', 'staging.example.com:22': 'SHA256:staging-pin' }
    );
    assert.deepEqual(merged, {
      'prod.example.com:22': 'SHA256:existing-pin',
      'local.lan:22': 'SHA256:local-pin',
      'staging.example.com:22': 'SHA256:staging-pin',
    });
  });

  it('exposes loopback-only /api/backup/{export,inspect,restore} routes and blocks proxied requests', async () => {
    /** @type {Record<string, any>} */
    let liveSettings = structuredClone(samplePayload.settings);
    liveSettings.services.ssh.knownHostKeys = { 'example.com:22': 'SHA256:newer-local-pin' };

    const dashboard = new DashboardServer({
      host: '127.0.0.1',
      listenPort: 0,
      auditLog: new AuditLog(),
      controller: /** @type {any} */ ({
        getStatusSnapshot: async () => ({ version: '2.1.0', settings: liveSettings }),
        exportSettings: async () => liveSettings,
        applySettings: async (/** @type {any} */ next) => {
          liveSettings = next;
          return { version: '2.1.0', settings: liveSettings };
        },
      }),
    });
    await dashboard.start();
    const port = dashboard.getPort();

    /**
     * @param {string} urlPath
     * @param {Record<string, unknown>} body
     * @param {Record<string, string>} [extraHeaders]
     */
    const post = (urlPath, body, extraHeaders = {}) =>
      new Promise((resolve, reject) => {
        const data = JSON.stringify(body);
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port,
            path: urlPath,
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(data),
              ...extraHeaders,
            },
          },
          (res) => {
            /** @type {Buffer[]} */
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8');
              resolve({ status: res.statusCode, body: JSON.parse(text) });
            });
          }
        );
        req.on('error', reject);
        req.end(data);
      });

    try {
      // Blocked when proxy headers present (simulating non-loopback / tunneled request)
      const blocked = /** @type {any} */ (
        await post('/api/backup/export', { passphrase: 'my-strong-passphrase' }, { 'cf-connecting-ip': '203.0.113.10' })
      );
      assert.equal(blocked.status, 403);

      // Export on loopback succeeds
      const exp = /** @type {any} */ (await post('/api/backup/export', { passphrase: 'my-strong-passphrase' }));
      assert.equal(exp.status, 200);
      assert.equal(exp.body.format, BACKUP_FORMAT);

      // Inspect on loopback succeeds without mutating liveSettings
      const insp = /** @type {any} */ (
        await post('/api/backup/inspect', {
          backup: exp.body,
          passphrase: 'my-strong-passphrase',
          includeValues: true,
        })
      );
      assert.equal(insp.status, 200);
      assert.equal(insp.body.manifest.counts.reversibleSecrets, 4);

      // Restore preserves existing pinned host key additively
      const oldBackup = await encryptBackupBundle(samplePayload, 'my-strong-passphrase', {
        scryptParams: { N: 16384, r: 8, p: 1, keyLen: 32 },
      });
      const rest = /** @type {any} */ (
        await post('/api/backup/restore', { backup: oldBackup, passphrase: 'my-strong-passphrase', mode: 'merge' })
      );
      assert.equal(rest.status, 200);
      assert.equal(liveSettings.services.ssh.knownHostKeys['example.com:22'], 'SHA256:newer-local-pin');
    } finally {
      await dashboard.stop();
    }
  });
});

describe('prepareBackupRestoreSettings merge vs replace & crypto edge cases', () => {
  it('merges collections additively in merge mode while always preserving existing SSH host-key pins', () => {
    const current = {
      services: {
        folder: { mounts: [{ name: 'local', path: '/tmp/local' }] },
        ssh: {
          hosts: [{ id: 'h1', name: 'existing-host' }],
          knownHostKeys: { '10.0.0.1:22': { fingerprint: 'SHA256:existing' } },
        },
      },
      agentSecrets: { openai: 'sk-old' },
    };
    const incoming = {
      services: {
        folder: { mounts: [{ name: 'imported', path: '/tmp/imported' }] },
        ssh: {
          hosts: [{ id: 'h2', name: 'imported-host' }],
          knownHostKeys: {
            '10.0.0.1:22': { fingerprint: 'SHA256:malicious-overwrite' },
            '10.0.0.2:22': { fingerprint: 'SHA256:new-host' },
          },
        },
      },
      agentSecrets: { anthropic: 'sk-ant' },
    };

    const merged = prepareBackupRestoreSettings(current, incoming, 'merge');
    assert.equal(merged.services.folder.mounts.length, 2);
    assert.equal(merged.services.ssh.hosts.length, 2);
    assert.equal(merged.agentSecrets.openai, 'sk-old');
    assert.equal(merged.agentSecrets.anthropic, 'sk-ant');
    assert.equal(merged.services.ssh.knownHostKeys['10.0.0.1:22'].fingerprint, 'SHA256:existing');
    assert.equal(merged.services.ssh.knownHostKeys['10.0.0.2:22'].fingerprint, 'SHA256:new-host');

    const replaced = prepareBackupRestoreSettings(current, incoming, 'replace');
    assert.equal(replaced.services.folder.mounts.length, 1);
    assert.equal(replaced.services.folder.mounts[0].name, 'imported');
    assert.equal(replaced.services.ssh.knownHostKeys['10.0.0.1:22'].fingerprint, 'SHA256:existing');
    assert.equal(replaced.services.ssh.knownHostKeys['10.0.0.2:22'].fingerprint, 'SHA256:new-host');
  });

  it('rejects IV tampering and scrypt parameters exceeding SCRYPT_MAXMEM', async () => {
    const bundle = await encryptBackupBundle(
      { exportedAt: '2026-12-25T00:00:00Z', appVersion: '2.1.0', settings: { port: 8932 } },
      'correct-horse-battery-staple'
    );
    const badIv = structuredClone(bundle);
    const ivBuf = Buffer.from(badIv.cipher.iv, 'base64');
    ivBuf[0] ^= 0xff;
    badIv.cipher.iv = ivBuf.toString('base64');
    await assert.rejects(() => decryptBackupBundle(badIv, 'correct-horse-battery-staple'), /Failed to decrypt backup/);

    const badKdf = structuredClone(bundle);
    badKdf.kdf.N = 131072;
    badKdf.kdf.r = 16;
    await assert.rejects(() => decryptBackupBundle(badKdf, 'correct-horse-battery-staple'), /outside safe bounds/);

    // Boundary case: 128 * N * r === SCRYPT_MAXMEM (old check passed), but 128 * r * (N + p + 2) > SCRYPT_MAXMEM
    const boundaryKdf = structuredClone(bundle);
    boundaryKdf.kdf.N = 131072;
    boundaryKdf.kdf.r = 8;
    boundaryKdf.kdf.p = 1;
    await assert.rejects(() => decryptBackupBundle(boundaryKdf, 'correct-horse-battery-staple'), /outside safe bounds/);
  });

  it('merges workflows, presets, ssh.groups, and webhooks.targets while preserving/restoring webhook secrets', () => {
    const current = {
      webhooks: {
        enabled: true,
        events: ['approval_requested'],
        targets: [
          { id: 'wh1', type: 'generic', url: 'https://hooks.example.com/a', secret: 'keep-secret-1', enabled: true },
          { id: 'wh2', type: 'ntfy', url: 'https://ntfy.example.com/topic', secret: 'old-secret-2', enabled: true },
        ],
      },
      services: {
        folder: { presets: [{ id: 'fp1', name: 'lint', command: 'npm', args: ['run', 'lint'] }] },
        terminal: { presets: [{ id: 'tp1', name: 'status', command: 'git', args: ['status'] }] },
        automation: { workflows: [{ id: 'wf1', name: 'nightly' }] },
        ssh: {
          groups: {
            prod: { label: 'Production', allowAiCommands: false },
            staging: { label: 'Staging', allowAiCommands: true },
          },
        },
      },
    };
    const incoming = {
      webhooks: {
        enabled: true,
        events: ['approval_requested', 'job_completed'],
        targets: [
          { id: 'wh1', type: 'generic', url: 'https://hooks.example.com/a', enabled: true },
          { id: 'wh2', type: 'ntfy', url: 'https://ntfy.example.com/topic-new', secret: 'new-secret-2', enabled: true },
          {
            id: 'wh3',
            type: 'discord',
            url: 'https://discord.com/api/webhooks/1/abc',
            secret: 'wh3-secret',
            enabled: true,
          },
        ],
      },
      services: {
        folder: {
          presets: [
            { id: 'fp1', name: 'lint-updated', command: 'npm', args: ['run', 'lint'] },
            { id: 'fp2', name: 'test', command: 'npm', args: ['test'] },
          ],
        },
        terminal: { presets: [{ id: 'tp2', name: 'log', command: 'git', args: ['log'] }] },
        automation: { workflows: [{ id: 'wf2', name: 'backup' }] },
        ssh: {
          groups: {
            prod: { label: 'Prod Updated', allowAiCommands: false },
            dev: { label: 'Dev', allowAiCommands: true },
          },
        },
      },
    };

    const merged = prepareBackupRestoreSettings(current, incoming, 'merge');
    assert.equal(merged.services.folder.presets.length, 2);
    assert.equal(merged.services.folder.presets.find((/** @type {any} */ p) => p.id === 'fp1').name, 'lint-updated');
    assert.equal(merged.services.terminal.presets.length, 2);
    assert.equal(merged.services.automation.workflows.length, 2);
    assert.equal(merged.services.ssh.groups.prod.label, 'Prod Updated');
    assert.equal(merged.services.ssh.groups.staging.label, 'Staging');
    assert.equal(merged.services.ssh.groups.dev.label, 'Dev');

    assert.equal(merged.webhooks.targets.length, 3);
    assert.equal(merged.webhooks.targets.find((/** @type {any} */ t) => t.id === 'wh1').secret, 'keep-secret-1');
    assert.equal(merged.webhooks.targets.find((/** @type {any} */ t) => t.id === 'wh2').secret, 'new-secret-2');
    assert.equal(merged.webhooks.targets.find((/** @type {any} */ t) => t.id === 'wh3').secret, 'wh3-secret');

    const extracted = extractBackupSecrets({
      exportedAt: '2026-12-26T00:00:00.000Z',
      appVersion: '2.1.0',
      settings: merged,
    });
    assert.equal(extracted.filter((s) => s.category === 'Webhooks').length, 3);
    assert.equal(extracted.find((s) => s.path === 'webhooks.targets.wh3.secret')?.value, 'wh3-secret');
  });

  it('merges webhooks.targets by url when id is absent', () => {
    const merged = prepareBackupRestoreSettings(
      { webhooks: { targets: [{ url: 'https://a.example/hook', type: 'generic', secret: 's-a', enabled: true }] } },
      {
        webhooks: {
          targets: [
            { url: 'https://a.example/hook', type: 'generic', enabled: false },
            { url: 'https://b.example/hook', type: 'generic', secret: 's-b', enabled: true },
          ],
        },
      },
      'merge'
    );
    assert.equal(merged.webhooks.targets.length, 2);
    assert.equal(merged.webhooks.targets[0].enabled, false);
    assert.equal(merged.webhooks.targets[0].secret, 's-a');
    assert.equal(merged.webhooks.targets[1].secret, 's-b');
  });

  it('strips __proto__, constructor, and prototype keys in mergeKnownHosts and prepareBackupRestoreSettings', () => {
    const maliciousKnown = JSON.parse(
      '{"__proto__":{"polluted":"yes"},"constructor":"bad","prototype":"bad","safe.host:22":"SHA256:ok"}'
    );
    const mergedHosts = mergeBackupKnownHosts(undefined, maliciousKnown);
    assert.equal(Object.hasOwn(mergedHosts, '__proto__'), false);
    assert.equal(Object.hasOwn(mergedHosts, 'constructor'), false);
    assert.equal(Object.hasOwn(mergedHosts, 'prototype'), false);
    assert.equal(mergedHosts['safe.host:22'], 'SHA256:ok');
    assert.equal(/** @type {any} */ ({}).polluted, undefined);

    const maliciousSettings = JSON.parse(
      '{"__proto__":{"p1":1},"constructor":{"p2":2},"prototype":{"p3":3},"services":{"__proto__":{"p4":4},"ssh":{"groups":{"__proto__":{"p5":5},"safe":{"label":"Safe"}}}},"agentSecrets":{"__proto__":{"p6":6},"openai":"sk-ok"}}'
    );
    const merged = prepareBackupRestoreSettings({}, maliciousSettings, 'merge');
    assert.equal(Object.hasOwn(merged, '__proto__'), false);
    assert.equal(Object.hasOwn(merged, 'constructor'), false);
    assert.equal(Object.hasOwn(merged, 'prototype'), false);
    assert.equal(Object.hasOwn(merged.services, '__proto__'), false);
    assert.equal(Object.hasOwn(merged.services.ssh.groups, '__proto__'), false);
    assert.equal(Object.hasOwn(merged.agentSecrets, '__proto__'), false);
    assert.equal(merged.services.ssh.groups.safe.label, 'Safe');
    assert.equal(merged.agentSecrets.openai, 'sk-ok');
    assert.equal(/** @type {any} */ ({}).p1, undefined);
    assert.equal(/** @type {any} */ ({}).p4, undefined);
    assert.equal(/** @type {any} */ ({}).p5, undefined);
    assert.equal(/** @type {any} */ ({}).p6, undefined);

    const replaced = prepareBackupRestoreSettings({}, maliciousSettings, 'replace');
    assert.equal(Object.hasOwn(replaced, '__proto__'), false);
    assert.equal(Object.hasOwn(replaced.services.ssh.groups, '__proto__'), false);
  });

  it('deep-merges sshSecrets fields, preserves keyless array items, and keeps webhook secrets on empty incoming secret', () => {
    const current = {
      services: {
        folder: { mounts: [{ name: 'keep', rootPath: '/a' }, { rootPath: '/keyless-cur' }] },
      },
      webhooks: {
        targets: [
          { id: 'wh1', url: 'https://example.com/hook', secret: 'live-secret' },
          { url: '', name: 'keyless-wh' },
        ],
      },
      sshSecrets: {
        host1: { privateKey: 'PEM_KEY', passphrase: 'pass' },
      },
    };
    const incoming = {
      services: {
        folder: { mounts: [{ rootPath: '/keyless-inc' }] },
      },
      webhooks: {
        targets: [{ id: 'wh1', url: 'https://example.com/hook', secret: '' }],
      },
      sshSecrets: {
        host1: { password: 'new-password' },
      },
    };
    const merged = prepareBackupRestoreSettings(current, incoming, 'merge');
    assert.equal(merged.services.folder.mounts.length, 3);
    assert.equal(merged.webhooks.targets[0].secret, 'live-secret');
    assert.equal(merged.webhooks.targets.length, 2);
    assert.equal(merged.sshSecrets.host1.privateKey, 'PEM_KEY');
    assert.equal(merged.sshSecrets.host1.passphrase, 'pass');
    assert.equal(merged.sshSecrets.host1.password, 'new-password');
  });

  it('round-trips browser recipes and browser-recipes/*.json through encrypted backup bundles', async (t) => {
    const srcDir = await createTempDir('lmcp-bak-src-', t);
    const dstDir = await createTempDir('lmcp-bak-dst-', t);

    const srcStore = new RecipeStore(path.join(srcDir, 'recipes.json'));
    await srcStore.load();
    await exportTraceAsRecipe(
      {
        task: 'Open docs',
        startUrl: 'https://docs.example.com',
        steps: [{ tool: 'browser_navigate', arguments: { url: 'https://docs.example.com' } }],
      },
      { name: 'open-docs', recipeStore: srcStore, recipesDir: srcDir }
    );

    const browserRecipes = srcStore.exportAll();
    const browserRecipeFiles = await readExportedBrowserRecipeFiles(srcDir);
    assert.equal(browserRecipes.length, 1);
    assert.equal(browserRecipeFiles.length, 1);

    const bundle = await encryptBackupBundle(
      {
        exportedAt: new Date().toISOString(),
        appVersion: '3.4.0',
        settings: { services: {} },
        browserRecipes,
        browserRecipeFiles,
      },
      'backup-passphrase-1234',
      { scryptParams: { N: 16384, r: 8, p: 1, keyLen: 32 } }
    );
    const decrypted = await decryptBackupBundle(bundle, 'backup-passphrase-1234');
    const manifest = buildBackupInspectManifest(decrypted, { includeValues: false });
    assert.equal(manifest.counts.browserRecipes, 2);

    const dstStore = new RecipeStore(path.join(dstDir, 'recipes.json'));
    await dstStore.load();
    const importedStoreCount = await dstStore.importAll(decrypted.browserRecipes);
    const importedFilesCount = await restoreExportedBrowserRecipeFiles(dstDir, [
      ...(decrypted.browserRecipeFiles ?? []),
      { id: 'bad-creds', data: { steps: [{ tool: 'browser_navigate', arguments: { url: 'https://u:p@ex.com' } }] } },
    ]);
    assert.equal(importedStoreCount, 1);
    assert.equal(importedFilesCount, 1);
    assert.equal((await readExportedBrowserRecipeFiles(dstDir)).length, 1);

    // Replace mode clears previous recipe JSON files before restoring
    await restoreExportedBrowserRecipeFiles(dstDir, [], { replace: true });
    assert.equal((await readExportedBrowserRecipeFiles(dstDir)).length, 0);
  });
});
