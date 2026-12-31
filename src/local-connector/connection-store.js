// @ts-check
import crypto from 'node:crypto';
import { validateConnectionAgainstProfile } from './credential-store.js';
import {
  DEFAULT_CONNECTOR_SETTINGS,
  mergeConnectorSecrets,
  toPublicConnectorConnection,
} from '../shared/settings-store.js';
import { validateMountPathSafety } from '../shared/path-safety.js';
import { redactWebhookText } from '../shared/webhook-notifier.js';
import { getConnectorPreset } from './presets.js';

export const CONNECTOR_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const MAX_CONNECTIONS = 100;
export const MAX_ACTIONS_PER_CONNECTION = 100;

const VALID_KINDS = new Set(['rest', 'graphql', 'webhook', 'mcp-stdio', 'mcp-http']);
const UNSAFE_COMMAND_RE = /[;&|`$<>!()\r\n\0]/;
const VALID_APPROVALS = new Set(['off', 'writes', 'always']);
const VALID_AUTH_TYPES = new Set(['none', 'apiKey', 'bearer', 'basic', 'oauth2']);
const VALID_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const VALID_WEBHOOK_TEMPLATES = new Set(['ntfy', 'discord', 'telegram', 'generic']);
const FORBIDDEN_HEADER_NAMES = new Set(['authorization', 'cookie', 'host']);
const FORBIDDEN_API_KEY_HEADERS = new Set(['cookie', 'host']);
const RESERVED_OAUTH_AUTH_PARAMS = new Set([
  'response_type',
  'client_id',
  'redirect_uri',
  'state',
  'code_challenge',
  'code_challenge_method',
  'scope',
]);
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const PATH_TEMPLATE_PARAM_RE = /\{([A-Za-z0-9_.-]+)\}/g;

/**
 * @typedef {Object} ConnectionHealth
 * @property {string | null} lastTestedAt
 * @property {boolean | null} lastTestOk
 * @property {string | null} lastUsedAt
 * @property {string | null} lastError
 */

/**
 * Masks a webhook URL for safe display in tool responses, UI, and audit logs.
 *
 * @param {string} rawUrl
 * @returns {string}
 */
export function maskWebhookUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    const hasPath = u.pathname && u.pathname !== '/';
    return `${u.protocol}//${u.host}${hasPath ? '/…' : ''}`;
  } catch {
    return redactWebhookText(s);
  }
}

/**
 * Validates a header map strictly, throwing on forbidden header names or control chars.
 *
 * @param {unknown} raw
 * @param {string} [label='headers']
 * @returns {Record<string, string>}
 */
export function validateConnectorHeaders(raw, label = 'headers') {
  /** @type {Record<string, string>} */
  const out = {};
  if (raw === undefined || raw === null) return out;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label} must be an object of string key/value pairs.`);
  }
  for (const [rawKey, rawVal] of Object.entries(/** @type {Record<string, unknown>} */ (raw))) {
    const key = rawKey.trim();
    if (!key || !HEADER_NAME_RE.test(key)) {
      throw new Error(`Invalid header name "${rawKey}" in ${label}.`);
    }
    const lower = key.toLowerCase();
    if (FORBIDDEN_HEADER_NAMES.has(lower) || lower.startsWith('proxy-')) {
      throw new Error(`Header "${key}" is forbidden in ${label}; use connection auth settings instead.`);
    }
    const val = String(rawVal ?? '');
    if (/[\r\n\0]/.test(val)) {
      throw new Error(`Header "${key}" in ${label} contains forbidden control characters.`);
    }
    out[key] = val.trim().slice(0, 4096);
  }
  return out;
}

/**
 * Validates an `http:` or `https:` base URL without embedded credentials.
 *
 * @param {string} rawUrl
 * @param {boolean} [allowEmpty=false]
 * @returns {string}
 */

export const MAX_ALLOWED_ORIGINS = 50;

/**
 * Validates and normalizes an HTTPS-only `allowedOrigins` entry.
 * Accepts exact `https://host[:port]` or wildcard subdomain `https://*.<domain>` (>= 2 DNS labels, no port).
 *
 * @param {string} entry
 * @returns {string}
 */
export function validateAllowedOrigin(entry) {
  const raw = String(entry ?? '').trim();
  if (!raw) throw new Error('allowedOrigins entry cannot be empty.');
  if (raw === '*' || raw === 'https://*' || /[\s\r\n\0]/.test(raw)) {
    throw new Error(`Invalid allowedOrigins entry "${raw}".`);
  }
  const lower = raw.toLowerCase();
  if (!lower.startsWith('https://')) {
    throw new Error(`allowedOrigins entry "${raw}" must use https://.`);
  }
  const rest = lower.slice('https://'.length);
  if (rest.includes('@') || rest.includes('?') || rest.includes('#')) {
    throw new Error(`allowedOrigins entry "${raw}" must not contain credentials, query, or fragment.`);
  }
  const slashIdx = rest.indexOf('/');
  if (slashIdx !== -1) {
    if (slashIdx !== rest.length - 1) {
      throw new Error(`allowedOrigins entry "${raw}" must not contain a path.`);
    }
  }
  const hostPort = slashIdx !== -1 ? rest.slice(0, -1) : rest;
  if (!hostPort) throw new Error(`Invalid allowedOrigins entry "${raw}".`);

  if (hostPort.startsWith('*.')) {
    if (hostPort.includes(':')) {
      throw new Error(`Wildcard allowedOrigins entry "${raw}" must not specify a port.`);
    }
    const domain = hostPort.slice(2);
    if (!domain || domain.includes('*')) {
      throw new Error(`Invalid wildcard allowedOrigins entry "${raw}".`);
    }
    const labels = domain.split('.');
    if (labels.length < 2 || labels.some((l) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) {
      throw new Error(
        `Wildcard allowedOrigins entry "${raw}" must have at least two valid DNS labels (e.g. https://*.googleapis.com).`
      );
    }
    return `https://*.${domain}`;
  }

  if (hostPort.includes('*')) {
    throw new Error(`Invalid wildcard placement in allowedOrigins entry "${raw}".`);
  }
  let parsed;
  try {
    parsed = new URL(`https://${hostPort}`);
  } catch {
    throw new Error(`Invalid allowedOrigins entry "${raw}".`);
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error(`Invalid allowedOrigins entry "${raw}".`);
  }
  return parsed.origin.toLowerCase();
}

/**
 * Parses and validates a Google Service Account JSON string or object.
 *
 * @param {string | Record<string, unknown>} raw
 * @returns {{ serviceAccountEmail: string, privateKey: string, privateKeyId?: string, tokenUrl: string }}
 */
export function parseServiceAccountJson(raw) {
  /** @type {Record<string, unknown>} */
  let obj;
  if (typeof raw === 'string') {
    try {
      obj = /** @type {Record<string, unknown>} */ (JSON.parse(raw));
    } catch {
      throw new Error('Invalid Service Account JSON: failed to parse JSON.');
    }
  } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    obj = raw;
  } else {
    throw new Error('Service Account JSON must be a JSON string or object.');
  }
  if (obj.type !== 'service_account') {
    throw new Error('Invalid Service Account JSON: "type" must be "service_account".');
  }
  const clientEmail = typeof obj.client_email === 'string' ? obj.client_email.trim() : '';
  if (!clientEmail || !clientEmail.includes('@') || /[\r\n\0\s]/.test(clientEmail)) {
    throw new Error('Invalid Service Account JSON: valid "client_email" is required.');
  }
  const rawTokenUri =
    typeof obj.token_uri === 'string' && obj.token_uri.trim()
      ? obj.token_uri.trim()
      : 'https://oauth2.googleapis.com/token';
  let parsedToken;
  try {
    parsedToken = new URL(rawTokenUri);
  } catch {
    throw new Error('Invalid Service Account JSON: "token_uri" must be a valid URL.');
  }
  if (parsedToken.protocol !== 'https:') {
    throw new Error('Invalid Service Account JSON: "token_uri" must use https://.');
  }
  const privateKey = typeof obj.private_key === 'string' ? obj.private_key.trim() : '';
  if (!privateKey) {
    throw new Error('Invalid Service Account JSON: "private_key" is required.');
  }
  let keyObj;
  try {
    keyObj = crypto.createPrivateKey(privateKey);
  } catch {
    throw new Error('Invalid Service Account JSON: "private_key" could not be parsed as a PEM private key.');
  }
  if (keyObj.asymmetricKeyType !== 'rsa') {
    throw new Error(
      `Invalid Service Account JSON: expected RSA private key (got ${String(keyObj.asymmetricKeyType || 'unknown')}).`
    );
  }
  const privateKeyId =
    typeof obj.private_key_id === 'string' && obj.private_key_id.trim()
      ? obj.private_key_id.trim().slice(0, 128)
      : undefined;
  return {
    serviceAccountEmail: clientEmail.slice(0, 320),
    privateKey,
    ...(privateKeyId ? { privateKeyId } : {}),
    tokenUrl: rawTokenUri,
  };
}

/**
 * Validate and normalize an HTTP(S) base URL.
 * @param {string} rawUrl
 * @param {boolean} [allowEmpty]
 * @returns {string}
 */
export function validateBaseUrl(rawUrl, allowEmpty = false) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) {
    if (allowEmpty) return '';
    throw new Error('baseUrl is required.');
  }
  /** @type {URL} */
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Invalid baseUrl: must be a valid http(s) URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported baseUrl protocol "${parsed.protocol}" (only http/https allowed).`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('baseUrl must not contain embedded credentials; store them in connection secrets.');
  }
  return trimmed.replace(/\/+$/, '');
}

/**
 * Validates a Saved Action's `pathTemplate` (must start with `/`, no `..` traversal,
 * no control chars, balanced `{param}` placeholders).
 *
 * @param {string} rawTemplate
 * @returns {string}
 */
export function validateActionPathTemplate(rawTemplate) {
  const tpl = String(rawTemplate ?? '').trim();
  if (!tpl || !tpl.startsWith('/')) {
    throw new Error('Action pathTemplate must start with "/".');
  }
  if (tpl.length > 512) {
    throw new Error('Action pathTemplate exceeds 512 characters.');
  }
  if (/[\r\n\0\\]/.test(tpl)) {
    throw new Error('Action pathTemplate contains forbidden control characters or backslashes.');
  }
  if (/(^|\/)\.\.(\/|$)/.test(tpl) || /%2e%2e/i.test(tpl) || /%2f|%5c/i.test(tpl)) {
    throw new Error('Action pathTemplate must not contain path traversal segments.');
  }
  // Ensure every brace belongs to a valid {param} token
  const stripped = tpl.replace(PATH_TEMPLATE_PARAM_RE, '');
  if (stripped.includes('{') || stripped.includes('}')) {
    throw new Error('Action pathTemplate has invalid placeholder syntax (use {paramName}).');
  }
  return tpl;
}

/**
 * Validates and normalizes a `ConnectorAction` payload.
 *
 * @param {Record<string, unknown>} raw
 * @returns {import('../shared/settings-store.js').ConnectorAction}
 */
export function validateConnectorAction(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Action must be an object.');
  }
  const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
  if (!CONNECTOR_SLUG_RE.test(id)) {
    throw new Error(`Invalid action id "${id}" (must match ${CONNECTOR_SLUG_RE.source}).`);
  }
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) {
    throw new Error('Action name is required.');
  }
  const method = typeof raw.method === 'string' ? raw.method.trim().toUpperCase() : 'GET';
  if (!VALID_METHODS.has(method)) {
    throw new Error(`Unsupported HTTP method "${method}" on action "${id}".`);
  }
  const pathTemplate = validateActionPathTemplate(String(raw.pathTemplate ?? ''));
  /** @type {import('../shared/settings-store.js').ConnectorAction} */
  const action = {
    id,
    name: name.slice(0, 120),
    method: /** @type {import('../shared/settings-store.js').ConnectorAction['method']} */ (method),
    pathTemplate,
  };
  if (typeof raw.description === 'string' && raw.description.trim()) {
    action.description = raw.description.trim().slice(0, 500);
  }
  if (raw.defaultHeaders !== undefined) {
    const hdrs = validateConnectorHeaders(raw.defaultHeaders, `action "${id}" defaultHeaders`);
    if (Object.keys(hdrs).length > 0) action.defaultHeaders = hdrs;
  }
  if (raw.defaultBody !== undefined) {
    action.defaultBody = raw.defaultBody;
  }
  if (typeof raw.readOnly === 'boolean') {
    action.readOnly = raw.readOnly;
  }
  if (raw.requireApproval !== undefined) {
    const ra = String(raw.requireApproval);
    if (!VALID_APPROVALS.has(ra)) {
      throw new Error(`Invalid requireApproval "${ra}" on action "${id}".`);
    }
    action.requireApproval = /** @type {'off' | 'writes' | 'always'} */ (ra);
  }
  /** @type {{ pathParams?: Record<string, unknown>, queryParams?: Record<string, unknown>, requestBodySchema?: Record<string, unknown> }} */
  const schemaBag = {};
  for (const field of /** @type {const} */ (['pathParams', 'queryParams', 'requestBodySchema'])) {
    if (raw[field] !== undefined) {
      if (!raw[field] || typeof raw[field] !== 'object' || Array.isArray(raw[field])) {
        throw new Error(`Action "${id}" field "${field}" must be a plain object.`);
      }
      schemaBag[field] = /** @type {Record<string, unknown>} */ (raw[field]);
    }
  }
  if (Object.keys(schemaBag).length > 0) {
    if (Buffer.byteLength(JSON.stringify(schemaBag), 'utf8') > 16_384) {
      throw new Error(`Action "${id}" schema definitions exceed 16 KiB limit.`);
    }
    if (schemaBag.pathParams) action.pathParams = schemaBag.pathParams;
    if (schemaBag.queryParams) action.queryParams = schemaBag.queryParams;
    if (schemaBag.requestBodySchema) action.requestBodySchema = schemaBag.requestBodySchema;
  }
  return action;
}

/**
 * Manages persisted Local Connector connections in `SettingsStore` and in-memory health metadata.
 */
export class ConnectionStore {
  /**
   * @param {{
   *   settingsStore: import('../shared/settings-store.js').SettingsStore,
   *   credentialStore?: import('./credential-store.js').CredentialProfileStore | null,
   *   onChanged?: () => void,
   * }} options
   */
  constructor(options) {
    this._settingsStore = options.settingsStore;
    this._credentialStore = options.credentialStore ?? null;
    this._onChanged = options.onChanged ?? (() => {});
    /** @type {Map<string, ConnectionHealth>} */
    this._healthMap = new Map();
  }

  /**
   * Attaches a `CredentialProfileStore` after construction.
   *
   * @param {import('./credential-store.js').CredentialProfileStore | null} credentialStore
   */
  setCredentialStore(credentialStore) {
    this._credentialStore = credentialStore;
  }

  /**
   * Returns IDs of all connections currently referencing `profileId`.
   *
   * @param {string} profileId
   * @returns {string[]}
   */
  getReferencingConnections(profileId) {
    const norm = String(profileId || '')
      .trim()
      .toLowerCase();
    if (!norm) return [];
    return this.list()
      .filter((c) => c.credentialId === norm)
      .map((c) => c.id);
  }

  /**
   * Resolves a connection's effective `auth` and `secrets` when bound to a shared
   * credential profile via `credentialId`, validating `allowedTokenOrigins` before execution.
   *
   * @param {import('../shared/settings-store.js').ConnectorConnection} conn
   * @returns {import('../shared/settings-store.js').ConnectorConnection}
   */
  resolveEffective(conn) {
    if (!conn.credentialId || !this._credentialStore) {
      return conn;
    }
    const profile = this._credentialStore.get(conn.credentialId);
    if (!profile) {
      throw new Error(`Credential profile "${conn.credentialId}" referenced by connection "${conn.id}" was not found.`);
    }
    validateConnectionAgainstProfile(conn, profile);
    return {
      ...conn,
      auth: profile.auth,
      secrets: {
        ...(conn.secrets ?? {}),
        ...(profile.secrets ?? {}),
      },
    };
  }

  /**
   * Returns current `ConnectorServiceSettings`.
   *
   * @returns {import('../shared/settings-store.js').ConnectorServiceSettings}
   */
  getSettings() {
    return this._settingsStore.get().services?.connector ?? DEFAULT_CONNECTOR_SETTINGS;
  }

  /**
   * Lists all connections (full internal records including secrets).
   *
   * @returns {import('../shared/settings-store.js').ConnectorConnection[]}
   */
  list() {
    return this.getSettings().connections ?? [];
  }

  /**
   * Gets a single connection by slug ID (including secrets).
   *
   * @param {string} id
   * @returns {import('../shared/settings-store.js').ConnectorConnection | null}
   */
  get(id) {
    const slug = String(id || '')
      .trim()
      .toLowerCase();
    if (!slug) return null;
    return this.list().find((c) => c.id === slug) ?? null;
  }

  /**
   * Returns a public (secret-stripped) view of a connection merged with in-memory health metadata.
   *
   * @param {import('../shared/settings-store.js').ConnectorConnection} conn
   * @returns {import('../shared/settings-store.js').PublicConnectorConnection & { webhookUrlMasked?: string, health: ConnectionHealth }}
   */
  toPublic(conn) {
    const pub = toPublicConnectorConnection(conn);
    const webhookUrlMasked = conn.secrets?.webhookUrl ? maskWebhookUrl(conn.secrets.webhookUrl) : undefined;
    const sharedProfile =
      conn.credentialId && this._credentialStore ? this._credentialStore.get(conn.credentialId) : null;
    const sharedOauthConnected = sharedProfile
      ? Boolean(sharedProfile.secrets?.accessToken || sharedProfile.secrets?.refreshToken)
      : false;
    return {
      ...pub,
      ...(sharedProfile
        ? {
            oauthConnected: sharedOauthConnected,
            credentialProfileName: sharedProfile.name,
            ...(typeof sharedProfile.secrets?.expiresAt === 'number' && sharedProfile.secrets.expiresAt > 0
              ? { expiresAt: sharedProfile.secrets.expiresAt }
              : {}),
          }
        : {}),
      ...(webhookUrlMasked ? { webhookUrlMasked } : {}),
      health: this.getHealth(conn.id),
    };
  }

  /**
   * Lists all connections in public (redacted) form with health metadata.
   *
   * @returns {Array<ReturnType<ConnectionStore['toPublic']>>}
   */
  listPublic() {
    return this.list().map((c) => this.toPublic(c));
  }

  /**
   * Gets a single public (redacted) connection by ID.
   *
   * @param {string} id
   * @returns {ReturnType<ConnectionStore['toPublic']> | null}
   */
  getPublic(id) {
    const conn = this.get(id);
    return conn ? this.toPublic(conn) : null;
  }

  /**
   * Creates or updates a connection. Rejects `secrets` unless `allowSecrets` is true.
   *
   * @param {Record<string, unknown>} rawInput
   * @param {{ allowSecrets?: boolean, requireNew?: boolean }} [opts]
   * @returns {Promise<import('../shared/settings-store.js').ConnectorConnection>}
   */
  async upsert(rawInput, opts = {}) {
    if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      throw new Error('Connection payload must be an object.');
    }
    if (!opts.allowSecrets && rawInput.secrets !== undefined) {
      throw new Error('Secrets cannot be set via this endpoint; configure secrets in the dashboard.');
    }
    const id = typeof rawInput.id === 'string' ? rawInput.id.trim().toLowerCase() : '';
    if (!CONNECTOR_SLUG_RE.test(id)) {
      throw new Error(`Invalid connection id "${id}" (use lowercase letters, numbers, hyphens; 1–48 chars).`);
    }

    const currentSettings = this.getSettings();
    const existingList = [...(currentSettings.connections ?? [])];
    const existingIdx = existingList.findIndex((c) => c.id === id);
    const existing = existingIdx !== -1 ? existingList[existingIdx] : null;
    if (opts.requireNew && existing) {
      throw new Error(`Connection "${id}" already exists.`);
    }
    if (!existing && existingList.length >= MAX_CONNECTIONS) {
      throw new Error(`Maximum of ${MAX_CONNECTIONS} connections reached.`);
    }

    const presetId =
      typeof rawInput.presetId === 'string' && rawInput.presetId.trim()
        ? rawInput.presetId.trim().toLowerCase()
        : (existing?.presetId ?? 'generic-rest');
    const preset = getConnectorPreset(presetId);

    const name =
      typeof rawInput.name === 'string' && rawInput.name.trim()
        ? rawInput.name.trim().slice(0, 120)
        : (existing?.name ?? preset?.name ?? id);
    const duplicateName = existingList.find((c) => c.id !== id && c.name.toLowerCase() === name.toLowerCase());
    if (duplicateName) {
      throw new Error(`A connection named "${name}" already exists (id: "${duplicateName.id}").`);
    }

    const rawKind =
      typeof rawInput.kind === 'string'
        ? rawInput.kind.trim().toLowerCase()
        : (existing?.kind ?? preset?.kind ?? 'rest');
    if (!VALID_KINDS.has(rawKind)) {
      throw new Error(
        `Invalid connection kind "${rawKind}" (expected rest, graphql, webhook, mcp-stdio, or mcp-http).`
      );
    }
    const kind = /** @type {'rest' | 'graphql' | 'webhook' | 'mcp-stdio' | 'mcp-http'} */ (rawKind);

    const rawBaseUrl =
      rawInput.baseUrl !== undefined ? String(rawInput.baseUrl) : (existing?.baseUrl ?? preset?.baseUrl ?? '');
    const baseUrl = validateBaseUrl(rawBaseUrl, kind === 'webhook' || kind === 'mcp-stdio');

    let command;
    /** @type {string[] | undefined} */
    let args;
    let cwd;
    let idleTimeoutMs;
    let maxRestarts;
    if (kind === 'mcp-stdio') {
      const rawCmd = rawInput.command !== undefined ? String(rawInput.command).trim() : (existing?.command ?? '');
      if (!rawCmd) {
        throw new Error('command is required for mcp-stdio connections.');
      }
      if (UNSAFE_COMMAND_RE.test(rawCmd)) {
        throw new Error('command contains forbidden shell metacharacters or control characters.');
      }
      command = rawCmd.slice(0, 512);
      const rawArgs = rawInput.args !== undefined ? rawInput.args : (existing?.args ?? []);
      if (!Array.isArray(rawArgs)) {
        throw new Error('args must be an array of strings.');
      }
      args = rawArgs.map((a) => String(a));
      if (args.some((a) => /[\r\n\0]/.test(a))) {
        throw new Error('args must not contain CR, LF, or NUL control characters.');
      }
      const rawCwd = rawInput.cwd !== undefined ? String(rawInput.cwd).trim() : (existing?.cwd ?? '');
      if (rawCwd) {
        const safety = validateMountPathSafety(rawCwd);
        if (!safety.safe) {
          throw new Error(`Unsafe cwd "${rawCwd}": ${safety.reason}`);
        }
        cwd = rawCwd;
      }
      const rawIdle =
        rawInput.idleTimeoutMs !== undefined ? Number(rawInput.idleTimeoutMs) : (existing?.idleTimeoutMs ?? 300_000);
      idleTimeoutMs = Number.isFinite(rawIdle) ? Math.min(3_600_000, Math.max(10_000, Math.round(rawIdle))) : 300_000;
      const rawRestarts =
        rawInput.maxRestarts !== undefined ? Number(rawInput.maxRestarts) : (existing?.maxRestarts ?? 3);
      maxRestarts = Number.isFinite(rawRestarts) ? Math.min(10, Math.max(0, Math.round(rawRestarts))) : 3;
    }

    const isMcpKind = kind === 'mcp-stdio' || kind === 'mcp-http';
    const rawPrefix =
      rawInput.toolPrefix !== undefined ? String(rawInput.toolPrefix).trim() : (existing?.toolPrefix ?? '');
    const toolPrefix = isMcpKind && rawPrefix ? rawPrefix.slice(0, 48) : undefined;
    const exposeToolsDirectly = isMcpKind
      ? typeof rawInput.exposeToolsDirectly === 'boolean'
        ? rawInput.exposeToolsDirectly
        : (existing?.exposeToolsDirectly ?? true)
      : undefined;
    const allowedTools = isMcpKind
      ? rawInput.allowedTools !== undefined
        ? (Array.isArray(rawInput.allowedTools) ? rawInput.allowedTools : [])
            .map((x) => String(x).trim())
            .filter(Boolean)
        : [...(existing?.allowedTools ?? [])]
      : undefined;
    const blockedTools = isMcpKind
      ? rawInput.blockedTools !== undefined
        ? (Array.isArray(rawInput.blockedTools) ? rawInput.blockedTools : [])
            .map((x) => String(x).trim())
            .filter(Boolean)
        : [...(existing?.blockedTools ?? [])]
      : undefined;
    const readOnlyTools = isMcpKind
      ? rawInput.readOnlyTools !== undefined
        ? (Array.isArray(rawInput.readOnlyTools) ? rawInput.readOnlyTools : [])
            .map((x) => String(x).trim())
            .filter(Boolean)
        : [...(existing?.readOnlyTools ?? [])]
      : undefined;
    const trustUpstreamAnnotations = isMcpKind
      ? typeof rawInput.trustUpstreamAnnotations === 'boolean'
        ? rawInput.trustUpstreamAnnotations
        : (existing?.trustUpstreamAnnotations ?? false)
      : undefined;
    const allowPrivate = typeof rawInput.allowPrivate === 'boolean' ? rawInput.allowPrivate : existing?.allowPrivate;

    const rawApproval =
      rawInput.requireApproval !== undefined
        ? String(rawInput.requireApproval)
        : (existing?.requireApproval ?? 'writes');
    if (!VALID_APPROVALS.has(rawApproval)) {
      throw new Error(`Invalid requireApproval "${rawApproval}" (expected off, writes, or always).`);
    }
    const requireApproval = /** @type {'off' | 'writes' | 'always'} */ (rawApproval);

    const defaultHeaders =
      rawInput.defaultHeaders !== undefined
        ? validateConnectorHeaders(rawInput.defaultHeaders, 'defaultHeaders')
        : existing
          ? { ...existing.defaultHeaders }
          : { ...(preset?.defaultHeaders ?? {}) };

    /** @type {import('../shared/settings-store.js').ConnectorAction[]} */
    let actions = existing ? existing.actions.map((a) => ({ ...a })) : [];
    if (rawInput.actions !== undefined) {
      if (!Array.isArray(rawInput.actions)) {
        throw new Error('actions must be an array.');
      }
      if (rawInput.actions.length > MAX_ACTIONS_PER_CONNECTION) {
        throw new Error(`Maximum of ${MAX_ACTIONS_PER_CONNECTION} actions per connection.`);
      }
      const seenActionIds = new Set();
      actions = [];
      for (const a of rawInput.actions) {
        const validated = validateConnectorAction(/** @type {Record<string, unknown>} */ (a));
        if (seenActionIds.has(validated.id)) {
          throw new Error(`Duplicate action id "${validated.id}".`);
        }
        seenActionIds.add(validated.id);
        actions.push(validated);
      }
    }

    const rawAuth =
      rawInput.auth !== undefined
        ? /** @type {Record<string, unknown>} */ (rawInput.auth)
        : (existing?.auth ?? (preset?.authTypes[0] ? { type: preset.authTypes[0] } : { type: 'none' }));
    if (!rawAuth || typeof rawAuth !== 'object' || Array.isArray(rawAuth)) {
      throw new Error('auth must be an object.');
    }
    const authType = String(rawAuth.type || 'none');
    if (!VALID_AUTH_TYPES.has(authType)) {
      throw new Error(`Unsupported auth.type "${authType}".`);
    }
    /** @type {import('../shared/settings-store.js').ConnectorAuth} */
    const auth = { type: /** @type {import('../shared/settings-store.js').ConnectorAuth['type']} */ (authType) };
    if (auth.type === 'apiKey') {
      const ak = /** @type {Record<string, unknown>} */ (rawAuth.apiKey ?? preset?.apiKey ?? {});
      const inLoc = ak.in === 'query' ? 'query' : 'header';
      const akName = typeof ak.name === 'string' && ak.name.trim() ? ak.name.trim() : 'X-API-Key';
      if (inLoc === 'header') {
        const lowerAk = akName.toLowerCase();
        if (!HEADER_NAME_RE.test(akName)) {
          throw new Error(`Invalid apiKey header name "${akName}".`);
        }
        if (FORBIDDEN_API_KEY_HEADERS.has(lowerAk) || lowerAk.startsWith('proxy-')) {
          throw new Error(`Forbidden apiKey header name "${akName}".`);
        }
      }
      const prefix = typeof ak.prefix === 'string' ? ak.prefix : undefined;
      auth.apiKey = { in: inLoc, name: akName, ...(prefix ? { prefix } : {}) };
    } else if (auth.type === 'oauth2') {
      const oa = /** @type {Record<string, unknown>} */ (rawAuth.oauth2 ?? {});
      const poa = preset?.oauth2;
      const grant =
        oa.grant === 'client_credentials'
          ? 'client_credentials'
          : oa.grant === 'jwt_bearer'
            ? 'jwt_bearer'
            : oa.grant === 'authorization_code'
              ? 'authorization_code'
              : (poa?.grant ?? 'authorization_code');
      const authorizeUrl =
        grant === 'jwt_bearer'
          ? undefined
          : typeof oa.authorizeUrl === 'string' && oa.authorizeUrl.trim()
            ? validateBaseUrl(oa.authorizeUrl)
            : poa?.authorizeUrl;
      const tokenUrl = validateBaseUrl(
        typeof oa.tokenUrl === 'string' && oa.tokenUrl.trim() ? oa.tokenUrl : (poa?.tokenUrl ?? ''),
        false
      );
      const scopes = Array.isArray(oa.scopes)
        ? oa.scopes.map((s) => String(s).trim()).filter(Boolean)
        : [...(poa?.scopes ?? [])];
      const clientId = grant === 'jwt_bearer' ? '' : typeof oa.clientId === 'string' ? oa.clientId.trim() : '';
      const usePkce =
        grant === 'jwt_bearer'
          ? false
          : typeof oa.usePkce === 'boolean'
            ? oa.usePkce
            : (poa?.usePkce ?? grant === 'authorization_code');
      const serviceAccountEmail =
        typeof oa.serviceAccountEmail === 'string' && oa.serviceAccountEmail.trim()
          ? oa.serviceAccountEmail.trim().slice(0, 320)
          : existing?.auth?.oauth2?.serviceAccountEmail;
      if (serviceAccountEmail && (!serviceAccountEmail.includes('@') || /[\r\n\0\s]/.test(serviceAccountEmail))) {
        throw new Error('oauth2.serviceAccountEmail must be a valid email address.');
      }
      const subject =
        oa.subject !== undefined
          ? typeof oa.subject === 'string' && oa.subject.trim()
            ? oa.subject.trim().slice(0, 320)
            : undefined
          : existing?.auth?.oauth2?.subject;
      if (subject && (!subject.includes('@') || /[\r\n\0\s]/.test(subject))) {
        throw new Error('oauth2.subject must be a valid email address.');
      }
      const privateKeyId =
        typeof oa.privateKeyId === 'string' && oa.privateKeyId.trim()
          ? oa.privateKeyId.trim().slice(0, 128)
          : existing?.auth?.oauth2?.privateKeyId;
      const tokenAuthMethod =
        oa.tokenAuthMethod === 'client_secret_basic'
          ? 'client_secret_basic'
          : oa.tokenAuthMethod === 'client_secret_post'
            ? 'client_secret_post'
            : (poa?.tokenAuthMethod ?? 'client_secret_post');
      const rawExtraAuthParams =
        oa.extraAuthParams && typeof oa.extraAuthParams === 'object' && !Array.isArray(oa.extraAuthParams)
          ? /** @type {Record<string, unknown>} */ (oa.extraAuthParams)
          : poa?.extraAuthParams;
      /** @type {Record<string, string> | undefined} */
      let extraAuthParams;
      if (rawExtraAuthParams) {
        extraAuthParams = {};
        for (const [k, v] of Object.entries(rawExtraAuthParams)) {
          const key = k.trim();
          if (!key || /[\r\n\0]/.test(key)) {
            throw new Error(`Invalid OAuth extraAuthParams key "${k}".`);
          }
          if (RESERVED_OAUTH_AUTH_PARAMS.has(key.toLowerCase())) {
            throw new Error(`OAuth extraAuthParams cannot override reserved parameter "${key}".`);
          }
          if (typeof v !== 'string' || /[\r\n\0]/.test(v)) {
            throw new Error(`OAuth extraAuthParams value for "${key}" must be a string without control characters.`);
          }
          extraAuthParams[key] = v;
        }
      }
      auth.oauth2 = {
        grant,
        ...(authorizeUrl ? { authorizeUrl } : {}),
        tokenUrl,
        scopes,
        clientId,
        usePkce,
        tokenAuthMethod,
        ...(extraAuthParams ? { extraAuthParams: { ...extraAuthParams } } : {}),
        ...(serviceAccountEmail ? { serviceAccountEmail } : {}),
        ...(subject ? { subject } : {}),
        ...(privateKeyId ? { privateKeyId } : {}),
      };
    }

    const rawTemplate =
      rawInput.webhookTemplateType !== undefined
        ? String(rawInput.webhookTemplateType)
        : (existing?.webhookTemplateType ?? preset?.webhookTemplateType);
    const webhookTemplateType =
      rawTemplate && VALID_WEBHOOK_TEMPLATES.has(rawTemplate)
        ? /** @type {'ntfy' | 'discord' | 'telegram' | 'generic'} */ (rawTemplate)
        : undefined;

    const pathAllowlist =
      rawInput.pathAllowlist !== undefined
        ? (Array.isArray(rawInput.pathAllowlist) ? rawInput.pathAllowlist : [])
            .map((p) => String(p).trim())
            .filter(Boolean)
        : [...(existing?.pathAllowlist ?? [])];

    /** @type {string[] | undefined} */
    let allowedOrigins;
    const rawOrigins =
      rawInput.allowedOrigins !== undefined
        ? rawInput.allowedOrigins
        : existing
          ? existing.allowedOrigins
          : preset?.allowedOrigins;
    if (rawOrigins !== undefined) {
      if (!Array.isArray(rawOrigins)) {
        throw new Error('allowedOrigins must be an array of HTTPS origin strings.');
      }
      const seenOrigins = new Set();
      /** @type {string[]} */
      const normalizedOrigins = [];
      for (const entry of rawOrigins) {
        const s = String(entry ?? '').trim();
        if (!s) continue;
        const norm = validateAllowedOrigin(s);
        if (!seenOrigins.has(norm)) {
          seenOrigins.add(norm);
          normalizedOrigins.push(norm);
        }
      }
      if (normalizedOrigins.length > MAX_ALLOWED_ORIGINS) {
        throw new Error(`Maximum of ${MAX_ALLOWED_ORIGINS} allowedOrigins entries per connection.`);
      }
      if (normalizedOrigins.length > 0) allowedOrigins = normalizedOrigins;
    }

    // Invalidate cached accessToken/expiresAt when OAuth identity/scopes/grant/tokenUrl change
    const prevOa = existing?.auth?.oauth2;
    const nextOa = auth.oauth2;
    const oauthConfigChanged = Boolean(
      prevOa &&
      nextOa &&
      (prevOa.grant !== nextOa.grant ||
        prevOa.tokenUrl !== nextOa.tokenUrl ||
        prevOa.serviceAccountEmail !== nextOa.serviceAccountEmail ||
        prevOa.subject !== nextOa.subject ||
        prevOa.scopes.join(' ') !== nextOa.scopes.join(' '))
    );

    const rateLimitPerMin =
      typeof rawInput.rateLimitPerMin === 'number' && Number.isFinite(rawInput.rateLimitPerMin)
        ? Math.min(600, Math.max(1, Math.round(rawInput.rateLimitPerMin)))
        : (existing?.rateLimitPerMin ?? currentSettings.defaultRateLimitPerMin);

    const nowIso = new Date().toISOString();
    const rawNotes =
      rawInput.notes !== undefined
        ? typeof rawInput.notes === 'string'
          ? rawInput.notes.trim().slice(0, 1000)
          : ''
        : typeof (/** @type {Record<string, unknown>} */ (existing ?? {}).notes) === 'string'
          ? String(/** @type {Record<string, unknown>} */ (existing ?? {}).notes)
          : '';
    const notes = rawNotes || undefined;
    /** @type {import('../shared/settings-store.js').ConnectorConnection['httpCache'] | undefined} */
    let httpCache = existing?.httpCache ? { ...existing.httpCache } : undefined;
    if (rawInput.httpCache !== undefined) {
      if (rawInput.httpCache === null) {
        httpCache = undefined;
      } else if (typeof rawInput.httpCache === 'object' && !Array.isArray(rawInput.httpCache)) {
        const hc = /** @type {Record<string, unknown>} */ (rawInput.httpCache);
        const ttl = Number(hc.ttlMs ?? httpCache?.ttlMs ?? 60_000);
        const maxE = Number(hc.maxEntries ?? httpCache?.maxEntries ?? 100);
        const maxB = Number(hc.maxEntryBytes ?? httpCache?.maxEntryBytes ?? 262_144);
        httpCache = {
          enabled: typeof hc.enabled === 'boolean' ? hc.enabled : Boolean(httpCache?.enabled),
          ttlMs: Number.isFinite(ttl) ? Math.min(3_600_000, Math.max(1_000, Math.floor(ttl))) : 60_000,
          maxEntries: Number.isFinite(maxE) ? Math.min(500, Math.max(10, Math.floor(maxE))) : 100,
          maxEntryBytes: Number.isFinite(maxB) ? Math.min(2_097_152, Math.max(1_024, Math.floor(maxB))) : 262_144,
          respectCacheControl:
            typeof hc.respectCacheControl === 'boolean'
              ? hc.respectCacheControl
              : (httpCache?.respectCacheControl ?? true),
        };
      }
    }

    /** @type {import('../shared/settings-store.js').ConnectorConnection['circuitBreaker'] | undefined} */
    let circuitBreaker = existing?.circuitBreaker ? { ...existing.circuitBreaker } : undefined;
    if (rawInput.circuitBreaker !== undefined) {
      if (rawInput.circuitBreaker === null) {
        circuitBreaker = undefined;
      } else if (typeof rawInput.circuitBreaker === 'object' && !Array.isArray(rawInput.circuitBreaker)) {
        const cb = /** @type {Record<string, unknown>} */ (rawInput.circuitBreaker);
        const thr = Number(cb.failureThreshold ?? circuitBreaker?.failureThreshold ?? 5);
        const openMs = Number(cb.openDurationMs ?? circuitBreaker?.openDurationMs ?? 30_000);
        circuitBreaker = {
          enabled: typeof cb.enabled === 'boolean' ? cb.enabled : (circuitBreaker?.enabled ?? true),
          failureThreshold: Number.isFinite(thr) ? Math.min(100, Math.max(1, Math.floor(thr))) : 5,
          openDurationMs: Number.isFinite(openMs) ? Math.min(300_000, Math.max(5_000, Math.floor(openMs))) : 30_000,
        };
      }
    }

    /** @type {import('../shared/settings-store.js').ConnectorConnection['idempotency'] | undefined} */
    let idempotency = existing?.idempotency ? { ...existing.idempotency } : undefined;
    if (rawInput.idempotency !== undefined) {
      if (rawInput.idempotency === null) {
        idempotency = undefined;
      } else if (typeof rawInput.idempotency === 'object' && !Array.isArray(rawInput.idempotency)) {
        const idem = /** @type {Record<string, unknown>} */ (rawInput.idempotency);
        const rawHeaderName =
          typeof idem.headerName === 'string' && idem.headerName.trim()
            ? idem.headerName.trim()
            : (idempotency?.headerName ?? 'Idempotency-Key');
        if (!HEADER_NAME_RE.test(rawHeaderName) || rawHeaderName.length > 120) {
          throw new Error(`Invalid idempotency headerName "${rawHeaderName}".`);
        }
        const lowerIdemHeader = rawHeaderName.toLowerCase();
        if (FORBIDDEN_HEADER_NAMES.has(lowerIdemHeader) || lowerIdemHeader.startsWith('proxy-')) {
          throw new Error(`Forbidden idempotency headerName "${rawHeaderName}".`);
        }
        idempotency = {
          autoHeader: typeof idem.autoHeader === 'boolean' ? idem.autoHeader : Boolean(idempotency?.autoHeader),
          headerName: rawHeaderName,
        };
      }
    }

    /** @type {string | undefined} */
    let credentialId = existing?.credentialId;
    if (rawInput.credentialId !== undefined) {
      if (rawInput.credentialId === null || rawInput.credentialId === '') {
        credentialId = undefined;
      } else if (typeof rawInput.credentialId === 'string') {
        const cid = rawInput.credentialId.trim().toLowerCase();
        if (!CONNECTOR_SLUG_RE.test(cid)) {
          throw new Error('credentialId must be a lowercase slug (a-z, 0-9, hyphens).');
        }
        credentialId = cid;
      } else {
        throw new Error('credentialId must be a string or null.');
      }
    }
    if (credentialId && this._credentialStore) {
      const profile = this._credentialStore.get(credentialId);
      if (!profile) {
        throw new Error(`Credential profile "${credentialId}" not found.`);
      }
      validateConnectionAgainstProfile({ id, baseUrl, allowedOrigins, kind }, profile);
    }

    /** @type {import('../shared/settings-store.js').ConnectorConnection} */
    const nextConn = {
      id,
      name,
      presetId,
      kind,
      ...(webhookTemplateType ? { webhookTemplateType } : {}),
      baseUrl,
      ...(allowedOrigins ? { allowedOrigins } : {}),
      ...(httpCache ? { httpCache } : {}),
      ...(circuitBreaker ? { circuitBreaker } : {}),
      ...(idempotency ? { idempotency } : {}),
      enabled: typeof rawInput.enabled === 'boolean' ? rawInput.enabled : (existing?.enabled ?? true),
      readOnly: typeof rawInput.readOnly === 'boolean' ? rawInput.readOnly : (existing?.readOnly ?? false),
      allowRemoteMcp:
        typeof rawInput.allowRemoteMcp === 'boolean' ? rawInput.allowRemoteMcp : Boolean(existing?.allowRemoteMcp),
      requireApproval,
      pathAllowlist,
      actions,
      defaultHeaders,
      rateLimitPerMin,
      ...(command ? { command } : {}),
      ...(args ? { args } : {}),
      ...(cwd ? { cwd } : {}),
      ...(idleTimeoutMs !== undefined ? { idleTimeoutMs } : {}),
      ...(maxRestarts !== undefined ? { maxRestarts } : {}),
      ...(toolPrefix ? { toolPrefix } : {}),
      ...(exposeToolsDirectly !== undefined ? { exposeToolsDirectly } : {}),
      ...(allowedTools ? { allowedTools } : {}),
      ...(blockedTools ? { blockedTools } : {}),
      ...(readOnlyTools ? { readOnlyTools } : {}),
      ...(trustUpstreamAnnotations !== undefined ? { trustUpstreamAnnotations } : {}),
      ...(allowPrivate !== undefined ? { allowPrivate } : {}),
      ...(credentialId ? { credentialId } : {}),
      ...(notes ? { notes } : {}),
      auth,
      secrets: mergeConnectorSecrets(
        oauthConfigChanged
          ? {
              ...(opts.allowSecrets && rawInput.secrets && typeof rawInput.secrets === 'object'
                ? rawInput.secrets
                : {}),
              accessToken: '',
              expiresAt: 0,
            }
          : opts.allowSecrets
            ? rawInput.secrets
            : undefined,
        existing?.secrets
      ),
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };

    if (existingIdx !== -1) {
      existingList[existingIdx] = nextConn;
    } else {
      existingList.push(nextConn);
    }

    await this._settingsStore.update({
      services: /** @type {any} */ ({
        connector: {
          connections: existingList,
        },
      }),
    });
    this._onChanged();
    return this.get(id) ?? nextConn;
  }

  /**
   * Atomically updates secrets for a single connection.
   *
   * @param {string} id
   * @param {Partial<import('../shared/settings-store.js').ConnectorSecrets>} secretPatch
   * @returns {Promise<import('../shared/settings-store.js').ConnectorConnection>}
   */
  async setSecrets(id, secretPatch) {
    const patch =
      secretPatch &&
      typeof secretPatch === 'object' &&
      secretPatch.privateKey !== undefined &&
      secretPatch.accessToken === undefined
        ? { ...secretPatch, accessToken: '', expiresAt: 0 }
        : secretPatch;
    const updated = await this._settingsStore.setConnectorSecrets(id, patch);
    this._onChanged();
    return updated;
  }

  /**
   * Deletes a connection by slug ID.
   *
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async delete(id) {
    const slug = String(id || '')
      .trim()
      .toLowerCase();
    const list = this.list();
    const filtered = list.filter((c) => c.id !== slug);
    if (filtered.length === list.length) return false;
    await this._settingsStore.update({
      services: /** @type {any} */ ({
        connector: {
          connections: filtered,
        },
      }),
    });
    this._healthMap.delete(slug);
    this._onChanged();
    return true;
  }

  /**
   * Enables or disables a connection by slug ID.
   *
   * @param {string} id
   * @param {boolean} enabled
   * @returns {Promise<import('../shared/settings-store.js').ConnectorConnection>}
   */
  async toggle(id, enabled) {
    const conn = this.get(id);
    if (!conn) {
      throw new Error(`Connection "${id}" not found.`);
    }
    return this.upsert({ id: conn.id, enabled: Boolean(enabled) }, { allowSecrets: false });
  }

  /**
   * Adds or updates a Saved Action on a connection.
   *
   * @param {string} connId
   * @param {Record<string, unknown>} rawAction
   * @returns {Promise<import('../shared/settings-store.js').ConnectorConnection>}
   */
  async upsertAction(connId, rawAction) {
    const conn = this.get(connId);
    if (!conn) {
      throw new Error(`Connection "${connId}" not found.`);
    }
    const action = validateConnectorAction(rawAction);
    const actions = conn.actions.filter((a) => a.id !== action.id);
    if (actions.length >= MAX_ACTIONS_PER_CONNECTION) {
      throw new Error(`Maximum of ${MAX_ACTIONS_PER_CONNECTION} actions per connection reached.`);
    }
    actions.push(action);
    return this.upsert({ id: conn.id, actions }, { allowSecrets: false });
  }

  /**
   * Deletes a Saved Action from a connection.
   *
   * @param {string} connId
   * @param {string} actionId
   * @returns {Promise<import('../shared/settings-store.js').ConnectorConnection>}
   */
  async deleteAction(connId, actionId) {
    const conn = this.get(connId);
    if (!conn) {
      throw new Error(`Connection "${connId}" not found.`);
    }
    const slug = String(actionId || '')
      .trim()
      .toLowerCase();
    const actions = conn.actions.filter((a) => a.id !== slug);
    if (actions.length === conn.actions.length) {
      throw new Error(`Action "${slug}" not found on connection "${conn.id}".`);
    }
    return this.upsert({ id: conn.id, actions }, { allowSecrets: false });
  }

  /**
   * Updates in-memory health metadata for a connection.
   *
   * @param {string} id
   * @param {Partial<ConnectionHealth>} patch
   */
  recordHealth(id, patch) {
    const slug = String(id || '')
      .trim()
      .toLowerCase();
    if (!slug) return;
    const prev = this.getHealth(slug);
    this._healthMap.set(slug, {
      lastTestedAt: patch.lastTestedAt !== undefined ? patch.lastTestedAt : prev.lastTestedAt,
      lastTestOk: patch.lastTestOk !== undefined ? patch.lastTestOk : prev.lastTestOk,
      lastUsedAt: patch.lastUsedAt !== undefined ? patch.lastUsedAt : prev.lastUsedAt,
      lastError:
        patch.lastError !== undefined
          ? patch.lastError
            ? redactWebhookText(String(patch.lastError)).slice(0, 300)
            : null
          : prev.lastError,
    });
  }

  /**
   * Returns in-memory health metadata for a connection.
   *
   * @param {string} id
   * @returns {ConnectionHealth}
   */
  getHealth(id) {
    const slug = String(id || '')
      .trim()
      .toLowerCase();
    return (
      this._healthMap.get(slug) ?? {
        lastTestedAt: null,
        lastTestOk: null,
        lastUsedAt: null,
        lastError: null,
      }
    );
  }

  /**
   * Returns all active secret values (length >= 8) across all connections for audit/REST redaction.
   *
   * @returns {string[]}
   */
  getAllSecretValues() {
    /** @type {Set<string>} */
    const out = new Set();
    for (const conn of this.list()) {
      const s = conn.secrets ?? {};
      for (const val of Object.values(s)) {
        if (typeof val === 'string' && val.length >= 8) {
          out.add(val);
        } else if (val && typeof val === 'object' && !Array.isArray(val)) {
          for (const sub of Object.values(val)) {
            if (typeof sub === 'string' && sub.length >= 8) {
              out.add(sub);
            }
          }
        }
      }
      if (s.username && s.password) {
        const b64 = Buffer.from(`${s.username}:${s.password}`, 'utf8').toString('base64');
        if (b64.length >= 8) out.add(b64);
      }
    }
    if (this._credentialStore) {
      for (const val of this._credentialStore.getAllSecretValues()) {
        if (val.length >= 8) out.add(val);
      }
      for (const pr of this._credentialStore.list()) {
        if (pr.secrets?.username && pr.secrets?.password) {
          const b64 = Buffer.from(`${pr.secrets.username}:${pr.secrets.password}`, 'utf8').toString('base64');
          if (b64.length >= 8) out.add(b64);
        }
      }
    }
    return [...out];
  }
}
