// @ts-check
import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';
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
  });
});
