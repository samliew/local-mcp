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
 * @property {'cloud' | 'automation' | 'custom'} [category]
 * @property {string} [description]
 * @property {Partial<Record<'none' | 'apiKey' | 'bearer' | 'basic' | 'oauth2', string>>} [authLabels]
 */

/** @type {readonly ConnectorPreset[]} */
export const CONNECTOR_PRESETS = Object.freeze(
  /** @type {ConnectorPreset[]} */ ([
    Object.freeze({
      id: 'discord',
      name: 'Discord',
      category: 'automation',
      description: 'Discord REST API or Bot commands.',
      authLabels: { apiKey: 'Bot Token (Recommended)', bearer: 'Bearer Token', oauth2: 'OAuth 2.0 User Sign-In' },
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
      category: 'automation',
      description: 'Trigger Zapier Catch Hooks via outbound webhooks.',
      authLabels: { none: 'No Auth (Webhook URL)', apiKey: 'API Key Header', bearer: 'Bearer Token' },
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
      category: 'automation',
      description: 'Manage Make scenarios, teams, and executions.',
      authLabels: { apiKey: 'API Token (Recommended)', bearer: 'Bearer Token' },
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
      category: 'automation',
      description: 'Self-hosted or cloud n8n workflow automation API.',
      authLabels: { apiKey: 'X-N8N-API-KEY (Recommended)', bearer: 'Bearer Token', none: 'No Auth (Local)' },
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
      category: 'cloud',
      description: 'Google Drive, Sheets, Gmail, Calendar, or YouTube via user OAuth.',
      authLabels: {
        oauth2: 'OAuth 2.0 User Sign-In (Recommended)',
        bearer: 'Bearer Access Token',
        apiKey: 'API Key (Query)',
      },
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
      category: 'cloud',
      description: 'Server-to-server Google Cloud, Drive, Sheets, or YouTube via Service Account JSON.',
      authLabels: { oauth2: 'Service Account JSON (RS256 JWT)' },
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
      category: 'cloud',
      description: 'GitHub REST & GraphQL API for repos, issues, and Actions.',
      authLabels: { bearer: 'Personal Access Token (Recommended)', oauth2: 'OAuth 2.0 App' },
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
      category: 'cloud',
      description: 'Slack Web API for channels, messages, and users.',
      authLabels: { bearer: 'Bot / User Token (Recommended)', oauth2: 'OAuth 2.0 App' },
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
      category: 'cloud',
      description: 'Notion pages, databases, and search API.',
      authLabels: { bearer: 'Internal Integration Secret (Recommended)', oauth2: 'OAuth 2.0 Public Integration' },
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
      category: 'cloud',
      description: 'Airtable bases, tables, and records API.',
      authLabels: { bearer: 'Personal Access Token (Recommended)', oauth2: 'OAuth 2.0 App' },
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
      category: 'custom',
      description: 'Any HTTP/HTTPS REST endpoint with custom auth and origin pinning.',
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
      category: 'custom',
      description: 'Any GraphQL endpoint with query/mutation support.',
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
      category: 'custom',
      description: 'Send notifications or payloads to Discord, ntfy, Telegram, or custom webhooks.',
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
    id: 'drive',
    label: 'Google Drive (Read & Write)',
    scope: 'https://www.googleapis.com/auth/drive',
    note: 'Full read and write access to shared Google Drive files and folders.',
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
  Object.freeze({
    id: 'youtube',
    label: 'YouTube Data API',
    scope: 'https://www.googleapis.com/auth/youtube',
    note: 'Manage YouTube account data, playlists, and videos.',
  }),
  Object.freeze({
    id: 'youtube-upload',
    label: 'YouTube Upload',
    scope: 'https://www.googleapis.com/auth/youtube.upload',
    note: 'Upload videos to YouTube channels.',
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
    ...(p.authLabels ? { authLabels: { ...p.authLabels } } : {}),
  }));
}
