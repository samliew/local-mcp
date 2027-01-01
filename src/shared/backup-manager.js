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
import { isUnsafeObjectKey } from './mcp-service-base.js';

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
 * @property {unknown[]} [browserRecipes]
 * @property {Array<{ id: string, data: Record<string, unknown> }>} [browserRecipeFiles]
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
  /** @type {Buffer} */
  let encrypted;
  /** @type {Buffer} */
  let tag;
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(BACKUP_AAD);
    encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    tag = cipher.getAuthTag();
  } finally {
    key.fill(0);
    plaintext.fill(0);
  }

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
    kdf.keyLen !== 32 ||
    128 * kdf.r * (kdf.N + kdf.p + 2) > SCRYPT_MAXMEM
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

  /** @type {Buffer} */
  let key;
  try {
    key = await deriveKey(passphrase, salt, {
      N: kdf.N,
      r: kdf.r,
      p: kdf.p,
      keyLen: kdf.keyLen,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/memory limit|ERR_CRYPTO_INVALID_SCRYPT_PARAMS|maxmem/i.test(msg)) {
      throw new Error(`Backup KDF memory limit exceeded: ${msg}`);
    }
    throw new Error(`Backup KDF key derivation failed: ${msg}`);
  }

  /** @type {Buffer | null} */
  let decrypted = null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(BACKUP_AAD);
    decipher.setAuthTag(tag);
    decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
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
  } finally {
    decrypted?.fill(0);
    key.fill(0);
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
  push(
    'tunnelSecrets.cloudflareToken',
    'Cloudflare Tunnel Token',
    'Tunnel',
    settings.tunnelSecrets?.cloudflareToken ?? settings.cloudflareToken
  );
  push(
    'playwrightExtensionToken',
    'Browser Extension Token',
    'Local Browser',
    settings.playwrightExtensionToken ?? settings.services?.browser?.extensionToken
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

  // Local SSH host secrets (top-level settings.sshSecrets + legacy host.secrets)
  const sshHosts = Array.isArray(settings.services?.ssh?.hosts) ? settings.services.ssh.hosts : [];
  const sshHostNameById = new Map();
  for (const host of sshHosts) {
    if (!host || typeof host !== 'object') continue;
    const id = String(host.id || host.name || 'ssh');
    sshHostNameById.set(id, String(host.name || id));
    if (host.secrets && typeof host.secrets === 'object') {
      for (const [sk, sv] of Object.entries(host.secrets)) {
        push(`services.ssh.${id}.${sk}`, `SSH "${host.name || id}" (${sk})`, 'Local SSH', sv);
      }
    }
  }
  if (settings.sshSecrets && typeof settings.sshSecrets === 'object') {
    for (const [hostId, entry] of Object.entries(settings.sshSecrets)) {
      if (!entry || typeof entry !== 'object') continue;
      const labelName = sshHostNameById.get(hostId) || hostId;
      for (const [sk, sv] of Object.entries(/** @type {Record<string, unknown>} */ (entry))) {
        push(`sshSecrets.${hostId}.${sk}`, `SSH "${labelName}" (${sk})`, 'Local SSH', sv);
      }
    }
  }

  // Outbound webhook target secrets
  const webhookTargets = Array.isArray(settings.webhooks?.targets) ? settings.webhooks.targets : [];
  for (const target of webhookTargets) {
    if (!target || typeof target !== 'object') continue;
    const id = String(target.id || target.url || 'webhook');
    push(
      `webhooks.targets.${id}.secret`,
      `Webhook "${target.id || target.url || id}" (secret)`,
      'Webhooks',
      target.secret
    );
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
      browserRecipes:
        (Array.isArray(payload.browserRecipes) ? payload.browserRecipes.length : 0) +
        (Array.isArray(payload.browserRecipeFiles) ? payload.browserRecipeFiles.length : 0),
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
 * Returns true if a known_hosts entry is either a non-empty string fingerprint
 * or a structured KnownHostKeyEntry object with a non-empty fingerprint.
 *
 * @param {unknown} v
 * @returns {boolean}
 */
function isValidKnownHostValue(v) {
  if (typeof v === 'string') return v.trim().length > 0;
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const fp = /** @type {Record<string, unknown>} */ (v).fingerprint;
    return typeof fp === 'string' && fp.trim().length > 0;
  }
  return false;
}

/**
 * Clones a JSON-like value while stripping unsafe prototype-pollution keys
 * (`__proto__`, `constructor`, `prototype`).
 *
 * @param {any} value
 * @returns {any}
 */
function cloneSafe(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => cloneSafe(item));
  /** @type {Record<string, any>} */
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (isUnsafeObjectKey(k)) continue;
    out[k] = cloneSafe(v);
  }
  return out;
}

/**
 * Additively merges known host keys so existing pinned host keys on the target machine
 * are never overwritten by an older backup.
 *
 * @param {Record<string, any> | undefined} existingHostKeys
 * @param {Record<string, any> | undefined} incomingHostKeys
 * @returns {Record<string, any>}
 */
export function mergeBackupKnownHosts(existingHostKeys, incomingHostKeys) {
  /** @type {Record<string, any>} */
  const merged = {};
  if (incomingHostKeys && typeof incomingHostKeys === 'object') {
    for (const [k, v] of Object.entries(incomingHostKeys)) {
      if (isUnsafeObjectKey(k)) continue;
      if (isValidKnownHostValue(v)) merged[k] = typeof v === 'string' ? v : cloneSafe(v);
    }
  }
  if (existingHostKeys && typeof existingHostKeys === 'object') {
    for (const [k, v] of Object.entries(existingHostKeys)) {
      if (isUnsafeObjectKey(k)) continue;
      if (isValidKnownHostValue(v)) merged[k] = typeof v === 'string' ? v : cloneSafe(v); // existing always wins
    }
  }
  return merged;
}

/**
 * Merges or replaces settings during backup restore while ALWAYS additively
 * preserving existing pinned SSH known host keys (never overwriting existing pins).
 *
 * @param {Record<string, any> | undefined} currentSettings
 * @param {Record<string, any>} incomingSettings
 * @param {'merge' | 'replace'} [mode='merge']
 * @param {Record<string, unknown>} [incomingTopLevelKnownHosts]
 * @returns {Record<string, any>}
 */
export function prepareBackupRestoreSettings(
  currentSettings,
  incomingSettings,
  mode = 'merge',
  incomingTopLevelKnownHosts = undefined
) {
  const cur = currentSettings && typeof currentSettings === 'object' ? currentSettings : {};
  const inc = incomingSettings && typeof incomingSettings === 'object' ? incomingSettings : {};
  const existingKnown = cur?.services?.ssh?.knownHostKeys;
  /** @type {Record<string, any>} */
  const importedKnown = {};
  if (incomingTopLevelKnownHosts && typeof incomingTopLevelKnownHosts === 'object') {
    for (const [k, v] of Object.entries(incomingTopLevelKnownHosts)) {
      if (isUnsafeObjectKey(k)) continue;
      importedKnown[k] = v;
    }
  }
  if (inc?.services?.ssh?.knownHostKeys && typeof inc.services.ssh.knownHostKeys === 'object') {
    for (const [k, v] of Object.entries(inc.services.ssh.knownHostKeys)) {
      if (isUnsafeObjectKey(k)) continue;
      importedKnown[k] = v;
    }
  }

  /** @type {Record<string, any>} */
  let result;
  if (mode === 'replace') {
    result = cloneSafe(inc);
  } else {
    result = cloneSafe(cur);
    for (const [k, v] of Object.entries(inc)) {
      if (isUnsafeObjectKey(k)) continue;
      if (k === 'services' && v && typeof v === 'object' && !Array.isArray(v)) {
        result.services = { ...(result.services ?? {}) };
        for (const [svcKey, svcVal] of Object.entries(/** @type {Record<string, any>} */ (v))) {
          if (isUnsafeObjectKey(svcKey)) continue;
          if (svcVal && typeof svcVal === 'object' && !Array.isArray(svcVal)) {
            const curSvc =
              result.services[svcKey] &&
              typeof result.services[svcKey] === 'object' &&
              !Array.isArray(result.services[svcKey])
                ? cloneSafe(result.services[svcKey])
                : {};
            const incSvc = cloneSafe(svcVal);
            const mergedSvc = { ...curSvc, ...incSvc };
            // Additive merge by ID/name for array collections (preserving keyless entries)
            for (const arrField of ['mounts', 'connections', 'hosts', 'workflows', 'presets']) {
              if (Array.isArray(curSvc[arrField]) && Array.isArray(incSvc[arrField])) {
                const byKey = new Map();
                /** @type {any[]} */
                const keyless = [];
                for (const item of curSvc[arrField]) {
                  const key = item?.id || item?.name;
                  if (key) byKey.set(key, cloneSafe(item));
                  else keyless.push(cloneSafe(item));
                }
                for (const item of incSvc[arrField]) {
                  const key = item?.id || item?.name;
                  if (key) byKey.set(key, cloneSafe(item));
                  else keyless.push(cloneSafe(item));
                }
                mergedSvc[arrField] = [...byKey.values(), ...keyless];
              }
            }
            if (
              svcKey === 'ssh' &&
              curSvc.groups &&
              typeof curSvc.groups === 'object' &&
              !Array.isArray(curSvc.groups) &&
              incSvc.groups &&
              typeof incSvc.groups === 'object' &&
              !Array.isArray(incSvc.groups)
            ) {
              mergedSvc.groups = { ...curSvc.groups, ...incSvc.groups };
            }
            result.services[svcKey] = mergedSvc;
          } else {
            result.services[svcKey] = cloneSafe(svcVal);
          }
        }
      } else if (k === 'webhooks' && v && typeof v === 'object' && !Array.isArray(v)) {
        const curWebhooks =
          result.webhooks && typeof result.webhooks === 'object' && !Array.isArray(result.webhooks)
            ? cloneSafe(result.webhooks)
            : {};
        const incWebhooks = cloneSafe(v);
        const mergedWebhooks = { ...curWebhooks, ...incWebhooks };
        if (Array.isArray(curWebhooks.targets) && Array.isArray(incWebhooks.targets)) {
          const byKey = new Map();
          /** @type {any[]} */
          const keyless = [];
          for (const item of curWebhooks.targets) {
            if (!item || typeof item !== 'object') continue;
            const key = item.id || item.url;
            if (key) byKey.set(key, cloneSafe(item));
            else keyless.push(cloneSafe(item));
          }
          for (const item of incWebhooks.targets) {
            if (!item || typeof item !== 'object') continue;
            const key = item.id || item.url;
            if (!key) {
              keyless.push(cloneSafe(item));
              continue;
            }
            const prev = byKey.get(key);
            const nextItem = cloneSafe(item);
            const incomingSecretEmpty =
              nextItem.secret === undefined ||
              nextItem.secret === null ||
              (typeof nextItem.secret === 'string' && nextItem.secret.trim().length === 0);
            if (prev && typeof prev.secret === 'string' && prev.secret.trim().length > 0 && incomingSecretEmpty) {
              nextItem.secret = prev.secret;
            }
            byKey.set(key, nextItem);
          }
          mergedWebhooks.targets = [...byKey.values(), ...keyless];
        }
        result.webhooks = mergedWebhooks;
      } else if ((k === 'agentSecrets' || k === 'sshSecrets') && v && typeof v === 'object' && !Array.isArray(v)) {
        const curObj =
          result[k] && typeof result[k] === 'object' && !Array.isArray(result[k]) ? cloneSafe(result[k]) : {};
        const incObj = cloneSafe(v);
        /** @type {Record<string, any>} */
        const mergedSecrets = { ...curObj };
        for (const [entryKey, entryVal] of Object.entries(incObj)) {
          if (isUnsafeObjectKey(entryKey)) continue;
          const prevEntry = mergedSecrets[entryKey];
          if (
            prevEntry &&
            typeof prevEntry === 'object' &&
            !Array.isArray(prevEntry) &&
            entryVal &&
            typeof entryVal === 'object' &&
            !Array.isArray(entryVal)
          ) {
            const nextEntry = { ...prevEntry };
            for (const [fieldKey, fieldVal] of Object.entries(entryVal)) {
              if (isUnsafeObjectKey(fieldKey)) continue;
              const isEmpty =
                fieldVal === undefined ||
                fieldVal === null ||
                (typeof fieldVal === 'string' && fieldVal.trim().length === 0);
              if (!isEmpty || nextEntry[fieldKey] === undefined) {
                nextEntry[fieldKey] = fieldVal;
              }
            }
            mergedSecrets[entryKey] = nextEntry;
          } else {
            mergedSecrets[entryKey] = entryVal;
          }
        }
        result[k] = mergedSecrets;
      } else {
        result[k] = cloneSafe(v);
      }
    }
  }

  if (existingKnown || Object.keys(importedKnown).length > 0) {
    result.services = { ...(result.services ?? {}) };
    result.services.ssh = {
      ...(result.services.ssh ?? {}),
      knownHostKeys: mergeBackupKnownHosts(existingKnown, importedKnown),
    };
  }
  return result;
}
