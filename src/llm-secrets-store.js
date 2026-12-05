// @ts-check
import crypto from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * @typedef {'openrouter' | 'openai' | 'google_ai_studio' | 'google_vertex' | 'anthropic' | 'custom_local' | 'custom_cloud'} SecretProviderId
 */

/**
 * @typedef {'env' | 'file' | 'none'} SecretSource
 */

/**
 * @typedef {Object} SecretLookupResult
 * @property {string | null} value
 * @property {SecretSource} source
 */

/**
 * @typedef {Object} MaskedSecretEntry
 * @property {boolean} configured
 * @property {SecretSource} source
 * @property {string | null} masked
 */

/** @type {readonly SecretProviderId[]} */
export const SECRET_PROVIDER_IDS = [
  'openrouter',
  'openai',
  'google_ai_studio',
  'google_vertex',
  'anthropic',
  'custom_local',
  'custom_cloud',
];

const VALID_SECRET_PROVIDERS = new Set(SECRET_PROVIDER_IDS);

/** @type {Record<SecretProviderId, readonly string[]>} */
export const PROVIDER_SECRET_ENV_VARS = {
  openrouter: ['OPENROUTER_API_KEY'],
  openai: ['OPENAI_API_KEY'],
  google_ai_studio: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  google_vertex: ['VERTEX_API_KEY', 'GOOGLE_CLOUD_ACCESS_TOKEN'],
  anthropic: ['ANTHROPIC_API_KEY'],
  custom_local: ['LBM_CUSTOM_LOCAL_API_KEY'],
  custom_cloud: ['LBM_CUSTOM_CLOUD_API_KEY'],
};

/**
 * Masks an API key or secret token for safe loopback dashboard display.
 * Never returns the full secret value.
 *
 * @param {string | null | undefined} value
 * @returns {string | null}
 */
export function maskSecret(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 10) {
    return '••••••';
  }
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

/**
 * Dedicated owner-only (`0o600`) atomic JSON secrets store (`~/.local-browser-mcp/llm-secrets.json`)
 * with environment-variable precedence and masked summary helpers.
 */
export class LlmSecretsStore {
  /**
   * @param {string} secretsFile
   * @param {NodeJS.ProcessEnv} [env]
   */
  constructor(secretsFile, env = process.env) {
    this.secretsFile = secretsFile;
    this._env = env;
    /** @type {Partial<Record<SecretProviderId, string>>} */
    this._fileSecrets = {};
    /** @type {Promise<void>} */
    this._saveQueue = Promise.resolve();
  }

  /**
   * Loads persisted secrets from `llm-secrets.json` if present (ignoring `ENOENT`).
   *
   * @returns {Promise<void>}
   */
  async load() {
    try {
      const raw = await readFile(this.secretsFile, 'utf8');
      const parsed = JSON.parse(raw);
      /** @type {Partial<Record<SecretProviderId, string>>} */
      const next = {};
      if (parsed && typeof parsed === 'object') {
        for (const id of SECRET_PROVIDER_IDS) {
          const candidate = /** @type {Record<string, unknown>} */ (parsed)[id];
          if (typeof candidate === 'string' && candidate.trim()) {
            next[id] = candidate.trim();
          }
        }
      }
      this._fileSecrets = next;
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
      if (code !== 'ENOENT') {
        // Keep in-memory state if unreadable/corrupt rather than crashing startup.
      }
    }
  }

  /**
   * Resolves a provider secret with environment variable precedence over the file store.
   *
   * @param {string} providerId
   * @returns {SecretLookupResult}
   */
  getSecret(providerId) {
    if (!VALID_SECRET_PROVIDERS.has(/** @type {SecretProviderId} */ (providerId))) {
      return { value: null, source: 'none' };
    }
    const id = /** @type {SecretProviderId} */ (providerId);
    const envNames = PROVIDER_SECRET_ENV_VARS[id];
    for (const envKey of envNames) {
      const envVal = this._env[envKey];
      if (typeof envVal === 'string' && envVal.trim()) {
        return { value: envVal.trim(), source: 'env' };
      }
    }
    const fileVal = this._fileSecrets[id];
    if (typeof fileVal === 'string' && fileVal.trim()) {
      return { value: fileVal.trim(), source: 'file' };
    }
    return { value: null, source: 'none' };
  }

  /**
   * Updates or clears persisted file secrets (`null` or empty string deletes the key)
   * and atomically writes `llm-secrets.json` with mode `0o600`.
   *
   * @param {Partial<Record<string, unknown>>} patch
   * @returns {Promise<Record<SecretProviderId, MaskedSecretEntry>>}
   */
  async update(patch) {
    if (patch && typeof patch === 'object') {
      for (const [key, rawVal] of Object.entries(patch)) {
        if (!VALID_SECRET_PROVIDERS.has(/** @type {SecretProviderId} */ (key))) continue;
        const id = /** @type {SecretProviderId} */ (key);
        if (rawVal === null || rawVal === '') {
          delete this._fileSecrets[id];
        } else if (typeof rawVal === 'string') {
          const trimmed = rawVal.trim();
          if (trimmed) {
            this._fileSecrets[id] = trimmed;
          } else {
            delete this._fileSecrets[id];
          }
        }
      }
    }
    await this.save();
    return this.getMaskedSummary();
  }

  /**
   * Atomically persists file-stored secrets with `0o600` permissions, serialized to avoid NTFS races.
   *
   * @returns {Promise<void>}
   */
  save() {
    const snapshot = `${JSON.stringify(this._fileSecrets, null, 2)}\n`;
    const run = async () => {
      const dir = path.dirname(this.secretsFile);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const tmpFile = `${this.secretsFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      await writeFile(tmpFile, snapshot, { encoding: 'utf8', mode: 0o600 });
      await rename(tmpFile, this.secretsFile);
    };
    const next = this._saveQueue.then(run, run);
    this._saveQueue = next.catch(() => {});
    return next;
  }

  /**
   * Returns masked secret availability metadata safe for loopback dashboard snapshots.
   * Never exposes plaintext secret values.
   *
   * @returns {Record<SecretProviderId, MaskedSecretEntry>}
   */
  getMaskedSummary() {
    /** @type {Record<string, MaskedSecretEntry>} */
    const out = {};
    for (const id of SECRET_PROVIDER_IDS) {
      const resolved = this.getSecret(id);
      out[id] = {
        configured: resolved.value !== null,
        source: resolved.source,
        masked: maskSecret(resolved.value),
      };
    }
    return /** @type {Record<SecretProviderId, MaskedSecretEntry>} */ (out);
  }

  /**
   * Returns all non-empty active secret strings for defensive error/log redaction.
   *
   * @returns {string[]}
   */
  getAllActiveSecrets() {
    /** @type {Set<string>} */
    const secrets = new Set();
    for (const id of SECRET_PROVIDER_IDS) {
      const resolved = this.getSecret(id);
      if (resolved.value) {
        secrets.add(resolved.value);
      }
    }
    return [...secrets];
  }
}
