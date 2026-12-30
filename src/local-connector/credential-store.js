// @ts-check
import {
  mergeConnectorSecrets,
  normalizeConnectorAuth,
  toPublicConnectorCredentialProfile,
} from '../shared/settings-store.js';

/**
 * @typedef {import('../shared/settings-store.js').ConnectorCredentialProfile} ConnectorCredentialProfile
 * @typedef {import('../shared/settings-store.js').PublicConnectorCredentialProfile} PublicConnectorCredentialProfile
 * @typedef {import('../shared/settings-store.js').ConnectorConnection} ConnectorConnection
 * @typedef {import('../shared/settings-store.js').ConnectorSecrets} ConnectorSecrets
 */

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const MAX_PROFILES = 100;
const MAX_ALLOWED_ORIGINS = 50;

/**
 * Normalizes and validates an `allowedTokenOrigins` entry.
 * Accepts exact origins (`https://api.example.com`, `http://127.0.0.1:8080`) or
 * HTTPS wildcard subdomains (`https://*.googleapis.com`).
 *
 * @param {string} raw
 * @returns {string}
 */
export function normalizeAllowedTokenOrigin(raw) {
  const s = String(raw || '').trim();
  if (!s) {
    throw new Error('allowedTokenOrigins entries must be non-empty origins.');
  }
  const wildcardMatch = /^https:\/\/\*\.([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/i.exec(s);
  if (wildcardMatch) {
    const host = wildcardMatch[1].toLowerCase();
    return `https://*.${host}`;
  }
  if (s.includes('*')) {
    throw new Error(
      `Invalid allowedTokenOrigins entry "${s}": wildcard origins must use https://*.domain without a port or path.`
    );
  }
  /** @type {URL} */
  let parsed;
  try {
    parsed = new URL(s);
  } catch {
    throw new Error(
      `Invalid allowedTokenOrigins entry "${s}": must be a valid origin (e.g. "https://api.example.com").`
    );
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Invalid allowedTokenOrigins entry "${s}": protocol must be https: or http:.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`Invalid allowedTokenOrigins entry "${s}": embedded credentials are not allowed.`);
  }
  return parsed.origin.toLowerCase();
}

/**
 * Normalizes an array of `allowedTokenOrigins` entries.
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
export function normalizeAllowedTokenOrigins(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (out.length >= MAX_ALLOWED_ORIGINS) break;
    if (typeof item !== 'string' || !item.trim()) continue;
    const norm = normalizeAllowedTokenOrigin(item);
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

/**
 * Checks whether a target origin (or URL) matches a single `allowedTokenOrigins` pattern.
 *
 * @param {string} targetOriginOrUrl
 * @param {string} pattern
 * @returns {boolean}
 */
export function originMatchesTokenPattern(targetOriginOrUrl, pattern) {
  let targetUrl;
  try {
    targetUrl = new URL(targetOriginOrUrl);
  } catch {
    return false;
  }
  const targetOrigin = targetUrl.origin.toLowerCase();
  const normPattern = String(pattern || '')
    .trim()
    .toLowerCase();
  if (!normPattern) return false;
  if (normPattern === targetOrigin) return true;

  const wildcardMatch = /^https:\/\/\*\.([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/i.exec(normPattern);
  if (wildcardMatch) {
    if (targetUrl.protocol !== 'https:' || targetUrl.port !== '') return false;
    const suffix = `.${wildcardMatch[1].toLowerCase()}`;
    const host = targetUrl.hostname.toLowerCase();
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return false;
}

/**
 * Validates that a connection's `baseUrl` and `allowedOrigins` are permitted by
 * a shared credential profile's `allowedTokenOrigins`.
 *
 * @param {Pick<ConnectorConnection, 'id' | 'baseUrl' | 'allowedOrigins' | 'kind'>} conn
 * @param {ConnectorCredentialProfile} profile
 */
export function validateConnectionAgainstProfile(conn, profile) {
  const allowed = Array.isArray(profile.allowedTokenOrigins) ? profile.allowedTokenOrigins : [];
  const originsToCheck = [];
  if (typeof conn.baseUrl === 'string' && conn.baseUrl.trim()) {
    originsToCheck.push(conn.baseUrl.trim());
  }
  if (Array.isArray(conn.allowedOrigins)) {
    for (const o of conn.allowedOrigins) {
      if (typeof o === 'string' && o.trim()) {
        originsToCheck.push(o.trim());
      }
    }
  }
  if (originsToCheck.length === 0) return;
  if (allowed.length === 0) {
    throw new Error(
      `Credential profile "${profile.id}" has no allowedTokenOrigins configured; add allowed origins before binding connection "${conn.id}".`
    );
  }
  for (const target of originsToCheck) {
    const matched = allowed.some((pat) => originMatchesTokenPattern(target, pat));
    if (!matched) {
      let originLabel = target;
      try {
        originLabel = new URL(target).origin;
      } catch {
        // keep raw target
      }
      throw new Error(
        `Origin "${originLabel}" on connection "${conn.id}" is not permitted by credential profile "${profile.id}" allowedTokenOrigins.`
      );
    }
  }
}

/**
 * Manages shared connector credential profiles backed by `SettingsStore` (with an
 * in-memory fallback for unit tests).
 */
export class CredentialProfileStore {
  /**
   * @param {{
   *   settingsStore?: import('../shared/settings-store.js').SettingsStore | null,
   *   onChange?: (event: { type: 'upsert' | 'secrets' | 'delete', profileId: string }) => void,
   * }} [options]
   */
  constructor(options = {}) {
    this._settingsStore = options.settingsStore ?? null;
    this._onChange = options.onChange ?? (() => {});
    /** @type {ConnectorCredentialProfile[]} */
    this._fallback = [];
  }

  /**
   * @returns {ConnectorCredentialProfile[]}
   */
  list() {
    if (this._settingsStore) {
      const profiles = this._settingsStore.get().services.connector.credentialProfiles ?? [];
      return structuredClone(profiles);
    }
    return structuredClone(this._fallback);
  }

  /**
   * @param {string} id
   * @returns {ConnectorCredentialProfile | null}
   */
  get(id) {
    const norm = String(id || '')
      .trim()
      .toLowerCase();
    if (!norm) return null;
    return this.list().find((p) => p.id === norm) ?? null;
  }

  /**
   * @param {ConnectorCredentialProfile} profile
   * @returns {PublicConnectorCredentialProfile}
   */
  toPublic(profile) {
    return toPublicConnectorCredentialProfile(profile);
  }

  /**
   * @returns {PublicConnectorCredentialProfile[]}
   */
  listPublic() {
    return this.list().map((p) => toPublicConnectorCredentialProfile(p));
  }

  /**
   * Returns all non-empty secret strings across every credential profile for
   * response/audit scrubbing.
   *
   * @returns {string[]}
   */
  getAllSecretValues() {
    /** @type {string[]} */
    const out = [];
    for (const profile of this.list()) {
      const s = profile.secrets ?? {};
      for (const [k, v] of Object.entries(s)) {
        if (k === 'env' && v && typeof v === 'object') {
          for (const ev of Object.values(v)) {
            if (typeof ev === 'string' && ev.length >= 4) out.push(ev);
          }
        } else if (typeof v === 'string' && v.length >= 4) {
          out.push(v);
        }
      }
    }
    return out;
  }

  /**
   * Creates or updates a shared credential profile. Never exposes plaintext secrets.
   *
   * @param {Record<string, unknown>} input
   * @returns {Promise<PublicConnectorCredentialProfile>}
   */
  async upsert(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new Error('Credential profile payload must be an object.');
    }
    const id = String(input.id || '')
      .trim()
      .toLowerCase();
    if (!SLUG_RE.test(id)) {
      throw new Error('Credential profile id must be a lowercase slug (a-z, 0-9, hyphens, max 48 chars).');
    }
    const profiles = this.list();
    const idx = profiles.findIndex((p) => p.id === id);
    const existing = idx >= 0 ? profiles[idx] : null;
    if (!existing && profiles.length >= MAX_PROFILES) {
      throw new Error(`Maximum of ${MAX_PROFILES} credential profiles reached.`);
    }

    const name =
      typeof input.name === 'string' && input.name.trim() ? input.name.trim().slice(0, 120) : (existing?.name ?? id);
    const auth = input.auth !== undefined ? normalizeConnectorAuth(input.auth) : normalizeConnectorAuth(existing?.auth);
    const allowedTokenOrigins =
      input.allowedTokenOrigins !== undefined
        ? normalizeAllowedTokenOrigins(input.allowedTokenOrigins)
        : [...(existing?.allowedTokenOrigins ?? [])];
    const secrets =
      input.secrets !== undefined
        ? mergeConnectorSecrets(input.secrets, existing?.secrets)
        : mergeConnectorSecrets(undefined, existing?.secrets);
    const nowIso = new Date().toISOString();

    /** @type {ConnectorCredentialProfile} */
    const next = {
      id,
      name,
      auth,
      allowedTokenOrigins,
      secrets,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };

    if (idx >= 0) {
      profiles[idx] = next;
    } else {
      profiles.push(next);
    }

    await this._saveProfiles(profiles);
    this._onChange({ type: 'upsert', profileId: id });
    return toPublicConnectorCredentialProfile(next);
  }

  /**
   * Atomically updates secrets for a single credential profile.
   *
   * @param {string} id
   * @param {Partial<ConnectorSecrets>} secretPatch
   * @returns {Promise<PublicConnectorCredentialProfile>}
   */
  async setSecrets(id, secretPatch) {
    const norm = String(id || '')
      .trim()
      .toLowerCase();
    if (!norm) throw new Error('Credential profile id is required.');

    if (this._settingsStore) {
      const updated = await this._settingsStore.setConnectorCredentialSecrets(norm, secretPatch);
      this._onChange({ type: 'secrets', profileId: norm });
      return toPublicConnectorCredentialProfile(updated);
    }

    const idx = this._fallback.findIndex((p) => p.id === norm);
    if (idx === -1) {
      throw new Error(`Connector credential profile "${norm}" not found.`);
    }
    const updated = {
      ...this._fallback[idx],
      secrets: mergeConnectorSecrets(secretPatch, this._fallback[idx].secrets),
      updatedAt: new Date().toISOString(),
    };
    this._fallback[idx] = updated;
    this._onChange({ type: 'secrets', profileId: norm });
    return toPublicConnectorCredentialProfile(updated);
  }

  /**
   * Deletes a credential profile unless it is still referenced by one or more connections.
   *
   * @param {string} id
   * @param {string[]} [referencingConnectionIds]
   * @returns {Promise<boolean>}
   */
  async delete(id, referencingConnectionIds = []) {
    const norm = String(id || '')
      .trim()
      .toLowerCase();
    const profiles = this.list();
    const idx = profiles.findIndex((p) => p.id === norm);
    if (idx === -1) return false;

    if (referencingConnectionIds.length > 0) {
      const err = new Error(
        `Cannot delete credential profile "${norm}": still referenced by connection(s): ${referencingConnectionIds.join(', ')}.`
      );
      /** @type {any} */ (err).code = 'CREDENTIAL_IN_USE';
      /** @type {any} */ (err).statusCode = 409;
      /** @type {any} */ (err).dependentIds = [...referencingConnectionIds];
      throw err;
    }

    profiles.splice(idx, 1);
    await this._saveProfiles(profiles);
    this._onChange({ type: 'delete', profileId: norm });
    return true;
  }

  /**
   * @param {ConnectorCredentialProfile[]} profiles
   */
  async _saveProfiles(profiles) {
    if (this._settingsStore) {
      await this._settingsStore.update({
        services: {
          connector: {
            credentialProfiles: profiles,
          },
        },
      });
    } else {
      this._fallback = structuredClone(profiles);
    }
  }
}
