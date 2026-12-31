// @ts-check
import crypto from 'node:crypto';
import { isTargetAllowedForCaller } from '../shared/remote-exposure.js';
import { applySshSecretsPatch } from '../shared/settings-store.js';
import { expandHomePath, isUncOrNetworkPath } from '../shared/subprocess-runner.js';

/**
 * @typedef {Object} SshHostProfile
 * @property {string} id
 * @property {string} name
 * @property {string} [group]
 * @property {string} hostname
 * @property {number} port
 * @property {string} username
 * @property {string} [identityFile]
 * @property {string} [proxyJump]
 * @property {string} [proxyCommand]
 * @property {boolean} [proxyCommandApproved]
 * @property {string[]} [tags]
 * @property {string} [notes] - Operator-only notes (never exposed to AI tools).
 * @property {boolean} enabled
 * @property {boolean} allowAiCommands
 * @property {boolean} allowAiFiles
 * @property {boolean} allowRemoteMcp
 * @property {'manual' | 'ssh-config' | 'ansible'} [source]
 */

/**
 * @typedef {Object} SshGroupDefaults
 * @property {string} [username]
 * @property {number} [port]
 * @property {string} [identityFile]
 * @property {string} [proxyJump]
 */

/**
 * @typedef {Object} KnownHostKeyEntry
 * @property {string} fingerprint - SHA256:<base64>
 * @property {string} keyType
 * @property {string} pinnedAt
 */

/**
 * @typedef {Object} SshHostSecrets
 * @property {string} [password]
 * @property {string} [passphrase]
 * @property {string} [privateKey]
 */

/**
 * @typedef {Object} SshServiceSettings
 * @property {boolean} enabled
 * @property {boolean} trayEnabled
 * @property {boolean} readOnly
 * @property {boolean} allowAiCommands
 * @property {boolean} allowAiFiles
 * @property {number} defaultTimeoutMs
 * @property {number} maxOutputBytes
 * @property {SshHostProfile[]} hosts
 * @property {Record<string, SshGroupDefaults>} groups
 * @property {Record<string, KnownHostKeyEntry>} knownHostKeys
 * @property {string[]} disabledTools
 */

/** @type {SshServiceSettings} */
export const DEFAULT_SSH_SETTINGS = {
  enabled: false,
  trayEnabled: false,
  readOnly: false,
  allowAiCommands: false,
  allowAiFiles: false,
  defaultTimeoutMs: 30_000,
  maxOutputBytes: 65_536,
  hosts: [],
  groups: {},
  knownHostKeys: {},
  disabledTools: [],
};

/**
 * Builds canonical known_hosts key (`hostname:port` lowercased).
 *
 * @param {string} hostname
 * @param {number} [port=22]
 * @returns {string}
 */
export function knownHostKeyId(hostname, port = 22) {
  return `${String(hostname || '')
    .trim()
    .toLowerCase()}:${Number(port) || 22}`;
}

/**
 * Sanitises and normalises a host profile object.
 *
 * @param {Partial<SshHostProfile>} raw
 * @returns {SshHostProfile}
 */
export function normalizeSshHost(raw) {
  const name = String(raw.name || raw.hostname || '').trim();
  const hostname = String(raw.hostname || '').trim();
  if (!name) throw new Error('SSH host profile requires a non-empty "name".');
  if (!hostname) throw new Error('SSH host profile requires a non-empty "hostname".');
  if (/[\0\r\n\s]/.test(hostname)) {
    throw new Error('SSH hostname contains invalid whitespace or control characters.');
  }
  const portNum = Number(raw.port ?? 22);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error(`Invalid SSH port: ${String(raw.port)}`);
  }
  const rawIdentityFile =
    typeof raw.identityFile === 'string' && raw.identityFile.trim() ? raw.identityFile.trim() : '';
  let identityFile = '';
  if (rawIdentityFile) {
    if (/[\0\r\n]/.test(rawIdentityFile) || isUncOrNetworkPath(rawIdentityFile)) {
      throw new Error('SSH identityFile cannot be a UNC/network path or contain control characters.');
    }
    try {
      identityFile = expandHomePath(rawIdentityFile);
    } catch {
      throw new Error('SSH identityFile cannot be a UNC/network path or contain control characters.');
    }
    if (identityFile && (/[\0\r\n]/.test(identityFile) || isUncOrNetworkPath(identityFile))) {
      throw new Error('SSH identityFile cannot be a UNC/network path or contain control characters.');
    }
  }
  const id =
    typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : `ssh_${crypto.randomBytes(6).toString('hex')}`;
  const tags = Array.isArray(raw.tags)
    ? Array.from(
        new Set(
          raw.tags
            .map((t) => String(t).trim())
            .filter(Boolean)
            .slice(0, 20)
        )
      )
    : [];
  const source =
    raw.source === 'ssh-config' || raw.source === 'ansible' || raw.source === 'manual' ? raw.source : 'manual';

  return {
    id,
    name,
    ...(typeof raw.group === 'string' && raw.group.trim() ? { group: raw.group.trim() } : {}),
    hostname,
    port: portNum,
    username: typeof raw.username === 'string' ? raw.username.trim() : '',
    ...(identityFile ? { identityFile } : {}),
    ...(typeof raw.proxyJump === 'string' && raw.proxyJump.trim() ? { proxyJump: raw.proxyJump.trim() } : {}),
    ...(typeof raw.proxyCommand === 'string' && raw.proxyCommand.trim()
      ? { proxyCommand: raw.proxyCommand.trim(), proxyCommandApproved: Boolean(raw.proxyCommandApproved) }
      : {}),
    tags,
    ...(typeof raw.notes === 'string' && raw.notes.trim() ? { notes: raw.notes.trim() } : {}),
    enabled: raw.enabled !== false,
    allowAiCommands: Boolean(raw.allowAiCommands),
    allowAiFiles: Boolean(raw.allowAiFiles),
    allowRemoteMcp: Boolean(raw.allowRemoteMcp),
    source,
  };
}

/**
 * Merges inherited group defaults onto a host profile so `listHosts()` and `resolveHost()`
 * always agree on effective username, port, identityFile, and proxyJump.
 *
 * @param {SshHostProfile} host
 * @param {Record<string, SshGroupDefaults>} [groups]
 * @returns {SshHostProfile}
 */
export function resolveEffectiveHost(host, groups) {
  const groupDefaults = host.group && groups && Object.hasOwn(groups, host.group) ? groups[host.group] : null;
  const identityFile = host.identityFile || groupDefaults?.identityFile || undefined;
  const proxyJump = host.proxyJump || groupDefaults?.proxyJump || undefined;
  return {
    ...host,
    username: host.username || groupDefaults?.username || '',
    port: host.port || groupDefaults?.port || 22,
    ...(identityFile ? { identityFile } : { identityFile: undefined }),
    ...(proxyJump ? { proxyJump } : { proxyJump: undefined }),
  };
}

/**
 * Store managing SSH host profiles, group defaults, known-host pins, and encrypted secrets.
 */
export class SshHostStore {
  /**
   * @param {{
   *   settingsStore: import('../shared/settings-store.js').SettingsStore,
   *   onChanged?: () => void,
   * }} options
   */
  constructor(options) {
    this._settingsStore = options.settingsStore;
    this._onChanged = options.onChanged ?? (() => {});
  }

  /**
   * @returns {SshServiceSettings}
   */
  getSettings() {
    const raw = /** @type {Partial<SshServiceSettings> | undefined} */ (
      /** @type {Record<string, unknown>} */ (this._settingsStore.get().services || {}).ssh
    );
    return {
      ...DEFAULT_SSH_SETTINGS,
      ...(raw || {}),
      hosts: Array.isArray(raw?.hosts) ? raw.hosts : [],
      groups: raw?.groups && typeof raw.groups === 'object' ? raw.groups : {},
      knownHostKeys: raw?.knownHostKeys && typeof raw.knownHostKeys === 'object' ? raw.knownHostKeys : {},
      disabledTools: Array.isArray(raw?.disabledTools) ? raw.disabledTools : [],
    };
  }

  /**
   * @param {Partial<SshServiceSettings>} patch
   */
  async _updateSshSettings(patch) {
    const current = this.getSettings();
    const next = { ...current, ...patch };
    await this._settingsStore.update(
      /** @type {any} */ ({
        services: { ssh: next },
      })
    );
    this._onChanged();
  }

  /**
   * Resolves a host by `id` or `name` (case-insensitive) and merges inherited group defaults.
   *
   * @param {string} idOrName
   * @returns {SshHostProfile | null}
   */
  resolveHost(idOrName) {
    const key = String(idOrName || '').trim();
    if (!key) return null;
    const cfg = this.getSettings();
    const lower = key.toLowerCase();
    const host = cfg.hosts.find((h) => h.id === key || h.name.toLowerCase() === lower);
    if (!host) return null;
    return resolveEffectiveHost(host, cfg.groups);
  }

  /**
   * Lists host profiles safe for display or AI tool output.
   * Strips secrets and (when `forAi` is true) strips operator `notes` and enforces remote exposure gate.
   *
   * @param {{ forAi?: boolean, isRemoteClient?: boolean, enforceRemoteTargetOptIn?: boolean, group?: string, tag?: string }} [opts]
   */
  listHosts(opts = {}) {
    const cfg = this.getSettings();
    const known = cfg.knownHostKeys || {};
    const secretsMap = this._getAllSecretsMap();
    return cfg.hosts
      .filter((h) => {
        if (opts.forAi && !h.enabled) return false;
        if (
          opts.forAi &&
          !isTargetAllowedForCaller(
            h,
            { isRemoteClient: Boolean(opts.isRemoteClient) },
            { enforceRemoteTargetOptIn: Boolean(opts.enforceRemoteTargetOptIn) }
          )
        ) {
          return false;
        }
        if (opts.group && (h.group || '').toLowerCase() !== opts.group.toLowerCase()) return false;
        if (opts.tag && !(h.tags || []).some((t) => t.toLowerCase() === opts.tag?.toLowerCase())) return false;
        return true;
      })
      .map((h) => {
        const eff = resolveEffectiveHost(h, cfg.groups);
        const pin = known[knownHostKeyId(eff.hostname, eff.port)];
        const sec = secretsMap[h.id] || {};
        const base = {
          id: eff.id,
          name: eff.name,
          group: eff.group || null,
          hostname: eff.hostname,
          port: eff.port,
          username: eff.username,
          identityFile: eff.identityFile || null,
          proxyJump: eff.proxyJump || null,
          hasProxyCommand: Boolean(eff.proxyCommand),
          proxyCommandApproved: Boolean(eff.proxyCommandApproved),
          tags: eff.tags || [],
          enabled: eff.enabled !== false,
          allowAiCommands: Boolean(eff.allowAiCommands),
          allowAiFiles: Boolean(eff.allowAiFiles),
          allowRemoteMcp: Boolean(eff.allowRemoteMcp),
          source: eff.source || 'manual',
          knownHostPinned: Boolean(pin),
          knownHostFingerprint: pin?.fingerprint || null,
          hasPassword: Boolean(sec.password),
          hasPrivateKey: Boolean(sec.privateKey),
        };
        return opts.forAi ? base : { ...base, notes: eff.notes || '' };
      });
  }

  /**
   * Adds or updates an SSH host profile.
   *
   * @param {Partial<SshHostProfile>} raw
   * @returns {Promise<SshHostProfile>}
   */
  async upsertHost(raw) {
    const normalized = normalizeSshHost(raw);
    const cfg = this.getSettings();
    const idx = cfg.hosts.findIndex((h) => h.id === normalized.id);
    const lowerName = normalized.name.toLowerCase();
    if (cfg.hosts.some((h, i) => i !== idx && h.name.toLowerCase() === lowerName)) {
      throw new Error(`SSH host with name "${normalized.name}" already exists.`);
    }
    const nextHosts = [...cfg.hosts];
    if (idx >= 0) {
      nextHosts[idx] = normalized;
    } else {
      nextHosts.push(normalized);
    }
    await this._updateSshSettings({ hosts: nextHosts });
    return normalized;
  }

  /**
   * Idempotently imports host profiles (matching by name) without overwriting operator permissions/notes.
   *
   * @param {Array<Partial<SshHostProfile>>} profiles
   * @param {Record<string, SshGroupDefaults>} [groups]
   * @returns {Promise<{ added: number, updated: number, total: number }>}
   */
  async importHosts(profiles, groups = {}) {
    const cfg = this.getSettings();
    const nextHosts = [...cfg.hosts];
    let added = 0;
    let updated = 0;
    for (const raw of profiles) {
      const incoming = normalizeSshHost(raw);
      const idx = nextHosts.findIndex((h) => h.name.toLowerCase() === incoming.name.toLowerCase());
      if (idx >= 0) {
        const existing = nextHosts[idx];
        nextHosts[idx] = {
          ...incoming,
          id: existing.id,
          allowAiCommands: existing.allowAiCommands,
          allowAiFiles: existing.allowAiFiles,
          allowRemoteMcp: existing.allowRemoteMcp,
          enabled: existing.enabled,
          notes: existing.notes,
          proxyCommandApproved:
            existing.proxyCommand && existing.proxyCommand === incoming.proxyCommand
              ? existing.proxyCommandApproved
              : false,
        };
        updated += 1;
      } else {
        nextHosts.push(incoming);
        added += 1;
      }
    }
    const nextGroups = { ...(cfg.groups || {}), ...(groups || {}) };
    await this._updateSshSettings({ hosts: nextHosts, groups: nextGroups });
    return { added, updated, total: nextHosts.length };
  }

  /**
   * Deletes an SSH host profile and its stored secrets.
   *
   * @param {string} id
   * @returns {Promise<{ deleted: boolean }>}
   */
  async deleteHost(id) {
    const cfg = this.getSettings();
    const nextHosts = cfg.hosts.filter((h) => h.id !== id);
    const deleted = nextHosts.length !== cfg.hosts.length;
    if (deleted) {
      await this._updateSshSettings({ hosts: nextHosts });
      await this.setHostSecrets(id, {});
    }
    return { deleted };
  }

  /**
   * @param {string} hostname
   * @param {number} [port=22]
   * @returns {KnownHostKeyEntry | null}
   */
  getKnownHostKey(hostname, port = 22) {
    const cfg = this.getSettings();
    return cfg.knownHostKeys?.[knownHostKeyId(hostname, port)] || null;
  }

  /**
   * Pins a verified host key fingerprint (operator action only).
   *
   * @param {string} hostname
   * @param {number} port
   * @param {string} fingerprint
   * @param {string} [keyType='ssh']
   */
  async pinHostKey(hostname, port, fingerprint, keyType = 'ssh') {
    const cfg = this.getSettings();
    const key = knownHostKeyId(hostname, port);
    const nextKnown = {
      ...(cfg.knownHostKeys || {}),
      [key]: { fingerprint, keyType, pinnedAt: new Date().toISOString() },
    };
    await this._updateSshSettings({ knownHostKeys: nextKnown });
  }

  /**
   * Removes a pinned host key.
   *
   * @param {string} hostname
   * @param {number} [port=22]
   */
  async removeKnownHostKey(hostname, port = 22) {
    const cfg = this.getSettings();
    const key = knownHostKeyId(hostname, port);
    const nextKnown = { ...(cfg.knownHostKeys || {}) };
    delete nextKnown[key];
    await this._updateSshSettings({ knownHostKeys: nextKnown });
  }

  /**
   * @returns {Record<string, SshHostSecrets>}
   */
  _getAllSecretsMap() {
    const raw = /** @type {Record<string, unknown>} */ (this._settingsStore.get());
    const map = raw.sshSecrets;
    if (!map || typeof map !== 'object' || Array.isArray(map)) return {};
    return /** @type {Record<string, SshHostSecrets>} */ (map);
  }

  /**
   * Retrieves decrypted secrets for a host ID.
   *
   * @param {string} hostId
   * @returns {SshHostSecrets}
   */
  getHostSecrets(hostId) {
    const map = this._getAllSecretsMap();
    return map[hostId] ? { ...map[hostId] } : {};
  }

  /**
   * Stores, merges, or clears secrets for a host ID via SettingsStore.
   *
   * Pass `{ merge: true }` to preserve existing fields not listed in `secrets`.
   * Set a field to `null` (or `''` when merging) or list it in `opts.clear` to remove it.
   * When `opts.merge` is omitted or `false`, performs a backward-compatible full replace.
   *
   * @param {string} hostId
   * @param {Partial<Record<'password' | 'passphrase' | 'privateKey', string | null | undefined>>} secrets
   * @param {{ merge?: boolean, clear?: Array<'password' | 'passphrase' | 'privateKey'> }} [opts]
   */
  async setHostSecrets(hostId, secrets, opts = {}) {
    const hasNonEmpty = Object.values(secrets ?? {}).some((v) => typeof v === 'string' && v.length > 0);
    if (hasNonEmpty && !this.getSettings().hosts.some((h) => h.id === hostId)) {
      throw new Error(`Unknown SSH host "${hostId}".`);
    }
    if (typeof (/** @type {any} */ (this._settingsStore).setSshSecrets) === 'function') {
      await /** @type {any} */ (this._settingsStore).setSshSecrets(hostId, secrets, opts);
      this._onChanged();
      return;
    }
    const existing = { ...this._getAllSecretsMap() };
    const cleaned = applySshSecretsPatch(
      /** @type {Record<string, string> | undefined} */ (existing[hostId]),
      secrets,
      opts
    );
    if (Object.keys(cleaned).length === 0) {
      delete existing[hostId];
    } else {
      existing[hostId] = cleaned;
    }
    await this._settingsStore.update(/** @type {any} */ ({ sshSecrets: existing }));
    this._onChanged();
  }
}
