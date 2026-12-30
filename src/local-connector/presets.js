// @ts-check

/**
 * @typedef {Object} ConnectorPresetOAuth2
 * @property {'authorization_code' | 'client_credentials' | 'jwt_bearer'} grant
 * @property {string} [authorizeUrl]
 * @property {string} tokenUrl
 * @property {string} [revokeUrl]
 * @property {string[]} scopes
 * @property {boolean} usePkce
 * @property {'client_secret_post' | 'client_secret_basic'} tokenAuthMethod
 * @property {Record<string, string>} [extraAuthParams]
 */

/**
 * @typedef {Object} ConnectorPreset
 * @property {string} id
 * @property {string} name
 * @property {'rest' | 'graphql' | 'webhook'} kind
 * @property {string} baseUrl
 * @property {string[]} [allowedOrigins]
 * @property {boolean} baseUrlEditable
 * @property {Array<'none' | 'apiKey' | 'bearer' | 'basic' | 'oauth2'>} authTypes
 * @property {{ in: 'header' | 'query', name: string, prefix?: string }} [apiKey]
 * @property {ConnectorPresetOAuth2} [oauth2]
 * @property {Record<string, string>} defaultHeaders
 * @property {{ method: 'GET' | 'HEAD' | 'OPTIONS', path: string }} [test]
 * @property {string} docsUrl
 * @property {string} [graphqlPath]
 * @property {'ntfy' | 'discord' | 'telegram' | 'generic'} [webhookTemplateType]
 */

/** @type {readonly ConnectorPreset[]} */
export const CONNECTOR_PRESETS = Object.freeze(
  /** @type {ConnectorPreset[]} */ ([
    Object.freeze({
      id: 'discord',
      name: 'Discord',
      kind: 'rest',
      baseUrl: 'https://discord.com/api/v10',
      baseUrlEditable: false,
      authTypes: ['apiKey', 'bearer', 'oauth2'],
      apiKey: { in: 'header', name: 'Authorization', prefix: 'Bot ' },
      oauth2: {
        grant: 'authorization_code',
        authorizeUrl: 'https://discord.com/oauth2/authorize',
        tokenUrl: 'https://discord.com/api/oauth2/token',
        revokeUrl: 'https://discord.com/api/oauth2/token/revoke',
        scopes: ['identify'],
        usePkce: true,
        tokenAuthMethod: 'client_secret_post',
      },
      defaultHeaders: {},
      test: { method: 'GET', path: '/users/@me' },
      docsUrl: 'https://discord.com/developers/docs/reference',
      webhookTemplateType: 'discord',
    }),
    Object.freeze({
      id: 'zapier',
      name: 'Zapier',
      kind: 'webhook',
      baseUrl: 'https://hooks.zapier.com',
      baseUrlEditable: true,
      authTypes: ['none', 'apiKey', 'bearer'],
      defaultHeaders: {},
      docsUrl: 'https://help.zapier.com/hc/en-us/articles/8496288690317',
      webhookTemplateType: 'generic',
    }),
    Object.freeze({
      id: 'make',
      name: 'Make',
      kind: 'rest',
      baseUrl: 'https://eu2.make.com/api/v2',
      baseUrlEditable: true,
      authTypes: ['apiKey', 'bearer'],
      apiKey: { in: 'header', name: 'Authorization', prefix: 'Token ' },
      defaultHeaders: {},
      test: { method: 'GET', path: '/users/me' },
      docsUrl: 'https://www.make.com/en/api-documentation',
    }),
    Object.freeze({
      id: 'n8n',
      name: 'n8n',
      kind: 'rest',
      baseUrl: 'http://127.0.0.1:5678/api/v1',
      baseUrlEditable: true,
      authTypes: ['apiKey', 'bearer', 'none'],
      apiKey: { in: 'header', name: 'X-N8N-API-KEY' },
      defaultHeaders: {},
      test: { method: 'GET', path: '/workflows?limit=1' },
      docsUrl: 'https://docs.n8n.io/api/',
    }),
    Object.freeze({
      id: 'google',
      name: 'Google APIs',
      kind: 'rest',
      baseUrl: 'https://www.googleapis.com',
      baseUrlEditable: true,
      authTypes: ['oauth2', 'bearer', 'apiKey'],
      apiKey: { in: 'query', name: 'key' },
      oauth2: {
        grant: 'authorization_code',
        authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
        tokenUrl: 'https://oauth2.googleapis.com/token',
        revokeUrl: 'https://oauth2.googleapis.com/revoke',
        scopes: ['openid', 'email', 'profile'],
        usePkce: true,
        tokenAuthMethod: 'client_secret_post',
        extraAuthParams: { access_type: 'offline', prompt: 'consent' },
      },
      defaultHeaders: {},
      test: { method: 'GET', path: '/oauth2/v3/userinfo' },
      docsUrl: 'https://developers.google.com/identity/protocols/oauth2',
    }),
    Object.freeze({
      id: 'google-cloud-sa',
      name: 'Google Cloud Service Account (JWT)',
      kind: 'rest',
      baseUrl: 'https://www.googleapis.com',
      allowedOrigins: ['https://*.googleapis.com'],
      baseUrlEditable: true,
      authTypes: ['oauth2'],
      oauth2: {
        grant: 'jwt_bearer',
        tokenUrl: 'https://oauth2.googleapis.com/token',
        scopes: ['https://www.googleapis.com/auth/cloud-platform.read-only'],
        usePkce: false,
        tokenAuthMethod: 'client_secret_post',
      },
      defaultHeaders: {},
      docsUrl: 'https://developers.google.com/identity/protocols/oauth2/service-account',
    }),
    Object.freeze({
      id: 'github',
      name: 'GitHub',
      kind: 'rest',
      baseUrl: 'https://api.github.com',
      baseUrlEditable: true,
      authTypes: ['bearer', 'oauth2'],
      oauth2: {
        grant: 'authorization_code',
        authorizeUrl: 'https://github.com/login/oauth/authorize',
        tokenUrl: 'https://github.com/login/oauth/access_token',
        scopes: ['read:user'],
        usePkce: false,
        tokenAuthMethod: 'client_secret_post',
      },
      defaultHeaders: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      test: { method: 'GET', path: '/user' },
      docsUrl: 'https://docs.github.com/en/rest',
      graphqlPath: '/graphql',
    }),
    Object.freeze({
      id: 'slack',
      name: 'Slack',
      kind: 'rest',
      baseUrl: 'https://slack.com/api',
      baseUrlEditable: false,
      authTypes: ['bearer', 'oauth2'],
      oauth2: {
        grant: 'authorization_code',
        authorizeUrl: 'https://slack.com/oauth/v2/authorize',
        tokenUrl: 'https://slack.com/api/oauth.v2.access',
        revokeUrl: 'https://slack.com/api/auth.revoke',
        scopes: ['users:read'],
        usePkce: false,
        tokenAuthMethod: 'client_secret_post',
      },
      defaultHeaders: {},
      test: { method: 'GET', path: '/auth.test' },
      docsUrl: 'https://api.slack.com/web',
    }),
    Object.freeze({
      id: 'notion',
      name: 'Notion',
      kind: 'rest',
      baseUrl: 'https://api.notion.com/v1',
      baseUrlEditable: false,
      authTypes: ['bearer', 'oauth2'],
      oauth2: {
        grant: 'authorization_code',
        authorizeUrl: 'https://api.notion.com/v1/oauth/authorize',
        tokenUrl: 'https://api.notion.com/v1/oauth/token',
        scopes: [],
        usePkce: false,
        tokenAuthMethod: 'client_secret_basic',
        extraAuthParams: { owner: 'user' },
      },
      defaultHeaders: {
        'Notion-Version': '2022-06-28',
      },
      test: { method: 'GET', path: '/users/me' },
      docsUrl: 'https://developers.notion.com/reference/intro',
    }),
    Object.freeze({
      id: 'airtable',
      name: 'Airtable',
      kind: 'rest',
      baseUrl: 'https://api.airtable.com/v0',
      baseUrlEditable: false,
      authTypes: ['bearer', 'oauth2'],
      oauth2: {
        grant: 'authorization_code',
        authorizeUrl: 'https://airtable.com/oauth2/v1/authorize',
        tokenUrl: 'https://airtable.com/oauth2/v1/token',
        scopes: ['data.records:read', 'schema.bases:read'],
        usePkce: true,
        tokenAuthMethod: 'client_secret_basic',
      },
      defaultHeaders: {},
      test: { method: 'GET', path: '/meta/whoami' },
      docsUrl: 'https://airtable.com/developers/web/api/introduction',
    }),
    Object.freeze({
      id: 'generic-rest',
      name: 'Generic REST API',
      kind: 'rest',
      baseUrl: '',
      baseUrlEditable: true,
      authTypes: ['none', 'apiKey', 'bearer', 'basic', 'oauth2'],
      defaultHeaders: {},
      docsUrl: '',
    }),
    Object.freeze({
      id: 'generic-graphql',
      name: 'Generic GraphQL API',
      kind: 'graphql',
      baseUrl: '',
      baseUrlEditable: true,
      authTypes: ['none', 'apiKey', 'bearer', 'basic', 'oauth2'],
      defaultHeaders: {},
      docsUrl: '',
      graphqlPath: '',
    }),
    Object.freeze({
      id: 'generic-webhook',
      name: 'Generic Webhook',
      kind: 'webhook',
      baseUrl: '',
      baseUrlEditable: true,
      authTypes: ['none', 'apiKey', 'bearer'],
      defaultHeaders: {},
      docsUrl: '',
      webhookTemplateType: 'generic',
    }),
  ])
);

/**
 * Built-in Google OAuth / Service Account scope presets for quick selection.
 *
 * @type {readonly { id: string, label: string, scope: string, note: string }[]}
 */
export const GOOGLE_SCOPE_PRESETS = Object.freeze([
  Object.freeze({
    id: 'cloud-platform-readonly',
    label: 'GCP Read-Only (Recommended)',
    scope: 'https://www.googleapis.com/auth/cloud-platform.read-only',
    note: 'Read-only access across Google Cloud APIs; still bounded by IAM roles.',
  }),
  Object.freeze({
    id: 'cloud-platform',
    label: 'GCP Full Umbrella (cloud-platform)',
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    note: 'Broad OAuth umbrella scope for Google Cloud; enforce least-privilege via IAM roles.',
  }),
  Object.freeze({
    id: 'drive-readonly',
    label: 'Google Drive (Read-Only)',
    scope: 'https://www.googleapis.com/auth/drive.readonly',
    note: 'Read-only access to Google Drive files.',
  }),
  Object.freeze({
    id: 'spreadsheets',
    label: 'Google Sheets',
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    note: 'Read and write Google Sheets.',
  }),
  Object.freeze({
    id: 'gmail-readonly',
    label: 'Gmail (Read-Only)',
    scope: 'https://www.googleapis.com/auth/gmail.readonly',
    note: 'Read-only access to Gmail messages (requires domain-wide delegation for SA).',
  }),
  Object.freeze({
    id: 'calendar-readonly',
    label: 'Google Calendar (Read-Only)',
    scope: 'https://www.googleapis.com/auth/calendar.readonly',
    note: 'Read-only access to Google Calendar events.',
  }),
]);

/** @type {Map<string, ConnectorPreset>} */
const PRESET_BY_ID = new Map(CONNECTOR_PRESETS.map((p) => [p.id, p]));

/**
 * Returns a preset by ID, or `null` if unknown.
 *
 * @param {string} id
 * @returns {ConnectorPreset | null}
 */
export function getConnectorPreset(id) {
  return (
    PRESET_BY_ID.get(
      String(id || '')
        .trim()
        .toLowerCase()
    ) ?? null
  );
}

/**
 * Returns all built-in connector presets as plain objects.
 *
 * @returns {ConnectorPreset[]}
 */
export function listConnectorPresets() {
  return CONNECTOR_PRESETS.map((p) => ({
    ...p,
    authTypes: [...p.authTypes],
    ...(p.allowedOrigins ? { allowedOrigins: [...p.allowedOrigins] } : {}),
    defaultHeaders: { ...p.defaultHeaders },
    ...(p.apiKey ? { apiKey: { ...p.apiKey } } : {}),
    ...(p.oauth2 ? { oauth2: { ...p.oauth2, scopes: [...p.oauth2.scopes] } } : {}),
    ...(p.test ? { test: { ...p.test } } : {}),
  }));
}
