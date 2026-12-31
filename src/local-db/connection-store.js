// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import { checkSecretGuard } from '../local-folder/secret-guard.js';
import { DEFAULT_DB_SETTINGS, mergeDbSecrets, toPublicDbConnection } from '../shared/settings-store.js';

export const DB_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const MAX_DB_CONNECTIONS = 100;

const VALID_DRIVERS = new Set(['sqlite', 'postgres', 'mysql', 'duckdb', 'redis']);

/**
 * @typedef {Object} DbConnectionHealth
 * @property {string | null} lastTestedAt
 * @property {boolean | null} lastTestOk
 * @property {string | null} lastUsedAt
 * @property {string | null} lastError
 * @property {string | null} serverVersion
 */

/**
 * Validates and normalises a list of table or column names.
 *
 * @param {unknown} raw
 * @returns {string[]}
 */
export function normalizeIdentifierList(raw) {
  if (raw === undefined || raw === null) return [];
  const items = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,\n]/) : [];
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const cleaned = String(item ?? '')
      .trim()
      .slice(0, 128);
    if (!cleaned || /[\r\n\0]/.test(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= 200) break;
  }
  return out;
}

/**
 * Validates a SQLite/DuckDB file path for safe local access.
 * Resolves existing symlinks via `realpathSync.native` (or the nearest existing parent
 * directory if the file does not exist yet) before checking `SecretGuard`.
 *
 * @param {string} rawPath
 * @returns {string}
 */
export function validateSqliteFilePath(rawPath) {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) {
    throw new Error('SQLite connection requires a filePath.');
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error('filePath contains forbidden control characters.');
  }
  if (trimmed === ':memory:') {
    throw new Error('In-memory ":memory:" SQLite paths are not allowed as persistent connections.');
  }
  const resolved = path.resolve(trimmed);
  let canonical = resolved;
  try {
    canonical = fs.realpathSync.native(resolved);
  } catch {
    // File may not exist yet — resolve the nearest existing parent directory (catches symlinked parents)
    let cur = path.dirname(resolved);
    const tail = [path.basename(resolved)];
    while (true) {
      try {
        const realCur = fs.realpathSync.native(cur);
        canonical = path.join(realCur, ...tail.reverse());
        break;
      } catch {
        const parent = path.dirname(cur);
        if (parent === cur) break;
        tail.push(path.basename(cur));
        cur = parent;
      }
    }
  }
  if (checkSecretGuard(resolved).blocked || checkSecretGuard(canonical).blocked) {
    throw new Error(`Refusing to register sensitive file path "${path.basename(canonical)}" as a database.`);
  }
  return canonical;
}

/**
 * Validates and normalises a `DbConnection` upsert payload.
 *
 * @param {Record<string, unknown>} raw
 * @param {import('../shared/settings-store.js').DbConnection | undefined} existing
 * @param {import('../shared/settings-store.js').DbServiceSettings} defaults
 * @returns {import('../shared/settings-store.js').DbConnection}
 */
export function validateDbConnectionInput(raw, existing, defaults) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Connection payload must be an object.');
  }
  const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : (existing?.id ?? '');
  if (!DB_SLUG_RE.test(id)) {
    throw new Error('Connection id must be a lowercase slug (1-48 chars, a-z, 0-9, hyphens).');
  }
  const driver = /** @type {import('../shared/settings-store.js').DbDriverKind} */ (
    typeof raw.driver === 'string' ? raw.driver.trim().toLowerCase() : (existing?.driver ?? 'sqlite')
  );
  if (!VALID_DRIVERS.has(driver)) {
    throw new Error(`Unsupported database driver "${driver}". Allowed: sqlite, postgres, mysql, duckdb, redis.`);
  }

  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim().slice(0, 120) : (existing?.name ?? id);
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : (existing?.enabled ?? true);
  const allowWrites = typeof raw.allowWrites === 'boolean' ? raw.allowWrites : (existing?.allowWrites ?? false);
  const allowRemoteMcp =
    typeof raw.allowRemoteMcp === 'boolean' ? raw.allowRemoteMcp : Boolean(existing?.allowRemoteMcp);
  const maxRows =
    typeof raw.maxRows === 'number' && Number.isFinite(raw.maxRows)
      ? Math.min(1000, Math.max(1, Math.round(raw.maxRows)))
      : (existing?.maxRows ?? defaults.defaultMaxRows ?? 200);
  const timeoutMs =
    typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs)
      ? Math.min(30_000, Math.max(1000, Math.round(raw.timeoutMs)))
      : (existing?.timeoutMs ?? defaults.defaultTimeoutMs ?? 10_000);
  const allowMountedFiles =
    typeof raw.allowMountedFiles === 'boolean' ? raw.allowMountedFiles : Boolean(existing?.allowMountedFiles);
  const blockedTables =
    raw.blockedTables !== undefined ? normalizeIdentifierList(raw.blockedTables) : [...(existing?.blockedTables ?? [])];
  const blockedKeyPrefixes =
    raw.blockedKeyPrefixes !== undefined
      ? normalizeIdentifierList(raw.blockedKeyPrefixes)
      : [...(existing?.blockedKeyPrefixes ?? [])];
  const redactedColumns =
    raw.redactedColumns !== undefined
      ? normalizeIdentifierList(raw.redactedColumns)
      : [...(existing?.redactedColumns ?? [])];

  let filePath = '';
  let host = '';
  let port = 0;
  let database = '';
  let username = '';
  const ssl = typeof raw.ssl === 'boolean' ? raw.ssl : (existing?.ssl ?? false);

  if (driver === 'sqlite' || driver === 'duckdb') {
    const candidatePath = typeof raw.filePath === 'string' ? raw.filePath : (existing?.filePath ?? '');
    filePath = validateSqliteFilePath(candidatePath);
  } else {
    host = typeof raw.host === 'string' ? raw.host.trim().slice(0, 255) : (existing?.host ?? '127.0.0.1');
    if (/[\r\n\0\s]/.test(host)) {
      throw new Error('Database host contains invalid whitespace or control characters.');
    }
    const defaultPort = driver === 'postgres' ? 5432 : driver === 'mysql' ? 3306 : 6379;
    const rawPort = raw.port !== undefined ? Number(raw.port) : (existing?.port ?? defaultPort);
    if (!Number.isFinite(rawPort) || rawPort < 1 || rawPort > 65535) {
      throw new Error(`Invalid port "${raw.port}" (must be 1-65535).`);
    }
    port = Math.round(rawPort);
    if (driver === 'redis') {
      const rawDb =
        raw.database !== undefined && raw.database !== ''
          ? Number(raw.database)
          : raw.db !== undefined && raw.db !== ''
            ? Number(raw.db)
            : Number(existing?.database || 0);
      if (!Number.isInteger(rawDb) || rawDb < 0 || rawDb > 15) {
        throw new Error(`Invalid Redis database index "${raw.database ?? raw.db}" (must be 0-15).`);
      }
      database = String(rawDb);
    } else {
      database = typeof raw.database === 'string' ? raw.database.trim().slice(0, 255) : (existing?.database ?? '');
    }
    username = typeof raw.username === 'string' ? raw.username.trim().slice(0, 255) : (existing?.username ?? '');
    if (!host && !existing?.secrets?.connectionString && !(/** @type {any} */ (raw.secrets)?.connectionString)) {
      throw new Error(`${driver} connection requires host (or a connectionString secret).`);
    }
  }

  const nowIso = new Date().toISOString();
  return {
    id,
    name,
    driver,
    enabled,
    filePath,
    host,
    port,
    database,
    username,
    ssl,
    allowWrites,
    allowRemoteMcp,
    allowMountedFiles: driver === 'duckdb' ? allowMountedFiles : false,
    maxRows,
    timeoutMs,
    blockedTables,
    blockedKeyPrefixes: driver === 'redis' ? blockedKeyPrefixes : [],
    redactedColumns,
    secrets: mergeDbSecrets(raw.secrets, existing?.secrets),
    createdAt: existing?.createdAt ?? nowIso,
    updatedAt: nowIso,
  };
}

/**
 * Manages named database connections backed by `SettingsStore`, keeping raw
 * secrets isolated from agent tool responses and public snapshots.
 */
export class DbConnectionStore {
  /**
   * @param {{
   *   settingsStore: import('../shared/settings-store.js').SettingsStore,
   *   onChanged?: (id?: string) => void,
   * }} options
   */
  constructor(options) {
    this._settingsStore = options.settingsStore;
    this._onChanged = options.onChanged ?? (() => {});
    /** @type {Map<string, DbConnectionHealth>} */
    this._health = new Map();
  }

  /**
   * @returns {import('../shared/settings-store.js').DbServiceSettings}
   */
  getSettings() {
    return this._settingsStore.get().services?.db ?? DEFAULT_DB_SETTINGS;
  }

  /**
   * @param {string} id
   * @returns {DbConnectionHealth}
   */
  getHealth(id) {
    return (
      this._health.get(id) ?? {
        lastTestedAt: null,
        lastTestOk: null,
        lastUsedAt: null,
        lastError: null,
        serverVersion: null,
      }
    );
  }

  /**
   * @param {string} id
   * @param {boolean} ok
   * @param {string | null} [errorMessage]
   * @param {string | null} [serverVersion]
   */
  recordTestResult(id, ok, errorMessage = null, serverVersion = null) {
    const prev = this.getHealth(id);
    this._health.set(id, {
      ...prev,
      lastTestedAt: new Date().toISOString(),
      lastTestOk: ok,
      lastError: ok ? null : errorMessage ? String(errorMessage).slice(0, 300) : 'Connection test failed',
      serverVersion: ok ? (serverVersion ?? prev.serverVersion) : prev.serverVersion,
    });
  }

  /**
   * @param {string} id
   */
  recordUse(id) {
    const prev = this.getHealth(id);
    this._health.set(id, {
      ...prev,
      lastUsedAt: new Date().toISOString(),
    });
  }

  /**
   * Returns all active secret values (passwords and connection strings) for redaction.
   *
   * @returns {string[]}
   */
  getAllSecretValues() {
    /** @type {Set<string>} */
    const out = new Set();
    for (const c of this.getSettings().connections ?? []) {
      const pw = c.secrets?.password;
      const dsn = c.secrets?.connectionString;
      if (typeof pw === 'string' && pw.trim().length > 0) out.add(pw);
      if (typeof dsn === 'string' && dsn.trim().length > 0) out.add(dsn);
    }
    return [...out];
  }

  /**
   * Lists all connections with secrets stripped and in-memory health attached.
   *
   * @returns {Array<import('../shared/settings-store.js').PublicDbConnection & { health: DbConnectionHealth }>}
   */
  listPublic() {
    const conns = this.getSettings().connections ?? [];
    return conns.map((c) => ({
      ...toPublicDbConnection(c),
      health: this.getHealth(c.id),
    }));
  }

  /**
   * @param {string} rawId
   * @returns {(import('../shared/settings-store.js').PublicDbConnection & { health: DbConnectionHealth }) | null}
   */
  getPublic(rawId) {
    const full = this.getFull(rawId);
    if (!full) return null;
    return { ...toPublicDbConnection(full), health: this.getHealth(full.id) };
  }

  /**
   * Returns the full `DbConnection` including secrets (for internal driver use only).
   *
   * @param {string} rawId
   * @returns {import('../shared/settings-store.js').DbConnection | null}
   */
  getFull(rawId) {
    const id = String(rawId || '')
      .trim()
      .toLowerCase();
    const conns = this.getSettings().connections ?? [];
    const found = conns.find((c) => c.id === id);
    return found ? structuredClone(found) : null;
  }

  /**
   * Creates or updates a database connection.
   *
   * @param {Record<string, unknown>} rawInput
   * @returns {Promise<import('../shared/settings-store.js').PublicDbConnection>}
   */
  async upsert(rawInput) {
    const settings = this.getSettings();
    const conns = settings.connections ?? [];
    const rawId = typeof rawInput?.id === 'string' ? rawInput.id.trim().toLowerCase() : '';
    const existingIdx = conns.findIndex((c) => c.id === rawId);
    if (existingIdx === -1 && conns.length >= MAX_DB_CONNECTIONS) {
      throw new Error(`Maximum of ${MAX_DB_CONNECTIONS} database connections reached.`);
    }
    const existing = existingIdx >= 0 ? conns[existingIdx] : undefined;
    const validated = validateDbConnectionInput(rawInput, existing, settings);

    const nextConns = [...conns];
    if (existingIdx >= 0) nextConns[existingIdx] = validated;
    else nextConns.push(validated);

    await this._settingsStore.update({
      services: { db: { connections: nextConns } },
    });
    this._onChanged(validated.id);
    return toPublicDbConnection(validated);
  }

  /**
   * Updates secrets for an existing connection without exposing them.
   *
   * @param {string} id
   * @param {Partial<Record<keyof import('../shared/settings-store.js').DbSecrets, string | null | undefined>>} secrets
   * @returns {Promise<import('../shared/settings-store.js').PublicDbConnection>}
   */
  async setSecrets(id, secrets) {
    const updated = await this._settingsStore.setDbSecrets(id, secrets);
    this._onChanged(updated.id);
    return toPublicDbConnection(updated);
  }

  /**
   * Enables or disables a connection.
   *
   * @param {string} rawId
   * @param {boolean} enabled
   * @returns {Promise<import('../shared/settings-store.js').PublicDbConnection>}
   */
  async toggle(rawId, enabled) {
    const existing = this.getFull(rawId);
    if (!existing) {
      throw new Error(`Database connection "${rawId}" not found.`);
    }
    return this.upsert({ ...existing, enabled: Boolean(enabled) });
  }

  /**
   * Deletes a connection by ID.
   *
   * @param {string} rawId
   * @returns {Promise<{ deleted: boolean, id: string }>}
   */
  async delete(rawId) {
    const id = String(rawId || '')
      .trim()
      .toLowerCase();
    const conns = this.getSettings().connections ?? [];
    const nextConns = conns.filter((c) => c.id !== id);
    if (nextConns.length === conns.length) {
      return { deleted: false, id };
    }
    this._health.delete(id);
    await this._settingsStore.update({
      services: { db: { connections: nextConns } },
    });
    this._onChanged(id);
    return { deleted: true, id };
  }
}
