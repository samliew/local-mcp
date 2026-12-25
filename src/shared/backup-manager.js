// @ts-check
/**
 * Portable passphrase-encrypted backup & restore bundles (`AES-256-GCM` + `scrypt`).
 *
 * Uses Node.js built-in `node:crypto` (zero native dependencies across Windows, macOS,
 * and Linux) to export, inspect (without mutating disk state), and restore `local-mcp`
 * configuration and reversible secrets.
 */
import crypto from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(crypto.scrypt);

export const BACKUP_FORMAT = 'local-mcp-encrypted-backup';
export const BACKUP_VERSION = 1;
export const MIN_PASSPHRASE_LENGTH = 10;

const BACKUP_AAD = Buffer.from(`${BACKUP_FORMAT}:v${BACKUP_VERSION}`, 'utf8');
const SCRYPT_MAXMEM = 128 * 1024 * 1024; // 128 MiB

export const DEFAULT_SCRYPT_PARAMS = Object.freeze({
  N: 32768,
  r: 8,
  p: 1,
  keyLen: 32,
});

/**
 * @typedef {Object} EncryptedBackupEnvelope
 * @property {'local-mcp-encrypted-backup'} format
 * @property {1} version
 * @property {string} createdAt
 * @property {string} appVersion
 * @property {{ name: 'scrypt', N: number, r: number, p: number, salt: string, keyLen: number }} kdf
 * @property {{ name: 'aes-256-gcm', iv: string, tag: string }} cipher
 * @property {string} ciphertext
 */

/**
 * @typedef {Object} BackupPayload
 * @property {string} exportedAt
 * @property {string} appVersion
 * @property {Record<string, unknown>} settings
 * @property {Record<string, string>} [knownHostKeys]
 */

/**
 * @typedef {Object} BackupSecretEntry
 * @property {string} path
 * @property {string} label
 * @property {string} category
 * @property {string} masked
 * @property {string} value
 */

/**
 * Masks a secret string for display while preserving minimal prefix/suffix context.
 *
 * @param {string} secret
 * @returns {string}
 */
export function maskBackupSecret(secret) {
  const s = String(secret ?? '');
  if (!s) return '';
  if (s.length <= 6) return '••••••';
  if (s.length <= 12) return `${s.slice(0, 2)}••••${s.slice(-2)}`;
  return `${s.slice(0, 4)}••••••${s.slice(-4)}`;
}

/**
 * Validates that a passphrase meets the minimum length requirement.
 *
 * @param {unknown} passphrase
 * @returns {string}
 */
export function assertValidPassphrase(passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`Backup passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters long.`);
  }
  return passphrase;
}

/**
 * Derives a 32-byte AES-256 key from a passphrase and salt via `scrypt`.
 *
 * @param {string} passphrase
 * @param {Buffer} salt
 * @param {{ N: number, r: number, p: number, keyLen: number }} params
 * @returns {Promise<Buffer>}
 */
async function deriveKey(passphrase, salt, params) {
  const key = await /** @type {any} */ (scryptAsync)(passphrase, salt, params.keyLen, {
    N: params.N,
    r: params.r,
    p: params.p,
    maxmem: SCRYPT_MAXMEM,
  });
  return /** @type {Buffer} */ (key);
}

/**
 * Encrypts a backup payload into a portable `local-mcp-backup-v1.enc.json` envelope.
 *
 * @param {BackupPayload} payload
 * @param {string} passphrase
 * @param {{ scryptParams?: { N: number, r: number, p: number, keyLen: number } }} [opts]
 * @returns {Promise<EncryptedBackupEnvelope>}
 */
export async function encryptBackupBundle(payload, passphrase, opts = {}) {
  assertValidPassphrase(passphrase);
  if (!payload || typeof payload !== 'object' || typeof payload.settings !== 'object' || payload.settings === null) {
    throw new Error('Backup payload must contain a valid settings object.');
  }
  const params = opts.scryptParams ?? DEFAULT_SCRYPT_PARAMS;
  const salt = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const key = await deriveKey(passphrase, salt, params);

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(BACKUP_AAD);
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: new Date().toISOString(),
    appVersion: String(payload.appVersion || '0.0.0'),
    kdf: {
      name: 'scrypt',
      N: params.N,
      r: params.r,
      p: params.p,
      salt: salt.toString('base64'),
      keyLen: params.keyLen,
    },
    cipher: {
      name: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
    },
    ciphertext: encrypted.toString('base64'),
  };
}

/**
 * Validates and decrypts an encrypted backup envelope.
 *
 * @param {unknown} rawBundle
 * @param {string} passphrase
 * @returns {Promise<BackupPayload>}
 */
export async function decryptBackupBundle(rawBundle, passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) {
    throw new Error('Passphrase is required to decrypt a backup.');
  }
  if (!rawBundle || typeof rawBundle !== 'object' || Array.isArray(rawBundle)) {
    throw new Error('Invalid backup archive: expected a JSON object.');
  }
  const bundle = /** @type {Record<string, any>} */ (rawBundle);
  if (bundle.format !== BACKUP_FORMAT || bundle.version !== BACKUP_VERSION) {
    throw new Error('Unsupported backup format or version.');
  }
  const kdf = bundle.kdf;
  const cipherInfo = bundle.cipher;
  if (!kdf || kdf.name !== 'scrypt' || typeof kdf.salt !== 'string') {
    throw new Error('Invalid backup KDF metadata.');
  }
  if (
    !Number.isInteger(kdf.N) ||
    kdf.N < 16384 ||
    kdf.N > 131072 ||
    (kdf.N & (kdf.N - 1)) !== 0 ||
    !Number.isInteger(kdf.r) ||
    kdf.r < 1 ||
    kdf.r > 16 ||
    !Number.isInteger(kdf.p) ||
    kdf.p < 1 ||
    kdf.p > 4 ||
    kdf.keyLen !== 32
  ) {
    throw new Error('Backup KDF parameters are outside safe bounds.');
  }
  if (
    !cipherInfo ||
    cipherInfo.name !== 'aes-256-gcm' ||
    typeof cipherInfo.iv !== 'string' ||
    typeof cipherInfo.tag !== 'string' ||
    typeof bundle.ciphertext !== 'string'
  ) {
    throw new Error('Invalid backup cipher metadata.');
  }

  const salt = Buffer.from(kdf.salt, 'base64');
  const iv = Buffer.from(cipherInfo.iv, 'base64');
  const tag = Buffer.from(cipherInfo.tag, 'base64');
  const ciphertext = Buffer.from(bundle.ciphertext, 'base64');

  if (salt.length < 16 || iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0) {
    throw new Error('Invalid backup cryptographic field lengths.');
  }

  const key = await deriveKey(passphrase, salt, {
    N: kdf.N,
    r: kdf.r,
    p: kdf.p,
    keyLen: kdf.keyLen,
  });

  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(BACKUP_AAD);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const parsed = JSON.parse(decrypted.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.settings || typeof parsed.settings !== 'object') {
      throw new Error('Decrypted backup payload is missing settings.');
    }
    return /** @type {BackupPayload} */ (parsed);
  } catch (err) {
    if (err instanceof Error && err.message === 'Decrypted backup payload is missing settings.') {
      throw err;
    }
    throw new Error('Failed to decrypt backup: wrong passphrase or tampered archive.');
  }
}

/**
 * Extracts all reversible secret entries from a decrypted backup payload so operators
 * can inspect or retrieve a forgotten token without overwriting live config.
 *
 * @param {BackupPayload} payload
 * @returns {BackupSecretEntry[]}
 */
export function extractBackupSecrets(payload) {
  /** @type {BackupSecretEntry[]} */
  const entries = [];
  const settings = /** @type {Record<string, any>} */ (payload.settings ?? {});

  /**
   * @param {string} path
   * @param {string} label
   * @param {string} category
   * @param {unknown} val
   */
  const push = (path, label, category, val) => {
    if (typeof val === 'string' && val.trim().length > 0) {
      entries.push({ path, label, category, masked: maskBackupSecret(val), value: val });
    }
  };

  // Top-level LLM / Agent secrets
  if (settings.agentSecrets && typeof settings.agentSecrets === 'object') {
    for (const [k, v] of Object.entries(settings.agentSecrets)) {
      push(`agentSecrets.${k}`, `LLM / Agent key (${k})`, 'LLM Providers', v);
    }
  }

  // Cloudflare / Tunnel & Browser extension tokens
  push('cloudflareToken', 'Cloudflare Tunnel Token', 'Tunnel', settings.cloudflareToken);
  push(
    'services.browser.extensionToken',
    'Browser Extension Token',
    'Local Browser',
    settings.services?.browser?.extensionToken
  );

  // Local DB connection secrets
  const dbConns = Array.isArray(settings.services?.db?.connections) ? settings.services.db.connections : [];
  for (const conn of dbConns) {
    if (!conn || typeof conn !== 'object' || !conn.secrets) continue;
    const id = String(conn.id || conn.name || 'db');
    for (const [sk, sv] of Object.entries(conn.secrets)) {
      push(`services.db.${id}.${sk}`, `DB "${conn.name || id}" (${sk})`, 'Local DB', sv);
    }
  }

  // Local Connector secrets
  const httpConns = Array.isArray(settings.services?.connector?.connections)
    ? settings.services.connector.connections
    : [];
  for (const conn of httpConns) {
    if (!conn || typeof conn !== 'object' || !conn.secrets) continue;
    const id = String(conn.id || conn.name || 'connector');
    for (const [sk, sv] of Object.entries(conn.secrets)) {
      if (sk === 'env' && sv && typeof sv === 'object') {
        for (const [ek, ev] of Object.entries(/** @type {Record<string, unknown>} */ (sv))) {
          push(`services.connector.${id}.env.${ek}`, `Connector "${conn.name || id}" env.${ek}`, 'Local Connector', ev);
        }
      } else {
        push(`services.connector.${id}.${sk}`, `Connector "${conn.name || id}" (${sk})`, 'Local Connector', sv);
      }
    }
  }

  // Local SSH host secrets (Phase 5 forward-compatible)
  const sshHosts = Array.isArray(settings.services?.ssh?.hosts) ? settings.services.ssh.hosts : [];
  for (const host of sshHosts) {
    if (!host || typeof host !== 'object' || !host.secrets) continue;
    const id = String(host.id || host.name || 'ssh');
    for (const [sk, sv] of Object.entries(host.secrets)) {
      push(`services.ssh.${id}.${sk}`, `SSH "${host.name || id}" (${sk})`, 'Local SSH', sv);
    }
  }

  return entries;
}

/**
 * Builds a structured inspection manifest for a decrypted backup payload.
 *
 * @param {BackupPayload} payload
 * @param {{ includeValues?: boolean }} [opts]
 */
export function buildBackupInspectManifest(payload, opts = {}) {
  const settings = /** @type {Record<string, any>} */ (payload.settings ?? {});
  const secrets = extractBackupSecrets(payload);
  const services = /** @type {Record<string, any>} */ (settings.services ?? {});
  const enabledServices = Object.entries(services)
    .filter(([, cfg]) => cfg && typeof cfg === 'object' && cfg.enabled)
    .map(([id]) => id);

  return {
    exportedAt: payload.exportedAt,
    appVersion: payload.appVersion,
    enabledServices,
    counts: {
      folderMounts: Array.isArray(services.folder?.mounts) ? services.folder.mounts.length : 0,
      dbConnections: Array.isArray(services.db?.connections) ? services.db.connections.length : 0,
      connectorConnections: Array.isArray(services.connector?.connections) ? services.connector.connections.length : 0,
      automationWorkflows: Array.isArray(services.automation?.workflows) ? services.automation.workflows.length : 0,
      sshHosts: Array.isArray(services.ssh?.hosts) ? services.ssh.hosts.length : 0,
      reversibleSecrets: secrets.length,
    },
    secrets: secrets.map((s) => ({
      path: s.path,
      label: s.label,
      category: s.category,
      masked: s.masked,
      ...(opts.includeValues ? { value: s.value } : {}),
    })),
    note: 'Master Keyring bearer tokens are stored as one-way SHA-256 hashes and cannot be recovered from backups.',
  };
}

/**
 * Additively merges known host keys so existing pinned host keys on the target machine
 * are never overwritten by an older backup.
 *
 * @param {Record<string, string> | undefined} existingHostKeys
 * @param {Record<string, string> | undefined} incomingHostKeys
 * @returns {Record<string, string>}
 */
export function mergeBackupKnownHosts(existingHostKeys, incomingHostKeys) {
  /** @type {Record<string, string>} */
  const merged = {};
  if (incomingHostKeys && typeof incomingHostKeys === 'object') {
    for (const [k, v] of Object.entries(incomingHostKeys)) {
      if (typeof v === 'string' && v.trim()) merged[k] = v;
    }
  }
  if (existingHostKeys && typeof existingHostKeys === 'object') {
    for (const [k, v] of Object.entries(existingHostKeys)) {
      if (typeof v === 'string' && v.trim()) merged[k] = v; // existing always wins
    }
  }
  return merged;
}
