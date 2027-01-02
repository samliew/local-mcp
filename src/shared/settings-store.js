// @ts-check
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { validateMountPathSafety } from './path-safety.js';
import { VALID_WEBHOOK_EVENTS, VALID_WEBHOOK_TYPES } from './webhook-notifier.js';

const VALID_WEBHOOK_TYPE_SET = new Set(/** @type {readonly string[]} */ (VALID_WEBHOOK_TYPES));
const VALID_WEBHOOK_EVENT_SET = new Set(/** @type {readonly string[]} */ (VALID_WEBHOOK_EVENTS));

/**
 * @typedef {Object} WebhookTargetSetting
 * @property {string} id
 * @property {'ntfy' | 'discord' | 'telegram' | 'generic'} type
 * @property {string} url
 * @property {string} [chatId]
 * @property {string} [secret]
 * @property {boolean} enabled
 */

/**
 * @typedef {Object} PublicWebhookTargetSetting
 * @property {string} id
 * @property {'ntfy' | 'discord' | 'telegram' | 'generic'} type
 * @property {string} url
 * @property {string} [chatId]
 * @property {boolean} enabled
 * @property {boolean} secretConfigured
 */

/**
 * @typedef {Object} PublicWebhookSettings
 * @property {boolean} enabled
 * @property {Array<'approval_requested' | 'tunnel_failed' | 'job_completed'>} events
 * @property {PublicWebhookTargetSetting[]} targets
 */

/**
 * @typedef {Object} WebhookSettings
 * @property {boolean} enabled
 * @property {Array<'approval_requested' | 'tunnel_failed' | 'job_completed'>} events
 * @property {WebhookTargetSetting[]} targets
 */

/** @type {WebhookSettings} */
export const DEFAULT_WEBHOOK_SETTINGS = {
  enabled: false,
  events: ['approval_requested', 'tunnel_failed', 'job_completed'],
  targets: [],
};

/**
 * @typedef {'lmstudio' | 'ollama' | 'llamacpp' | 'vllm' | 'jan' | 'localai' | 'koboldcpp' | 'tabbyapi' | 'oobabooga' | 'mlx' | 'docker' | 'foundry' | 'gpt4all' | 'custom_local'} LocalRunnerId
 */

/**
 * @typedef {'google_ai_studio' | 'openrouter' | 'openai' | 'google_vertex' | 'anthropic' | 'custom_cloud'} CloudProviderId
 */

/**
 * @typedef {'auto' | LocalRunnerId | CloudProviderId} AgentProviderId
 */

/**
 * @typedef {'openrouter' | 'openai' | 'google_ai_studio' | 'google_vertex' | 'anthropic' | 'custom_local' | 'custom_cloud'} SecretProviderId
 */

/**
 * @typedef {LocalRunnerId | CloudProviderId} ToggleableProviderId
 */

/**
 * @typedef {'oauth' | 'token'} LinkMode
 */

/**
 * @typedef {'tailscale' | 'cloudflare-quick' | 'cloudflare-named' | 'none'} TunnelProviderId
 */

/**
 * @typedef {Object} TunnelSecrets
 * @property {string} [cloudflareToken]
 */

/**
 * @typedef {Object} FolderMountSetting
 * @property {string} name
 * @property {string} path
 * @property {boolean} [readOnly]
 * @property {boolean} [allowRemoteMcp]
 * @property {string[]} [skill_paths]
 */

/**
 * @typedef {Object} FolderPresetSetting
 * @property {string} name
 * @property {string} command
 * @property {string[]} args
 * @property {Array<{ command: string, args: string[], label?: string, continueOnError?: boolean }>} [steps]
 * @property {number} [timeoutMs]
 * @property {string} [cwd]
 * @property {string} [mountName]
 */

/**
 * @typedef {Object} TerminalPresetSetting
 * @property {string} name
 * @property {string} command
 * @property {string[]} args
 * @property {Array<{ command: string, args: string[], label?: string, continueOnError?: boolean }>} [steps]
 * @property {string} [cwd]
 * @property {number} [timeoutMs]
 */

/**
 * @typedef {Object} TaskAgentSettings
 * @property {boolean} enabled
 * @property {boolean} fallbackEnabled
 * @property {number} maxSteps
 * @property {number} timeoutMs
 * @property {number} llmTimeoutMs
 * @property {boolean} visionFallback
 * @property {LocalRunnerId[]} localFallbackOrder
 * @property {CloudProviderId[]} cloudFallbackOrder
 */

/**
 * @typedef {Object} BrowserCapabilityScopes
 * @property {boolean} inspect
 * @property {boolean} interact
 * @property {boolean} eval
 * @property {boolean} storageWrite
 * @property {boolean} upload
 * @property {boolean} allTabs
 */

/**
 * @typedef {Object} BrowserServiceSettings
 * @property {boolean} enabled
 * @property {boolean} trayEnabled
 * @property {boolean} readOnly
 * @property {'full' | 'compact'} [toolsetProfile]
 * @property {boolean} [enableOpenApi]
 * @property {BrowserCapabilityScopes} [capabilities]
 * @property {number} [maxSessions]
 * @property {string[]} [uploadAllowlistDirs]
 * @property {string[]} disabledTools
 * @property {TaskAgentSettings} taskAgent
 */

/**
 * @typedef {'none' | 'provider' | 'local'} FolderEmbeddingsMode
 */

/**
 * @typedef {Object} FolderSemanticSearchSettings
 * @property {boolean} enabled
 * @property {FolderEmbeddingsMode} embeddingsMode
 * @property {string} embeddingModel
 * @property {number} maxChunksPerFile
 */

/**
 * @typedef {Object} FolderServiceSettings
 * @property {boolean} enabled
 * @property {boolean} trayEnabled
 * @property {boolean} readOnly
 * @property {'full' | 'compact'} [toolsetProfile]
 * @property {boolean} [enableOpenApi]
 * @property {boolean} secretGuardEnabled
 * @property {boolean} [requireWriteApproval]
 * @property {boolean} shellEnabled
 * @property {FolderMountSetting[]} mounts
 * @property {FolderPresetSetting[]} presets
 * @property {string[]} disabledTools
 * @property {TaskAgentSettings} taskAgent
 * @property {FolderSemanticSearchSettings} [semanticSearch]
 */

/**
 * @typedef {Object} TerminalServiceSettings
 * @property {boolean} enabled
 * @property {boolean} trayEnabled
 * @property {boolean} readOnly
 * @property {'full' | 'compact'} [toolsetProfile]
 * @property {boolean} [enableOpenApi]
 * @property {boolean} approvalRequired
 * @property {boolean} allowElevated
 * @property {boolean} persistSessionsAcrossRestarts
 * @property {number} maxSessions
 * @property {number} idleTimeoutMs
 * @property {string[]} allowedShells
 * @property {TerminalPresetSetting[]} presets
 * @property {string[]} disabledTools
 * @property {TaskAgentSettings} taskAgent
 */

/**
 * @typedef {'notify' | 'prompt'} MeshCentralConsentMode
 */

/**
 * @typedef {Object} MeshCentralSettings
 * @property {boolean} enabled
 * @property {number} port
 * @property {boolean} lanOnly
 * @property {string} externalHost
 * @property {string} defaultNodeId
 * @property {number} defaultDurationMinutes
 * @property {boolean} interactiveControl
 * @property {boolean} allowFileSharing
 * @property {MeshCentralConsentMode} consentMode
 * @property {string} loginUser
 * @property {boolean} allowPowerActions
 * @property {boolean} allowDestructivePower
 */

/**
 * @typedef {Object} DesktopServiceSettings
 * @property {boolean} enabled
 * @property {boolean} trayEnabled
 * @property {boolean} readOnly
 * @property {'full' | 'compact'} [toolsetProfile]
 * @property {boolean} [enableOpenApi]
 * @property {boolean} allowScreenCapture
 * @property {boolean} allowClipboardWrite
 * @property {boolean} allowDesktopInput
 * @property {boolean} allowElevated
 * @property {boolean} hudOverlayEnabled
 * @property {boolean} cornerFailsafeEnabled
 * @property {boolean} escapeKillSwitchEnabled
 * @property {boolean} blockAltF4
 * @property {number} maxInputActionsPerMinute
 * @property {boolean} coDrivePauseOnHuman
 * @property {number} coDriveResumeIdleSecs
 * @property {number} coDriveMaxPauseSecs
 * @property {number} maxImageWidth
 * @property {number} imageQuality
 * @property {string[]} disabledTools
 * @property {TaskAgentSettings} taskAgent
 * @property {MeshCentralSettings} meshcentral
 * @property {boolean} [allowWaylandInput]
 * @property {boolean} [preferWaylandInput]
 */

/**
 * @typedef {Object} DownloadServiceSettings
 * @property {boolean} enabled
 * @property {{ enabled: boolean, startHour: number, endHour: number, timezone?: string } | null} [schedule]
 * @property {boolean} trayEnabled
 * @property {boolean} readOnly
 * @property {'full' | 'compact'} [toolsetProfile]
 * @property {boolean} [enableOpenApi]
 * @property {boolean} autoStartSidecar
 * @property {string} binaryPath
 * @property {string} defaultDownloadDir
 * @property {string[]} allowedDownloadDirs
 * @property {number} minFreeDiskBytes
 * @property {boolean} blockInternalUrls
 * @property {boolean} allowFtp
 * @property {boolean} allowTorrents
 * @property {boolean} allowMediaInspect
 * @property {boolean} allowMediaDownload
 * @property {boolean} allowArchiveExtract
 * @property {boolean} allowCustomHeaders
 * @property {boolean} requireApprovalForAdd
 * @property {boolean} redactUrlsInAudit
 * @property {string[]} disabledTools
 * @property {TaskAgentSettings} taskAgent
 */

/**
 * @typedef {Object} ConnectorAction
 * @property {string} id
 * @property {string} name
 * @property {string} [description]
 * @property {'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS'} method
 * @property {string} pathTemplate
 * @property {Record<string, string>} [defaultHeaders]
 * @property {unknown} [defaultBody]
 * @property {boolean} [readOnly]
 * @property {'off' | 'writes' | 'always'} [requireApproval]
 * @property {Record<string, unknown>} [pathParams]
 * @property {Record<string, unknown>} [queryParams]
 * @property {Record<string, unknown>} [requestBodySchema]
 */

/**
 * @typedef {Object} ConnectorAuthApiKey
 * @property {'header' | 'query'} in
 * @property {string} name
 * @property {string} [prefix]
 */

/**
 * @typedef {Object} ConnectorAuthOAuth2
 * @property {'authorization_code' | 'client_credentials' | 'jwt_bearer'} grant
 * @property {string} [authorizeUrl]
 * @property {string} tokenUrl
 * @property {string[]} scopes
 * @property {string} clientId
 * @property {boolean} usePkce
 * @property {'client_secret_post' | 'client_secret_basic'} tokenAuthMethod
 * @property {Record<string, string>} [extraAuthParams]
 * @property {string} [serviceAccountEmail]
 * @property {string} [subject]
 * @property {string} [privateKeyId]
 */

/**
 * @typedef {Object} ConnectorAuth
 * @property {'none' | 'apiKey' | 'bearer' | 'basic' | 'oauth2'} type
 * @property {ConnectorAuthApiKey} [apiKey]
 * @property {ConnectorAuthOAuth2} [oauth2]
 */

/**
 * @typedef {Object} ConnectorSecrets
 * @property {string} [apiKey]
 * @property {string} [username]
 * @property {string} [password]
 * @property {string} [clientSecret]
 * @property {string} [privateKey]
 * @property {string} [accessToken]
 * @property {string} [refreshToken]
 * @property {number} [expiresAt]
 * @property {string} [webhookUrl]
 * @property {string} [webhookSecret]
 * @property {string} [chatId]
 * @property {Record<string, string>} [env]
 */

/**
 * @typedef {Object} ConnectorConnection
 * @property {string} id
 * @property {string} name
 * @property {string} presetId
 * @property {'rest' | 'graphql' | 'webhook' | 'mcp-stdio' | 'mcp-http'} kind
 * @property {string} [command]
 * @property {string[]} [args]
 * @property {string} [cwd]
 * @property {number} [idleTimeoutMs]
 * @property {number} [maxRestarts]
 * @property {string} [toolPrefix]
 * @property {boolean} [exposeToolsDirectly]
 * @property {string[]} [allowedTools]
 * @property {string[]} [blockedTools]
 * @property {string[]} [readOnlyTools]
 * @property {boolean} [trustUpstreamAnnotations]
 * @property {boolean} [allowPrivate]
 * @property {'ntfy' | 'discord' | 'telegram' | 'generic'} [webhookTemplateType]
 * @property {string} baseUrl
 * @property {string[]} [allowedOrigins]
 * @property {{ enabled?: boolean, ttlMs?: number, maxEntries?: number, maxEntryBytes?: number, respectCacheControl?: boolean }} [httpCache]
 * @property {{ enabled?: boolean, failureThreshold?: number, openDurationMs?: number }} [circuitBreaker]
 * @property {{ autoHeader?: boolean, headerName?: string }} [idempotency]
 * @property {boolean} enabled
 * @property {boolean} readOnly
 * @property {boolean} [allowRemoteMcp]
 * @property {'off' | 'writes' | 'always'} requireApproval
 * @property {string[]} pathAllowlist
 * @property {ConnectorAction[]} actions
 * @property {Record<string, string>} defaultHeaders
 * @property {number} rateLimitPerMin
 * @property {string} [credentialId]
 * @property {string} [notes]
 * @property {ConnectorAuth} auth
 * @property {ConnectorSecrets} secrets
 * @property {string} createdAt
 * @property {string} updatedAt
 */

/**
 * @typedef {Object} ConnectorCredentialProfile
 * @property {string} id
 * @property {string} name
 * @property {ConnectorAuth} auth
 * @property {string[]} allowedTokenOrigins
 * @property {ConnectorSecrets} secrets
 * @property {string} createdAt
 * @property {string} updatedAt
 */

/**
 * @typedef {Omit<ConnectorCredentialProfile, 'secrets'> & {
 *   secretsConfigured: Record<string, boolean>,
 *   oauthConnected: boolean,
 *   envKeys?: string[],
 *   expiresAt?: number,
 * }} PublicConnectorCredentialProfile
 */

/**
 * @typedef {Omit<ConnectorConnection, 'secrets'> & {
 *   secretsConfigured: Record<string, boolean>,
 *   oauthConnected: boolean,
 *   envKeys?: string[],
 *   expiresAt?: number,
 * }} PublicConnectorConnection
 */

/**
 * @typedef {Object} ConnectorServiceSettings
 * @property {boolean} enabled
 * @property {boolean} trayEnabled
 * @property {boolean} readOnly
 * @property {'full' | 'compact'} [toolsetProfile]
 * @property {string[]} disabledTools
 * @property {boolean} enableOpenApi
 * @property {number} maxResponseBytes
 * @property {number} timeoutMs
 * @property {number} defaultRateLimitPerMin
 * @property {TaskAgentSettings} taskAgent
 * @property {ConnectorConnection[]} connections
 * @property {ConnectorCredentialProfile[]} [credentialProfiles]
 */

/**
 * @typedef {Omit<ConnectorServiceSettings, 'connections' | 'credentialProfiles'> & {
 *   connections: PublicConnectorConnection[],
 *   credentialProfiles?: PublicConnectorCredentialProfile[],
 * }} PublicConnectorServiceSettings
 */

/**
 * @typedef {Object} ServicesSettings
 * @property {BrowserServiceSettings} browser
 * @property {FolderServiceSettings} folder
 * @property {TerminalServiceSettings} terminal
 * @property {DesktopServiceSettings} desktop
 * @property {DownloadServiceSettings} download
 * @property {ConnectorServiceSettings} connector
 * @property {DbServiceSettings} db
 * @property {AutomationServiceSettings} automation
 * @property {Record<string, any>} [ssh]
 * @property {Record<string, any>} [agents]
 */

/**
 * @typedef {Object} AutomationServiceSettings
 * @property {boolean} enabled
 * @property {boolean} trayEnabled
 * @property {boolean} readOnly
 * @property {'full' | 'compact'} [toolsetProfile]
 * @property {boolean} [enableOpenApi]
 * @property {string[]} disabledTools
 */

/**
 * @typedef {'sqlite' | 'postgres' | 'mysql' | 'duckdb' | 'redis'} DbDriverKind
 */

/**
 * @typedef {Object} DbSecrets
 * @property {string} [password]
 * @property {string} [connectionString]
 */

/**
 * @typedef {Object} DbConnection
 * @property {string} id
 * @property {string} name
 * @property {DbDriverKind} driver
 * @property {boolean} enabled
 * @property {string} filePath
 * @property {string} host
 * @property {number} port
 * @property {string} database
 * @property {string} username
 * @property {boolean} ssl
 * @property {boolean} allowWrites
 * @property {boolean} [allowRemoteMcp]
 * @property {number} maxRows
 * @property {number} timeoutMs
 * @property {boolean} [allowMountedFiles]
 * @property {string[]} blockedTables
 * @property {string[]} [blockedKeyPrefixes]
 * @property {string[]} redactedColumns
 * @property {DbSecrets} secrets
 * @property {string} createdAt
 * @property {string} updatedAt
 */

/**
 * @typedef {Omit<DbConnection, 'secrets'> & {
 *   secretsConfigured: { password: boolean, connectionString: boolean },
 * }} PublicDbConnection
 */

/**
 * @typedef {Object} DbServiceSettings
 * @property {boolean} enabled
 * @property {boolean} trayEnabled
 * @property {boolean} readOnly
 * @property {'full' | 'compact'} [toolsetProfile]
 * @property {string[]} disabledTools
 * @property {boolean} enableOpenApi
 * @property {number} defaultMaxRows
 * @property {number} defaultTimeoutMs
 * @property {DbConnection[]} connections
 */

/**
 * @typedef {Omit<DbServiceSettings, 'connections'> & {
 *   connections: PublicDbConnection[],
 * }} PublicDbServiceSettings
 */

/**
 * @typedef {Object} UserSettings
 * @property {boolean} funnelEnabled
 * @property {LinkMode} linkMode
 * @property {TunnelProviderId} tunnelProvider
 * @property {string} cloudflareHostname
 * @property {TunnelSecrets} tunnelSecrets
 * @property {{ healthIntervalMs: number, maxConsecutiveFailures: number }} tunnel
 * @property {ServicesSettings} services
 * @property {'extension' | 'isolated' | 'profile' | 'cdp'} browserMode
 * @property {'chrome' | 'chromium' | 'msedge' | 'firefox' | 'webkit'} browserEngine
 * @property {string} browserProfileName
 * @property {'standard' | 'reduced-fingerprint'} stealthPreset
 * @property {string | null} storageStateName
 * @property {string | null} cdpEndpoint
 * @property {boolean} allowRemoteCdp
 * @property {string | null} [headlessCdpEndpoint]
 * @property {boolean} headless
 * @property {boolean} sharedBrowserContext
 * @property {boolean} readOnlyMode
 * @property {boolean} [enforceRemoteTargetOptIn]
 * @property {number} [authCooldownMs]
 * @property {boolean} blockInternalUrls
 * @property {string[]} blockedDomains
 * @property {string[]} allowedDomains
 * @property {boolean} blockAdsAndTrackers
 * @property {boolean} blockHeavyResourcesInTextMode
 * @property {string[]} adBlockBypassDomains
 * @property {boolean} approvalEnabled
 * @property {string[]} approvalTools
 * @property {number} approvalTimeoutMs
 * @property {boolean} autoRestartPlaywright
 * @property {number} auditRetentionDays
 * @property {boolean} screenshotOptimize
 * @property {boolean} stripHiddenText
 * @property {'jpeg' | 'webp' | 'png'} screenshotFormat
 * @property {number} screenshotMaxWidth
 * @property {number} screenshotQuality
 * @property {boolean} sessionRecovery
 * @property {boolean} trayEnabled
 * @property {boolean} notifyEnabled
 * @property {WebhookSettings} [webhooks]
 * @property {boolean} autoOpenDashboard
 * @property {boolean} dashboardLanEnabled
 * @property {string} dashboardLanAllowlist
 * @property {boolean} agentEnabled
 * @property {AgentProviderId} agentProvider
 * @property {string} agentModel
 * @property {AgentProviderId} [assistantProvider]
 * @property {string} [assistantModel]
 * @property {number} agentMaxSteps
 * @property {number} agentTimeoutMs
 * @property {number} agentLlmTimeoutMs
 * @property {boolean} agentVisionFallback
 * @property {import('../local-browser/humanize.js').HumanizeMode} humanizeMode
 * @property {boolean} agentFallbackEnabled
 * @property {ToggleableProviderId[]} agentDisabledProviders
 * @property {Record<string, string>} agentLocalModels
 * @property {LocalRunnerId[]} agentLocalFallbackOrder
 * @property {CloudProviderId[]} agentCloudFallbackOrder
 * @property {string} agentCustomLocalUrl
 * @property {string} agentCustomLocalModel
 * @property {string} agentCustomCloudUrl
 * @property {string} agentCustomCloudModel
 * @property {string} agentOpenRouterModel
 * @property {string} agentOpenAiModel
 * @property {string} agentGoogleAiModel
 * @property {string} agentVertexProject
 * @property {string} agentVertexLocation
 * @property {string} agentVertexModel
 * @property {string} agentAnthropicModel
 * @property {Partial<Record<SecretProviderId, string>>} agentSecrets
 * @property {Record<string, Record<string, string>>} [sshSecrets]
 * @property {boolean} playwrightIgnoreRoots
 * @property {number} playwrightNavigationTimeoutMs
 * @property {number} playwrightActionTimeoutMs
 * @property {number} playwrightSettleTimeoutMs
 * @property {string} playwrightCaps
 * @property {string} playwrightViewportSize
 * @property {'error' | 'warning' | 'info' | 'debug'} playwrightConsoleLevel
 * @property {string} playwrightRedactUrlParams
 * @property {boolean} playwrightBlockServiceWorkers
 * @property {boolean} playwrightBackground
 * @property {boolean} playwrightNoTabGroup
 * @property {string} playwrightExtensionToken
 * @property {string} playwrightOutputDir
 * @property {Record<string, boolean>} dashboardCollapsedSections
 * @property {boolean} dashboardAdvancedMode
 * @property {boolean} dashboardSetupDismissed
 * @property {boolean} updateCheckEnabled
 * @property {boolean} autoUpdateEnabled
 * @property {boolean} [requireSignedUpdates]
 * @property {string | null} dismissedUpdateVersion
 * @property {Record<string, boolean>} dashboardSetupDismissedPages
 * @property {Record<string, 'pending' | 'done' | 'skipped'>} dashboardSetupSteps
 */

/** @type {readonly LocalRunnerId[]} */
export const VALID_LOCAL_RUNNER_IDS = [
  'lmstudio',
  'ollama',
  'llamacpp',
  'vllm',
  'jan',
  'localai',
  'koboldcpp',
  'tabbyapi',
  'oobabooga',
  'mlx',
  'docker',
  'foundry',
  'gpt4all',
  'custom_local',
];

/** @type {readonly CloudProviderId[]} */
export const VALID_CLOUD_PROVIDER_IDS = [
  'google_ai_studio',
  'openrouter',
  'openai',
  'google_vertex',
  'anthropic',
  'custom_cloud',
];

/** @type {readonly ToggleableProviderId[]} */
export const VALID_TOGGLEABLE_PROVIDER_IDS = [...VALID_LOCAL_RUNNER_IDS, ...VALID_CLOUD_PROVIDER_IDS];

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

/** @type {TaskAgentSettings} */
export const DEFAULT_TASK_AGENT_SETTINGS = {
  enabled: true,
  fallbackEnabled: true,
  maxSteps: 15,
  timeoutMs: 120_000,
  llmTimeoutMs: 30_000,
  visionFallback: true,
  localFallbackOrder: [
    'custom_local',
    'lmstudio',
    'ollama',
    'llamacpp',
    'vllm',
    'jan',
    'localai',
    'koboldcpp',
    'tabbyapi',
    'oobabooga',
    'mlx',
    'docker',
    'foundry',
    'gpt4all',
  ],
  cloudFallbackOrder: ['google_ai_studio', 'openrouter', 'openai', 'google_vertex', 'anthropic', 'custom_cloud'],
};

/** @type {MeshCentralSettings} */
export const DEFAULT_MESHCENTRAL_SETTINGS = {
  enabled: true,
  port: 4430,
  lanOnly: true,
  externalHost: '',
  defaultNodeId: '',
  defaultDurationMinutes: 60,
  interactiveControl: true,
  allowFileSharing: true,
  consentMode: 'notify',
  loginUser: 'admin',
  allowPowerActions: false,
  allowDestructivePower: false,
};

/** @type {DownloadServiceSettings} */
export const DEFAULT_DOWNLOAD_SETTINGS = {
  enabled: true,
  trayEnabled: false,
  readOnly: false,
  enableOpenApi: false,
  autoStartSidecar: true,
  binaryPath: '',
  defaultDownloadDir: '',
  allowedDownloadDirs: [],
  minFreeDiskBytes: 1024 * 1024 * 1024, // 1 GiB (0 disables)
  blockInternalUrls: true,
  allowFtp: false,
  allowTorrents: false,
  allowMediaInspect: true,
  allowMediaDownload: false,
  allowArchiveExtract: true,
  allowCustomHeaders: false,
  requireApprovalForAdd: false,
  redactUrlsInAudit: true,
  disabledTools: [],
  schedule: null,
  taskAgent: {
    ...DEFAULT_TASK_AGENT_SETTINGS,
    localFallbackOrder: [...DEFAULT_TASK_AGENT_SETTINGS.localFallbackOrder],
    cloudFallbackOrder: [...DEFAULT_TASK_AGENT_SETTINGS.cloudFallbackOrder],
  },
};

/** @type {ConnectorServiceSettings} */
export const DEFAULT_CONNECTOR_SETTINGS = {
  enabled: false,
  trayEnabled: false,
  readOnly: false,
  disabledTools: [],
  enableOpenApi: false,
  maxResponseBytes: 1_048_576,
  timeoutMs: 30_000,
  defaultRateLimitPerMin: 60,
  taskAgent: {
    ...DEFAULT_TASK_AGENT_SETTINGS,
    localFallbackOrder: [...DEFAULT_TASK_AGENT_SETTINGS.localFallbackOrder],
    cloudFallbackOrder: [...DEFAULT_TASK_AGENT_SETTINGS.cloudFallbackOrder],
  },
  connections: [],
  credentialProfiles: [],
};

export const DEFAULT_SSH_SETTINGS = {
  enabled: false,
  trayEnabled: false,
  readOnly: false,
  allowAiCommands: false,
  allowAiFiles: false,
  defaultTimeoutMs: 30_000,
  maxOutputBytes: 65_536,
  hosts: /** @type {Array<Record<string, unknown>>} */ ([]),
  groups: /** @type {Record<string, Record<string, unknown>>} */ ({}),
  knownHostKeys: /** @type {Record<string, Record<string, unknown>>} */ ({}),
  disabledTools: /** @type {string[]} */ ([]),
  enableOpenApi: false,
};

export const DEFAULT_AGENTS_SETTINGS = {
  enabled: false,
  trayEnabled: false,
  readOnly: false,
  disabledTools: /** @type {string[]} */ ([]),
  toolsetProfile: /** @type {'full' | 'compact'} */ ('full'),
  enableOpenApi: false,
  maxConcurrentRuns: 2,
  allowRepoProfiles: false,
};

/** @type {DbServiceSettings} */
export const DEFAULT_DB_SETTINGS = {
  enabled: false,
  trayEnabled: false,
  readOnly: false,
  disabledTools: [],
  enableOpenApi: false,
  defaultMaxRows: 200,
  defaultTimeoutMs: 10_000,
  connections: [],
};

/** @type {AutomationServiceSettings} */
export const DEFAULT_AUTOMATION_SETTINGS = {
  enabled: false,
  trayEnabled: false,
  readOnly: false,
  disabledTools: [],
  enableOpenApi: false,
};

/** @type {Readonly<FolderSemanticSearchSettings>} */
export const DEFAULT_FOLDER_SEMANTIC_SEARCH_SETTINGS = Object.freeze({
  enabled: true,
  embeddingsMode: 'none',
  embeddingModel: '',
  maxChunksPerFile: 200,
});

const VALID_EMBEDDINGS_MODES = new Set(['none', 'provider', 'local']);

/**
 * Merges and validates FolderSemanticSearchSettings.
 *
 * @param {unknown} raw
 * @param {FolderSemanticSearchSettings} [fallback]
 * @returns {FolderSemanticSearchSettings}
 */
export function mergeFolderSemanticSearchSettings(raw, fallback = DEFAULT_FOLDER_SEMANTIC_SEARCH_SETTINGS) {
  const base = {
    enabled:
      typeof fallback?.enabled === 'boolean' ? fallback.enabled : DEFAULT_FOLDER_SEMANTIC_SEARCH_SETTINGS.enabled,
    embeddingsMode: VALID_EMBEDDINGS_MODES.has(String(fallback?.embeddingsMode))
      ? /** @type {FolderEmbeddingsMode} */ (fallback.embeddingsMode)
      : DEFAULT_FOLDER_SEMANTIC_SEARCH_SETTINGS.embeddingsMode,
    embeddingModel: typeof fallback?.embeddingModel === 'string' ? fallback.embeddingModel : '',
    maxChunksPerFile:
      typeof fallback?.maxChunksPerFile === 'number' && Number.isFinite(fallback.maxChunksPerFile)
        ? Math.max(10, Math.min(500, Math.floor(fallback.maxChunksPerFile)))
        : DEFAULT_FOLDER_SEMANTIC_SEARCH_SETTINGS.maxChunksPerFile,
  };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const p = /** @type {Record<string, unknown>} */ (raw);
  if (typeof p.enabled === 'boolean') base.enabled = p.enabled;
  if (typeof p.embeddingsMode === 'string' && VALID_EMBEDDINGS_MODES.has(p.embeddingsMode)) {
    base.embeddingsMode = /** @type {FolderEmbeddingsMode} */ (p.embeddingsMode);
  }
  if (typeof p.embeddingModel === 'string') {
    base.embeddingModel = p.embeddingModel.trim().slice(0, 128);
  }
  if (typeof p.maxChunksPerFile === 'number' && Number.isFinite(p.maxChunksPerFile)) {
    base.maxChunksPerFile = Math.max(10, Math.min(500, Math.floor(p.maxChunksPerFile)));
  }
  return base;
}

/** @type {UserSettings} */
export const DEFAULT_USER_SETTINGS = {
  funnelEnabled: true,
  linkMode: 'oauth',
  tunnelProvider: 'tailscale',
  cloudflareHostname: '',
  tunnelSecrets: {},
  tunnel: {
    healthIntervalMs: 30_000,
    maxConsecutiveFailures: 3,
  },
  services: {
    browser: {
      enabled: true,
      trayEnabled: true,
      readOnly: false,
      enableOpenApi: false,
      capabilities: {
        inspect: true,
        interact: true,
        eval: false,
        storageWrite: false,
        upload: false,
        allTabs: false,
      },
      maxSessions: 5,
      uploadAllowlistDirs: [],
      disabledTools: [],
      taskAgent: {
        ...DEFAULT_TASK_AGENT_SETTINGS,
        localFallbackOrder: [...DEFAULT_TASK_AGENT_SETTINGS.localFallbackOrder],
        cloudFallbackOrder: [...DEFAULT_TASK_AGENT_SETTINGS.cloudFallbackOrder],
      },
    },
    folder: {
      enabled: true,
      trayEnabled: true,
      readOnly: true,
      enableOpenApi: false,
      secretGuardEnabled: true,
      requireWriteApproval: false,
      shellEnabled: false,
      mounts: [],
      presets: [],
      disabledTools: [],
      taskAgent: {
        ...DEFAULT_TASK_AGENT_SETTINGS,
        localFallbackOrder: [...DEFAULT_TASK_AGENT_SETTINGS.localFallbackOrder],
        cloudFallbackOrder: [...DEFAULT_TASK_AGENT_SETTINGS.cloudFallbackOrder],
      },
      semanticSearch: { ...DEFAULT_FOLDER_SEMANTIC_SEARCH_SETTINGS },
    },
    terminal: {
      enabled: true,
      trayEnabled: false,
      readOnly: false,
      enableOpenApi: false,
      approvalRequired: true,
      allowElevated: false,
      persistSessionsAcrossRestarts: false,
      maxSessions: 8,
      idleTimeoutMs: 15 * 60_000,
      allowedShells: [],
      presets: [],
      disabledTools: [],
      taskAgent: {
        ...DEFAULT_TASK_AGENT_SETTINGS,
        localFallbackOrder: [...DEFAULT_TASK_AGENT_SETTINGS.localFallbackOrder],
        cloudFallbackOrder: [...DEFAULT_TASK_AGENT_SETTINGS.cloudFallbackOrder],
      },
    },
    desktop: {
      enabled: true,
      trayEnabled: false,
      readOnly: false,
      enableOpenApi: false,
      allowScreenCapture: true,
      allowClipboardWrite: false,
      allowDesktopInput: false,
      allowElevated: false,
      hudOverlayEnabled: true,
      cornerFailsafeEnabled: true,
      escapeKillSwitchEnabled: true,
      blockAltF4: false,
      maxInputActionsPerMinute: 300,
      coDrivePauseOnHuman: true,
      coDriveResumeIdleSecs: 15,
      coDriveMaxPauseSecs: 60,
      allowWaylandInput: false,
      preferWaylandInput: false,
      maxImageWidth: 1280,
      imageQuality: 80,
      disabledTools: [],
      taskAgent: {
        ...DEFAULT_TASK_AGENT_SETTINGS,
        localFallbackOrder: [...DEFAULT_TASK_AGENT_SETTINGS.localFallbackOrder],
        cloudFallbackOrder: [...DEFAULT_TASK_AGENT_SETTINGS.cloudFallbackOrder],
      },
      meshcentral: { ...DEFAULT_MESHCENTRAL_SETTINGS },
    },
    download: {
      ...DEFAULT_DOWNLOAD_SETTINGS,
      allowedDownloadDirs: [...DEFAULT_DOWNLOAD_SETTINGS.allowedDownloadDirs],
      disabledTools: [...DEFAULT_DOWNLOAD_SETTINGS.disabledTools],
      taskAgent: {
        ...DEFAULT_TASK_AGENT_SETTINGS,
        localFallbackOrder: [...DEFAULT_TASK_AGENT_SETTINGS.localFallbackOrder],
        cloudFallbackOrder: [...DEFAULT_TASK_AGENT_SETTINGS.cloudFallbackOrder],
      },
    },
    connector: {
      ...DEFAULT_CONNECTOR_SETTINGS,
      disabledTools: [...DEFAULT_CONNECTOR_SETTINGS.disabledTools],
      taskAgent: {
        ...DEFAULT_TASK_AGENT_SETTINGS,
        localFallbackOrder: [...DEFAULT_TASK_AGENT_SETTINGS.localFallbackOrder],
        cloudFallbackOrder: [...DEFAULT_TASK_AGENT_SETTINGS.cloudFallbackOrder],
      },
      connections: [],
    },
    db: {
      ...DEFAULT_DB_SETTINGS,
      disabledTools: [...DEFAULT_DB_SETTINGS.disabledTools],
      connections: [],
    },
    automation: {
      ...DEFAULT_AUTOMATION_SETTINGS,
      disabledTools: [...DEFAULT_AUTOMATION_SETTINGS.disabledTools],
    },
    agents: {
      ...DEFAULT_AGENTS_SETTINGS,
      disabledTools: [...DEFAULT_AGENTS_SETTINGS.disabledTools],
    },
  },
  browserMode: 'extension',
  browserEngine: 'chrome',
  browserProfileName: 'default',
  stealthPreset: 'standard',
  storageStateName: null,
  cdpEndpoint: null,
  allowRemoteCdp: false,
  headlessCdpEndpoint: null,
  headless: false,
  sharedBrowserContext: true,
  readOnlyMode: false,
  enforceRemoteTargetOptIn: true,
  authCooldownMs: 900_000,
  blockInternalUrls: true,
  blockedDomains: [],
  allowedDomains: [],
  blockAdsAndTrackers: false,
  blockHeavyResourcesInTextMode: false,
  adBlockBypassDomains: [],
  approvalEnabled: false,
  approvalTools: ['browser_evaluate', 'browser_run_code', 'browser_file_upload', 'browser_fill_form'],
  approvalTimeoutMs: 60_000,
  autoRestartPlaywright: true,
  auditRetentionDays: 14,
  screenshotOptimize: true,
  stripHiddenText: true,
  screenshotFormat: 'jpeg',
  screenshotMaxWidth: 1280,
  screenshotQuality: 80,
  sessionRecovery: true,
  trayEnabled: true,
  notifyEnabled: true,
  webhooks: {
    enabled: false,
    events: [...DEFAULT_WEBHOOK_SETTINGS.events],
    targets: [],
  },
  autoOpenDashboard: false,
  dashboardLanEnabled: false,
  dashboardLanAllowlist: '',
  agentEnabled: true,
  agentProvider: 'auto',
  agentModel: '',
  assistantProvider: 'auto',
  assistantModel: '',
  agentMaxSteps: 15,
  agentTimeoutMs: 120_000,
  agentLlmTimeoutMs: 30_000,
  agentVisionFallback: true,
  humanizeMode: 'careful',
  agentFallbackEnabled: true,
  agentDisabledProviders: [],
  agentLocalModels: {},
  agentLocalFallbackOrder: [
    'custom_local',
    'lmstudio',
    'ollama',
    'llamacpp',
    'vllm',
    'jan',
    'localai',
    'koboldcpp',
    'tabbyapi',
    'oobabooga',
    'mlx',
    'docker',
    'foundry',
    'gpt4all',
  ],
  agentCloudFallbackOrder: ['google_ai_studio', 'openrouter', 'openai', 'google_vertex', 'anthropic', 'custom_cloud'],
  agentCustomLocalUrl: '',
  agentCustomLocalModel: '',
  agentCustomCloudUrl: '',
  agentCustomCloudModel: '',
  agentOpenRouterModel: 'google/gemini-2.5-flash',
  agentOpenAiModel: 'gpt-4.1-mini',
  agentGoogleAiModel: 'gemini-2.5-flash',
  agentVertexProject: '',
  agentVertexLocation: 'us-central1',
  agentVertexModel: 'gemini-2.5-flash',
  agentAnthropicModel: 'claude-3-5-haiku-latest',
  agentSecrets: {},
  playwrightIgnoreRoots: true,
  playwrightNavigationTimeoutMs: 30_000,
  playwrightActionTimeoutMs: 5_000,
  playwrightSettleTimeoutMs: 250,
  playwrightCaps: 'vision,pdf',
  playwrightViewportSize: '1280x800',
  playwrightConsoleLevel: 'warning',
  playwrightRedactUrlParams: 'access_token,code,token,key,secret,api_key,apikey,password',
  playwrightBlockServiceWorkers: false,
  playwrightBackground: true,
  playwrightNoTabGroup: true,
  playwrightExtensionToken: '',
  playwrightOutputDir: '',
  dashboardCollapsedSections: { 'sec-logs': true },
  dashboardAdvancedMode: false,
  dashboardSetupDismissed: false,
  updateCheckEnabled: true,
  autoUpdateEnabled: false,
  requireSignedUpdates: true,
  dismissedUpdateVersion: null,
  dashboardSetupDismissedPages: {},
  dashboardSetupSteps: {},
};

/** @type {readonly string[]} */
export const VALID_SETUP_PAGE_IDS = [
  'shared',
  'browser',
  'folder',
  'terminal',
  'desktop',
  'download',
  'connector',
  'db',
  'automation',
  'ssh',
];
const VALID_SETUP_PAGE_SET = new Set(VALID_SETUP_PAGE_IDS);

/**
 * Resolves whether the Setup Guide is dismissed for a specific dashboard page,
 * checking per-page overrides first and falling back to legacy `dashboardSetupDismissed`.
 *
 * @param {{ dashboardSetupDismissed?: boolean, dashboardSetupDismissedPages?: Record<string, boolean> } | null | undefined} settings
 * @param {string} pageId
 * @returns {boolean}
 */
export function resolvePageSetupDismissed(settings, pageId) {
  const pages = settings?.dashboardSetupDismissedPages;
  if (pages && typeof pages === 'object' && Object.prototype.hasOwnProperty.call(pages, pageId)) {
    return Boolean(pages[pageId]);
  }
  return Boolean(settings?.dashboardSetupDismissed);
}

const VALID_LINK_MODES = new Set(['oauth', 'token']);
const VALID_MESHCENTRAL_CONSENT_MODES = new Set(['notify', 'prompt']);
const VALID_TUNNEL_PROVIDERS = new Set(['tailscale', 'cloudflare-quick', 'cloudflare-named', 'none']);
const VALID_BROWSER_MODES = new Set(['extension', 'isolated', 'profile', 'cdp']);
const VALID_BROWSER_ENGINES = new Set(['chrome', 'chromium', 'msedge', 'firefox', 'webkit']);
const VALID_STEALTH_PRESETS = new Set(['standard', 'reduced-fingerprint']);
const VALID_PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;
const VALID_SCREENSHOT_FORMATS = new Set(['jpeg', 'webp', 'png']);
const VALID_CONSOLE_LEVELS = new Set(['error', 'warning', 'info', 'debug']);
const VALID_PW_CAPS = new Set(['vision', 'pdf', 'devtools']);
const VALID_AGENT_PROVIDERS = new Set(['auto', ...VALID_TOGGLEABLE_PROVIDER_IDS]);
const VALID_HUMANIZE_MODE_SET = new Set(['off', 'default', 'careful']);
const VALID_CLOUD_SET = new Set(VALID_CLOUD_PROVIDER_IDS);
const VALID_LOCAL_SET = new Set(VALID_LOCAL_RUNNER_IDS);
const VALID_TOGGLEABLE_SET = new Set(VALID_TOGGLEABLE_PROVIDER_IDS);
const VALID_SECRET_PROVIDER_SET = new Set(SECRET_PROVIDER_IDS);

export const VALID_VERTEX_LOCATION_RE = /^(?:global|[a-z]{2,12}-[a-z]{2,16}\d{1,2})$/;

/**
 * Normalizes an optional HTTP/HTTPS endpoint URL (empty string clears).
 * Rejects invalid schemes/URLs and strips trailing slashes.
 *
 * @param {unknown} raw
 * @param {string} fallback
 * @returns {string}
 */
function normalizeOptionalHttpUrl(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return fallback;
    }
    return trimmed.replace(/\/+$/, '');
  } catch {
    return fallback;
  }
}

/**
 * Normalizes an ordered allowlisted provider ID array, preserving order and deduplicating.
 *
 * @template {string} T
 * @param {unknown} raw
 * @param {Set<T>} allowSet
 * @param {readonly T[]} fallback
 * @param {boolean} allowEmpty
 * @returns {T[]}
 */
function normalizeProviderIdList(raw, allowSet, fallback, allowEmpty) {
  if (!Array.isArray(raw)) return [...fallback];
  /** @type {T[]} */
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const id = /** @type {T} */ (item.trim().toLowerCase());
    if (allowSet.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  if (!allowEmpty && out.length === 0) {
    return [...fallback];
  }
  return out;
}

/**
 * Normalizes a string array (trims, removes empties, deduplicates).
 *
 * @param {unknown} raw
 * @param {string[]} fallback
 * @returns {string[]}
 */
function normalizeStringList(raw, fallback) {
  if (!Array.isArray(raw)) return [...fallback];
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const cleaned = item.trim().toLowerCase();
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      out.push(cleaned);
    }
  }
  return out;
}

/**
 * Normalizes a per-service `toolsetProfile` value to `'full'` or `'compact'`.
 *
 * @param {unknown} raw
 * @param {'full' | 'compact'} [fallback='full']
 * @returns {'full' | 'compact'}
 */
export function normalizeToolsetProfile(raw, fallback = 'full') {
  if (raw === 'compact') return 'compact';
  if (raw === 'full') return 'full';
  return fallback === 'compact' ? 'compact' : 'full';
}

/**
 * Merges and validates a per-service `TaskAgentSettings` object.
 *
 * @param {unknown} patch
 * @param {TaskAgentSettings} [base]
 * @returns {TaskAgentSettings}
 */
export function mergeTaskAgentSettings(patch, base = DEFAULT_TASK_AGENT_SETTINGS) {
  const next = {
    enabled: typeof base.enabled === 'boolean' ? base.enabled : DEFAULT_TASK_AGENT_SETTINGS.enabled,
    fallbackEnabled:
      typeof base.fallbackEnabled === 'boolean' ? base.fallbackEnabled : DEFAULT_TASK_AGENT_SETTINGS.fallbackEnabled,
    maxSteps: typeof base.maxSteps === 'number' ? base.maxSteps : DEFAULT_TASK_AGENT_SETTINGS.maxSteps,
    timeoutMs: typeof base.timeoutMs === 'number' ? base.timeoutMs : DEFAULT_TASK_AGENT_SETTINGS.timeoutMs,
    llmTimeoutMs: typeof base.llmTimeoutMs === 'number' ? base.llmTimeoutMs : DEFAULT_TASK_AGENT_SETTINGS.llmTimeoutMs,
    visionFallback:
      typeof base.visionFallback === 'boolean' ? base.visionFallback : DEFAULT_TASK_AGENT_SETTINGS.visionFallback,
    localFallbackOrder: [
      ...(Array.isArray(base.localFallbackOrder)
        ? base.localFallbackOrder
        : DEFAULT_TASK_AGENT_SETTINGS.localFallbackOrder),
    ],
    cloudFallbackOrder: [
      ...(Array.isArray(base.cloudFallbackOrder)
        ? base.cloudFallbackOrder
        : DEFAULT_TASK_AGENT_SETTINGS.cloudFallbackOrder),
    ],
  };
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return next;
  }
  const p = /** @type {Record<string, unknown>} */ (patch);
  if (typeof p.enabled === 'boolean') next.enabled = p.enabled;
  if (typeof p.fallbackEnabled === 'boolean') next.fallbackEnabled = p.fallbackEnabled;
  if (typeof p.maxSteps === 'number' && Number.isInteger(p.maxSteps) && p.maxSteps >= 1 && p.maxSteps <= 30) {
    next.maxSteps = p.maxSteps;
  }
  if (
    typeof p.timeoutMs === 'number' &&
    Number.isFinite(p.timeoutMs) &&
    p.timeoutMs >= 10_000 &&
    p.timeoutMs <= 600_000
  ) {
    next.timeoutMs = Math.round(p.timeoutMs);
  }
  if (
    typeof p.llmTimeoutMs === 'number' &&
    Number.isFinite(p.llmTimeoutMs) &&
    p.llmTimeoutMs >= 3_000 &&
    p.llmTimeoutMs <= 120_000
  ) {
    next.llmTimeoutMs = Math.round(p.llmTimeoutMs);
  }
  if (typeof p.visionFallback === 'boolean') next.visionFallback = p.visionFallback;
  if (p.localFallbackOrder !== undefined) {
    next.localFallbackOrder = normalizeProviderIdList(
      p.localFallbackOrder,
      VALID_LOCAL_SET,
      next.localFallbackOrder,
      false
    );
  }
  if (p.cloudFallbackOrder !== undefined) {
    next.cloudFallbackOrder = normalizeProviderIdList(
      p.cloudFallbackOrder,
      VALID_CLOUD_SET,
      next.cloudFallbackOrder,
      false
    );
  }
  return next;
}

/**
 * Validates and merges a `MeshCentralSettings` object onto defaults.
 *
 * @param {unknown} patch
 * @param {MeshCentralSettings} [base]
 * @returns {MeshCentralSettings}
 */
export function mergeMeshCentralSettings(patch, base = DEFAULT_MESHCENTRAL_SETTINGS) {
  /** @type {MeshCentralSettings} */
  const next = {
    enabled: typeof base.enabled === 'boolean' ? base.enabled : DEFAULT_MESHCENTRAL_SETTINGS.enabled,
    port:
      typeof base.port === 'number' && Number.isInteger(base.port) && base.port >= 1024 && base.port <= 65535
        ? base.port
        : DEFAULT_MESHCENTRAL_SETTINGS.port,
    lanOnly: typeof base.lanOnly === 'boolean' ? base.lanOnly : DEFAULT_MESHCENTRAL_SETTINGS.lanOnly,
    externalHost: typeof base.externalHost === 'string' ? base.externalHost : DEFAULT_MESHCENTRAL_SETTINGS.externalHost,
    defaultNodeId:
      typeof base.defaultNodeId === 'string' ? base.defaultNodeId : DEFAULT_MESHCENTRAL_SETTINGS.defaultNodeId,
    defaultDurationMinutes:
      typeof base.defaultDurationMinutes === 'number' &&
      Number.isFinite(base.defaultDurationMinutes) &&
      base.defaultDurationMinutes >= 5 &&
      base.defaultDurationMinutes <= 480
        ? Math.round(base.defaultDurationMinutes)
        : DEFAULT_MESHCENTRAL_SETTINGS.defaultDurationMinutes,
    interactiveControl:
      typeof base.interactiveControl === 'boolean'
        ? base.interactiveControl
        : DEFAULT_MESHCENTRAL_SETTINGS.interactiveControl,
    allowFileSharing:
      typeof base.allowFileSharing === 'boolean'
        ? base.allowFileSharing
        : DEFAULT_MESHCENTRAL_SETTINGS.allowFileSharing,
    consentMode:
      typeof base.consentMode === 'string' && VALID_MESHCENTRAL_CONSENT_MODES.has(base.consentMode)
        ? /** @type {MeshCentralConsentMode} */ (base.consentMode)
        : DEFAULT_MESHCENTRAL_SETTINGS.consentMode,
    loginUser:
      typeof base.loginUser === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(base.loginUser)
        ? base.loginUser
        : DEFAULT_MESHCENTRAL_SETTINGS.loginUser,
    allowPowerActions:
      typeof base.allowPowerActions === 'boolean'
        ? base.allowPowerActions
        : DEFAULT_MESHCENTRAL_SETTINGS.allowPowerActions,
    allowDestructivePower:
      typeof base.allowDestructivePower === 'boolean'
        ? base.allowDestructivePower
        : DEFAULT_MESHCENTRAL_SETTINGS.allowDestructivePower,
  };
  if (!next.allowPowerActions) {
    next.allowDestructivePower = false;
  }
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return next;
  }
  const p = /** @type {Record<string, unknown>} */ (patch);
  if (typeof p.enabled === 'boolean') next.enabled = p.enabled;
  if (typeof p.port === 'number' && Number.isInteger(p.port) && p.port >= 1024 && p.port <= 65535) {
    next.port = p.port;
  }
  if (typeof p.lanOnly === 'boolean') next.lanOnly = p.lanOnly;
  if (typeof p.externalHost === 'string') {
    const host = p.externalHost
      .trim()
      .replace(/^https?:\/\//i, '')
      .replace(/\/+$/, '');
    if (
      host === '' ||
      (!/[\s\r\n\0@/?#\\]/.test(host) &&
        !host.includes('..') &&
        (/^[A-Za-z0-9.-]+(?::\d{1,5})?$/.test(host) ||
          /^\[[0-9A-Fa-f:]+\](?::\d{1,5})?$/.test(host) ||
          /^[0-9A-Fa-f:]+$/.test(host)))
    ) {
      next.externalHost = host.slice(0, 253);
    }
  }
  if (typeof p.defaultNodeId === 'string') {
    const nodeId = p.defaultNodeId.trim();
    if (!/[\r\n\0]/.test(nodeId)) {
      next.defaultNodeId = nodeId.slice(0, 160);
    }
  }
  if (typeof p.defaultDurationMinutes === 'number' && Number.isFinite(p.defaultDurationMinutes)) {
    next.defaultDurationMinutes = Math.min(480, Math.max(5, Math.round(p.defaultDurationMinutes)));
  }
  if (typeof p.interactiveControl === 'boolean') next.interactiveControl = p.interactiveControl;
  if (typeof p.allowFileSharing === 'boolean') next.allowFileSharing = p.allowFileSharing;
  if (typeof p.consentMode === 'string') {
    const mode = p.consentMode.trim().toLowerCase();
    if (VALID_MESHCENTRAL_CONSENT_MODES.has(mode)) {
      next.consentMode = /** @type {MeshCentralConsentMode} */ (mode);
    }
  }
  if (typeof p.loginUser === 'string') {
    const user = p.loginUser.trim();
    if (/^[A-Za-z0-9._-]{1,64}$/.test(user)) {
      next.loginUser = user;
    }
  }
  if (typeof p.allowPowerActions === 'boolean') {
    next.allowPowerActions = p.allowPowerActions;
  }
  if (typeof p.allowDestructivePower === 'boolean') {
    next.allowDestructivePower = p.allowDestructivePower;
  }
  if (!next.allowPowerActions) {
    next.allowDestructivePower = false;
  }
  return next;
}

/**
 * Validates and merges a `DownloadServiceSettings` object onto defaults.
 * Rejects unsafe directory paths via {@link validateMountPathSafety} and enforces
 * non-negative integer bounds on `minFreeDiskBytes`.
 *
 * @param {unknown} patch
 * @param {DownloadServiceSettings} [base]
 * @returns {DownloadServiceSettings}
 */
export function mergeDownloadSettings(patch, base = DEFAULT_DOWNLOAD_SETTINGS) {
  /** @type {DownloadServiceSettings} */
  const next = {
    enabled: typeof base.enabled === 'boolean' ? base.enabled : DEFAULT_DOWNLOAD_SETTINGS.enabled,
    trayEnabled: typeof base.trayEnabled === 'boolean' ? base.trayEnabled : DEFAULT_DOWNLOAD_SETTINGS.trayEnabled,
    readOnly: typeof base.readOnly === 'boolean' ? base.readOnly : DEFAULT_DOWNLOAD_SETTINGS.readOnly,
    toolsetProfile: normalizeToolsetProfile(base.toolsetProfile, 'full'),
    enableOpenApi:
      typeof base.enableOpenApi === 'boolean' ? base.enableOpenApi : Boolean(DEFAULT_DOWNLOAD_SETTINGS.enableOpenApi),
    autoStartSidecar:
      typeof base.autoStartSidecar === 'boolean' ? base.autoStartSidecar : DEFAULT_DOWNLOAD_SETTINGS.autoStartSidecar,
    binaryPath: typeof base.binaryPath === 'string' ? base.binaryPath : DEFAULT_DOWNLOAD_SETTINGS.binaryPath,
    defaultDownloadDir:
      typeof base.defaultDownloadDir === 'string'
        ? base.defaultDownloadDir
        : DEFAULT_DOWNLOAD_SETTINGS.defaultDownloadDir,
    allowedDownloadDirs: Array.isArray(base.allowedDownloadDirs) ? [...base.allowedDownloadDirs] : [],
    minFreeDiskBytes:
      typeof base.minFreeDiskBytes === 'number' &&
      Number.isSafeInteger(base.minFreeDiskBytes) &&
      base.minFreeDiskBytes >= 0
        ? base.minFreeDiskBytes
        : DEFAULT_DOWNLOAD_SETTINGS.minFreeDiskBytes,
    blockInternalUrls:
      typeof base.blockInternalUrls === 'boolean'
        ? base.blockInternalUrls
        : DEFAULT_DOWNLOAD_SETTINGS.blockInternalUrls,
    allowFtp: typeof base.allowFtp === 'boolean' ? base.allowFtp : DEFAULT_DOWNLOAD_SETTINGS.allowFtp,
    allowTorrents:
      typeof base.allowTorrents === 'boolean' ? base.allowTorrents : DEFAULT_DOWNLOAD_SETTINGS.allowTorrents,
    allowMediaInspect:
      typeof base.allowMediaInspect === 'boolean'
        ? base.allowMediaInspect
        : DEFAULT_DOWNLOAD_SETTINGS.allowMediaInspect,
    allowMediaDownload:
      typeof base.allowMediaDownload === 'boolean'
        ? base.allowMediaDownload
        : DEFAULT_DOWNLOAD_SETTINGS.allowMediaDownload,
    allowArchiveExtract:
      typeof base.allowArchiveExtract === 'boolean'
        ? base.allowArchiveExtract
        : DEFAULT_DOWNLOAD_SETTINGS.allowArchiveExtract,
    allowCustomHeaders:
      typeof base.allowCustomHeaders === 'boolean'
        ? base.allowCustomHeaders
        : DEFAULT_DOWNLOAD_SETTINGS.allowCustomHeaders,
    requireApprovalForAdd:
      typeof base.requireApprovalForAdd === 'boolean'
        ? base.requireApprovalForAdd
        : DEFAULT_DOWNLOAD_SETTINGS.requireApprovalForAdd,
    redactUrlsInAudit:
      typeof base.redactUrlsInAudit === 'boolean'
        ? base.redactUrlsInAudit
        : DEFAULT_DOWNLOAD_SETTINGS.redactUrlsInAudit,
    disabledTools: Array.isArray(base.disabledTools) ? [...base.disabledTools] : [],
    schedule: base.schedule && typeof base.schedule === 'object' ? { ...base.schedule } : null,
    taskAgent: mergeTaskAgentSettings(base.taskAgent, DEFAULT_TASK_AGENT_SETTINGS),
  };

  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return next;
  }

  const p = /** @type {Record<string, unknown>} */ (patch);
  if (typeof p.enabled === 'boolean') next.enabled = p.enabled;
  if (typeof p.trayEnabled === 'boolean') next.trayEnabled = p.trayEnabled;
  if (typeof p.readOnly === 'boolean') next.readOnly = p.readOnly;
  if (p.toolsetProfile !== undefined)
    next.toolsetProfile = normalizeToolsetProfile(p.toolsetProfile, next.toolsetProfile);
  if (typeof p.enableOpenApi === 'boolean') next.enableOpenApi = p.enableOpenApi;
  if (typeof p.autoStartSidecar === 'boolean') next.autoStartSidecar = p.autoStartSidecar;
  if (typeof p.binaryPath === 'string') {
    const bin = p.binaryPath.trim();
    if (!/[\r\n\0]/.test(bin)) {
      next.binaryPath = bin.slice(0, 512);
    }
  }
  if (typeof p.defaultDownloadDir === 'string') {
    const rawDir = p.defaultDownloadDir.trim();
    if (!rawDir) {
      next.defaultDownloadDir = '';
    } else if (!/[\r\n\0]/.test(rawDir)) {
      const safety = validateMountPathSafety(rawDir);
      if (safety.safe) {
        next.defaultDownloadDir = safety.resolvedPath;
      }
    }
  }
  if (Array.isArray(p.allowedDownloadDirs)) {
    /** @type {string[]} */
    const normalizedDirs = [];
    const seen = new Set();
    for (const item of p.allowedDownloadDirs) {
      if (typeof item !== 'string') continue;
      const rawDir = item.trim();
      if (!rawDir || /[\r\n\0]/.test(rawDir)) continue;
      const safety = validateMountPathSafety(rawDir);
      if (!safety.safe) continue;
      const key = process.platform === 'win32' ? safety.resolvedPath.toLowerCase() : safety.resolvedPath;
      if (!seen.has(key)) {
        seen.add(key);
        normalizedDirs.push(safety.resolvedPath);
      }
    }
    next.allowedDownloadDirs = normalizedDirs;
  }
  if (typeof p.minFreeDiskBytes === 'number' && Number.isFinite(p.minFreeDiskBytes) && p.minFreeDiskBytes >= 0) {
    const rounded = Math.round(p.minFreeDiskBytes);
    if (Number.isSafeInteger(rounded)) {
      next.minFreeDiskBytes = rounded;
    }
  }
  if (typeof p.blockInternalUrls === 'boolean') next.blockInternalUrls = p.blockInternalUrls;
  if (typeof p.allowFtp === 'boolean') next.allowFtp = p.allowFtp;
  if (typeof p.allowTorrents === 'boolean') next.allowTorrents = p.allowTorrents;
  if (typeof p.allowMediaInspect === 'boolean') next.allowMediaInspect = p.allowMediaInspect;
  if (typeof p.allowMediaDownload === 'boolean') next.allowMediaDownload = p.allowMediaDownload;
  if (typeof p.allowArchiveExtract === 'boolean') next.allowArchiveExtract = p.allowArchiveExtract;
  if (typeof p.allowCustomHeaders === 'boolean') next.allowCustomHeaders = p.allowCustomHeaders;
  if (typeof p.requireApprovalForAdd === 'boolean') next.requireApprovalForAdd = p.requireApprovalForAdd;
  if (typeof p.redactUrlsInAudit === 'boolean') next.redactUrlsInAudit = p.redactUrlsInAudit;
  if (p.disabledTools !== undefined) {
    next.disabledTools = normalizeStringList(p.disabledTools, next.disabledTools);
  }
  if (p.taskAgent && typeof p.taskAgent === 'object' && !Array.isArray(p.taskAgent)) {
    next.taskAgent = mergeTaskAgentSettings(p.taskAgent, next.taskAgent);
  }
  return next;
}

const VALID_CONNECTOR_KINDS = new Set(['rest', 'graphql', 'webhook', 'mcp-stdio', 'mcp-http']);
const VALID_CONNECTOR_APPROVALS = new Set(['off', 'writes', 'always']);
const VALID_CONNECTOR_AUTH_TYPES = new Set(['none', 'apiKey', 'bearer', 'basic', 'oauth2']);
const VALID_CONNECTOR_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const VALID_CONNECTOR_WEBHOOK_TEMPLATES = new Set(['ntfy', 'discord', 'telegram', 'generic']);
const CONNECTOR_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const CONNECTOR_SECRET_STRING_KEYS = /** @type {const} */ ([
  'apiKey',
  'username',
  'password',
  'clientSecret',
  'privateKey',
  'accessToken',
  'refreshToken',
  'webhookUrl',
  'webhookSecret',
  'chatId',
]);

/**
 * Sanitizes a header map, rejecting CR/LF/control characters and forbidden auth headers.
 *
 * @param {unknown} raw
 * @returns {Record<string, string>}
 */
function sanitizeConnectorHeaders(raw) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (raw))) {
    const key = k.trim();
    if (!key || /[\r\n\0]/.test(key) || !/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(key)) continue;
    const lower = key.toLowerCase();
    if (lower === 'authorization' || lower === 'cookie' || lower === 'host' || lower.startsWith('proxy-')) continue;
    const val = String(v ?? '').trim();
    if (/[\r\n\0]/.test(val)) continue;
    out[key] = val.slice(0, 4096);
  }
  return out;
}

/**
 * Merges a partial `ConnectorSecrets` object onto an existing secrets object.
 * `undefined` leaves existing values unchanged; empty string `''` clears the key.
 *
 * @param {unknown} patch
 * @param {ConnectorSecrets | undefined} existing
 * @returns {ConnectorSecrets}
 */
export function mergeConnectorSecrets(patch, existing) {
  /** @type {ConnectorSecrets} */
  const out = {};
  if (existing && typeof existing === 'object') {
    for (const k of CONNECTOR_SECRET_STRING_KEYS) {
      if (typeof existing[k] === 'string' && existing[k].length > 0) {
        out[k] = existing[k];
      }
    }
    if (typeof existing.expiresAt === 'number' && Number.isFinite(existing.expiresAt) && existing.expiresAt > 0) {
      out.expiresAt = existing.expiresAt;
    }
    if (existing.env && typeof existing.env === 'object' && !Array.isArray(existing.env)) {
      /** @type {Record<string, string>} */
      const copiedEnv = {};
      for (const [ek, ev] of Object.entries(existing.env)) {
        if (typeof ev === 'string' && ev.length > 0) copiedEnv[ek] = ev;
      }
      if (Object.keys(copiedEnv).length > 0) out.env = copiedEnv;
    }
  }
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return out;
  }
  const p = /** @type {Record<string, unknown>} */ (patch);
  for (const k of CONNECTOR_SECRET_STRING_KEYS) {
    if (p[k] === undefined) continue;
    if (p[k] === null || p[k] === '') {
      delete out[k];
    } else if (typeof p[k] === 'string') {
      out[k] = p[k];
    }
  }
  if (p.expiresAt !== undefined) {
    if (p.expiresAt === null || p.expiresAt === '' || p.expiresAt === 0) {
      delete out.expiresAt;
    } else if (typeof p.expiresAt === 'number' && Number.isFinite(p.expiresAt) && p.expiresAt > 0) {
      out.expiresAt = Math.round(p.expiresAt);
    }
  }
  if (p.env !== undefined) {
    if (p.env === null) {
      delete out.env;
    } else if (typeof p.env === 'object' && !Array.isArray(p.env)) {
      /** @type {Record<string, string>} */
      const nextEnv = { ...(out.env ?? {}) };
      for (const [ek, ev] of Object.entries(/** @type {Record<string, unknown>} */ (p.env))) {
        const key = ek.trim();
        if (!key || /[\r\n\0=]/.test(key)) continue;
        if (ev === null || ev === '') {
          delete nextEnv[key];
        } else if (typeof ev === 'string') {
          nextEnv[key] = ev;
        }
      }
      if (Object.keys(nextEnv).length > 0) out.env = nextEnv;
      else delete out.env;
    }
  }
  return out;
}

/**
 * Normalizes a single `ConnectorAction` entry.
 *
 * @param {unknown} raw
 * @returns {ConnectorAction | null}
 */
function normalizeConnectorAction(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const a = /** @type {Record<string, unknown>} */ (raw);
  const id = typeof a.id === 'string' ? a.id.trim().toLowerCase() : '';
  if (!CONNECTOR_SLUG_RE.test(id)) return null;
  const name = typeof a.name === 'string' && a.name.trim() ? a.name.trim().slice(0, 120) : id;
  const rawMethod = typeof a.method === 'string' ? a.method.trim().toUpperCase() : 'GET';
  const method = /** @type {ConnectorAction['method']} */ (VALID_CONNECTOR_METHODS.has(rawMethod) ? rawMethod : 'GET');
  const pathTemplate = typeof a.pathTemplate === 'string' ? a.pathTemplate.trim().slice(0, 512) : '/';
  /** @type {ConnectorAction} */
  const out = { id, name, method, pathTemplate: pathTemplate || '/' };
  if (typeof a.description === 'string' && a.description.trim()) {
    out.description = a.description.trim().slice(0, 500);
  }
  if (a.defaultHeaders && typeof a.defaultHeaders === 'object' && !Array.isArray(a.defaultHeaders)) {
    const hdrs = sanitizeConnectorHeaders(a.defaultHeaders);
    if (Object.keys(hdrs).length > 0) out.defaultHeaders = hdrs;
  }
  if (a.defaultBody !== undefined) {
    out.defaultBody = a.defaultBody;
  }
  if (typeof a.readOnly === 'boolean') {
    out.readOnly = a.readOnly;
  }
  if (typeof a.requireApproval === 'string' && VALID_CONNECTOR_APPROVALS.has(a.requireApproval)) {
    out.requireApproval = /** @type {'off' | 'writes' | 'always'} */ (a.requireApproval);
  }
  /** @type {{ pathParams?: Record<string, unknown>, queryParams?: Record<string, unknown>, requestBodySchema?: Record<string, unknown> }} */
  const schemaBag = {};
  if (a.pathParams && typeof a.pathParams === 'object' && !Array.isArray(a.pathParams)) {
    schemaBag.pathParams = /** @type {Record<string, unknown>} */ (a.pathParams);
  }
  if (a.queryParams && typeof a.queryParams === 'object' && !Array.isArray(a.queryParams)) {
    schemaBag.queryParams = /** @type {Record<string, unknown>} */ (a.queryParams);
  }
  if (a.requestBodySchema && typeof a.requestBodySchema === 'object' && !Array.isArray(a.requestBodySchema)) {
    schemaBag.requestBodySchema = /** @type {Record<string, unknown>} */ (a.requestBodySchema);
  }
  if (Object.keys(schemaBag).length > 0 && Buffer.byteLength(JSON.stringify(schemaBag), 'utf8') <= 16_384) {
    if (schemaBag.pathParams) out.pathParams = schemaBag.pathParams;
    if (schemaBag.queryParams) out.queryParams = schemaBag.queryParams;
    if (schemaBag.requestBodySchema) out.requestBodySchema = schemaBag.requestBodySchema;
  }
  return out;
}

/**
 * Normalizes a `ConnectorAuth` block.
 *
 * @param {unknown} raw
 * @returns {ConnectorAuth}
 */
/**
 * Normalizes optional per-connection HTTP GET cache config.
 * @param {unknown} raw
 * @returns {ConnectorConnection['httpCache'] | undefined}
 */
/**
 * @param {unknown} value
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/**
 * Normalizes optional per-connection HTTP cache config.
 * @param {unknown} raw
 * @returns {ConnectorConnection['httpCache'] | undefined}
 */
function normalizeConnectorHttpCache(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = /** @type {Record<string, unknown>} */ (raw);
  const enabled = Boolean(r.enabled);
  const ttlMs = clampInt(r.ttlMs, 1_000, 3_600_000, 60_000);
  const maxEntries = clampInt(r.maxEntries, 10, 500, 100);
  const maxEntryBytes = clampInt(r.maxEntryBytes, 1_024, 2_097_152, 262_144);
  const respectCacheControl = typeof r.respectCacheControl === 'boolean' ? r.respectCacheControl : true;
  return { enabled, ttlMs, maxEntries, maxEntryBytes, respectCacheControl };
}

/**
 * Normalizes optional per-connection circuit breaker config.
 * @param {unknown} raw
 * @returns {ConnectorConnection['circuitBreaker'] | undefined}
 */
function normalizeConnectorCircuitBreaker(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = /** @type {Record<string, unknown>} */ (raw);
  const enabled = typeof r.enabled === 'boolean' ? r.enabled : true;
  const failureThreshold = clampInt(r.failureThreshold, 1, 100, 5);
  const openDurationMs = clampInt(r.openDurationMs, 5_000, 300_000, 30_000);
  return { enabled, failureThreshold, openDurationMs };
}

/**
 * Normalizes optional per-connection idempotency header config.
 * @param {unknown} raw
 * @returns {ConnectorConnection['idempotency'] | undefined}
 */
function normalizeConnectorIdempotency(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = /** @type {Record<string, unknown>} */ (raw);
  const autoHeader = Boolean(r.autoHeader);
  const rawName = typeof r.headerName === 'string' ? r.headerName.trim() : '';
  const lower = rawName.toLowerCase();
  const isForbidden = lower === 'authorization' || lower === 'cookie' || lower === 'host' || lower.startsWith('proxy-');
  const headerName =
    rawName && !isForbidden && /^[A-Za-z0-9-]+$/.test(rawName) && rawName.length <= 120 ? rawName : 'Idempotency-Key';
  return { autoHeader, headerName };
}

/**
 * Normalizes connection auth config.
 * @param {unknown} raw
 * @returns {ConnectorAuth}
 */
export function normalizeConnectorAuth(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { type: 'none' };
  }
  const a = /** @type {Record<string, unknown>} */ (raw);
  const type = /** @type {ConnectorAuth['type']} */ (
    typeof a.type === 'string' && VALID_CONNECTOR_AUTH_TYPES.has(a.type) ? a.type : 'none'
  );
  /** @type {ConnectorAuth} */
  const out = { type };
  if (type === 'apiKey' && a.apiKey && typeof a.apiKey === 'object' && !Array.isArray(a.apiKey)) {
    const ak = /** @type {Record<string, unknown>} */ (a.apiKey);
    const inLoc = ak.in === 'query' ? 'query' : 'header';
    const name = typeof ak.name === 'string' && ak.name.trim() ? ak.name.trim().slice(0, 120) : 'X-API-Key';
    const prefix = typeof ak.prefix === 'string' ? ak.prefix.slice(0, 64) : undefined;
    out.apiKey = { in: inLoc, name, ...(prefix ? { prefix } : {}) };
  }
  if (type === 'oauth2' && a.oauth2 && typeof a.oauth2 === 'object' && !Array.isArray(a.oauth2)) {
    const oa = /** @type {Record<string, unknown>} */ (a.oauth2);
    const grant =
      oa.grant === 'client_credentials'
        ? 'client_credentials'
        : oa.grant === 'jwt_bearer'
          ? 'jwt_bearer'
          : 'authorization_code';
    const authorizeUrl =
      typeof oa.authorizeUrl === 'string' && oa.authorizeUrl.trim() ? oa.authorizeUrl.trim() : undefined;
    const tokenUrl = typeof oa.tokenUrl === 'string' ? oa.tokenUrl.trim() : '';
    const scopes = Array.isArray(oa.scopes) ? oa.scopes.map((s) => String(s).trim()).filter(Boolean) : [];
    const clientId = typeof oa.clientId === 'string' ? oa.clientId.trim() : '';
    const usePkce = typeof oa.usePkce === 'boolean' ? oa.usePkce : grant === 'authorization_code';
    const tokenAuthMethod = oa.tokenAuthMethod === 'client_secret_basic' ? 'client_secret_basic' : 'client_secret_post';
    /** @type {Record<string, string> | undefined} */
    let extraAuthParams;
    if (oa.extraAuthParams && typeof oa.extraAuthParams === 'object' && !Array.isArray(oa.extraAuthParams)) {
      extraAuthParams = {};
      for (const [ek, ev] of Object.entries(/** @type {Record<string, unknown>} */ (oa.extraAuthParams))) {
        const k = ek.trim();
        const v = String(ev ?? '').trim();
        if (k && v && !/[\r\n\0]/.test(k) && !/[\r\n\0]/.test(v)) {
          extraAuthParams[k] = v;
        }
      }
      if (Object.keys(extraAuthParams).length === 0) extraAuthParams = undefined;
    }
    out.oauth2 = {
      grant,
      ...(authorizeUrl ? { authorizeUrl } : {}),
      tokenUrl,
      scopes,
      clientId,
      usePkce,
      tokenAuthMethod,
      ...(extraAuthParams ? { extraAuthParams } : {}),
      ...(typeof oa.serviceAccountEmail === 'string' && oa.serviceAccountEmail.trim()
        ? { serviceAccountEmail: oa.serviceAccountEmail.trim().slice(0, 320) }
        : {}),
      ...(typeof oa.subject === 'string' && oa.subject.trim() ? { subject: oa.subject.trim().slice(0, 320) } : {}),
      ...(typeof oa.privateKeyId === 'string' && oa.privateKeyId.trim()
        ? { privateKeyId: oa.privateKeyId.trim().slice(0, 128) }
        : {}),
    };
  }
  return out;
}

/**
 * Strips secrets from a single `ConnectorConnection` for safe public exposure.
 *
 * @param {ConnectorConnection} conn
 * @returns {PublicConnectorConnection}
 */
export function toPublicConnectorConnection(conn) {
  const { secrets, ...rest } = conn;
  const s = secrets ?? {};
  /** @type {Record<string, boolean>} */
  const secretsConfigured = {};
  for (const k of CONNECTOR_SECRET_STRING_KEYS) {
    if (typeof s[k] === 'string' && s[k].length > 0) {
      secretsConfigured[k] = true;
    }
  }
  const envKeys =
    s.env && typeof s.env === 'object' && !Array.isArray(s.env)
      ? Object.keys(s.env)
          .filter((k) => typeof s.env?.[k] === 'string' && s.env[k].length > 0)
          .sort()
      : [];
  if (envKeys.length > 0) {
    secretsConfigured.env = true;
  }
  const oauthConnected = Boolean(s.accessToken || s.refreshToken);
  return {
    ...rest,
    actions: Array.isArray(rest.actions) ? rest.actions.map((a) => ({ ...a })) : [],
    pathAllowlist: Array.isArray(rest.pathAllowlist) ? [...rest.pathAllowlist] : [],
    ...(Array.isArray(rest.allowedOrigins) && rest.allowedOrigins.length > 0
      ? { allowedOrigins: [...rest.allowedOrigins] }
      : {}),
    defaultHeaders: { ...(rest.defaultHeaders ?? {}) },
    secretsConfigured,
    oauthConnected,
    ...(envKeys.length > 0 ? { envKeys } : {}),
    ...(typeof s.expiresAt === 'number' && s.expiresAt > 0 ? { expiresAt: s.expiresAt } : {}),
  };
}

/**
 * Strips secrets from a single `ConnectorCredentialProfile` for safe public exposure.
 *
 * @param {ConnectorCredentialProfile} profile
 * @returns {PublicConnectorCredentialProfile}
 */
export function toPublicConnectorCredentialProfile(profile) {
  const { secrets, ...rest } = profile;
  const s = secrets ?? {};
  /** @type {Record<string, boolean>} */
  const secretsConfigured = {};
  for (const k of CONNECTOR_SECRET_STRING_KEYS) {
    if (typeof s[k] === 'string' && s[k].length > 0) {
      secretsConfigured[k] = true;
    }
  }
  const envKeys =
    s.env && typeof s.env === 'object' && !Array.isArray(s.env)
      ? Object.keys(s.env)
          .filter((k) => typeof s.env?.[k] === 'string' && s.env[k].length > 0)
          .sort()
      : [];
  if (envKeys.length > 0) {
    secretsConfigured.env = true;
  }
  const oauthConnected = Boolean(s.accessToken || s.refreshToken);
  return {
    ...rest,
    allowedTokenOrigins: Array.isArray(rest.allowedTokenOrigins) ? [...rest.allowedTokenOrigins] : [],
    secretsConfigured,
    oauthConnected,
    ...(envKeys.length > 0 ? { envKeys } : {}),
    ...(typeof s.expiresAt === 'number' && s.expiresAt > 0 ? { expiresAt: s.expiresAt } : {}),
  };
}

/**
 * Validates and merges a partial `ConnectorServiceSettings` object onto a base,
 * preserving existing per-connection secrets whenever a patch omits them.
 *
 * @param {unknown} patch
 * @param {ConnectorServiceSettings} [base]
 * @returns {ConnectorServiceSettings}
 */
export function mergeConnectorSettings(patch, base = DEFAULT_CONNECTOR_SETTINGS) {
  const safeBase = base && typeof base === 'object' ? base : DEFAULT_CONNECTOR_SETTINGS;
  const baseConnections = Array.isArray(safeBase.connections)
    ? safeBase.connections.map((c) => ({
        ...c,
        pathAllowlist: [...(c.pathAllowlist ?? [])],
        ...(Array.isArray(c.allowedOrigins) && c.allowedOrigins.length > 0
          ? { allowedOrigins: [...c.allowedOrigins] }
          : {}),
        actions: (c.actions ?? []).map((a) => ({ ...a })),
        defaultHeaders: { ...(c.defaultHeaders ?? {}) },
        auth: normalizeConnectorAuth(c.auth),
        secrets: mergeConnectorSecrets(undefined, c.secrets),
      }))
    : [];
  const baseProfiles = Array.isArray(safeBase.credentialProfiles)
    ? safeBase.credentialProfiles.map((pr) => ({
        ...pr,
        allowedTokenOrigins: Array.isArray(pr.allowedTokenOrigins) ? [...pr.allowedTokenOrigins] : [],
        auth: normalizeConnectorAuth(pr.auth),
        secrets: mergeConnectorSecrets(undefined, pr.secrets),
      }))
    : [];

  /** @type {ConnectorServiceSettings} */
  const next = {
    enabled: typeof safeBase.enabled === 'boolean' ? safeBase.enabled : DEFAULT_CONNECTOR_SETTINGS.enabled,
    trayEnabled:
      typeof safeBase.trayEnabled === 'boolean' ? safeBase.trayEnabled : DEFAULT_CONNECTOR_SETTINGS.trayEnabled,
    readOnly: typeof safeBase.readOnly === 'boolean' ? safeBase.readOnly : DEFAULT_CONNECTOR_SETTINGS.readOnly,
    toolsetProfile: normalizeToolsetProfile(safeBase.toolsetProfile, 'full'),
    disabledTools: [...(safeBase.disabledTools ?? [])],
    enableOpenApi:
      typeof safeBase.enableOpenApi === 'boolean' ? safeBase.enableOpenApi : DEFAULT_CONNECTOR_SETTINGS.enableOpenApi,
    maxResponseBytes:
      typeof safeBase.maxResponseBytes === 'number' && Number.isFinite(safeBase.maxResponseBytes)
        ? Math.min(10_485_760, Math.max(16_384, Math.round(safeBase.maxResponseBytes)))
        : DEFAULT_CONNECTOR_SETTINGS.maxResponseBytes,
    timeoutMs:
      typeof safeBase.timeoutMs === 'number' && Number.isFinite(safeBase.timeoutMs)
        ? Math.min(120_000, Math.max(1_000, Math.round(safeBase.timeoutMs)))
        : DEFAULT_CONNECTOR_SETTINGS.timeoutMs,
    defaultRateLimitPerMin:
      typeof safeBase.defaultRateLimitPerMin === 'number' && Number.isFinite(safeBase.defaultRateLimitPerMin)
        ? Math.min(600, Math.max(1, Math.round(safeBase.defaultRateLimitPerMin)))
        : DEFAULT_CONNECTOR_SETTINGS.defaultRateLimitPerMin,
    taskAgent: mergeTaskAgentSettings(safeBase.taskAgent, DEFAULT_TASK_AGENT_SETTINGS),
    connections: baseConnections,
    credentialProfiles: baseProfiles,
  };

  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return next;
  }
  const p = /** @type {Record<string, unknown>} */ (patch);
  if (typeof p.enabled === 'boolean') next.enabled = p.enabled;
  if (typeof p.trayEnabled === 'boolean') next.trayEnabled = p.trayEnabled;
  if (typeof p.readOnly === 'boolean') next.readOnly = p.readOnly;
  if (p.toolsetProfile !== undefined)
    next.toolsetProfile = normalizeToolsetProfile(p.toolsetProfile, next.toolsetProfile);
  if (typeof p.enableOpenApi === 'boolean') next.enableOpenApi = p.enableOpenApi;
  if (p.disabledTools !== undefined) {
    next.disabledTools = normalizeStringList(p.disabledTools, next.disabledTools);
  }
  if (typeof p.maxResponseBytes === 'number' && Number.isFinite(p.maxResponseBytes)) {
    next.maxResponseBytes = Math.min(10_485_760, Math.max(16_384, Math.round(p.maxResponseBytes)));
  }
  if (typeof p.timeoutMs === 'number' && Number.isFinite(p.timeoutMs)) {
    next.timeoutMs = Math.min(120_000, Math.max(1_000, Math.round(p.timeoutMs)));
  }
  if (typeof p.defaultRateLimitPerMin === 'number' && Number.isFinite(p.defaultRateLimitPerMin)) {
    next.defaultRateLimitPerMin = Math.min(600, Math.max(1, Math.round(p.defaultRateLimitPerMin)));
  }
  if (p.taskAgent && typeof p.taskAgent === 'object' && !Array.isArray(p.taskAgent)) {
    next.taskAgent = mergeTaskAgentSettings(p.taskAgent, next.taskAgent);
  }
  if (Array.isArray(p.connections)) {
    const existingById = new Map(baseConnections.map((c) => [c.id, c]));
    /** @type {ConnectorConnection[]} */
    const normalized = [];
    const seenIds = new Set();
    for (const rawConn of p.connections) {
      if (normalized.length >= 100) break;
      if (!rawConn || typeof rawConn !== 'object' || Array.isArray(rawConn)) continue;
      const rc = /** @type {Record<string, unknown>} */ (rawConn);
      const id = typeof rc.id === 'string' ? rc.id.trim().toLowerCase() : '';
      if (!CONNECTOR_SLUG_RE.test(id) || seenIds.has(id)) continue;
      seenIds.add(id);
      const existing = existingById.get(id);
      const kind = /** @type {ConnectorConnection['kind']} */ (
        typeof rc.kind === 'string' && VALID_CONNECTOR_KINDS.has(rc.kind) ? rc.kind : (existing?.kind ?? 'rest')
      );
      const requireApproval = /** @type {ConnectorConnection['requireApproval']} */ (
        typeof rc.requireApproval === 'string' && VALID_CONNECTOR_APPROVALS.has(rc.requireApproval)
          ? rc.requireApproval
          : (existing?.requireApproval ?? 'writes')
      );
      const webhookTemplateType =
        typeof rc.webhookTemplateType === 'string' && VALID_CONNECTOR_WEBHOOK_TEMPLATES.has(rc.webhookTemplateType)
          ? /** @type {'ntfy' | 'discord' | 'telegram' | 'generic'} */ (rc.webhookTemplateType)
          : existing?.webhookTemplateType;
      const rawActions = Array.isArray(rc.actions) ? rc.actions : (existing?.actions ?? []);
      /** @type {ConnectorAction[]} */
      const actions = [];
      const seenActionIds = new Set();
      for (const rawAct of rawActions) {
        if (actions.length >= 100) break;
        const act = normalizeConnectorAction(rawAct);
        if (act && !seenActionIds.has(act.id)) {
          seenActionIds.add(act.id);
          actions.push(act);
        }
      }
      const nowIso = new Date().toISOString();
      /** @type {ConnectorConnection} */
      const mergedConn = {
        id,
        name: typeof rc.name === 'string' && rc.name.trim() ? rc.name.trim().slice(0, 120) : (existing?.name ?? id),
        presetId:
          typeof rc.presetId === 'string' && rc.presetId.trim()
            ? rc.presetId.trim().slice(0, 64)
            : (existing?.presetId ?? 'generic-rest'),
        kind,
        ...(webhookTemplateType ? { webhookTemplateType } : {}),
        baseUrl: typeof rc.baseUrl === 'string' ? rc.baseUrl.trim().slice(0, 2048) : (existing?.baseUrl ?? ''),
        enabled: typeof rc.enabled === 'boolean' ? rc.enabled : (existing?.enabled ?? true),
        readOnly: typeof rc.readOnly === 'boolean' ? rc.readOnly : (existing?.readOnly ?? false),
        allowRemoteMcp: typeof rc.allowRemoteMcp === 'boolean' ? rc.allowRemoteMcp : Boolean(existing?.allowRemoteMcp),
        requireApproval,
        pathAllowlist:
          rc.pathAllowlist !== undefined
            ? normalizeStringList(rc.pathAllowlist, existing?.pathAllowlist ?? [])
            : [...(existing?.pathAllowlist ?? [])],
        actions,
        defaultHeaders:
          rc.defaultHeaders !== undefined
            ? sanitizeConnectorHeaders(rc.defaultHeaders)
            : { ...(existing?.defaultHeaders ?? {}) },
        rateLimitPerMin:
          typeof rc.rateLimitPerMin === 'number' && Number.isFinite(rc.rateLimitPerMin)
            ? Math.min(600, Math.max(1, Math.round(rc.rateLimitPerMin)))
            : (existing?.rateLimitPerMin ?? next.defaultRateLimitPerMin),
        ...(typeof rc.command === 'string' && rc.command.trim()
          ? { command: rc.command.trim().slice(0, 512) }
          : existing?.command
            ? { command: existing.command }
            : {}),
        ...(rc.args !== undefined
          ? { args: normalizeStringList(rc.args, existing?.args ?? []) }
          : existing?.args
            ? { args: [...existing.args] }
            : {}),
        ...(typeof rc.cwd === 'string' && rc.cwd.trim()
          ? { cwd: rc.cwd.trim().slice(0, 1024) }
          : existing?.cwd
            ? { cwd: existing.cwd }
            : {}),
        ...(typeof rc.idleTimeoutMs === 'number' && Number.isFinite(rc.idleTimeoutMs)
          ? { idleTimeoutMs: Math.min(3_600_000, Math.max(10_000, Math.round(rc.idleTimeoutMs))) }
          : existing?.idleTimeoutMs !== undefined
            ? { idleTimeoutMs: existing.idleTimeoutMs }
            : {}),
        ...(typeof rc.maxRestarts === 'number' && Number.isFinite(rc.maxRestarts)
          ? { maxRestarts: Math.min(10, Math.max(0, Math.round(rc.maxRestarts))) }
          : existing?.maxRestarts !== undefined
            ? { maxRestarts: existing.maxRestarts }
            : {}),
        ...(typeof rc.toolPrefix === 'string' && rc.toolPrefix.trim()
          ? { toolPrefix: rc.toolPrefix.trim().slice(0, 48) }
          : existing?.toolPrefix
            ? { toolPrefix: existing.toolPrefix }
            : {}),
        ...(typeof rc.exposeToolsDirectly === 'boolean'
          ? { exposeToolsDirectly: rc.exposeToolsDirectly }
          : existing?.exposeToolsDirectly !== undefined
            ? { exposeToolsDirectly: existing.exposeToolsDirectly }
            : {}),
        ...(rc.allowedTools !== undefined
          ? { allowedTools: normalizeStringList(rc.allowedTools, existing?.allowedTools ?? []) }
          : existing?.allowedTools
            ? { allowedTools: [...existing.allowedTools] }
            : {}),
        ...(rc.blockedTools !== undefined
          ? { blockedTools: normalizeStringList(rc.blockedTools, existing?.blockedTools ?? []) }
          : existing?.blockedTools
            ? { blockedTools: [...existing.blockedTools] }
            : {}),
        ...(rc.readOnlyTools !== undefined
          ? { readOnlyTools: normalizeStringList(rc.readOnlyTools, existing?.readOnlyTools ?? []) }
          : existing?.readOnlyTools
            ? { readOnlyTools: [...existing.readOnlyTools] }
            : {}),
        ...(typeof rc.trustUpstreamAnnotations === 'boolean'
          ? { trustUpstreamAnnotations: rc.trustUpstreamAnnotations }
          : existing?.trustUpstreamAnnotations !== undefined
            ? { trustUpstreamAnnotations: existing.trustUpstreamAnnotations }
            : {}),
        ...(typeof rc.allowPrivate === 'boolean'
          ? { allowPrivate: rc.allowPrivate }
          : existing?.allowPrivate !== undefined
            ? { allowPrivate: existing.allowPrivate }
            : {}),
        ...(rc.notes !== undefined
          ? (() => {
              const n = typeof rc.notes === 'string' ? rc.notes.trim().slice(0, 1000) : '';
              return n ? { notes: n } : {};
            })()
          : existing?.notes
            ? { notes: existing.notes }
            : {}),
        ...(rc.allowedOrigins !== undefined
          ? (() => {
              const ao = normalizeStringList(rc.allowedOrigins, []);
              return ao.length > 0 ? { allowedOrigins: ao.slice(0, 50) } : {};
            })()
          : existing?.allowedOrigins && existing.allowedOrigins.length > 0
            ? { allowedOrigins: [...existing.allowedOrigins] }
            : {}),
        ...(rc.httpCache !== undefined
          ? (() => {
              const hc = normalizeConnectorHttpCache(rc.httpCache);
              return hc ? { httpCache: hc } : {};
            })()
          : existing?.httpCache
            ? { httpCache: { ...existing.httpCache } }
            : {}),
        ...(rc.circuitBreaker !== undefined
          ? (() => {
              const cb = normalizeConnectorCircuitBreaker(rc.circuitBreaker);
              return cb ? { circuitBreaker: cb } : {};
            })()
          : existing?.circuitBreaker
            ? { circuitBreaker: { ...existing.circuitBreaker } }
            : {}),
        ...(rc.idempotency !== undefined
          ? (() => {
              const idem = normalizeConnectorIdempotency(rc.idempotency);
              return idem ? { idempotency: idem } : {};
            })()
          : existing?.idempotency
            ? { idempotency: { ...existing.idempotency } }
            : {}),
        ...(rc.credentialId !== undefined
          ? typeof rc.credentialId === 'string' && CONNECTOR_SLUG_RE.test(rc.credentialId.trim().toLowerCase())
            ? { credentialId: rc.credentialId.trim().toLowerCase() }
            : {}
          : existing?.credentialId
            ? { credentialId: existing.credentialId }
            : {}),
        auth: rc.auth !== undefined ? normalizeConnectorAuth(rc.auth) : normalizeConnectorAuth(existing?.auth),
        secrets: mergeConnectorSecrets(rc.secrets, existing?.secrets),
        createdAt: typeof rc.createdAt === 'string' && rc.createdAt ? rc.createdAt : (existing?.createdAt ?? nowIso),
        updatedAt: typeof rc.updatedAt === 'string' && rc.updatedAt ? rc.updatedAt : nowIso,
      };
      normalized.push(mergedConn);
    }
    next.connections = normalized;
  }
  if (Array.isArray(p.credentialProfiles)) {
    const existingProfById = new Map(baseProfiles.map((pr) => [pr.id, pr]));
    /** @type {ConnectorCredentialProfile[]} */
    const normalizedProfiles = [];
    const seenProfIds = new Set();
    for (const rawProf of p.credentialProfiles) {
      if (normalizedProfiles.length >= 100) break;
      if (!rawProf || typeof rawProf !== 'object' || Array.isArray(rawProf)) continue;
      const rp = /** @type {Record<string, unknown>} */ (rawProf);
      const id = typeof rp.id === 'string' ? rp.id.trim().toLowerCase() : '';
      if (!CONNECTOR_SLUG_RE.test(id) || seenProfIds.has(id)) continue;
      seenProfIds.add(id);
      const existing = existingProfById.get(id);
      const nowIso = new Date().toISOString();
      const allowedTokenOrigins =
        rp.allowedTokenOrigins !== undefined
          ? normalizeStringList(rp.allowedTokenOrigins, existing?.allowedTokenOrigins ?? []).slice(0, 50)
          : [...(existing?.allowedTokenOrigins ?? [])];
      /** @type {ConnectorCredentialProfile} */
      const mergedProf = {
        id,
        name: typeof rp.name === 'string' && rp.name.trim() ? rp.name.trim().slice(0, 120) : (existing?.name ?? id),
        auth: rp.auth !== undefined ? normalizeConnectorAuth(rp.auth) : normalizeConnectorAuth(existing?.auth),
        allowedTokenOrigins,
        secrets: mergeConnectorSecrets(rp.secrets, existing?.secrets),
        createdAt: typeof rp.createdAt === 'string' && rp.createdAt ? rp.createdAt : (existing?.createdAt ?? nowIso),
        updatedAt: typeof rp.updatedAt === 'string' && rp.updatedAt ? rp.updatedAt : nowIso,
      };
      normalizedProfiles.push(mergedProf);
    }
    next.credentialProfiles = normalizedProfiles;
  }

  return next;
}

const DB_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const VALID_DB_DRIVERS = new Set(['sqlite', 'postgres', 'mysql', 'duckdb', 'redis']);

/**
 * Strips raw credentials from a `DbConnection` for safe public / agent display.
 *
 * @param {DbConnection} conn
 * @returns {PublicDbConnection}
 */
export function toPublicDbConnection(conn) {
  const { secrets, ...pub } = conn;
  return {
    ...pub,
    allowMountedFiles: Boolean(pub.allowMountedFiles),
    allowRemoteMcp: Boolean(pub.allowRemoteMcp),
    blockedTables: Array.isArray(pub.blockedTables) ? [...pub.blockedTables] : [],
    blockedKeyPrefixes: Array.isArray(pub.blockedKeyPrefixes) ? [...pub.blockedKeyPrefixes] : [],
    redactedColumns: Array.isArray(pub.redactedColumns) ? [...pub.redactedColumns] : [],
    secretsConfigured: {
      password: Boolean(secrets?.password),
      connectionString: Boolean(secrets?.connectionString),
    },
  };
}

/**
 * Merges a partial `DbSecrets` patch over existing secrets.
 * Empty string clears a field; `undefined` preserves the existing value.
 *
 * @param {unknown} rawPatch
 * @param {DbSecrets | undefined} existing
 * @returns {DbSecrets}
 */
export function mergeDbSecrets(rawPatch, existing) {
  /** @type {DbSecrets} */
  const out = {};
  if (existing?.password) out.password = existing.password;
  if (existing?.connectionString) out.connectionString = existing.connectionString;
  if (!rawPatch || typeof rawPatch !== 'object' || Array.isArray(rawPatch)) return out;
  const p = /** @type {Record<string, unknown>} */ (rawPatch);
  if (p.password !== undefined) {
    const val = typeof p.password === 'string' ? p.password : '';
    if (val) out.password = val.slice(0, 4096);
    else delete out.password;
  }
  if (p.connectionString !== undefined) {
    const val = typeof p.connectionString === 'string' ? p.connectionString.trim() : '';
    if (val) out.connectionString = val.slice(0, 4096);
    else delete out.connectionString;
  }
  return out;
}

const VALID_SSH_SECRET_FIELDS = /** @type {const} */ (['password', 'passphrase', 'privateKey']);

/**
 * Applies a partial or full-replace SSH secrets update for a single host entry.
 *
 * When `opts.merge === true`, preserves existing fields not mentioned in `patch`;
 * setting a field to `null` (or `''` in merge mode) or listing it in `opts.clear`
 * deletes that field. When `opts.merge` is falsy, performs a backward-compatible
 * full replace.
 *
 * @param {Record<string, string> | undefined} existing
 * @param {unknown} patch
 * @param {{ merge?: boolean, clear?: string[] }} [opts]
 * @returns {Record<string, string>}
 */
export function applySshSecretsPatch(existing, patch, opts = {}) {
  const merge = opts?.merge === true;
  /** @type {Record<string, string>} */
  const out = merge && existing && typeof existing === 'object' ? { ...existing } : {};
  if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
    const entry = /** @type {Record<string, unknown>} */ (patch);
    for (const field of VALID_SSH_SECRET_FIELDS) {
      if (entry[field] === null) {
        delete out[field];
      } else if (typeof entry[field] === 'string') {
        if (entry[field]) out[field] = entry[field];
        else if (merge) delete out[field];
      }
    }
  }
  if (Array.isArray(opts?.clear)) {
    for (const field of opts.clear) {
      if (VALID_SSH_SECRET_FIELDS.includes(/** @type {any} */ (field))) {
        delete out[field];
      }
    }
  }
  return out;
}

/**
 * Merges a partial `DbServiceSettings` patch over a base config.
 *
 * @param {unknown} patch
 * @param {DbServiceSettings} base
 * @returns {DbServiceSettings}
 */

/**
 * Merges and validates `AutomationServiceSettings`.
 *
 * @param {unknown} patch
 * @param {AutomationServiceSettings} [base]
 * @returns {AutomationServiceSettings}
 */
export function mergeAutomationSettings(patch, base = DEFAULT_AUTOMATION_SETTINGS) {
  /** @type {AutomationServiceSettings} */
  const next = {
    enabled: typeof base?.enabled === 'boolean' ? base.enabled : DEFAULT_AUTOMATION_SETTINGS.enabled,
    trayEnabled: typeof base?.trayEnabled === 'boolean' ? base.trayEnabled : DEFAULT_AUTOMATION_SETTINGS.trayEnabled,
    readOnly: typeof base?.readOnly === 'boolean' ? base.readOnly : DEFAULT_AUTOMATION_SETTINGS.readOnly,
    toolsetProfile: normalizeToolsetProfile(base?.toolsetProfile, 'full'),
    disabledTools: Array.isArray(base?.disabledTools) ? [...base.disabledTools] : [],
    enableOpenApi:
      typeof base?.enableOpenApi === 'boolean' ? base.enableOpenApi : DEFAULT_AUTOMATION_SETTINGS.enableOpenApi,
  };
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return next;
  const p = /** @type {Record<string, unknown>} */ (patch);
  if (typeof p.enabled === 'boolean') next.enabled = p.enabled;
  if (typeof p.trayEnabled === 'boolean') next.trayEnabled = p.trayEnabled;
  if (typeof p.readOnly === 'boolean') next.readOnly = p.readOnly;
  if (p.toolsetProfile !== undefined)
    next.toolsetProfile = normalizeToolsetProfile(p.toolsetProfile, next.toolsetProfile);
  if (typeof p.enableOpenApi === 'boolean') next.enableOpenApi = p.enableOpenApi;
  if (Array.isArray(p.disabledTools)) {
    next.disabledTools = Array.from(new Set(p.disabledTools.map((t) => String(t).trim()).filter(Boolean)));
  }
  return next;
}

/**
 * @param {unknown} patch
 * @param {DbServiceSettings} base
 * @returns {DbServiceSettings}
 */
export function mergeDbSettings(patch, base) {
  const baseConns = Array.isArray(base?.connections) ? base.connections : [];
  /** @type {DbServiceSettings} */
  const next = {
    enabled: typeof base?.enabled === 'boolean' ? base.enabled : DEFAULT_DB_SETTINGS.enabled,
    trayEnabled: typeof base?.trayEnabled === 'boolean' ? base.trayEnabled : DEFAULT_DB_SETTINGS.trayEnabled,
    readOnly: typeof base?.readOnly === 'boolean' ? base.readOnly : DEFAULT_DB_SETTINGS.readOnly,
    toolsetProfile: normalizeToolsetProfile(base?.toolsetProfile, 'full'),
    disabledTools: Array.isArray(base?.disabledTools) ? [...base.disabledTools] : [],
    enableOpenApi: typeof base?.enableOpenApi === 'boolean' ? base.enableOpenApi : DEFAULT_DB_SETTINGS.enableOpenApi,
    defaultMaxRows:
      typeof base?.defaultMaxRows === 'number' && Number.isFinite(base.defaultMaxRows)
        ? Math.min(1000, Math.max(1, Math.round(base.defaultMaxRows)))
        : DEFAULT_DB_SETTINGS.defaultMaxRows,
    defaultTimeoutMs:
      typeof base?.defaultTimeoutMs === 'number' && Number.isFinite(base.defaultTimeoutMs)
        ? Math.min(30_000, Math.max(1000, Math.round(base.defaultTimeoutMs)))
        : DEFAULT_DB_SETTINGS.defaultTimeoutMs,
    connections: baseConns.map((c) => ({
      ...c,
      allowMountedFiles: Boolean(c.allowMountedFiles),
      blockedTables: Array.isArray(c.blockedTables) ? [...c.blockedTables] : [],
      blockedKeyPrefixes: Array.isArray(c.blockedKeyPrefixes) ? [...c.blockedKeyPrefixes] : [],
      redactedColumns: Array.isArray(c.redactedColumns) ? [...c.redactedColumns] : [],
      secrets: { ...(c.secrets ?? {}) },
    })),
  };

  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return next;
  const p = /** @type {Record<string, unknown>} */ (patch);
  if (typeof p.enabled === 'boolean') next.enabled = p.enabled;
  if (typeof p.trayEnabled === 'boolean') next.trayEnabled = p.trayEnabled;
  if (typeof p.readOnly === 'boolean') next.readOnly = p.readOnly;
  if (p.toolsetProfile !== undefined)
    next.toolsetProfile = normalizeToolsetProfile(p.toolsetProfile, next.toolsetProfile);
  if (typeof p.enableOpenApi === 'boolean') next.enableOpenApi = p.enableOpenApi;
  if (p.disabledTools !== undefined) {
    next.disabledTools = normalizeStringList(p.disabledTools, next.disabledTools);
  }
  if (typeof p.defaultMaxRows === 'number' && Number.isFinite(p.defaultMaxRows)) {
    next.defaultMaxRows = Math.min(1000, Math.max(1, Math.round(p.defaultMaxRows)));
  }
  if (typeof p.defaultTimeoutMs === 'number' && Number.isFinite(p.defaultTimeoutMs)) {
    next.defaultTimeoutMs = Math.min(30_000, Math.max(1000, Math.round(p.defaultTimeoutMs)));
  }

  if (Array.isArray(p.connections)) {
    const existingById = new Map(baseConns.map((c) => [c.id, c]));
    /** @type {DbConnection[]} */
    const normalized = [];
    const seenIds = new Set();
    for (const rawConn of p.connections) {
      if (normalized.length >= 100) break;
      if (!rawConn || typeof rawConn !== 'object' || Array.isArray(rawConn)) continue;
      const rc = /** @type {Record<string, unknown>} */ (rawConn);
      const id = typeof rc.id === 'string' ? rc.id.trim().toLowerCase() : '';
      if (!DB_SLUG_RE.test(id) || seenIds.has(id)) continue;
      seenIds.add(id);
      const existing = existingById.get(id);
      const driver = /** @type {DbDriverKind} */ (
        typeof rc.driver === 'string' && VALID_DB_DRIVERS.has(rc.driver) ? rc.driver : (existing?.driver ?? 'sqlite')
      );
      const defaultPort = driver === 'postgres' ? 5432 : driver === 'mysql' ? 3306 : driver === 'redis' ? 6379 : 0;
      const nowIso = new Date().toISOString();
      /** @type {DbConnection} */
      const mergedConn = {
        id,
        name: typeof rc.name === 'string' && rc.name.trim() ? rc.name.trim().slice(0, 120) : (existing?.name ?? id),
        driver,
        enabled: typeof rc.enabled === 'boolean' ? rc.enabled : (existing?.enabled ?? true),
        filePath: typeof rc.filePath === 'string' ? rc.filePath.trim().slice(0, 2048) : (existing?.filePath ?? ''),
        host: typeof rc.host === 'string' ? rc.host.trim().slice(0, 255) : (existing?.host ?? ''),
        port:
          typeof rc.port === 'number' && Number.isFinite(rc.port) && rc.port >= 0 && rc.port <= 65535
            ? Math.round(rc.port)
            : (existing?.port ?? defaultPort),
        database: typeof rc.database === 'string' ? rc.database.trim().slice(0, 255) : (existing?.database ?? ''),
        username: typeof rc.username === 'string' ? rc.username.trim().slice(0, 255) : (existing?.username ?? ''),
        ssl: typeof rc.ssl === 'boolean' ? rc.ssl : (existing?.ssl ?? false),
        allowWrites: typeof rc.allowWrites === 'boolean' ? rc.allowWrites : (existing?.allowWrites ?? false),
        allowRemoteMcp: typeof rc.allowRemoteMcp === 'boolean' ? rc.allowRemoteMcp : Boolean(existing?.allowRemoteMcp),
        maxRows:
          typeof rc.maxRows === 'number' && Number.isFinite(rc.maxRows)
            ? Math.min(1000, Math.max(1, Math.round(rc.maxRows)))
            : (existing?.maxRows ?? next.defaultMaxRows),
        timeoutMs:
          typeof rc.timeoutMs === 'number' && Number.isFinite(rc.timeoutMs)
            ? Math.min(30_000, Math.max(1000, Math.round(rc.timeoutMs)))
            : (existing?.timeoutMs ?? next.defaultTimeoutMs),
        allowMountedFiles:
          typeof rc.allowMountedFiles === 'boolean' ? rc.allowMountedFiles : Boolean(existing?.allowMountedFiles),
        blockedTables:
          rc.blockedTables !== undefined
            ? normalizeStringList(rc.blockedTables, existing?.blockedTables ?? [])
            : [...(existing?.blockedTables ?? [])],
        blockedKeyPrefixes:
          rc.blockedKeyPrefixes !== undefined
            ? normalizeStringList(rc.blockedKeyPrefixes, existing?.blockedKeyPrefixes ?? [])
            : [...(existing?.blockedKeyPrefixes ?? [])],
        redactedColumns:
          rc.redactedColumns !== undefined
            ? normalizeStringList(rc.redactedColumns, existing?.redactedColumns ?? [])
            : [...(existing?.redactedColumns ?? [])],
        secrets: mergeDbSecrets(rc.secrets, existing?.secrets),
        createdAt: typeof rc.createdAt === 'string' && rc.createdAt ? rc.createdAt : (existing?.createdAt ?? nowIso),
        updatedAt: typeof rc.updatedAt === 'string' && rc.updatedAt ? rc.updatedAt : nowIso,
      };
      normalized.push(mergedConn);
    }
    next.connections = normalized;
  }

  return next;
}

/**
 * Resolves the effective `TaskAgentSettings` for a sub-service, falling back
 * to `services.browser.taskAgent` or top-level defaults if needed.
 *
 * @param {UserSettings} settings
 * @param {string} [serviceId='browser']
 * @returns {TaskAgentSettings}
 */
export function resolveTaskAgentSettings(settings, serviceId = 'browser') {
  const svcMap = /** @type {Record<string, { taskAgent?: TaskAgentSettings } | undefined>} */ (
    settings?.services ?? {}
  );
  const ta = svcMap[serviceId]?.taskAgent;
  if (ta && typeof ta === 'object') {
    return ta;
  }
  if (serviceId === 'browser') {
    return {
      enabled: settings.agentEnabled,
      fallbackEnabled: settings.agentFallbackEnabled,
      maxSteps: settings.agentMaxSteps,
      timeoutMs: settings.agentTimeoutMs,
      llmTimeoutMs: settings.agentLlmTimeoutMs,
      visionFallback: settings.agentVisionFallback,
      localFallbackOrder: settings.agentLocalFallbackOrder,
      cloudFallbackOrder: settings.agentCloudFallbackOrder,
    };
  }
  return DEFAULT_TASK_AGENT_SETTINGS;
}

/**
 * Validates and merges a partial settings object onto a base {@link UserSettings}.
 *
 * @param {Partial<Record<string, unknown>>} patch
 * @param {UserSettings} [base]
 * @returns {UserSettings}
 */
export function mergeUserSettings(patch, base = DEFAULT_USER_SETTINGS) {
  const next = {
    ...base,
    tunnelSecrets: { ...(base.tunnelSecrets ?? {}) },
    tunnel: {
      healthIntervalMs: base.tunnel?.healthIntervalMs ?? 30_000,
      maxConsecutiveFailures: base.tunnel?.maxConsecutiveFailures ?? 3,
    },
    services: {
      browser: {
        ...(base.services?.browser ?? DEFAULT_USER_SETTINGS.services.browser),
        disabledTools: [...(base.services?.browser?.disabledTools ?? [])],
        taskAgent: mergeTaskAgentSettings(base.services?.browser?.taskAgent, {
          enabled: base.agentEnabled,
          fallbackEnabled: base.agentFallbackEnabled,
          maxSteps: base.agentMaxSteps,
          timeoutMs: base.agentTimeoutMs,
          llmTimeoutMs: base.agentLlmTimeoutMs,
          visionFallback: base.agentVisionFallback,
          localFallbackOrder: base.agentLocalFallbackOrder,
          cloudFallbackOrder: base.agentCloudFallbackOrder,
        }),
      },
      folder: {
        ...(base.services?.folder ?? DEFAULT_USER_SETTINGS.services.folder),
        mounts: [...(base.services?.folder?.mounts ?? [])].map((m) => ({
          ...m,
          ...(Array.isArray(m.skill_paths)
            ? { skill_paths: m.skill_paths.filter((s) => typeof s === 'string' && s.trim() && !/[\r\n\0]/.test(s)) }
            : {}),
        })),
        presets: [...(base.services?.folder?.presets ?? [])].map((p) => ({
          ...p,
          args: [...(p.args ?? [])],
          ...(Array.isArray(p.steps) ? { steps: p.steps.map((s) => ({ ...s, args: [...(s.args ?? [])] })) } : {}),
        })),
        disabledTools: [...(base.services?.folder?.disabledTools ?? [])],
        taskAgent: mergeTaskAgentSettings(base.services?.folder?.taskAgent, DEFAULT_TASK_AGENT_SETTINGS),
        semanticSearch: mergeFolderSemanticSearchSettings(
          base.services?.folder?.semanticSearch,
          DEFAULT_FOLDER_SEMANTIC_SEARCH_SETTINGS
        ),
      },
      terminal: {
        ...DEFAULT_USER_SETTINGS.services.terminal,
        ...(base.services?.terminal ?? {}),
        allowedShells: [...(base.services?.terminal?.allowedShells ?? [])],
        presets: [...(base.services?.terminal?.presets ?? [])].map((p) => ({
          ...p,
          args: [...(p.args ?? [])],
          ...(Array.isArray(p.steps) ? { steps: p.steps.map((s) => ({ ...s, args: [...(s.args ?? [])] })) } : {}),
        })),
        disabledTools: [...(base.services?.terminal?.disabledTools ?? [])],
        taskAgent: mergeTaskAgentSettings(base.services?.terminal?.taskAgent, DEFAULT_TASK_AGENT_SETTINGS),
      },
      desktop: {
        ...DEFAULT_USER_SETTINGS.services.desktop,
        ...(base.services?.desktop ?? {}),
        disabledTools: [...(base.services?.desktop?.disabledTools ?? [])],
        taskAgent: mergeTaskAgentSettings(base.services?.desktop?.taskAgent, DEFAULT_TASK_AGENT_SETTINGS),
        meshcentral: mergeMeshCentralSettings(base.services?.desktop?.meshcentral, DEFAULT_MESHCENTRAL_SETTINGS),
      },
      download: mergeDownloadSettings(base.services?.download, DEFAULT_DOWNLOAD_SETTINGS),
      connector: mergeConnectorSettings(base.services?.connector, DEFAULT_CONNECTOR_SETTINGS),
      db: mergeDbSettings(base.services?.db, DEFAULT_DB_SETTINGS),
      automation: mergeAutomationSettings(base.services?.automation, DEFAULT_AUTOMATION_SETTINGS),
      agents: {
        ...DEFAULT_AGENTS_SETTINGS,
        .../** @type {any} */ (base.services?.agents ?? {}),
      },
      ssh: {
        ...DEFAULT_SSH_SETTINGS,
        .../** @type {any} */ (base.services?.ssh ?? {}),
        hosts: Array.isArray(/** @type {any} */ (base.services)?.ssh?.hosts)
          ? [.../** @type {any} */ (base.services).ssh.hosts]
          : [],
        groups:
          /** @type {any} */ (base.services)?.ssh?.groups &&
          typeof (/** @type {any} */ (base.services).ssh.groups) === 'object'
            ? { .../** @type {any} */ (base.services).ssh.groups }
            : {},
        knownHostKeys:
          /** @type {any} */ (base.services)?.ssh?.knownHostKeys &&
          typeof (/** @type {any} */ (base.services).ssh.knownHostKeys) === 'object'
            ? { .../** @type {any} */ (base.services).ssh.knownHostKeys }
            : {},
        disabledTools: Array.isArray(/** @type {any} */ (base.services)?.ssh?.disabledTools)
          ? [.../** @type {any} */ (base.services).ssh.disabledTools]
          : [],
      },
    },
    blockedDomains: [...base.blockedDomains],
    allowedDomains: [...base.allowedDomains],
    adBlockBypassDomains: [...base.adBlockBypassDomains],
    approvalTools: [...base.approvalTools],
    agentDisabledProviders: [...base.agentDisabledProviders],
    agentLocalModels: { ...base.agentLocalModels },
    agentSecrets: { ...(base.agentSecrets ?? {}) },
    sshSecrets: { .../** @type {any} */ (base.sshSecrets ?? {}) },
    agentLocalFallbackOrder: [...base.agentLocalFallbackOrder],
    agentCloudFallbackOrder: [...base.agentCloudFallbackOrder],
    dashboardCollapsedSections: { ...base.dashboardCollapsedSections },
    dashboardAdvancedMode: Boolean(base.dashboardAdvancedMode),
    dashboardSetupDismissedPages: { ...(base.dashboardSetupDismissedPages ?? {}) },
    dashboardSetupSteps: { ...base.dashboardSetupSteps },
  };

  if (!patch || typeof patch !== 'object') {
    return next;
  }

  if (typeof patch.funnelEnabled === 'boolean') next.funnelEnabled = patch.funnelEnabled;
  if (typeof patch.linkMode === 'string' && VALID_LINK_MODES.has(patch.linkMode)) {
    next.linkMode = /** @type {LinkMode} */ (patch.linkMode);
  }
  if (typeof patch.tunnelProvider === 'string' && VALID_TUNNEL_PROVIDERS.has(patch.tunnelProvider)) {
    next.tunnelProvider = /** @type {TunnelProviderId} */ (patch.tunnelProvider);
  }
  if (typeof patch.cloudflareHostname === 'string') {
    const host = patch.cloudflareHostname
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/+$/, '');
    if (!/[\s\r\n\0]/.test(host)) {
      next.cloudflareHostname = host.slice(0, 253);
    }
  }
  if (patch.tunnelSecrets && typeof patch.tunnelSecrets === 'object' && !Array.isArray(patch.tunnelSecrets)) {
    const tsPatch = /** @type {Record<string, unknown>} */ (patch.tunnelSecrets);
    const mergedTs = { ...(next.tunnelSecrets ?? {}) };
    if (tsPatch.cloudflareToken === null || tsPatch.cloudflareToken === '') {
      delete mergedTs.cloudflareToken;
    } else if (typeof tsPatch.cloudflareToken === 'string') {
      const tok = tsPatch.cloudflareToken.trim();
      if (tok && !/[\r\n\0]/.test(tok)) {
        mergedTs.cloudflareToken = tok;
      } else if (!tok) {
        delete mergedTs.cloudflareToken;
      }
    }
    next.tunnelSecrets = mergedTs;
  }
  if (patch.tunnel && typeof patch.tunnel === 'object' && !Array.isArray(patch.tunnel)) {
    const tPatch = /** @type {Record<string, unknown>} */ (patch.tunnel);
    const mergedT = { ...(next.tunnel ?? { healthIntervalMs: 30_000, maxConsecutiveFailures: 3 }) };
    if (typeof tPatch.healthIntervalMs === 'number' && Number.isFinite(tPatch.healthIntervalMs)) {
      mergedT.healthIntervalMs = Math.max(0, Math.round(tPatch.healthIntervalMs));
    }
    if (typeof tPatch.maxConsecutiveFailures === 'number' && Number.isFinite(tPatch.maxConsecutiveFailures)) {
      mergedT.maxConsecutiveFailures = Math.min(20, Math.max(1, Math.round(tPatch.maxConsecutiveFailures)));
    }
    next.tunnel = mergedT;
  }
  if (patch.services && typeof patch.services === 'object' && !Array.isArray(patch.services)) {
    const svcPatch = /** @type {Record<string, unknown>} */ (patch.services);
    if (svcPatch.browser && typeof svcPatch.browser === 'object' && !Array.isArray(svcPatch.browser)) {
      const bp = /** @type {Record<string, unknown>} */ (svcPatch.browser);
      if (typeof bp.enabled === 'boolean') next.services.browser.enabled = bp.enabled;
      if (typeof bp.trayEnabled === 'boolean') next.services.browser.trayEnabled = bp.trayEnabled;
      if (typeof bp.readOnly === 'boolean') next.services.browser.readOnly = bp.readOnly;
      if (bp.toolsetProfile !== undefined) {
        next.services.browser.toolsetProfile = normalizeToolsetProfile(
          bp.toolsetProfile,
          next.services.browser.toolsetProfile
        );
      }
      if (typeof bp.enableOpenApi === 'boolean') next.services.browser.enableOpenApi = bp.enableOpenApi;
      if (bp.capabilities && typeof bp.capabilities === 'object' && !Array.isArray(bp.capabilities)) {
        const cp = /** @type {Record<string, unknown>} */ (bp.capabilities);
        const curCaps = next.services.browser.capabilities ?? {
          inspect: true,
          interact: true,
          eval: false,
          storageWrite: false,
          upload: false,
          allTabs: false,
        };
        const mergedCaps = { ...curCaps };
        if (typeof cp.inspect === 'boolean') mergedCaps.inspect = cp.inspect;
        if (typeof cp.interact === 'boolean') mergedCaps.interact = cp.interact;
        if (typeof cp.eval === 'boolean') mergedCaps.eval = cp.eval;
        if (typeof cp.storageWrite === 'boolean') mergedCaps.storageWrite = cp.storageWrite;
        if (typeof cp.upload === 'boolean') mergedCaps.upload = cp.upload;
        if (typeof cp.allTabs === 'boolean') mergedCaps.allTabs = cp.allTabs;
        next.services.browser.capabilities = mergedCaps;
      }
      if (
        typeof bp.maxSessions === 'number' &&
        Number.isInteger(bp.maxSessions) &&
        bp.maxSessions >= 1 &&
        bp.maxSessions <= 50
      ) {
        next.services.browser.maxSessions = bp.maxSessions;
      }
      if (bp.uploadAllowlistDirs !== undefined) {
        next.services.browser.uploadAllowlistDirs = normalizeStringList(
          bp.uploadAllowlistDirs,
          next.services.browser.uploadAllowlistDirs ?? []
        );
      }
      if (bp.disabledTools !== undefined) {
        next.services.browser.disabledTools = normalizeStringList(
          bp.disabledTools,
          next.services.browser.disabledTools
        );
      }
      if (bp.taskAgent && typeof bp.taskAgent === 'object' && !Array.isArray(bp.taskAgent)) {
        next.services.browser.taskAgent = mergeTaskAgentSettings(bp.taskAgent, next.services.browser.taskAgent);
      }
    }
    if (svcPatch.folder && typeof svcPatch.folder === 'object' && !Array.isArray(svcPatch.folder)) {
      const fp = /** @type {Record<string, unknown>} */ (svcPatch.folder);
      if (typeof fp.enabled === 'boolean') next.services.folder.enabled = fp.enabled;
      if (typeof fp.trayEnabled === 'boolean') next.services.folder.trayEnabled = fp.trayEnabled;
      if (typeof fp.readOnly === 'boolean') next.services.folder.readOnly = fp.readOnly;
      if (fp.toolsetProfile !== undefined) {
        next.services.folder.toolsetProfile = normalizeToolsetProfile(
          fp.toolsetProfile,
          next.services.folder.toolsetProfile
        );
      }
      if (typeof fp.enableOpenApi === 'boolean') next.services.folder.enableOpenApi = fp.enableOpenApi;
      if (typeof fp.secretGuardEnabled === 'boolean') next.services.folder.secretGuardEnabled = fp.secretGuardEnabled;
      if (typeof fp.requireWriteApproval === 'boolean') {
        next.services.folder.requireWriteApproval = fp.requireWriteApproval;
      }
      if (typeof fp.shellEnabled === 'boolean') next.services.folder.shellEnabled = fp.shellEnabled;
      if (Array.isArray(fp.mounts)) {
        /** @type {FolderMountSetting[]} */
        const normalizedMounts = [];
        for (const item of fp.mounts) {
          if (!item || typeof item !== 'object') continue;
          const m = /** @type {Record<string, unknown>} */ (item);
          const name = typeof m.name === 'string' ? m.name.trim() : '';
          const mPath = typeof m.path === 'string' ? m.path.trim() : '';
          if (name && mPath && !/[\r\n\0]/.test(mPath)) {
            const rawSkills = Array.isArray(m.skill_paths) ? m.skill_paths : undefined;
            const skillPaths = rawSkills
              ? [
                  ...new Set(
                    rawSkills
                      .map((s) => (typeof s === 'string' ? s.trim() : ''))
                      .filter((s) => s && !/[\r\n\0]/.test(s))
                  ),
                ]
              : undefined;
            normalizedMounts.push({
              name: name.slice(0, 64),
              path: mPath,
              readOnly: Boolean(m.readOnly),
              ...(typeof m.allowRemoteMcp === 'boolean' ? { allowRemoteMcp: m.allowRemoteMcp } : {}),
              ...(skillPaths !== undefined ? { skill_paths: skillPaths } : {}),
            });
          }
        }
        next.services.folder.mounts = normalizedMounts;
      }
      if (Array.isArray(fp.presets)) {
        /** @type {FolderPresetSetting[]} */
        const normalizedPresets = [];
        for (const item of fp.presets) {
          if (!item || typeof item !== 'object') continue;
          const p = /** @type {Record<string, unknown>} */ (item);
          const name = typeof p.name === 'string' ? p.name.trim() : '';
          const cmd = typeof p.command === 'string' ? p.command.trim() : '';
          const args = Array.isArray(p.args)
            ? p.args.filter((a) => typeof a === 'string').map((/** @type {unknown} */ a) => String(a))
            : [];
          if (name && cmd && !/[\r\n\0]/.test(cmd)) {
            /** @type {FolderPresetSetting} */
            const preset = { name: name.slice(0, 64), command: cmd, args };
            if (Array.isArray(p.steps) && p.steps.length > 0) {
              const steps = p.steps
                .filter(
                  (s) =>
                    s &&
                    typeof s === 'object' &&
                    typeof s.command === 'string' &&
                    s.command.trim() &&
                    !/[\r\n\0]/.test(s.command)
                )
                .slice(0, 20)
                .map((s) => ({
                  command: String(s.command).trim(),
                  args: Array.isArray(s.args) ? s.args.map((/** @type {unknown} */ a) => String(a)) : [],
                  ...(s.continueOnError === true ? { continueOnError: true } : {}),
                }));
              if (steps.length > 0) preset.steps = steps;
            }
            if (typeof p.timeoutMs === 'number' && Number.isFinite(p.timeoutMs)) {
              preset.timeoutMs = Math.min(120_000, Math.max(1_000, Math.round(p.timeoutMs)));
            }
            if (typeof p.cwd === 'string' && p.cwd.trim()) preset.cwd = p.cwd.trim();
            if (typeof p.mountName === 'string' && p.mountName.trim()) preset.mountName = p.mountName.trim();
            normalizedPresets.push(preset);
          }
        }
        next.services.folder.presets = normalizedPresets;
      }
      if (fp.disabledTools !== undefined) {
        next.services.folder.disabledTools = normalizeStringList(fp.disabledTools, next.services.folder.disabledTools);
      }
      if (fp.taskAgent && typeof fp.taskAgent === 'object' && !Array.isArray(fp.taskAgent)) {
        next.services.folder.taskAgent = mergeTaskAgentSettings(fp.taskAgent, next.services.folder.taskAgent);
      }
      if (fp.semanticSearch && typeof fp.semanticSearch === 'object' && !Array.isArray(fp.semanticSearch)) {
        next.services.folder.semanticSearch = mergeFolderSemanticSearchSettings(
          fp.semanticSearch,
          next.services.folder.semanticSearch
        );
      }
    }
    if (svcPatch.terminal && typeof svcPatch.terminal === 'object' && !Array.isArray(svcPatch.terminal)) {
      const tp = /** @type {Record<string, unknown>} */ (svcPatch.terminal);
      if (typeof tp.enabled === 'boolean') next.services.terminal.enabled = tp.enabled;
      if (typeof tp.trayEnabled === 'boolean') next.services.terminal.trayEnabled = tp.trayEnabled;
      if (typeof tp.readOnly === 'boolean') next.services.terminal.readOnly = tp.readOnly;
      if (tp.toolsetProfile !== undefined) {
        next.services.terminal.toolsetProfile = normalizeToolsetProfile(
          tp.toolsetProfile,
          next.services.terminal.toolsetProfile
        );
      }
      if (typeof tp.enableOpenApi === 'boolean') next.services.terminal.enableOpenApi = tp.enableOpenApi;
      if (typeof tp.approvalRequired === 'boolean') next.services.terminal.approvalRequired = tp.approvalRequired;
      if (typeof tp.allowElevated === 'boolean') next.services.terminal.allowElevated = tp.allowElevated;
      if (typeof tp.persistSessionsAcrossRestarts === 'boolean') {
        next.services.terminal.persistSessionsAcrossRestarts = tp.persistSessionsAcrossRestarts;
      }
      if (typeof tp.maxSessions === 'number' && Number.isFinite(tp.maxSessions)) {
        next.services.terminal.maxSessions = Math.min(32, Math.max(1, Math.round(tp.maxSessions)));
      }
      if (typeof tp.idleTimeoutMs === 'number' && Number.isFinite(tp.idleTimeoutMs)) {
        next.services.terminal.idleTimeoutMs = Math.max(10_000, Math.round(tp.idleTimeoutMs));
      }
      if (tp.allowedShells !== undefined) {
        next.services.terminal.allowedShells = normalizeStringList(
          tp.allowedShells,
          next.services.terminal.allowedShells
        );
      }
      if (Array.isArray(tp.presets)) {
        /** @type {TerminalPresetSetting[]} */
        const normalizedTerminalPresets = [];
        for (const item of tp.presets) {
          if (!item || typeof item !== 'object') continue;
          const p = /** @type {Record<string, unknown>} */ (item);
          const name = typeof p.name === 'string' ? p.name.trim() : '';
          const cmd = typeof p.command === 'string' ? p.command.trim() : '';
          const args = Array.isArray(p.args)
            ? p.args.filter((a) => typeof a === 'string').map((/** @type {unknown} */ a) => String(a))
            : [];
          if (name && cmd && !/[\r\n\0]/.test(cmd)) {
            /** @type {TerminalPresetSetting} */
            const preset = { name: name.slice(0, 64), command: cmd, args };
            if (Array.isArray(p.steps) && p.steps.length > 0) {
              const steps = p.steps
                .filter(
                  (s) =>
                    s &&
                    typeof s === 'object' &&
                    typeof s.command === 'string' &&
                    s.command.trim() &&
                    !/[\r\n\0]/.test(s.command)
                )
                .slice(0, 20)
                .map((s) => ({
                  command: String(s.command).trim(),
                  args: Array.isArray(s.args) ? s.args.map((/** @type {unknown} */ a) => String(a)) : [],
                  ...(s.continueOnError === true ? { continueOnError: true } : {}),
                }));
              if (steps.length > 0) preset.steps = steps;
            }
            if (typeof p.cwd === 'string' && p.cwd.trim()) preset.cwd = p.cwd.trim();
            if (typeof p.timeoutMs === 'number' && Number.isFinite(p.timeoutMs)) {
              preset.timeoutMs = Math.min(120_000, Math.max(1_000, Math.round(p.timeoutMs)));
            }
            normalizedTerminalPresets.push(preset);
          }
        }
        next.services.terminal.presets = normalizedTerminalPresets;
      }
      if (tp.disabledTools !== undefined) {
        next.services.terminal.disabledTools = normalizeStringList(
          tp.disabledTools,
          next.services.terminal.disabledTools
        );
      }
      if (tp.taskAgent && typeof tp.taskAgent === 'object' && !Array.isArray(tp.taskAgent)) {
        next.services.terminal.taskAgent = mergeTaskAgentSettings(tp.taskAgent, next.services.terminal.taskAgent);
      }
    }
    if (svcPatch.desktop && typeof svcPatch.desktop === 'object' && !Array.isArray(svcPatch.desktop)) {
      const dp = /** @type {Record<string, unknown>} */ (svcPatch.desktop);
      if (typeof dp.enabled === 'boolean') next.services.desktop.enabled = dp.enabled;
      if (typeof dp.trayEnabled === 'boolean') next.services.desktop.trayEnabled = dp.trayEnabled;
      if (typeof dp.readOnly === 'boolean') next.services.desktop.readOnly = dp.readOnly;
      if (dp.toolsetProfile !== undefined) {
        next.services.desktop.toolsetProfile = normalizeToolsetProfile(
          dp.toolsetProfile,
          next.services.desktop.toolsetProfile
        );
      }
      if (typeof dp.enableOpenApi === 'boolean') next.services.desktop.enableOpenApi = dp.enableOpenApi;
      if (typeof dp.allowScreenCapture === 'boolean') next.services.desktop.allowScreenCapture = dp.allowScreenCapture;
      if (typeof dp.allowClipboardWrite === 'boolean')
        next.services.desktop.allowClipboardWrite = dp.allowClipboardWrite;
      if (typeof dp.allowDesktopInput === 'boolean') next.services.desktop.allowDesktopInput = dp.allowDesktopInput;
      if (typeof dp.hudOverlayEnabled === 'boolean') next.services.desktop.hudOverlayEnabled = dp.hudOverlayEnabled;
      if (typeof dp.cornerFailsafeEnabled === 'boolean') {
        next.services.desktop.cornerFailsafeEnabled = dp.cornerFailsafeEnabled;
      }
      if (typeof dp.escapeKillSwitchEnabled === 'boolean') {
        next.services.desktop.escapeKillSwitchEnabled = dp.escapeKillSwitchEnabled;
      }
      if (typeof dp.blockAltF4 === 'boolean') next.services.desktop.blockAltF4 = dp.blockAltF4;
      if (typeof dp.coDrivePauseOnHuman === 'boolean') {
        next.services.desktop.coDrivePauseOnHuman = dp.coDrivePauseOnHuman;
      }
      if (typeof dp.allowWaylandInput === 'boolean') {
        next.services.desktop.allowWaylandInput = dp.allowWaylandInput;
      }
      if (typeof dp.preferWaylandInput === 'boolean') {
        next.services.desktop.preferWaylandInput = dp.preferWaylandInput;
      }
      if (typeof dp.coDriveResumeIdleSecs === 'number' && Number.isFinite(dp.coDriveResumeIdleSecs)) {
        next.services.desktop.coDriveResumeIdleSecs = Math.min(60, Math.max(3, Math.round(dp.coDriveResumeIdleSecs)));
      }
      if (typeof dp.coDriveMaxPauseSecs === 'number' && Number.isFinite(dp.coDriveMaxPauseSecs)) {
        next.services.desktop.coDriveMaxPauseSecs = Math.min(300, Math.max(15, Math.round(dp.coDriveMaxPauseSecs)));
      }
      if (typeof dp.maxInputActionsPerMinute === 'number' && Number.isFinite(dp.maxInputActionsPerMinute)) {
        next.services.desktop.maxInputActionsPerMinute = Math.min(
          1000,
          Math.max(10, Math.round(dp.maxInputActionsPerMinute))
        );
      }
      if (typeof dp.allowElevated === 'boolean') next.services.desktop.allowElevated = dp.allowElevated;
      if (typeof dp.maxImageWidth === 'number' && Number.isFinite(dp.maxImageWidth)) {
        next.services.desktop.maxImageWidth = Math.min(3840, Math.max(320, Math.round(dp.maxImageWidth)));
      }
      if (typeof dp.imageQuality === 'number' && Number.isFinite(dp.imageQuality)) {
        next.services.desktop.imageQuality = Math.min(100, Math.max(20, Math.round(dp.imageQuality)));
      }
      if (dp.disabledTools !== undefined) {
        next.services.desktop.disabledTools = normalizeStringList(
          dp.disabledTools,
          next.services.desktop.disabledTools
        );
      }
      if (dp.taskAgent && typeof dp.taskAgent === 'object' && !Array.isArray(dp.taskAgent)) {
        next.services.desktop.taskAgent = mergeTaskAgentSettings(dp.taskAgent, next.services.desktop.taskAgent);
      }
      if (dp.meshcentral && typeof dp.meshcentral === 'object' && !Array.isArray(dp.meshcentral)) {
        next.services.desktop.meshcentral = mergeMeshCentralSettings(dp.meshcentral, next.services.desktop.meshcentral);
      }
    }
    if (svcPatch.download && typeof svcPatch.download === 'object' && !Array.isArray(svcPatch.download)) {
      next.services.download = mergeDownloadSettings(svcPatch.download, next.services.download);
    }
    if (svcPatch.connector && typeof svcPatch.connector === 'object' && !Array.isArray(svcPatch.connector)) {
      next.services.connector = mergeConnectorSettings(svcPatch.connector, next.services.connector);
    }
    if (svcPatch.db && typeof svcPatch.db === 'object' && !Array.isArray(svcPatch.db)) {
      next.services.db = mergeDbSettings(svcPatch.db, next.services.db);
    }
    if (svcPatch.automation && typeof svcPatch.automation === 'object') {
      next.services.automation = mergeAutomationSettings(svcPatch.automation, next.services.automation);
    }
    if (svcPatch.ssh && typeof svcPatch.ssh === 'object' && !Array.isArray(svcPatch.ssh)) {
      const sp = /** @type {Record<string, unknown>} */ (svcPatch.ssh);
      const sshNext = /** @type {Record<string, any>} */ (next.services.ssh ?? { ...DEFAULT_SSH_SETTINGS });
      if (typeof sp.enabled === 'boolean') sshNext.enabled = sp.enabled;
      if (typeof sp.trayEnabled === 'boolean') sshNext.trayEnabled = sp.trayEnabled;
      if (typeof sp.readOnly === 'boolean') sshNext.readOnly = sp.readOnly;
      if (sp.toolsetProfile !== undefined) {
        sshNext.toolsetProfile = normalizeToolsetProfile(sp.toolsetProfile, sshNext.toolsetProfile);
      }
      if (typeof sp.enableOpenApi === 'boolean') sshNext.enableOpenApi = sp.enableOpenApi;
      if (typeof sp.allowAiCommands === 'boolean') sshNext.allowAiCommands = sp.allowAiCommands;
      if (typeof sp.allowAiFiles === 'boolean') sshNext.allowAiFiles = sp.allowAiFiles;
      if (typeof sp.defaultTimeoutMs === 'number' && Number.isFinite(sp.defaultTimeoutMs)) {
        sshNext.defaultTimeoutMs = Math.min(300_000, Math.max(1_000, Math.round(sp.defaultTimeoutMs)));
      }
      if (typeof sp.maxOutputBytes === 'number' && Number.isFinite(sp.maxOutputBytes)) {
        sshNext.maxOutputBytes = Math.min(10_485_760, Math.max(1_024, Math.round(sp.maxOutputBytes)));
      }
      if (sp.disabledTools !== undefined) {
        sshNext.disabledTools = normalizeStringList(sp.disabledTools, sshNext.disabledTools ?? []);
      }
      if (Array.isArray(sp.hosts)) {
        sshNext.hosts = sp.hosts
          .filter((h) => h && typeof h === 'object' && !Array.isArray(h))
          .map((h) => structuredClone(h));
      }
      if (sp.groups && typeof sp.groups === 'object' && !Array.isArray(sp.groups)) {
        sshNext.groups = structuredClone(sp.groups);
      }
      if (sp.knownHostKeys && typeof sp.knownHostKeys === 'object' && !Array.isArray(sp.knownHostKeys)) {
        sshNext.knownHostKeys = structuredClone(sp.knownHostKeys);
      }
      next.services.ssh = sshNext;
    }
    if (svcPatch.agents && typeof svcPatch.agents === 'object' && !Array.isArray(svcPatch.agents)) {
      const ap = /** @type {Record<string, unknown>} */ (svcPatch.agents);
      const agentsNext = /** @type {Record<string, any>} */ ({
        ...DEFAULT_AGENTS_SETTINGS,
        ...(next.services.agents ?? {}),
        disabledTools: Array.isArray(next.services.agents?.disabledTools)
          ? [...next.services.agents.disabledTools]
          : [...DEFAULT_AGENTS_SETTINGS.disabledTools],
      });
      if (typeof ap.enabled === 'boolean') agentsNext.enabled = ap.enabled;
      if (typeof ap.trayEnabled === 'boolean') agentsNext.trayEnabled = ap.trayEnabled;
      if (typeof ap.readOnly === 'boolean') agentsNext.readOnly = ap.readOnly;
      if (ap.toolsetProfile !== undefined) {
        agentsNext.toolsetProfile = normalizeToolsetProfile(ap.toolsetProfile, agentsNext.toolsetProfile);
      }
      if (typeof ap.enableOpenApi === 'boolean') agentsNext.enableOpenApi = ap.enableOpenApi;
      if (typeof ap.allowRepoProfiles === 'boolean') agentsNext.allowRepoProfiles = ap.allowRepoProfiles;
      if (typeof ap.maxConcurrentRuns === 'number' && Number.isFinite(ap.maxConcurrentRuns)) {
        agentsNext.maxConcurrentRuns = Math.min(16, Math.max(1, Math.round(ap.maxConcurrentRuns)));
      }
      if (ap.disabledTools !== undefined) {
        agentsNext.disabledTools = normalizeStringList(ap.disabledTools, agentsNext.disabledTools ?? []);
      }
      next.services.agents = agentsNext;
    }
  }
  if (typeof patch.browserMode === 'string' && VALID_BROWSER_MODES.has(patch.browserMode)) {
    next.browserMode = /** @type {'extension' | 'isolated' | 'profile' | 'cdp'} */ (patch.browserMode);
  }
  if (typeof patch.browserEngine === 'string') {
    const eng = patch.browserEngine.trim().toLowerCase();
    if (VALID_BROWSER_ENGINES.has(eng)) {
      next.browserEngine = /** @type {'chrome' | 'chromium' | 'msedge' | 'firefox' | 'webkit'} */ (eng);
    }
  }
  if (patch.cdpEndpoint === null) {
    next.cdpEndpoint = null;
  } else if (typeof patch.cdpEndpoint === 'string') {
    const trimmed = patch.cdpEndpoint.trim();
    next.cdpEndpoint = trimmed || null;
  }
  if (typeof patch.allowRemoteCdp === 'boolean') {
    next.allowRemoteCdp = patch.allowRemoteCdp;
  }
  if (patch.headlessCdpEndpoint === null) {
    next.headlessCdpEndpoint = null;
  } else if (typeof patch.headlessCdpEndpoint === 'string') {
    const trimmed = patch.headlessCdpEndpoint.trim();
    if (!trimmed) {
      next.headlessCdpEndpoint = null;
    } else if (/^(?:unix|ws\+unix):\/\//i.test(trimmed)) {
      if (trimmed.includes('..') || trimmed.includes('\0')) {
        throw new Error('headlessCdpEndpoint Unix socket path must not contain path traversal or null bytes.');
      }
      next.headlessCdpEndpoint = trimmed;
    } else {
      let parsedCdp;
      try {
        parsedCdp = new URL(trimmed);
      } catch {
        throw new Error(`Invalid headlessCdpEndpoint URL: "${trimmed}"`);
      }
      if (!['http:', 'https:', 'ws:', 'wss:'].includes(parsedCdp.protocol)) {
        throw new Error(`Unsupported headlessCdpEndpoint protocol "${parsedCdp.protocol}".`);
      }
      if (parsedCdp.username || parsedCdp.password) {
        throw new Error('headlessCdpEndpoint must not contain embedded credentials.');
      }
      const host = parsedCdp.hostname.toLowerCase();
      if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1' && host !== '[::1]') {
        throw new Error(`headlessCdpEndpoint must target loopback (127.0.0.1, localhost, or ::1); got "${host}".`);
      }
      next.headlessCdpEndpoint = trimmed;
    }
  }
  if (typeof patch.browserProfileName === 'string') {
    const pn = patch.browserProfileName.trim().toLowerCase();
    if (VALID_PROFILE_NAME_RE.test(pn)) {
      next.browserProfileName = pn;
    }
  }
  if (typeof patch.stealthPreset === 'string' && VALID_STEALTH_PRESETS.has(patch.stealthPreset)) {
    next.stealthPreset = /** @type {'standard' | 'reduced-fingerprint'} */ (patch.stealthPreset);
  }
  if (patch.storageStateName === null) {
    next.storageStateName = null;
  } else if (typeof patch.storageStateName === 'string') {
    const sn = patch.storageStateName.trim().toLowerCase();
    if (!sn) {
      next.storageStateName = null;
    } else if (VALID_PROFILE_NAME_RE.test(sn)) {
      next.storageStateName = sn;
    }
  }
  if (typeof patch.headless === 'boolean') next.headless = patch.headless;
  if (typeof patch.sharedBrowserContext === 'boolean') next.sharedBrowserContext = patch.sharedBrowserContext;
  if (typeof patch.readOnlyMode === 'boolean') next.readOnlyMode = patch.readOnlyMode;
  if (typeof patch.enforceRemoteTargetOptIn === 'boolean') {
    next.enforceRemoteTargetOptIn = patch.enforceRemoteTargetOptIn;
  }
  if (typeof patch.authCooldownMs === 'number' && Number.isFinite(patch.authCooldownMs)) {
    next.authCooldownMs = Math.min(3_600_000, Math.max(60_000, Math.round(patch.authCooldownMs)));
  }
  if (typeof patch.blockInternalUrls === 'boolean') next.blockInternalUrls = patch.blockInternalUrls;
  if (patch.blockedDomains !== undefined) {
    next.blockedDomains = normalizeStringList(patch.blockedDomains, next.blockedDomains);
  }
  if (patch.allowedDomains !== undefined) {
    next.allowedDomains = normalizeStringList(patch.allowedDomains, next.allowedDomains);
  }
  if (typeof patch.blockAdsAndTrackers === 'boolean') next.blockAdsAndTrackers = patch.blockAdsAndTrackers;
  if (typeof patch.blockHeavyResourcesInTextMode === 'boolean') {
    next.blockHeavyResourcesInTextMode = patch.blockHeavyResourcesInTextMode;
  }
  if (patch.adBlockBypassDomains !== undefined) {
    next.adBlockBypassDomains = normalizeStringList(patch.adBlockBypassDomains, next.adBlockBypassDomains);
  }
  if (typeof patch.approvalEnabled === 'boolean') next.approvalEnabled = patch.approvalEnabled;
  if (patch.approvalTools !== undefined) {
    next.approvalTools = normalizeStringList(patch.approvalTools, next.approvalTools);
  }
  if (
    typeof patch.approvalTimeoutMs === 'number' &&
    Number.isFinite(patch.approvalTimeoutMs) &&
    patch.approvalTimeoutMs >= 5_000 &&
    patch.approvalTimeoutMs <= 600_000
  ) {
    next.approvalTimeoutMs = Math.round(patch.approvalTimeoutMs);
  }
  if (typeof patch.autoRestartPlaywright === 'boolean') next.autoRestartPlaywright = patch.autoRestartPlaywright;
  if (
    typeof patch.auditRetentionDays === 'number' &&
    Number.isInteger(patch.auditRetentionDays) &&
    patch.auditRetentionDays >= 1 &&
    patch.auditRetentionDays <= 365
  ) {
    next.auditRetentionDays = patch.auditRetentionDays;
  }
  if (typeof patch.screenshotOptimize === 'boolean') next.screenshotOptimize = patch.screenshotOptimize;
  if (typeof patch.stripHiddenText === 'boolean') next.stripHiddenText = patch.stripHiddenText;
  if (typeof patch.screenshotFormat === 'string' && VALID_SCREENSHOT_FORMATS.has(patch.screenshotFormat)) {
    next.screenshotFormat = /** @type {'jpeg' | 'webp' | 'png'} */ (patch.screenshotFormat);
  }
  if (
    typeof patch.screenshotMaxWidth === 'number' &&
    Number.isFinite(patch.screenshotMaxWidth) &&
    patch.screenshotMaxWidth >= 320 &&
    patch.screenshotMaxWidth <= 4096
  ) {
    next.screenshotMaxWidth = Math.round(patch.screenshotMaxWidth);
  }
  if (
    typeof patch.screenshotQuality === 'number' &&
    Number.isFinite(patch.screenshotQuality) &&
    patch.screenshotQuality >= 20 &&
    patch.screenshotQuality <= 100
  ) {
    next.screenshotQuality = Math.round(patch.screenshotQuality);
  }
  if (typeof patch.sessionRecovery === 'boolean') next.sessionRecovery = patch.sessionRecovery;
  if (typeof patch.trayEnabled === 'boolean') next.trayEnabled = patch.trayEnabled;
  if (typeof patch.notifyEnabled === 'boolean') next.notifyEnabled = patch.notifyEnabled;
  if (typeof patch.autoOpenDashboard === 'boolean') next.autoOpenDashboard = patch.autoOpenDashboard;
  if (typeof patch.dashboardLanEnabled === 'boolean') next.dashboardLanEnabled = patch.dashboardLanEnabled;
  if (typeof patch.dashboardLanAllowlist === 'string') {
    next.dashboardLanAllowlist = patch.dashboardLanAllowlist.trim().slice(0, 1024);
  }

  if (typeof patch.agentEnabled === 'boolean') next.agentEnabled = patch.agentEnabled;
  if (typeof patch.agentProvider === 'string') {
    const candidate = patch.agentProvider.trim().toLowerCase();
    if (VALID_AGENT_PROVIDERS.has(/** @type {AgentProviderId} */ (candidate))) {
      next.agentProvider = /** @type {AgentProviderId} */ (candidate);
    }
  }
  if (typeof patch.agentModel === 'string') next.agentModel = patch.agentModel.trim();
  if (typeof patch.assistantProvider === 'string') {
    const candidate = patch.assistantProvider.trim().toLowerCase();
    if (VALID_AGENT_PROVIDERS.has(/** @type {AgentProviderId} */ (candidate))) {
      next.assistantProvider = /** @type {AgentProviderId} */ (candidate);
    }
  }
  if (typeof patch.assistantModel === 'string') next.assistantModel = patch.assistantModel.trim();
  if (
    typeof patch.agentMaxSteps === 'number' &&
    Number.isInteger(patch.agentMaxSteps) &&
    patch.agentMaxSteps >= 1 &&
    patch.agentMaxSteps <= 30
  ) {
    next.agentMaxSteps = patch.agentMaxSteps;
  }
  if (
    typeof patch.agentTimeoutMs === 'number' &&
    Number.isFinite(patch.agentTimeoutMs) &&
    patch.agentTimeoutMs >= 10_000 &&
    patch.agentTimeoutMs <= 600_000
  ) {
    next.agentTimeoutMs = Math.round(patch.agentTimeoutMs);
  }
  if (
    typeof patch.agentLlmTimeoutMs === 'number' &&
    Number.isFinite(patch.agentLlmTimeoutMs) &&
    patch.agentLlmTimeoutMs >= 3_000 &&
    patch.agentLlmTimeoutMs <= 120_000
  ) {
    next.agentLlmTimeoutMs = Math.round(patch.agentLlmTimeoutMs);
  }
  if (typeof patch.agentVisionFallback === 'boolean') next.agentVisionFallback = patch.agentVisionFallback;
  if (typeof patch.humanizeMode === 'string') {
    const mode = patch.humanizeMode.trim().toLowerCase();
    if (VALID_HUMANIZE_MODE_SET.has(mode)) {
      next.humanizeMode = /** @type {import('../local-browser/humanize.js').HumanizeMode} */ (mode);
    }
  }
  if (typeof patch.agentFallbackEnabled === 'boolean') next.agentFallbackEnabled = patch.agentFallbackEnabled;
  if (patch.agentDisabledProviders !== undefined) {
    next.agentDisabledProviders = normalizeProviderIdList(
      patch.agentDisabledProviders,
      VALID_TOGGLEABLE_SET,
      next.agentDisabledProviders,
      true
    );
  }
  if (patch.agentLocalModels && typeof patch.agentLocalModels === 'object' && !Array.isArray(patch.agentLocalModels)) {
    const mergedModels = { ...next.agentLocalModels };
    for (const [rawKey, rawVal] of Object.entries(/** @type {Record<string, unknown>} */ (patch.agentLocalModels))) {
      const id = rawKey.trim().toLowerCase();
      if (!VALID_LOCAL_SET.has(/** @type {LocalRunnerId} */ (id))) continue;
      if (rawVal === null || rawVal === '') {
        delete mergedModels[id];
      } else if (typeof rawVal === 'string') {
        const trimmed = rawVal.trim();
        if (trimmed) mergedModels[id] = trimmed;
        else delete mergedModels[id];
      }
    }
    next.agentLocalModels = mergedModels;
  }
  if (patch.agentLocalFallbackOrder !== undefined) {
    next.agentLocalFallbackOrder = normalizeProviderIdList(
      patch.agentLocalFallbackOrder,
      VALID_LOCAL_SET,
      next.agentLocalFallbackOrder,
      false
    );
  }
  if (patch.agentCloudFallbackOrder !== undefined) {
    next.agentCloudFallbackOrder = normalizeProviderIdList(
      patch.agentCloudFallbackOrder,
      VALID_CLOUD_SET,
      next.agentCloudFallbackOrder,
      false
    );
  }
  if (patch.agentCustomLocalUrl !== undefined) {
    next.agentCustomLocalUrl = normalizeOptionalHttpUrl(patch.agentCustomLocalUrl, next.agentCustomLocalUrl);
  }
  if (typeof patch.agentCustomLocalModel === 'string') next.agentCustomLocalModel = patch.agentCustomLocalModel.trim();
  if (patch.agentCustomCloudUrl !== undefined) {
    next.agentCustomCloudUrl = normalizeOptionalHttpUrl(patch.agentCustomCloudUrl, next.agentCustomCloudUrl);
  }
  if (typeof patch.agentCustomCloudModel === 'string') next.agentCustomCloudModel = patch.agentCustomCloudModel.trim();
  if (typeof patch.agentOpenRouterModel === 'string' && patch.agentOpenRouterModel.trim()) {
    next.agentOpenRouterModel = patch.agentOpenRouterModel.trim();
  }
  if (typeof patch.agentOpenAiModel === 'string' && patch.agentOpenAiModel.trim()) {
    next.agentOpenAiModel = patch.agentOpenAiModel.trim();
  }
  if (typeof patch.agentGoogleAiModel === 'string' && patch.agentGoogleAiModel.trim()) {
    next.agentGoogleAiModel = patch.agentGoogleAiModel.trim();
  }
  if (typeof patch.agentVertexProject === 'string') next.agentVertexProject = patch.agentVertexProject.trim();
  if (typeof patch.agentVertexLocation === 'string') {
    const loc = patch.agentVertexLocation.trim().toLowerCase();
    if (VALID_VERTEX_LOCATION_RE.test(loc)) {
      next.agentVertexLocation = loc;
    }
  }
  if (typeof patch.agentVertexModel === 'string' && patch.agentVertexModel.trim()) {
    next.agentVertexModel = patch.agentVertexModel.trim();
  }
  if (typeof patch.agentAnthropicModel === 'string' && patch.agentAnthropicModel.trim()) {
    next.agentAnthropicModel = patch.agentAnthropicModel.trim();
  }
  if (typeof patch.playwrightIgnoreRoots === 'boolean') {
    next.playwrightIgnoreRoots = patch.playwrightIgnoreRoots;
  }
  if (
    typeof patch.playwrightNavigationTimeoutMs === 'number' &&
    Number.isFinite(patch.playwrightNavigationTimeoutMs) &&
    patch.playwrightNavigationTimeoutMs >= 3_000 &&
    patch.playwrightNavigationTimeoutMs <= 180_000
  ) {
    next.playwrightNavigationTimeoutMs = Math.round(patch.playwrightNavigationTimeoutMs);
  }
  if (
    typeof patch.playwrightActionTimeoutMs === 'number' &&
    Number.isFinite(patch.playwrightActionTimeoutMs) &&
    patch.playwrightActionTimeoutMs >= 1_000 &&
    patch.playwrightActionTimeoutMs <= 60_000
  ) {
    next.playwrightActionTimeoutMs = Math.round(patch.playwrightActionTimeoutMs);
  }
  if (
    typeof patch.playwrightSettleTimeoutMs === 'number' &&
    Number.isFinite(patch.playwrightSettleTimeoutMs) &&
    patch.playwrightSettleTimeoutMs >= 0 &&
    patch.playwrightSettleTimeoutMs <= 10_000
  ) {
    next.playwrightSettleTimeoutMs = Math.round(patch.playwrightSettleTimeoutMs);
  }
  if (typeof patch.playwrightCaps === 'string') {
    const caps = patch.playwrightCaps
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter((s) => VALID_PW_CAPS.has(s));
    next.playwrightCaps = [...new Set(caps)].join(',');
  }
  if (typeof patch.playwrightViewportSize === 'string') {
    const vp = patch.playwrightViewportSize.trim().toLowerCase();
    if (!vp) {
      next.playwrightViewportSize = '';
    } else if (/^\d{3,4}x\d{3,4}$/.test(vp)) {
      next.playwrightViewportSize = vp;
    }
  }
  if (typeof patch.playwrightConsoleLevel === 'string' && VALID_CONSOLE_LEVELS.has(patch.playwrightConsoleLevel)) {
    next.playwrightConsoleLevel = /** @type {'error' | 'warning' | 'info' | 'debug'} */ (patch.playwrightConsoleLevel);
  }
  if (typeof patch.playwrightRedactUrlParams === 'string') {
    const params = patch.playwrightRedactUrlParams
      .split(',')
      .map((s) => s.trim())
      .filter((s) => /^[A-Za-z0-9_.-]+$/.test(s));
    next.playwrightRedactUrlParams = [...new Set(params)].join(',');
  }
  if (typeof patch.playwrightBlockServiceWorkers === 'boolean') {
    next.playwrightBlockServiceWorkers = patch.playwrightBlockServiceWorkers;
  }
  if (typeof patch.playwrightBackground === 'boolean') {
    next.playwrightBackground = patch.playwrightBackground;
  }
  if (typeof patch.playwrightNoTabGroup === 'boolean') {
    next.playwrightNoTabGroup = patch.playwrightNoTabGroup;
  }
  if (patch.playwrightExtensionToken === null) {
    next.playwrightExtensionToken = '';
  } else if (typeof patch.playwrightExtensionToken === 'string') {
    const tok = patch.playwrightExtensionToken.trim();
    if (!/[\r\n\0]/.test(tok)) {
      next.playwrightExtensionToken = tok;
    }
  }
  if (typeof patch.playwrightOutputDir === 'string') {
    const outDir = patch.playwrightOutputDir.trim();
    if (!/[\r\n\0]/.test(outDir)) {
      next.playwrightOutputDir = outDir;
    }
  }
  if (
    patch.dashboardCollapsedSections &&
    typeof patch.dashboardCollapsedSections === 'object' &&
    !Array.isArray(patch.dashboardCollapsedSections)
  ) {
    const mergedCollapsed = { ...next.dashboardCollapsedSections };
    for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (patch.dashboardCollapsedSections))) {
      if (/^sec-[a-z0-9-]+$/.test(k) && typeof v === 'boolean') {
        mergedCollapsed[k] = v;
      }
    }
    next.dashboardCollapsedSections = mergedCollapsed;
  }
  if (typeof patch.dashboardAdvancedMode === 'boolean') {
    next.dashboardAdvancedMode = patch.dashboardAdvancedMode;
  }
  if (typeof patch.dashboardSetupDismissed === 'boolean') {
    next.dashboardSetupDismissed = patch.dashboardSetupDismissed;
  }
  if (typeof patch.updateCheckEnabled === 'boolean') {
    next.updateCheckEnabled = patch.updateCheckEnabled;
  }
  if (typeof patch.autoUpdateEnabled === 'boolean') {
    next.autoUpdateEnabled = patch.autoUpdateEnabled;
  }
  if (patch.dismissedUpdateVersion === null || typeof patch.dismissedUpdateVersion === 'string') {
    const trimmed = typeof patch.dismissedUpdateVersion === 'string' ? patch.dismissedUpdateVersion.trim() : null;
    next.dismissedUpdateVersion = trimmed || null;
  }
  if (
    patch.dashboardSetupDismissedPages &&
    typeof patch.dashboardSetupDismissedPages === 'object' &&
    !Array.isArray(patch.dashboardSetupDismissedPages)
  ) {
    const mergedPages = { ...next.dashboardSetupDismissedPages };
    for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (patch.dashboardSetupDismissedPages))) {
      if (VALID_SETUP_PAGE_SET.has(k) && typeof v === 'boolean') {
        mergedPages[k] = v;
      }
    }
    next.dashboardSetupDismissedPages = mergedPages;
  }
  if (
    patch.dashboardSetupSteps &&
    typeof patch.dashboardSetupSteps === 'object' &&
    !Array.isArray(patch.dashboardSetupSteps)
  ) {
    const mergedSteps = { ...next.dashboardSetupSteps };
    for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (patch.dashboardSetupSteps))) {
      if (/^[a-z0-9_-]{1,40}$/.test(k) && (v === 'pending' || v === 'done' || v === 'skipped')) {
        mergedSteps[k] = v;
      }
    }
    next.dashboardSetupSteps = mergedSteps;
  }

  if (patch.webhooks && typeof patch.webhooks === 'object' && !Array.isArray(patch.webhooks)) {
    const wp = /** @type {Record<string, unknown>} */ (patch.webhooks);
    const curWebhooks = next.webhooks ?? {
      enabled: false,
      events: [...DEFAULT_WEBHOOK_SETTINGS.events],
      targets: [],
    };
    const nextWebhooks = {
      enabled: typeof wp.enabled === 'boolean' ? wp.enabled : Boolean(curWebhooks.enabled),
      events: Array.isArray(wp.events)
        ? /** @type {Array<'approval_requested' | 'tunnel_failed' | 'job_completed'>} */ ([
            ...new Set(wp.events.filter((e) => typeof e === 'string' && VALID_WEBHOOK_EVENT_SET.has(e))),
          ])
        : [...(curWebhooks.events ?? DEFAULT_WEBHOOK_SETTINGS.events)],
      targets: Array.isArray(curWebhooks.targets) ? curWebhooks.targets.map((t) => ({ ...t })) : [],
    };
    if (Array.isArray(wp.targets)) {
      const existingById = new Map((curWebhooks.targets ?? []).map((t) => [t.id, t]));
      /** @type {WebhookTargetSetting[]} */
      const normalizedTargets = [];
      const seenIds = new Set();
      for (const rawItem of wp.targets) {
        if (normalizedTargets.length >= 10) break;
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
        const item = /** @type {Record<string, unknown>} */ (rawItem);
        const type = typeof item.type === 'string' ? item.type.trim().toLowerCase() : '';
        if (!VALID_WEBHOOK_TYPE_SET.has(type)) continue;
        let id = typeof item.id === 'string' && /^[A-Za-z0-9_-]{1,48}$/.test(item.id.trim()) ? item.id.trim() : '';
        if (!id || seenIds.has(id)) {
          id = `wh_${crypto.randomBytes(4).toString('hex')}`;
        }
        seenIds.add(id);
        const rawUrl = typeof item.url === 'string' ? item.url.trim() : '';
        if (type !== 'telegram' && (!rawUrl || /[\r\n\0]/.test(rawUrl))) continue;
        const url =
          rawUrl && !/[\r\n\0]/.test(rawUrl)
            ? rawUrl.slice(0, 512)
            : type === 'telegram'
              ? 'https://api.telegram.org'
              : '';
        const chatId =
          typeof item.chatId === 'string' && !/[\r\n\0]/.test(item.chatId) ? item.chatId.trim().slice(0, 64) : '';
        const prev = existingById.get(id);
        /** @type {string | undefined} */
        let secret;
        if (item.secret === null || item.secret === '') {
          secret = undefined;
        } else if (typeof item.secret === 'string' && !/[\r\n\0]/.test(item.secret)) {
          const trimmedSecret = item.secret.trim();
          secret = trimmedSecret || undefined;
        } else if (prev?.secret) {
          secret = prev.secret;
        }
        /** @type {WebhookTargetSetting} */
        const target = {
          id,
          type: /** @type {'ntfy' | 'discord' | 'telegram' | 'generic'} */ (type),
          url,
          enabled: item.enabled !== false,
          ...(chatId ? { chatId } : {}),
          ...(secret ? { secret } : {}),
        };
        normalizedTargets.push(target);
      }
      nextWebhooks.targets = normalizedTargets;
    }
    next.webhooks = nextWebhooks;
  }

  if (patch.agentSecrets && typeof patch.agentSecrets === 'object' && !Array.isArray(patch.agentSecrets)) {
    /** @type {Partial<Record<SecretProviderId, string>>} */
    const mergedSecrets = { ...(next.agentSecrets ?? {}) };
    for (const [k, rawVal] of Object.entries(/** @type {Record<string, unknown>} */ (patch.agentSecrets))) {
      if (!VALID_SECRET_PROVIDER_SET.has(/** @type {SecretProviderId} */ (k))) continue;
      const id = /** @type {SecretProviderId} */ (k);
      if (rawVal === null || rawVal === '') {
        delete mergedSecrets[id];
      } else if (typeof rawVal === 'string') {
        const trimmed = rawVal.trim();
        if (trimmed) {
          mergedSecrets[id] = trimmed;
        } else {
          delete mergedSecrets[id];
        }
      }
    }
    next.agentSecrets = mergedSecrets;
  }

  if (patch.sshSecrets && typeof patch.sshSecrets === 'object' && !Array.isArray(patch.sshSecrets)) {
    /** @type {Record<string, Record<string, string>>} */
    const nextSshSecrets = {};
    for (const [hostId, rawEntry] of Object.entries(/** @type {Record<string, unknown>} */ (patch.sshSecrets))) {
      if (
        !hostId ||
        hostId === '__proto__' ||
        hostId === 'constructor' ||
        hostId === 'prototype' ||
        !rawEntry ||
        typeof rawEntry !== 'object' ||
        Array.isArray(rawEntry)
      ) {
        continue;
      }
      const cleaned = applySshSecretsPatch(undefined, /** @type {Record<string, unknown>} */ (rawEntry), {
        merge: false,
      });
      if (Object.keys(cleaned).length > 0) {
        nextSshSecrets[hostId] = cleaned;
      }
    }
    next.sshSecrets = nextSshSecrets;
  }

  // Sync legacy top-level agent* fields <-> services.browser.taskAgent
  // (services.browser.taskAgent wins if both are specified in the same patch)
  const bpTa =
    patch.services &&
    typeof patch.services === 'object' &&
    !Array.isArray(patch.services) &&
    /** @type {Record<string, unknown>} */ (patch.services).browser &&
    typeof (/** @type {Record<string, unknown>} */ (patch.services).browser) === 'object'
      ? /** @type {Record<string, unknown> | undefined} */ (
          /** @type {Record<string, Record<string, unknown>>} */ (patch.services).browser.taskAgent
        )
      : undefined;
  const browserTa = next.services.browser.taskAgent;
  if (bpTa && typeof bpTa.enabled === 'boolean') {
    next.agentEnabled = browserTa.enabled;
  } else {
    browserTa.enabled = next.agentEnabled;
  }
  if (bpTa && typeof bpTa.fallbackEnabled === 'boolean') {
    next.agentFallbackEnabled = browserTa.fallbackEnabled;
  } else {
    browserTa.fallbackEnabled = next.agentFallbackEnabled;
  }
  if (bpTa && typeof bpTa.maxSteps === 'number') {
    next.agentMaxSteps = browserTa.maxSteps;
  } else {
    browserTa.maxSteps = next.agentMaxSteps;
  }
  if (bpTa && typeof bpTa.timeoutMs === 'number') {
    next.agentTimeoutMs = browserTa.timeoutMs;
  } else {
    browserTa.timeoutMs = next.agentTimeoutMs;
  }
  if (bpTa && typeof bpTa.llmTimeoutMs === 'number') {
    next.agentLlmTimeoutMs = browserTa.llmTimeoutMs;
  } else {
    browserTa.llmTimeoutMs = next.agentLlmTimeoutMs;
  }
  if (bpTa && typeof bpTa.visionFallback === 'boolean') {
    next.agentVisionFallback = browserTa.visionFallback;
  } else {
    browserTa.visionFallback = next.agentVisionFallback;
  }
  if (bpTa && bpTa.localFallbackOrder !== undefined) {
    next.agentLocalFallbackOrder = [...browserTa.localFallbackOrder];
  } else {
    browserTa.localFallbackOrder = [...next.agentLocalFallbackOrder];
  }
  if (bpTa && bpTa.cloudFallbackOrder !== undefined) {
    next.agentCloudFallbackOrder = [...browserTa.cloudFallbackOrder];
  } else {
    browserTa.cloudFallbackOrder = [...next.agentCloudFallbackOrder];
  }

  return next;
}

/**
 * Synchronously reads persisted settings from `configFile` if present (used during CLI parseConfig).
 *
 * @param {string} configFile
 * @returns {Partial<UserSettings>}
 */
export function readSettingsFileSync(configFile) {
  try {
    const raw = readFileSync(configFile, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? /** @type {Partial<UserSettings>} */ (parsed) : {};
  } catch {
    return {};
  }
}

/**
 * Persistent atomic JSON settings store (`~/.local-mcp/config.json`).
 */
/**
 * Recursively freezes an object/array tree for zero-copy read-only snapshots.
 *
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) {
    return value;
  }
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      deepFreeze(value[i]);
    }
  } else {
    for (const k of Object.keys(value)) {
      deepFreeze(/** @type {Record<string, unknown>} */ (value)[k]);
    }
  }
  return value;
}

export class SettingsStore {
  /**
   * @param {string} configFile
   * @param {UserSettings} [initial]
   */
  constructor(configFile, initial = DEFAULT_USER_SETTINGS) {
    this.configFile = configFile;
    /** @type {UserSettings} */
    this._current = mergeUserSettings(initial, DEFAULT_USER_SETTINGS);
    /** @type {UserSettings} */
    this._frozenCurrent = deepFreeze(structuredClone(this._current));
    /** @type {ReturnType<SettingsStore['getPublic']> | null} */
    this._publicCache = null;
    /** @type {Promise<void>} */
    this._saveQueue = Promise.resolve();
  }

  /**
   * Loads persisted settings from disk, merging over defaults.
   *
   * @returns {Promise<UserSettings>}
   */
  async load() {
    try {
      const raw = await readFile(this.configFile, 'utf8');
      const parsed = JSON.parse(raw);
      this._current = mergeUserSettings(parsed, DEFAULT_USER_SETTINGS);
      this._refreshSnapshots();
    } catch (err) {
      const code = /** @type {NodeJS.ErrnoException} */ (err)?.code;
      if (code !== 'ENOENT') {
        // Keep current defaults if file is unreadable/corrupt rather than crashing startup.
      }
    }
    return this.get();
  }

  _refreshSnapshots() {
    this._frozenCurrent = deepFreeze(structuredClone(this._current));
    this._publicCache = null;
  }

  /**
   * Returns a cloned snapshot of current settings (including `agentSecrets`).
   *
   * @returns {UserSettings}
   */
  get() {
    return structuredClone(this._current);
  }

  /**
   * Returns a deeply frozen read-only snapshot of current settings without
   * incurring `structuredClone()` overhead on hot-path reads.
   *
   * @returns {UserSettings}
   */
  getReadOnly() {
    return this._frozenCurrent;
  }

  /**
   * Returns a cloned snapshot of current settings with `agentSecrets`, `tunnelSecrets`,
   * `playwrightExtensionToken`, webhook `secret`, and connector `secrets` fields omitted,
   * safe for `/api/status` and SSE broadcasts.
   *
   * @returns {Omit<UserSettings, 'agentSecrets' | 'sshSecrets' | 'tunnelSecrets' | 'playwrightExtensionToken' | 'webhooks' | 'services'> & {
   *   services: Omit<ServicesSettings, 'connector' | 'db'> & { connector: PublicConnectorServiceSettings, db: PublicDbServiceSettings },
   *   webhooks: PublicWebhookSettings,
   *   playwrightExtensionTokenConfigured: boolean,
   * }}
   */
  getPublic() {
    if (this._publicCache) {
      return this._publicCache;
    }
    const full = this._frozenCurrent;
    const {
      agentSecrets: _omittedAgent,
      sshSecrets: _omittedSsh,
      tunnelSecrets: _omittedTunnel,
      playwrightExtensionToken: _omittedPwExtToken,
      webhooks,
      services,
      ...rest
    } = full;
    void _omittedAgent;
    void _omittedSsh;
    void _omittedTunnel;
    const publicWebhooks = {
      enabled: Boolean(webhooks?.enabled),
      events: Array.isArray(webhooks?.events) ? [...webhooks.events] : [...DEFAULT_WEBHOOK_SETTINGS.events],
      targets: Array.isArray(webhooks?.targets)
        ? webhooks.targets.map((t) => {
            const { secret, ...publicTarget } = t;
            return {
              ...publicTarget,
              secretConfigured: Boolean(secret),
            };
          })
        : [],
    };
    const connectorSvc = services?.connector ?? DEFAULT_CONNECTOR_SETTINGS;
    /** @type {PublicConnectorServiceSettings} */
    const publicConnector = {
      ...connectorSvc,
      connections: Array.isArray(connectorSvc.connections)
        ? connectorSvc.connections.map((c) => toPublicConnectorConnection(c))
        : [],
      credentialProfiles: Array.isArray(connectorSvc.credentialProfiles)
        ? connectorSvc.credentialProfiles.map((pr) => toPublicConnectorCredentialProfile(pr))
        : [],
    };
    const dbSvc = services?.db ?? DEFAULT_DB_SETTINGS;
    /** @type {PublicDbServiceSettings} */
    const publicDb = {
      ...dbSvc,
      connections: Array.isArray(dbSvc.connections) ? dbSvc.connections.map((c) => toPublicDbConnection(c)) : [],
    };
    const sshSvc = services?.ssh;
    const publicSsh =
      sshSvc && typeof sshSvc === 'object'
        ? {
            ...sshSvc,
            hosts: Array.isArray(sshSvc.hosts)
              ? sshSvc.hosts.map((h) => {
                  if (!h || typeof h !== 'object') return h;
                  const { secrets: _omittedHostSecrets, ...publicHost } = /** @type {Record<string, any>} */ (h);
                  void _omittedHostSecrets;
                  return publicHost;
                })
              : [],
          }
        : sshSvc;
    const result = {
      ...rest,
      services: {
        ...services,
        connector: publicConnector,
        db: publicDb,
        ...(publicSsh !== undefined ? { ssh: publicSsh } : {}),
      },
      webhooks: publicWebhooks,
      playwrightExtensionTokenConfigured: Boolean(_omittedPwExtToken),
    };
    this._publicCache = deepFreeze(result);
    return this._publicCache;
  }

  /**
   * Returns a portable settings snapshot for export, optionally including plaintext secrets.
   *
   * @param {boolean} [includeSecrets]
   * @returns {UserSettings | ReturnType<SettingsStore['getPublic']>}
   */
  exportSettings(includeSecrets = true) {
    return includeSecrets ? this.get() : this.getPublic();
  }

  /**
   * Atomically updates secrets for a single connector connection without clobbering
   * concurrent updates to other connections. Empty string clears a field; `undefined`
   * leaves it unchanged.
   *
   * @param {string} connectionId
   * @param {Partial<ConnectorSecrets>} secretPatch
   * @returns {Promise<ConnectorConnection>}
   */
  async setConnectorSecrets(connectionId, secretPatch) {
    const id = String(connectionId || '')
      .trim()
      .toLowerCase();
    const conns = this._current.services.connector.connections;
    const idx = conns.findIndex((c) => c.id === id);
    if (idx === -1) {
      throw new Error(`Connector connection "${id}" not found.`);
    }
    const updated = {
      ...conns[idx],
      secrets: mergeConnectorSecrets(secretPatch, conns[idx].secrets),
      updatedAt: new Date().toISOString(),
    };
    const nextConns = [...conns];
    nextConns[idx] = updated;
    this._current = {
      ...this._current,
      services: {
        ...this._current.services,
        connector: {
          ...this._current.services.connector,
          connections: nextConns,
        },
      },
    };
    this._refreshSnapshots();
    await this.save();
    return structuredClone(updated);
  }

  /**
   * Atomically updates secrets for a single shared connector credential profile
   * without clobbering concurrent updates. Empty string clears a field; `undefined`
   * leaves it unchanged.
   *
   * @param {string} profileId
   * @param {Partial<ConnectorSecrets>} secretPatch
   * @returns {Promise<ConnectorCredentialProfile>}
   */
  async setConnectorCredentialSecrets(profileId, secretPatch) {
    const id = String(profileId || '')
      .trim()
      .toLowerCase();
    const profiles = this._current.services.connector.credentialProfiles ?? [];
    const idx = profiles.findIndex((pr) => pr.id === id);
    if (idx === -1) {
      throw new Error(`Connector credential profile "${id}" not found.`);
    }
    const updated = {
      ...profiles[idx],
      secrets: mergeConnectorSecrets(secretPatch, profiles[idx].secrets),
      updatedAt: new Date().toISOString(),
    };
    const nextProfiles = [...profiles];
    nextProfiles[idx] = updated;
    this._current = {
      ...this._current,
      services: {
        ...this._current.services,
        connector: {
          ...this._current.services.connector,
          credentialProfiles: nextProfiles,
        },
      },
    };
    this._refreshSnapshots();
    await this.save();
    return structuredClone(updated);
  }

  /**
   * Atomically updates secrets for a single database connection without clobbering
   * concurrent updates to other connections. Empty string clears a field; `undefined`
   * leaves it unchanged.
   *
   * @param {string} connectionId
   * @param {Partial<Record<keyof DbSecrets, string | null | undefined>>} secretPatch
   * @returns {Promise<DbConnection>}
   */
  async setDbSecrets(connectionId, secretPatch) {
    const id = String(connectionId || '')
      .trim()
      .toLowerCase();
    const conns = this._current.services.db.connections;
    const idx = conns.findIndex((c) => c.id === id);
    if (idx === -1) {
      throw new Error(`Database connection "${id}" not found.`);
    }
    const updated = {
      ...conns[idx],
      secrets: mergeDbSecrets(secretPatch, conns[idx].secrets),
      updatedAt: new Date().toISOString(),
    };
    const nextConns = [...conns];
    nextConns[idx] = updated;
    this._current = {
      ...this._current,
      services: {
        ...this._current.services,
        db: {
          ...this._current.services.db,
          connections: nextConns,
        },
      },
    };
    this._refreshSnapshots();
    await this.save();
    return structuredClone(updated);
  }

  /**
   * Atomically updates SSH secrets for a single host without clobbering other hosts.
   * Pass `{ merge: true }` to preserve existing fields not listed in `secrets`;
   * set a field to `null` (or `''` in merge mode) or include it in `opts.clear` to remove it.
   * When `opts.merge` is omitted or `false`, performs a backward-compatible full replace.
   *
   * @param {string} hostId
   * @param {Partial<Record<'password' | 'passphrase' | 'privateKey', string | null | undefined>>} secrets
   * @param {{ merge?: boolean, clear?: Array<'password' | 'passphrase' | 'privateKey'> }} [opts]
   * @returns {Promise<void>}
   */
  async setSshSecrets(hostId, secrets, opts = {}) {
    const id = String(hostId || '').trim();
    if (!id || id === '__proto__' || id === 'constructor' || id === 'prototype') {
      throw new Error(`Invalid SSH host id "${String(hostId || '')}".`);
    }
    const currentMap =
      this._current.sshSecrets &&
      typeof this._current.sshSecrets === 'object' &&
      !Array.isArray(this._current.sshSecrets)
        ? { ...this._current.sshSecrets }
        : {};
    const nextEntry = applySshSecretsPatch(currentMap[id], secrets, opts);
    if (Object.keys(nextEntry).length === 0) {
      delete currentMap[id];
    } else {
      currentMap[id] = nextEntry;
    }
    this._current = {
      ...this._current,
      sshSecrets: currentMap,
    };
    this._refreshSnapshots();
    await this.save();
  }

  /**
   * Merges a partial update and atomically persists `config.json`.
   *
   * @param {Partial<Record<string, unknown>>} patch
   * @returns {Promise<UserSettings>}
   */
  async update(patch) {
    this._current = mergeUserSettings(patch, this._current);
    this._refreshSnapshots();
    await this.save();
    return this.get();
  }

  /**
   * Atomically writes current settings to `configFile`, serialized to prevent NTFS rename races.
   *
   * @returns {Promise<void>}
   */
  save() {
    const snapshot = `${JSON.stringify(this._current, null, 2)}\n`;
    const run = async () => {
      const dir = path.dirname(this.configFile);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await chmod(dir, 0o700).catch(() => {});
      const tmpFile = `${this.configFile}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
      try {
        await writeFile(tmpFile, snapshot, { encoding: 'utf8', mode: 0o600 });
        await chmod(tmpFile, 0o600).catch(() => {});
        for (let attempt = 1; ; attempt += 1) {
          try {
            await rename(tmpFile, this.configFile);
            break;
          } catch (renameErr) {
            const code = /** @type {NodeJS.ErrnoException} */ (renameErr)?.code;
            if (attempt < 5 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
              await new Promise((resolve) => setTimeout(resolve, attempt * 25));
              continue;
            }
            throw renameErr;
          }
        }
      } catch (err) {
        await unlink(tmpFile).catch(() => {});
        throw err;
      }
      await chmod(this.configFile, 0o600).catch(() => {});
    };
    const next = this._saveQueue.then(run, run);
    this._saveQueue = next.catch(() => {});
    return next;
  }
}
