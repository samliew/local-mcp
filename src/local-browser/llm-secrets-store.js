// @ts-check
import { SECRET_PROVIDER_IDS, SettingsStore } from '../shared/settings-store.js';

export { SECRET_PROVIDER_IDS };

/**
 * @typedef {import('../shared/settings-store.js').SecretProviderId} SecretProviderId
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
 * LLM provider secrets store backed by `SettingsStore` (`~/.local-browser-mcp/config.json`
 * under `agentSecrets`, written atomically with mode `0o600`), with environment-variable
 * precedence and masked summary helpers.
 */
export class LlmSecretsStore {
  /**
   * @param {SettingsStore | string} settingsStoreOrFile
   * @param {NodeJS.ProcessEnv} [env]
   */
  constructor(settingsStoreOrFile, env = process.env) {
    this._settingsStore =
      typeof settingsStoreOrFile === 'string' ? new SettingsStore(settingsStoreOrFile) : settingsStoreOrFile;
    this._env = env;
  }

  /**
   * Loads persisted secrets from `config.json` via the underlying `SettingsStore`.
   *
   * @returns {Promise<void>}
   */
  async load() {
    await this._settingsStore.load();
  }

  /**
   * Resolves a provider secret using pre-fetched `fileSecrets` with environment variable precedence.
   *
   * @param {SecretProviderId} id
   * @param {Partial<Record<SecretProviderId, string>>} fileSecrets
   * @returns {SecretLookupResult}
   */
  _resolveSecret(id, fileSecrets) {
    const envNames = PROVIDER_SECRET_ENV_VARS[id];
    for (const envKey of envNames) {
      const envVal = this._env[envKey];
      if (typeof envVal === 'string' && envVal.trim()) {
        return { value: envVal.trim(), source: 'env' };
      }
    }
    const fileVal = fileSecrets?.[id];
    if (typeof fileVal === 'string' && fileVal.trim()) {
      return { value: fileVal.trim(), source: 'file' };
    }
    return { value: null, source: 'none' };
  }

  /**
   * Resolves a provider secret with environment variable precedence over `config.json`.
   *
   * @param {string} providerId
   * @returns {SecretLookupResult}
   */
  getSecret(providerId) {
    if (!VALID_SECRET_PROVIDERS.has(/** @type {SecretProviderId} */ (providerId))) {
      return { value: null, source: 'none' };
    }
    const id = /** @type {SecretProviderId} */ (providerId);
    const fileSecrets = this._settingsStore.get().agentSecrets ?? {};
    return this._resolveSecret(id, fileSecrets);
  }

  /**
   * Updates or clears persisted secrets (`null` or empty string deletes the key)
   * and atomically persists `config.json` with mode `0o600`.
   *
   * @param {Partial<Record<string, unknown>>} patch
   * @returns {Promise<Record<SecretProviderId, MaskedSecretEntry>>}
   */
  async update(patch) {
    if (patch && typeof patch === 'object') {
      await this._settingsStore.update({ agentSecrets: patch });
    }
    return this.getMaskedSummary();
  }

  /**
   * Atomically persists `config.json` with `0o600` permissions.
   *
   * @returns {Promise<void>}
   */
  save() {
    return this._settingsStore.save();
  }

  /**
   * Returns masked secret availability metadata safe for loopback dashboard snapshots.
   * Never exposes plaintext secret values.
   *
   * @returns {Record<SecretProviderId, MaskedSecretEntry>}
   */
  getMaskedSummary() {
    const fileSecrets = this._settingsStore.get().agentSecrets ?? {};
    /** @type {Record<string, MaskedSecretEntry>} */
    const out = {};
    for (const id of SECRET_PROVIDER_IDS) {
      const resolved = this._resolveSecret(id, fileSecrets);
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
    const fileSecrets = this._settingsStore.get().agentSecrets ?? {};
    /** @type {Set<string>} */
    const secrets = new Set();
    for (const id of SECRET_PROVIDER_IDS) {
      const resolved = this._resolveSecret(id, fileSecrets);
      if (resolved.value) {
        secrets.add(resolved.value);
      }
    }
    return [...secrets];
  }
}
