// @ts-check
import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveTaskAgentSettings, VALID_VERTEX_LOCATION_RE } from './settings-store.js';
import { getPinnedPool, validateOutboundUrl } from './ssrf-guard.js';

const execFileAsync = promisify(execFile);

/**
 * Resolves `gcloud.exe` or `gcloud.cmd` from explicit absolute directories on `PATH`,
 * excluding empty/relative CWD entries so Windows never executes a CWD-hijacked binary.
 *
 * @param {string} [pathEnv]
 * @returns {string | null}
 */
export function resolveGcloudBinaryWin32(pathEnv = process.env.PATH || process.env.Path || '') {
  const dirs = String(pathEnv || '')
    .split(';')
    .map((d) => d.trim().replace(/^"+|"+$/g, ''))
    .filter((d) => d.length > 0 && d !== '.' && path.win32.isAbsolute(d));
  for (const dir of dirs) {
    for (const name of ['gcloud.exe', 'gcloud.cmd']) {
      const candidate = path.win32.join(dir, name);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // Not present in this PATH directory.
      }
    }
  }
  return null;
}

/**
 * @typedef {import('./settings-store.js').LocalRunnerId} LocalRunnerId
 * @typedef {import('./settings-store.js').CloudProviderId} CloudProviderId
 * @typedef {import('./settings-store.js').ToggleableProviderId} ToggleableProviderId
 * @typedef {import('./settings-store.js').UserSettings} UserSettings
 * @typedef {import('./llm-secrets-store.js').SecretSource} SecretSource
 */

/**
 * @typedef {Object} LocalRunnerSpec
 * @property {LocalRunnerId} id
 * @property {string} name
 * @property {string} defaultBaseUrl
 * @property {string} modelsPath
 */

/**
 * @typedef {Object} CloudProviderSpec
 * @property {CloudProviderId} id
 * @property {string} name
 * @property {'openai' | 'gemini' | 'vertex' | 'anthropic'} protocol
 * @property {string} baseUrl
 */

/**
 * @typedef {Object} LocalRunnerStatus
 * @property {LocalRunnerId} id
 * @property {string} name
 * @property {'local'} kind
 * @property {boolean} enabled
 * @property {boolean} online
 * @property {string} baseUrl
 * @property {string[]} models
 * @property {string | null} selectedModel
 * @property {string | null} error
 */

/**
 * @typedef {Object} CloudProviderStatus
 * @property {CloudProviderId} id
 * @property {string} name
 * @property {'cloud'} kind
 * @property {boolean} enabled
 * @property {boolean} configured
 * @property {SecretSource | 'adc' | 'none'} authSource
 * @property {string | null} maskedSecret
 * @property {string} selectedModel
 * @property {string | null} error
 */

/**
 * @typedef {Object} ProviderProbeSummary
 * @property {string} checkedAt
 * @property {boolean} agentEnabled
 * @property {boolean} available
 * @property {ToggleableProviderId | null} activeProvider
 * @property {string | null} activeModel
 * @property {'local' | 'cloud' | null} activeKind
 * @property {LocalRunnerStatus[]} localRunners
 * @property {CloudProviderStatus[]} cloudProviders
 * @property {Record<import('./llm-secrets-store.js').SecretProviderId, import('./llm-secrets-store.js').MaskedSecretEntry>} secrets
 */

/**
 * @typedef {Object} LlmToolSpec
 * @property {string} name
 * @property {string} description
 * @property {Record<string, unknown>} parameters
 */

/**
 * @typedef {Object} LlmMessage
 * @property {'system' | 'user' | 'assistant' | 'tool'} role
 * @property {string} content
 * @property {string} [imageBase64]
 * @property {string} [imageMimeType]
 * @property {string} [toolCallId]
 * @property {string} [toolName]
 * @property {LlmToolCall[]} [toolCalls]
 */

/**
 * @typedef {Object} LlmToolCall
 * @property {string} id
 * @property {string} name
 * @property {Record<string, unknown>} arguments
 */

/**
 * @typedef {Object} LlmCompletionRequest
 * @property {string} systemPrompt
 * @property {LlmMessage[]} messages
 * @property {LlmToolSpec[]} [tools]
 * @property {number} [temperature]
 * @property {number} [maxTokens]
 * @property {boolean} [preferVision]
 * @property {boolean} [enablePromptCache]
 */

/**
 * @typedef {Object} LlmAttemptRecord
 * @property {string} providerId
 * @property {string} model
 * @property {boolean} ok
 * @property {number} latencyMs
 * @property {string | null} error
 */

/**
 * @typedef {Object} LlmTokenUsage
 * @property {number} inputTokens
 * @property {number} outputTokens
 * @property {number} cacheReadTokens
 * @property {number} cacheWriteTokens
 * @property {number} totalTokens
 */

/**
 * @typedef {Object} LlmCompletionResponse
 * @property {string} text
 * @property {LlmToolCall[]} toolCalls
 * @property {ToggleableProviderId} providerId
 * @property {string} providerName
 * @property {'local' | 'cloud'} kind
 * @property {string} model
 * @property {number} latencyMs
 * @property {boolean} fellBack
 * @property {LlmAttemptRecord[]} attempts
 * @property {LlmTokenUsage} [usage]
 */

/**
 * Normalises raw provider token usage counters defensively so missing or null fields never yield NaN.
 *
 * @param {{ inputTokens?: unknown, outputTokens?: unknown, cacheReadTokens?: unknown, cacheWriteTokens?: unknown, totalTokens?: unknown }} raw
 * @returns {LlmTokenUsage | undefined}
 */
export function normalizeTokenUsage(raw) {
  if (!raw || typeof raw !== 'object') return undefined;
  const toInt = (/** @type {unknown} */ v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
  };
  const inputTokens = toInt(raw.inputTokens);
  const outputTokens = toInt(raw.outputTokens);
  const cacheReadTokens = toInt(raw.cacheReadTokens);
  const cacheWriteTokens = toInt(raw.cacheWriteTokens);
  const totalRaw = toInt(raw.totalTokens);
  const totalTokens = totalRaw > 0 ? totalRaw : inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0 && totalTokens === 0) {
    return undefined;
  }
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, totalTokens };
}

/**
 * @typedef {Object} ResolvedCandidate
 * @property {ToggleableProviderId} id
 * @property {string} name
 * @property {'local' | 'cloud'} kind
 * @property {'openai' | 'gemini' | 'vertex' | 'anthropic'} protocol
 * @property {string} baseUrl
 * @property {string} model
 * @property {string | null} apiKey
 * @property {boolean} [isAdc]
 * @property {string} [vertexProject]
 * @property {string} [vertexLocation]
 */

/** @type {readonly LocalRunnerSpec[]} */
export const LOCAL_RUNNERS = [
  { id: 'lmstudio', name: 'LM Studio', defaultBaseUrl: 'http://127.0.0.1:1234/v1', modelsPath: '/models' },
  { id: 'ollama', name: 'Ollama', defaultBaseUrl: 'http://127.0.0.1:11434/v1', modelsPath: '/models' },
  { id: 'llamacpp', name: 'llama.cpp', defaultBaseUrl: 'http://127.0.0.1:8080/v1', modelsPath: '/models' },
  { id: 'vllm', name: 'vLLM', defaultBaseUrl: 'http://127.0.0.1:8000/v1', modelsPath: '/models' },
  { id: 'jan', name: 'Jan', defaultBaseUrl: 'http://127.0.0.1:1337/v1', modelsPath: '/models' },
  { id: 'localai', name: 'LocalAI', defaultBaseUrl: 'http://127.0.0.1:8081/v1', modelsPath: '/models' },
  { id: 'koboldcpp', name: 'KoboldCpp', defaultBaseUrl: 'http://127.0.0.1:5001/v1', modelsPath: '/models' },
  { id: 'tabbyapi', name: 'TabbyAPI', defaultBaseUrl: 'http://127.0.0.1:5000/v1', modelsPath: '/models' },
  { id: 'oobabooga', name: 'Text Generation WebUI', defaultBaseUrl: 'http://127.0.0.1:5000/v1', modelsPath: '/models' },
  { id: 'mlx', name: 'MLX LM Server', defaultBaseUrl: 'http://127.0.0.1:8080/v1', modelsPath: '/models' },
  {
    id: 'docker',
    name: 'Docker Model Runner',
    defaultBaseUrl: 'http://127.0.0.1:12434/engines/llama.cpp/v1',
    modelsPath: '/models',
  },
  { id: 'foundry', name: 'Foundry Local', defaultBaseUrl: 'http://127.0.0.1:5272/v1', modelsPath: '/models' },
  { id: 'gpt4all', name: 'GPT4All', defaultBaseUrl: 'http://127.0.0.1:4891/v1', modelsPath: '/models' },
  { id: 'custom_local', name: 'Custom Local', defaultBaseUrl: '', modelsPath: '/models' },
];

/** @type {readonly CloudProviderSpec[]} */
export const CLOUD_PROVIDERS = [
  {
    id: 'google_ai_studio',
    name: 'Google AI Studio (Gemini)',
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
  },
  { id: 'openrouter', name: 'OpenRouter', protocol: 'openai', baseUrl: 'https://openrouter.ai/api/v1' },
  { id: 'openai', name: 'OpenAI', protocol: 'openai', baseUrl: 'https://api.openai.com/v1' },
  {
    id: 'google_vertex',
    name: 'Google Cloud Vertex AI',
    protocol: 'vertex',
    baseUrl: 'https://aiplatform.googleapis.com/v1',
  },
  { id: 'anthropic', name: 'Anthropic', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' },
  { id: 'custom_cloud', name: 'Custom Cloud', protocol: 'openai', baseUrl: '' },
];

/** @type {readonly LocalRunnerId[]} */
export const LOCAL_RUNNER_IDS = LOCAL_RUNNERS.map((r) => r.id);

/** @type {readonly CloudProviderId[]} */
export const CLOUD_PROVIDER_IDS = CLOUD_PROVIDERS.map((c) => c.id);

/** @type {readonly ToggleableProviderId[]} */
export const ALL_PROVIDER_IDS = [...LOCAL_RUNNER_IDS, ...CLOUD_PROVIDER_IDS];

const CLOUD_PROVIDER_MAP = new Map(CLOUD_PROVIDERS.map((c) => [c.id, c]));

const NON_CHAT_MODEL_RE =
  /\b(?:embed|embedding|bge-|e5-|nomic-embed|minilm|rerank|qwen-image|flux|stable-diffusion|sdxl|whisper|kokoro|tts)\b/i;
const FAST_TOOL_MODEL_RE = /(?:qwen|llama|mistral|ministral|gemma|phi-4|deepseek|gpt-oss|hermes|command-r|devstral)/i;
const VISION_MODEL_RE =
  /(?:vl\b|-vl-|vision|pixtral|llava|gemma-?3|gemma-?4|gemini|gpt-4o|gpt-4\.1|gpt-5|claude-3|claude-4|sonnet|haiku|opus|qwen2\.5-vl|qwen3-vl|llama-3\.2.*vision|llama-4)/i;

/**
 * Ranks discovered local model IDs, filtering embedding/image/audio models and prioritizing fast tool-capable models.
 *
 * @param {string[]} models
 * @returns {string[]}
 */
export function rankLocalModels(models) {
  const unique = [];
  const seen = new Set();
  for (const raw of models) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  const chatCapable = unique.filter((m) => !NON_CHAT_MODEL_RE.test(m));
  const pool = chatCapable.length > 0 ? chatCapable : unique;
  return pool.sort((a, b) => {
    const aPreferred = FAST_TOOL_MODEL_RE.test(a) ? 0 : 1;
    const bPreferred = FAST_TOOL_MODEL_RE.test(b) ? 0 : 1;
    return aPreferred - bPreferred;
  });
}

const EMBEDDING_MODEL_RE =
  /\b(?:embed|embedding|bge-|e5-|nomic-embed|minilm|mxbai-embed|snowflake-arctic-embed|text-embedding)\b/i;
const PREFERRED_EMBEDDING_MODEL_RE = /(?:nomic-embed|bge-|mxbai-embed|text-embedding-3|minilm|e5-)/i;

/**
 * Ranks discovered embedding model IDs, keeping only embedding-capable models and prioritizing common fast models.
 *
 * @param {string[]} models
 * @returns {string[]}
 */
export function rankEmbeddingModels(models) {
  const unique = [];
  const seen = new Set();
  for (const raw of models) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    if (!EMBEDDING_MODEL_RE.test(trimmed)) continue;
    seen.add(trimmed);
    unique.push(trimmed);
  }
  return unique.sort((a, b) => {
    const aPreferred = PREFERRED_EMBEDDING_MODEL_RE.test(a) ? 0 : 1;
    const bPreferred = PREFERRED_EMBEDDING_MODEL_RE.test(b) ? 0 : 1;
    return aPreferred - bPreferred;
  });
}

/**
 * Returns true if a URL targets a loopback host (127.0.0.1, localhost, ::1).
 *
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isLoopbackProviderUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
  } catch {
    return false;
  }
}

/**
 * Heuristic check for whether a provider/model supports multimodal image input.
 *
 * @param {string} providerId
 * @param {string} model
 * @returns {boolean}
 */
export function isVisionCapableModel(providerId, model) {
  if (providerId === 'google_ai_studio' || providerId === 'google_vertex' || providerId === 'anthropic') {
    return true;
  }
  if (providerId === 'openai' && /^(?:gpt-4|gpt-5|o3|o4)/i.test(model)) {
    return true;
  }
  return VISION_MODEL_RE.test(model);
}

/**
 * Attempts to extract tool call JSON when a smaller local LLM emits raw JSON inside message content
 * instead of structured OpenAI `tool_calls`.
 *
 * @param {string} text
 * @returns {LlmToolCall[]}
 */
export function parseFallbackToolCallsFromText(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const trimmed = text.trim();
  /** @type {string[]} */
  const candidates = [];

  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch && fenceMatch[1]) {
    candidates.push(fenceMatch[1].trim());
  }
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    candidates.push(trimmed);
  } else {
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
    }
  }

  for (const rawJson of candidates) {
    try {
      const parsed = JSON.parse(rawJson);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      /** @type {LlmToolCall[]} */
      const calls = [];
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        if (!item || typeof item !== 'object') continue;
        const rec = /** @type {Record<string, unknown>} */ (item);
        const rawName =
          rec.name ??
          rec.tool ??
          (rec.function && typeof rec.function === 'object'
            ? /** @type {Record<string, unknown>} */ (rec.function).name
            : null);
        if (typeof rawName !== 'string' || !rawName.trim()) continue;
        let rawArgs =
          rec.arguments ??
          rec.args ??
          rec.input ??
          (rec.function && typeof rec.function === 'object'
            ? /** @type {Record<string, unknown>} */ (rec.function).arguments
            : {});
        if (typeof rawArgs === 'string') {
          try {
            rawArgs = JSON.parse(rawArgs);
          } catch {
            rawArgs = {};
          }
        }
        calls.push({
          id: typeof rec.id === 'string' && rec.id ? rec.id : `fallback_${i + 1}`,
          name: rawName.trim(),
          arguments:
            rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
              ? /** @type {Record<string, unknown>} */ (rawArgs)
              : {},
        });
      }
      if (calls.length > 0) return calls;
    } catch {
      // Ignore malformed candidate JSON.
    }
  }
  return [];
}

/**
 * Strips JSON Schema keywords rejected by Gemini's `functionDeclarations` API (`additionalProperties`, `$schema`, `default`).
 *
 * @param {unknown} schema
 * @returns {unknown}
 */
export function sanitizeSchemaForGemini(schema) {
  if (Array.isArray(schema)) {
    return schema.map((item) => sanitizeSchemaForGemini(item));
  }
  if (!schema || typeof schema !== 'object') {
    return schema;
  }
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (schema))) {
    if (k === 'additionalProperties' || k === '$schema' || k === 'default') continue;
    if (k === 'type' && Array.isArray(v)) {
      const nonNull = v.find((t) => t !== 'null');
      out.type = typeof nonNull === 'string' ? nonNull : 'string';
      continue;
    }
    out[k] = sanitizeSchemaForGemini(v);
  }
  return out;
}

/**
 * Combines caller cancellation signal with a timeout signal cleanly.
 *
 * @param {number} timeoutMs
 * @param {AbortSignal} [callerSignal]
 * @returns {{ signal: AbortSignal, cleanup: () => void }}
 */
function createTimeoutAbortSignal(timeoutMs, callerSignal) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const onCallerAbort = () => {
    controller.abort(callerSignal?.reason ?? new Error('Aborted'));
  };
  if (callerSignal) {
    if (callerSignal.aborted) {
      onCallerAbort();
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    },
  };
}

/**
 * @param {string} rootUrl
 * @param {string} suffix
 * @returns {string}
 */
function joinUrl(rootUrl, suffix) {
  const cleanRoot = rootUrl.replace(/\/+$/, '');
  const cleanSuffix = suffix.startsWith('/') ? suffix : `/${suffix}`;
  return `${cleanRoot}${cleanSuffix}`;
}

/**
 * Routes LLM requests across auto-detected local runners (LM Studio, Ollama, llama.cpp, vLLM,
 * Jan, LocalAI, KoboldCpp, TabbyAPI, oobabooga, MLX, Docker Model Runner, Foundry Local, GPT4All,
 * custom local) and cloud fallback providers (Google AI Studio, OpenRouter, OpenAI, Google Cloud Vertex AI,
 * Anthropic, custom cloud), respecting per-provider dynamic enable/disable toggles.
 */
export class LlmProviderRouter {
  /**
   * @param {{
   *   getSettings: () => UserSettings,
   *   secretsStore: import('./llm-secrets-store.js').LlmSecretsStore,
   *   fetchFn?: typeof fetch,
   *   execFileFn?: (file: string, args: string[], opts?: { timeout?: number }) => Promise<{ stdout: string, stderr?: string }>,
   *   probeCacheTtlMs?: number,
   *   probeTimeoutMs?: number,
   * }} options
   */
  constructor(options) {
    this._getSettings = options.getSettings;
    this._secretsStore = options.secretsStore;
    this._fetch = options.fetchFn ?? fetch;
    this._execFile =
      options.execFileFn ??
      ((file, args, opts) => execFileAsync(file, args, { timeout: opts?.timeout ?? 4000, windowsHide: true }));
    this._probeCacheTtlMs = options.probeCacheTtlMs ?? 15_000;
    this._probeTimeoutMs = options.probeTimeoutMs ?? 700;

    /** @type {{ expiresAt: number, data: ProviderProbeSummary } | null} */
    this._probeCache = null;
    /** @type {Promise<ProviderProbeSummary> | null} */
    this._probeInFlight = null;
    this._probeGen = 0;
    /** @type {{ token: string | null, expiresAt: number } | null} */
    this._adcTokenCache = null;
  }

  /**
   * Redacts all active provider secrets, cached ADC tokens, `?key=...` query strings,
   * and `Bearer ...` headers from error/log strings.
   *
   * @param {unknown} raw
   * @returns {string}
   */
  _redactSecrets(raw) {
    let out = String(raw instanceof Error ? raw.message : (raw ?? ''));
    const secretsToScrub = [...this._secretsStore.getAllActiveSecrets()];
    if (this._adcTokenCache?.token) {
      secretsToScrub.push(this._adcTokenCache.token);
    }
    for (const secret of secretsToScrub) {
      if (!secret) continue;
      out = out.split(secret).join('[REDACTED]');
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret) {
        out = out.split(encoded).join('[REDACTED]');
      }
    }
    out = out.replace(/([?&]key=)[^&\s'"]+/gi, '$1[REDACTED]');
    out = out.replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]');
    return out;
  }

  /**
   * Returns the most recent cached probe summary without performing any network or subprocess I/O.
   *
   * @returns {ProviderProbeSummary | null}
   */
  getLastProbeSummary() {
    return this._probeCache?.data ?? null;
  }

  /**
   * Clears cached local runner probes and ADC token cache (call whenever settings or LLM secrets change).
   */
  invalidateCache() {
    this._probeGen += 1;
    this._probeCache = null;
    this._probeInFlight = null;
    this._adcTokenCache = null;
  }

  /**
   * Checks whether a specific provider is currently enabled (not in `agentDisabledProviders`).
   *
   * @param {ToggleableProviderId} providerId
   * @param {UserSettings} [settings]
   * @returns {boolean}
   */
  isProviderEnabled(providerId, settings = this._getSettings()) {
    return !settings.agentDisabledProviders.includes(providerId);
  }

  /**
   * Fetches JSON from a local runner endpoint with a short probe timeout.
   *
   * @param {string} url
   * @param {Record<string, string>} [headers]
   * @returns {Promise<{ ok: boolean, status: number, json: unknown, error: string | null }>}
   */
  async _probeJson(url, headers = {}) {
    const { signal, cleanup } = createTimeoutAbortSignal(this._probeTimeoutMs);
    try {
      const res = await this._fetch(url, { method: 'GET', headers, redirect: 'manual', signal });
      const maxBytes = 512 * 1024;
      let text = '';
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let totalBytes = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value || value.byteLength === 0) continue;
            const remaining = maxBytes - totalBytes;
            if (value.byteLength >= remaining) {
              text += decoder.decode(value.subarray(0, remaining), { stream: false });
              await reader.cancel().catch(() => {});
              break;
            }
            totalBytes += value.byteLength;
            text += decoder.decode(value, { stream: true });
          }
          text += decoder.decode();
        } finally {
          reader.releaseLock();
        }
      } else {
        text = (await res.text()).slice(0, maxBytes);
      }
      if (!res.ok) {
        return { ok: false, status: res.status, json: null, error: `HTTP ${res.status}` };
      }
      try {
        return { ok: true, status: res.status, json: JSON.parse(text), error: null };
      } catch {
        return { ok: true, status: res.status, json: null, error: null };
      }
    } catch (err) {
      return {
        ok: false,
        status: 0,
        json: null,
        error: this._redactSecrets(err),
      };
    } finally {
      cleanup();
    }
  }

  /**
   * Extracts model IDs from OpenAI `/v1/models` or LM Studio `/api/v0/models` payloads.
   *
   * @param {unknown} payload
   * @param {boolean} [preferLoaded]
   * @returns {string[]}
   */
  _extractModelIds(payload, preferLoaded = false) {
    if (!payload || typeof payload !== 'object') return [];
    const rec = /** @type {Record<string, unknown>} */ (payload);
    const arr = Array.isArray(rec.data)
      ? rec.data
      : Array.isArray(rec.models)
        ? rec.models
        : Array.isArray(payload)
          ? payload
          : [];
    /** @type {string[]} */
    const loaded = [];
    /** @type {string[]} */
    const all = [];
    for (const item of arr) {
      if (typeof item === 'string') {
        all.push(item);
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const obj = /** @type {Record<string, unknown>} */ (item);
      const id = obj.id ?? obj.name ?? obj.model;
      if (typeof id !== 'string' || !id.trim()) continue;
      if (obj.type === 'embeddings') continue;
      all.push(id.trim());
      if (preferLoaded && obj.state === 'loaded') {
        loaded.push(id.trim());
      }
    }
    const rankedLoaded = loaded.length > 0 ? rankLocalModels(loaded) : [];
    const rankedAll = rankLocalModels(all);
    if (rankedLoaded.length === 0) return rankedAll;
    const loadedSet = new Set(rankedLoaded);
    return [...rankedLoaded, ...rankedAll.filter((m) => !loadedSet.has(m))];
  }

  /**
   * Probes a single local runner endpoint (using specialized LM Studio / Ollama endpoints when applicable).
   *
   * @param {LocalRunnerSpec} spec
   * @param {UserSettings} settings
   * @returns {Promise<{ online: boolean, baseUrl: string, models: string[], error: string | null }>}
   */
  async _probeSingleLocalEndpoint(spec, settings) {
    const baseUrl = spec.id === 'custom_local' ? settings.agentCustomLocalUrl : spec.defaultBaseUrl;
    if (!baseUrl) {
      return { online: false, baseUrl: '', models: [], error: 'Not configured' };
    }

    /** @type {Record<string, string>} */
    const headers = {};
    if (spec.id === 'custom_local') {
      const ssrfCheck = await validateOutboundUrl(baseUrl, {
        allowPrivate: true,
        blockMetadataIps: true,
      });
      if (!ssrfCheck.ok) {
        return { online: false, baseUrl, models: [], error: `Blocked custom_local URL: ${ssrfCheck.reason}` };
      }
      const apiKey = this._secretsStore.getSecret('custom_local').value;
      if (apiKey) headers.authorization = `Bearer ${apiKey}`;
    }

    if (spec.id === 'lmstudio') {
      let origin;
      try {
        origin = new URL(baseUrl).origin;
      } catch {
        origin = '';
      }
      if (origin) {
        const v0 = await this._probeJson(`${origin}/api/v0/models`, headers);
        if (v0.ok && v0.json) {
          const models = this._extractModelIds(v0.json, true);
          return { online: true, baseUrl, models, error: null };
        }
      }
    }

    if (spec.id === 'ollama') {
      let origin;
      try {
        origin = new URL(baseUrl).origin;
      } catch {
        origin = '';
      }
      if (origin) {
        const [psRes, tagsRes] = await Promise.all([
          this._probeJson(`${origin}/api/ps`, headers),
          this._probeJson(`${origin}/api/tags`, headers),
        ]);
        if (psRes.ok || tagsRes.ok) {
          const loaded = psRes.ok ? this._extractModelIds(psRes.json, false) : [];
          const tagged = tagsRes.ok ? this._extractModelIds(tagsRes.json, false) : [];
          const merged = [...loaded, ...tagged.filter((m) => !loaded.includes(m))];
          return { online: true, baseUrl, models: merged, error: null };
        }
      }
    }

    const v1 = await this._probeJson(joinUrl(baseUrl, spec.modelsPath), headers);
    if (v1.ok) {
      const models = this._extractModelIds(v1.json, false);
      return { online: true, baseUrl, models, error: null };
    }

    // Some llama.cpp / koboldcpp builds expose /health or /props when no /v1/models list is returned
    if (spec.id === 'llamacpp' || spec.id === 'koboldcpp') {
      let origin;
      try {
        origin = new URL(baseUrl).origin;
      } catch {
        origin = '';
      }
      if (origin) {
        const health = await this._probeJson(`${origin}/health`, headers);
        if (health.ok) {
          return { online: true, baseUrl, models: ['default'], error: null };
        }
      }
    }

    return { online: false, baseUrl, models: [], error: v1.error };
  }

  /**
   * Checks whether `gcloud` Application Default Credentials (ADC) can mint an access token.
   * Positive results are cached for 45 minutes; negative lookups are cached for 60 seconds.
   *
   * @returns {Promise<string | null>}
   */
  async getVertexAdcToken() {
    if (this._adcTokenCache && this._adcTokenCache.expiresAt > Date.now()) {
      return this._adcTokenCache.token;
    }
    try {
      const resolvedWinGcloud = process.platform === 'win32' ? resolveGcloudBinaryWin32() : null;
      if (process.platform === 'win32' && !resolvedWinGcloud && this._execFile === execFileAsync) {
        this._adcTokenCache = { token: null, expiresAt: Date.now() + 60_000 };
        return null;
      }
      const { stdout } =
        process.platform === 'win32' && resolvedWinGcloud
          ? resolvedWinGcloud.toLowerCase().endsWith('.exe')
            ? await this._execFile(resolvedWinGcloud, ['auth', 'application-default', 'print-access-token'], {
                timeout: 3500,
              })
            : await this._execFile(
                process.env.ComSpec || 'cmd.exe',
                ['/d', '/s', '/c', `""${resolvedWinGcloud}" auth application-default print-access-token"`],
                { timeout: 3500 }
              )
          : await this._execFile('gcloud', ['auth', 'application-default', 'print-access-token'], {
              timeout: 3500,
            });
      const tok = String(stdout ?? '').trim();
      if (tok && !tok.includes(' ')) {
        this._adcTokenCache = { token: tok, expiresAt: Date.now() + 45 * 60_000 };
        return tok;
      }
    } catch {
      // Fail closed and cache negative lookup briefly.
    }
    this._adcTokenCache = { token: null, expiresAt: Date.now() + 60_000 };
    return null;
  }

  /**
   * Probes all 14 local runners concurrently (deduplicated by endpoint URL) and checks all 6 cloud
   * fallback providers, returning a cached or fresh {@link ProviderProbeSummary}.
   *
   * @param {{ force?: boolean, serviceId?: string }} [options]
   * @returns {Promise<ProviderProbeSummary>}
   */
  async probeAll(options = {}) {
    const serviceId = options.serviceId || 'browser';
    /**
     * @param {ProviderProbeSummary} base
     * @param {string} targetServiceId
     * @returns {ProviderProbeSummary}
     */
    const resolveForService = (base, targetServiceId) => {
      const settings = this._getSettings();
      const ta = resolveTaskAgentSettings(settings, targetServiceId);
      const candidates = this._buildCandidatesFromProbe(
        settings,
        base.localRunners,
        base.cloudProviders,
        targetServiceId
      );
      const primary = candidates[0] ?? null;
      return {
        ...base,
        agentEnabled: ta.enabled,
        available: ta.enabled && candidates.length > 0,
        activeProvider: primary ? primary.id : null,
        activeModel: primary ? primary.model : null,
        activeKind: primary ? primary.kind : null,
      };
    };

    if (!options.force && this._probeCache && this._probeCache.expiresAt > Date.now()) {
      return resolveForService(this._probeCache.data, serviceId);
    }
    if (!options.force && this._probeInFlight) {
      return this._probeInFlight.then((summary) => resolveForService(summary, serviceId));
    }
    if (options.force) {
      this._probeGen += 1;
    }
    const gen = this._probeGen;

    const run = async () => {
      const settings = this._getSettings();
      const disabledSet = new Set(settings.agentDisabledProviders);

      // Deduplicate identical baseUrl probes (e.g. port 8080 for llamacpp/mlx, 5000 for tabbyapi/oobabooga)
      /** @type {Map<string, Promise<{ online: boolean, baseUrl: string, models: string[], error: string | null }>>} */
      const endpointPromises = new Map();

      const localPromises = LOCAL_RUNNERS.map(async (spec) => {
        const enabled = !disabledSet.has(spec.id);
        const baseUrl = spec.id === 'custom_local' ? settings.agentCustomLocalUrl : spec.defaultBaseUrl;
        let probeResult;
        if (!baseUrl) {
          probeResult = { online: false, baseUrl: '', models: [], error: 'Not configured' };
        } else {
          // Use distinct cache key for lmstudio / ollama / custom_local (specialized endpoints or auth header)
          const probeKey =
            spec.id === 'lmstudio' || spec.id === 'ollama' || spec.id === 'custom_local'
              ? `${spec.id}:${baseUrl}`
              : baseUrl;
          let shared = endpointPromises.get(probeKey);
          if (!shared) {
            shared = this._probeSingleLocalEndpoint(spec, settings);
            endpointPromises.set(probeKey, shared);
          }
          probeResult = await shared;
        }

        const perRunnerModel = settings.agentLocalModels?.[spec.id] || '';
        const overrideModel =
          perRunnerModel ||
          (settings.agentProvider === spec.id && settings.agentModel ? settings.agentModel : '') ||
          (spec.id === 'custom_local' && settings.agentCustomLocalModel ? settings.agentCustomLocalModel : '') ||
          (settings.agentProvider === 'auto' && settings.agentModel ? settings.agentModel : '') ||
          probeResult.models[0] ||
          null;

        /** @type {LocalRunnerStatus} */
        const status = {
          id: spec.id,
          name: spec.name,
          kind: 'local',
          enabled,
          online: probeResult.online,
          baseUrl: probeResult.baseUrl,
          models: probeResult.models,
          selectedModel: probeResult.online ? overrideModel : null,
          error: probeResult.error,
        };
        return status;
      });

      const localRunners = await Promise.all(localPromises);

      const secretSummary = this._secretsStore.getMaskedSummary();
      /** @type {CloudProviderStatus[]} */
      const cloudProviders = [];
      for (const spec of CLOUD_PROVIDERS) {
        const enabled = !disabledSet.has(spec.id);
        const secretInfo = secretSummary[spec.id];
        let configured = Boolean(secretInfo?.configured);
        /** @type {SecretSource | 'adc' | 'none'} */
        let authSource = secretInfo?.source ?? 'none';
        let error = configured ? null : 'API key not set';

        if (spec.id === 'custom_cloud') {
          if (!settings.agentCustomCloudUrl) {
            configured = false;
            error = 'Base URL not set';
          } else {
            // Custom cloud endpoint may allow unauthenticated or keyed endpoints if URL+model are configured
            configured = Boolean(settings.agentCustomCloudModel || settings.agentModel);
            error = configured ? null : 'Model name not set';
          }
        } else if (spec.id === 'google_vertex') {
          if (!settings.agentVertexProject) {
            configured = false;
            error = 'Vertex project ID not set';
          } else if (!configured) {
            const adcTok = await this.getVertexAdcToken();
            if (adcTok) {
              configured = true;
              authSource = 'adc';
              error = null;
            } else {
              error = 'Set VERTEX_API_KEY / OAuth token or run gcloud auth application-default login';
            }
          }
        }

        const selectedModel = this._resolveDefaultModelForCloud(spec.id, settings);
        cloudProviders.push({
          id: spec.id,
          name: spec.name,
          kind: 'cloud',
          enabled,
          configured,
          authSource,
          maskedSecret: secretInfo?.masked ?? null,
          selectedModel,
          error,
        });
      }

      const ta = resolveTaskAgentSettings(settings, serviceId);
      const candidates = this._buildCandidatesFromProbe(settings, localRunners, cloudProviders, serviceId);
      const primary = candidates[0] ?? null;

      /** @type {ProviderProbeSummary} */
      const summary = {
        checkedAt: new Date().toISOString(),
        agentEnabled: ta.enabled,
        available: ta.enabled && candidates.length > 0,
        activeProvider: primary ? primary.id : null,
        activeModel: primary ? primary.model : null,
        activeKind: primary ? primary.kind : null,
        localRunners,
        cloudProviders,
        secrets: secretSummary,
      };

      if (gen === this._probeGen) {
        this._probeCache = {
          expiresAt: Date.now() + this._probeCacheTtlMs,
          data: summary,
        };
      }
      return summary;
    };

    /** @type {Promise<ProviderProbeSummary>} */
    const currentPromise = run().finally(() => {
      if (this._probeInFlight === currentPromise) {
        this._probeInFlight = null;
      }
    });
    this._probeInFlight = currentPromise;
    return currentPromise;
  }

  /**
   * Fast availability check used by `tools/list` dynamic injection.
   *
   * @param {string} [serviceId='browser']
   * @returns {Promise<boolean>}
   */
  async hasAvailableProvider(serviceId = 'browser') {
    const settings = this._getSettings();
    const ta = resolveTaskAgentSettings(settings, serviceId);
    if (!ta.enabled) return false;
    const summary = await this.probeAll({ force: false, serviceId });
    return summary.available;
  }

  /**
   * @param {CloudProviderId} id
   * @param {UserSettings} settings
   * @returns {string}
   */
  _resolveDefaultModelForCloud(id, settings) {
    if (settings.agentProvider === id && settings.agentModel) {
      return settings.agentModel;
    }
    switch (id) {
      case 'google_ai_studio':
        return settings.agentGoogleAiModel;
      case 'openrouter':
        return settings.agentOpenRouterModel;
      case 'openai':
        return settings.agentOpenAiModel;
      case 'google_vertex':
        return settings.agentVertexModel;
      case 'anthropic':
        return settings.agentAnthropicModel;
      case 'custom_cloud':
        return settings.agentCustomCloudModel || settings.agentModel || 'default';
    }
  }

  /**
   * Builds the ordered execution chain from probe results, honoring `agentDisabledProviders`,
   * `agentProvider`, and per-service `taskAgent` fallback settings.
   *
   * @param {UserSettings} settings
   * @param {LocalRunnerStatus[]} localRunners
   * @param {CloudProviderStatus[]} cloudProviders
   * @param {string} [serviceId='browser']
   * @returns {ResolvedCandidate[]}
   */
  _buildCandidatesFromProbe(settings, localRunners, cloudProviders, serviceId = 'browser') {
    const ta = resolveTaskAgentSettings(settings, serviceId);
    if (!ta.enabled) return [];
    const disabled = new Set(settings.agentDisabledProviders);
    /** @type {ResolvedCandidate[]} */
    const out = [];
    const added = new Set();
    const seenLocalEndpoints = new Set();

    const isAssistant = serviceId === 'assistant';
    const effectiveProvider =
      isAssistant && settings.assistantProvider && settings.assistantProvider !== 'auto'
        ? settings.assistantProvider
        : settings.agentProvider;
    const effectiveModel = isAssistant && settings.assistantModel ? settings.assistantModel : settings.agentModel;

    /** @param {LocalRunnerStatus} lr */
    const addLocal = (lr) => {
      if (added.has(lr.id) || disabled.has(lr.id) || !lr.online || !lr.baseUrl) return;
      const model =
        (isAssistant && settings.assistantModel ? settings.assistantModel : '') ||
        settings.agentLocalModels?.[lr.id] ||
        (effectiveProvider === lr.id && effectiveModel ? effectiveModel : '') ||
        (lr.id === 'custom_local' && settings.agentCustomLocalModel ? settings.agentCustomLocalModel : '') ||
        (effectiveProvider === 'auto' && effectiveModel ? effectiveModel : '') ||
        lr.models[0] ||
        'default';
      const dedupKey = `${lr.baseUrl.replace(/\/+$/, '').toLowerCase()}|${model}`;
      if (seenLocalEndpoints.has(dedupKey)) return;
      seenLocalEndpoints.add(dedupKey);
      const apiKey = lr.id === 'custom_local' ? this._secretsStore.getSecret('custom_local').value : null;
      added.add(lr.id);
      out.push({
        id: lr.id,
        name: lr.name,
        kind: 'local',
        protocol: 'openai',
        baseUrl: lr.baseUrl,
        model,
        apiKey,
      });
    };

    /** @param {CloudProviderStatus} cp */
    const addCloud = (cp) => {
      if (added.has(cp.id) || disabled.has(cp.id) || !cp.configured) return;
      const spec = CLOUD_PROVIDER_MAP.get(cp.id);
      if (!spec) return;
      const apiKey = this._secretsStore.getSecret(cp.id).value;
      const baseUrl = cp.id === 'custom_cloud' ? settings.agentCustomCloudUrl : spec.baseUrl;
      if (!baseUrl) return;
      const model =
        isAssistant && settings.assistantModel && (effectiveProvider === cp.id || effectiveProvider === 'auto')
          ? settings.assistantModel
          : cp.selectedModel;
      added.add(cp.id);
      out.push({
        id: cp.id,
        name: cp.name,
        kind: 'cloud',
        protocol: spec.protocol,
        baseUrl,
        model,
        apiKey,
        isAdc: cp.id === 'google_vertex' && cp.authSource === 'adc',
        vertexProject: settings.agentVertexProject,
        vertexLocation: settings.agentVertexLocation || 'us-central1',
      });
    };

    // 1. Explicitly selected provider first (regardless of agentFallbackEnabled)
    if (effectiveProvider && effectiveProvider !== 'auto') {
      const explicitLocal = localRunners.find((r) => r.id === effectiveProvider);
      if (explicitLocal) addLocal(explicitLocal);
      const explicitCloud = cloudProviders.find((c) => c.id === effectiveProvider);
      if (explicitCloud) addCloud(explicitCloud);
    }

    // 2. Enabled local runners in configured fallback order (then any remaining runners)
    for (const localId of ta.localFallbackOrder || []) {
      const lr = localRunners.find((r) => r.id === localId);
      if (lr) addLocal(lr);
    }
    for (const lr of localRunners) {
      addLocal(lr);
    }

    // 3. Automatic cloud fallback chain
    if (ta.fallbackEnabled) {
      for (const cloudId of ta.cloudFallbackOrder) {
        const cp = cloudProviders.find((c) => c.id === cloudId);
        if (cp) addCloud(cp);
      }
      for (const cp of cloudProviders) {
        addCloud(cp);
      }
    }

    return out;
  }

  /**
   * Resolves the ordered execution chain of enabled, ready LLM candidates.
   *
   * @param {{ forceProbe?: boolean, serviceId?: string }} [options]
   * @returns {Promise<ResolvedCandidate[]>}
   */
  async resolveCandidates(options = {}) {
    const serviceId = options.serviceId || 'browser';
    const settings = this._getSettings();
    const summary = await this.probeAll({ force: Boolean(options.forceProbe), serviceId });
    return this._buildCandidatesFromProbe(settings, summary.localRunners, summary.cloudProviders, serviceId);
  }

  /**
   * Executes a single OpenAI-compatible chat completion call (local runners, OpenRouter, OpenAI, Custom Cloud).
   *
   * @param {ResolvedCandidate} candidate
   * @param {LlmCompletionRequest} request
   * @param {AbortSignal} signal
   * @returns {Promise<{ text: string, toolCalls: LlmToolCall[], usage?: LlmTokenUsage }>}
   */
  async _callOpenAiCompatible(candidate, request, signal) {
    /** @type {Array<Record<string, unknown>>} */
    const messages = [];
    if (request.systemPrompt) {
      messages.push({ role: 'system', content: request.systemPrompt });
    }
    for (const msg of request.messages) {
      if (msg.role === 'tool') {
        messages.push({
          role: 'tool',
          tool_call_id: msg.toolCallId || 'call_1',
          content: msg.content,
        });
        continue;
      }
      if (msg.role === 'assistant' && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
        messages.push({
          role: 'assistant',
          content: msg.content || null,
          tool_calls: msg.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.arguments ?? {}),
            },
          })),
        });
        continue;
      }
      if (msg.imageBase64 && msg.role === 'user') {
        messages.push({
          role: 'user',
          content: [
            { type: 'text', text: msg.content },
            {
              type: 'image_url',
              image_url: { url: `data:${msg.imageMimeType || 'image/jpeg'};base64,${msg.imageBase64}` },
            },
          ],
        });
        continue;
      }
      messages.push({ role: msg.role, content: msg.content });
    }

    /** @type {Record<string, unknown>} */
    const body = {
      model: candidate.model,
      messages,
      temperature: request.temperature ?? 0.1,
      max_tokens: request.maxTokens ?? 1024,
    };

    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        },
      }));
      body.tool_choice = 'auto';
    }

    /** @type {Record<string, string>} */
    const headers = { 'content-type': 'application/json' };
    if (candidate.apiKey) {
      headers.authorization = `Bearer ${candidate.apiKey}`;
    }
    if (candidate.id === 'openrouter') {
      headers['http-referer'] = 'http://127.0.0.1:8933';
      headers['x-title'] = 'local-mcp';
    }

    const endpoint = joinUrl(candidate.baseUrl, '/chat/completions');
    /** @type {Record<string, unknown>} */
    const fetchOpts = {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    };
    if (candidate.id === 'custom_cloud' || candidate.id === 'custom_local') {
      const ssrfCheck = await validateOutboundUrl(
        endpoint,
        candidate.id === 'custom_local' ? { allowPrivate: true, blockMetadataIps: true } : undefined
      );
      if (!ssrfCheck.ok) {
        throw new Error(`${candidate.name} URL blocked by SSRF guard: ${ssrfCheck.reason}`);
      }
      fetchOpts.redirect = 'error';
      if (this._fetch === fetch && ssrfCheck.resolvedIps.length > 0) {
        fetchOpts.dispatcher = getPinnedPool(ssrfCheck.url, ssrfCheck.resolvedIps[0]);
      }
    }
    const res = await this._fetch(endpoint, /** @type {RequestInit} */ (fetchOpts));

    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(this._redactSecrets(`${candidate.name} HTTP ${res.status}: ${rawText.slice(0, 220)}`));
    }

    const parsed = /** @type {Record<string, unknown>} */ (JSON.parse(rawText));
    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const first = /** @type {Record<string, unknown>} */ (choices[0] ?? {});
    const message = /** @type {Record<string, unknown>} */ (first.message ?? {});
    let text = '';
    if (typeof message.content === 'string') {
      text = message.content;
    } else if (Array.isArray(message.content)) {
      text = message.content
        .map((part) => {
          if (typeof part === 'string') return part;
          if (
            part &&
            typeof part === 'object' &&
            typeof (/** @type {Record<string, unknown>} */ (part).text) === 'string'
          ) {
            return /** @type {string} */ (/** @type {Record<string, unknown>} */ (part).text);
          }
          return '';
        })
        .join('');
    }

    /** @type {LlmToolCall[]} */
    const toolCalls = [];
    if (Array.isArray(message.tool_calls)) {
      for (let i = 0; i < message.tool_calls.length; i++) {
        const tc = /** @type {Record<string, unknown>} */ (message.tool_calls[i]);
        const fn =
          tc?.function && typeof tc.function === 'object' ? /** @type {Record<string, unknown>} */ (tc.function) : null;
        if (!fn || typeof fn.name !== 'string') continue;
        /** @type {Record<string, unknown>} */
        let args = {};
        if (typeof fn.arguments === 'string' && fn.arguments.trim()) {
          try {
            const parsedArgs = JSON.parse(fn.arguments);
            if (parsedArgs && typeof parsedArgs === 'object' && !Array.isArray(parsedArgs)) {
              args = parsedArgs;
            }
          } catch {
            args = {};
          }
        } else if (fn.arguments && typeof fn.arguments === 'object') {
          args = /** @type {Record<string, unknown>} */ (fn.arguments);
        }
        toolCalls.push({
          id: typeof tc.id === 'string' && tc.id ? tc.id : `call_${i + 1}`,
          name: fn.name,
          arguments: args,
        });
      }
    }

    const rawUsage =
      parsed.usage && typeof parsed.usage === 'object' ? /** @type {Record<string, unknown>} */ (parsed.usage) : null;
    const promptDetails =
      rawUsage?.prompt_tokens_details && typeof rawUsage.prompt_tokens_details === 'object'
        ? /** @type {Record<string, unknown>} */ (rawUsage.prompt_tokens_details)
        : null;
    const usage = rawUsage
      ? normalizeTokenUsage({
          inputTokens: rawUsage.prompt_tokens,
          outputTokens: rawUsage.completion_tokens,
          cacheReadTokens: promptDetails?.cached_tokens ?? rawUsage.prompt_cache_hit_tokens,
          cacheWriteTokens: rawUsage.prompt_cache_miss_tokens,
          totalTokens: rawUsage.total_tokens,
        })
      : undefined;

    if (toolCalls.length === 0 && text && request.tools && request.tools.length > 0) {
      const allowedNames = new Set(request.tools.map((t) => t.name));
      const fallbackCalls = parseFallbackToolCallsFromText(text).filter((c) => allowedNames.has(c.name));
      if (fallbackCalls.length > 0) {
        return usage ? { text: '', toolCalls: fallbackCalls, usage } : { text: '', toolCalls: fallbackCalls };
      }
    }

    return usage ? { text, toolCalls, usage } : { text, toolCalls };
  }

  /**
   * Executes a Google AI Studio or Google Cloud Vertex AI Gemini `:generateContent` call.
   *
   * @param {ResolvedCandidate} candidate
   * @param {LlmCompletionRequest} request
   * @param {AbortSignal} signal
   * @returns {Promise<{ text: string, toolCalls: LlmToolCall[], usage?: LlmTokenUsage }>}
   */
  async _callGeminiProtocol(candidate, request, signal) {
    /** @type {Array<{ role: string, parts: Array<Record<string, unknown>> }>} */
    const contents = [];
    for (const msg of request.messages) {
      const role = msg.role === 'assistant' ? 'model' : 'user';
      /** @type {Array<Record<string, unknown>>} */
      let parts;
      if (msg.role === 'assistant' && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
        parts = [
          ...(msg.content ? [{ text: msg.content }] : []),
          ...msg.toolCalls.map((tc) => ({
            functionCall: {
              name: tc.name,
              args: tc.arguments ?? {},
            },
          })),
        ];
      } else if (msg.role === 'tool') {
        let parsedResp;
        try {
          parsedResp = JSON.parse(msg.content);
        } catch {
          parsedResp = { result: msg.content };
        }
        parts = [
          {
            functionResponse: {
              name: msg.toolName || 'tool',
              response:
                parsedResp && typeof parsedResp === 'object' && !Array.isArray(parsedResp)
                  ? parsedResp
                  : { result: parsedResp },
            },
          },
        ];
      } else {
        parts = [{ text: msg.content }];
      }
      if (msg.imageBase64 && msg.role === 'user') {
        parts.push({
          inlineData: {
            mimeType: msg.imageMimeType || 'image/jpeg',
            data: msg.imageBase64,
          },
        });
      }
      const prev = contents[contents.length - 1];
      if (prev && prev.role === role) {
        prev.parts.push(...parts);
      } else {
        contents.push({ role, parts });
      }
    }

    /** @type {Record<string, unknown>} */
    const body = {
      contents,
      generationConfig: {
        temperature: request.temperature ?? 0.1,
        maxOutputTokens: request.maxTokens ?? 1024,
      },
    };
    if (request.systemPrompt) {
      body.systemInstruction = { parts: [{ text: request.systemPrompt }] };
    }
    if (request.tools && request.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: request.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: sanitizeSchemaForGemini(t.parameters),
          })),
        },
      ];
    }

    /** @type {Record<string, string>} */
    const headers = { 'content-type': 'application/json' };
    /** @type {string} */
    let url;

    if (candidate.protocol === 'gemini') {
      if (!candidate.apiKey) throw new Error('Missing Google AI Studio API key.');
      const modelId = encodeURIComponent(candidate.model);
      headers['x-goog-api-key'] = candidate.apiKey;
      url = `${candidate.baseUrl}/models/${modelId}:generateContent`;
    } else {
      const project = candidate.vertexProject;
      const loc = (candidate.vertexLocation || 'us-central1').trim().toLowerCase();
      if (!VALID_VERTEX_LOCATION_RE.test(loc)) {
        throw new Error(`Invalid Google Cloud Vertex AI location "${loc}".`);
      }
      if (!project) throw new Error('Missing Google Cloud Vertex AI project ID.');
      const host = loc === 'global' ? 'https://aiplatform.googleapis.com' : `https://${loc}-aiplatform.googleapis.com`;
      const modelId = encodeURIComponent(candidate.model);
      const basePath = `${host}/v1/projects/${encodeURIComponent(project)}/locations/${encodeURIComponent(loc)}/publishers/google/models/${modelId}:generateContent`;

      if (candidate.isAdc) {
        const adcToken = await this.getVertexAdcToken();
        if (!adcToken) throw new Error('Failed to obtain gcloud ADC access token.');
        headers.authorization = `Bearer ${adcToken}`;
        url = basePath;
      } else if (candidate.apiKey) {
        // Support either OAuth access token (ya29.*) or Vertex API key (AQ.*)
        if (candidate.apiKey.startsWith('ya29.')) {
          headers.authorization = `Bearer ${candidate.apiKey}`;
          url = basePath;
        } else {
          headers['x-goog-api-key'] = candidate.apiKey;
          url = basePath;
        }
      } else {
        throw new Error('Missing Vertex AI credentials.');
      }
    }

    const res = await this._fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    });
    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(this._redactSecrets(`${candidate.name} HTTP ${res.status}: ${rawText.slice(0, 220)}`));
    }

    const parsed = /** @type {Record<string, unknown>} */ (JSON.parse(rawText));
    const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
    const first = /** @type {Record<string, unknown>} */ (candidates[0] ?? {});
    const content = /** @type {Record<string, unknown>} */ (first.content ?? {});
    const parts = Array.isArray(content.parts) ? content.parts : [];

    let textOut = '';
    /** @type {LlmToolCall[]} */
    const toolCalls = [];

    for (let i = 0; i < parts.length; i++) {
      const part = /** @type {Record<string, unknown>} */ (parts[i]);
      if (typeof part.text === 'string') {
        textOut += part.text;
      }
      if (part.functionCall && typeof part.functionCall === 'object') {
        const fc = /** @type {Record<string, unknown>} */ (part.functionCall);
        if (typeof fc.name === 'string' && fc.name) {
          const args =
            fc.args && typeof fc.args === 'object' && !Array.isArray(fc.args)
              ? /** @type {Record<string, unknown>} */ (fc.args)
              : {};
          toolCalls.push({ id: `gemini_call_${i + 1}`, name: fc.name, arguments: args });
        }
      }
    }

    const rawMeta =
      parsed.usageMetadata && typeof parsed.usageMetadata === 'object'
        ? /** @type {Record<string, unknown>} */ (parsed.usageMetadata)
        : null;
    const usage = rawMeta
      ? normalizeTokenUsage({
          inputTokens: rawMeta.promptTokenCount,
          outputTokens: rawMeta.candidatesTokenCount,
          cacheReadTokens: rawMeta.cachedContentTokenCount,
          cacheWriteTokens: 0,
          totalTokens: rawMeta.totalTokenCount,
        })
      : undefined;

    return usage ? { text: textOut, toolCalls, usage } : { text: textOut, toolCalls };
  }

  /**
   * Executes an Anthropic Messages API (`/v1/messages`) call.
   *
   * @param {ResolvedCandidate} candidate
   * @param {LlmCompletionRequest} request
   * @param {AbortSignal} signal
   * @returns {Promise<{ text: string, toolCalls: LlmToolCall[], usage?: LlmTokenUsage }>}
   */
  async _callAnthropicProtocol(candidate, request, signal) {
    if (!candidate.apiKey) throw new Error('Missing Anthropic API key.');

    /**
     * @param {unknown} content
     * @returns {Array<Record<string, unknown>>}
     */
    const toBlocks = (content) => {
      if (Array.isArray(content)) return /** @type {Array<Record<string, unknown>>} */ (content);
      const str = String(content ?? '');
      return str ? [{ type: 'text', text: str }] : [];
    };

    /** @type {Array<{ role: string, content: string | Array<Record<string, unknown>> }>} */
    const messages = [];
    for (const msg of request.messages) {
      if (msg.role === 'system') continue;
      /** @type {{ role: string, content: string | Array<Record<string, unknown>> }} */
      let nextMsg;
      if (msg.role === 'assistant' && Array.isArray(msg.toolCalls) && msg.toolCalls.length > 0) {
        /** @type {Array<Record<string, unknown>>} */
        const blocks = [
          ...(msg.content ? [{ type: 'text', text: msg.content }] : []),
          ...msg.toolCalls.map((tc) => ({
            type: 'tool_use',
            id: tc.id,
            name: tc.name,
            input: tc.arguments ?? {},
          })),
        ];
        nextMsg = { role: 'assistant', content: blocks };
      } else if (msg.role === 'tool') {
        nextMsg = {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: msg.toolCallId || 'tool_1', content: msg.content }],
        };
      } else if (msg.imageBase64 && msg.role === 'user') {
        nextMsg = {
          role: 'user',
          content: [
            { type: 'text', text: msg.content },
            {
              type: 'image',
              source: {
                type: 'base64',
                media_type: msg.imageMimeType || 'image/jpeg',
                data: msg.imageBase64,
              },
            },
          ],
        };
      } else {
        nextMsg = { role: msg.role, content: msg.content };
      }

      const prev = messages[messages.length - 1];
      if (prev && prev.role === nextMsg.role) {
        const merged = [...toBlocks(prev.content), ...toBlocks(nextMsg.content)];
        prev.content = merged.length > 0 ? merged : [{ type: 'text', text: '' }];
      } else {
        messages.push(nextMsg);
      }
    }

    const enablePromptCache = request.enablePromptCache !== false;
    const hasTools = Boolean(request.tools && request.tools.length > 0);
    if (enablePromptCache && messages.length >= 3) {
      const firstUser = messages[0];
      if (firstUser && firstUser.role === 'user') {
        const blocks = toBlocks(firstUser.content);
        for (let bi = blocks.length - 1; bi >= 0; bi--) {
          const blk = blocks[bi];
          const isNonEmptyText = blk.type === 'text' && typeof blk.text === 'string' && blk.text.length > 0;
          if (isNonEmptyText || blk.type !== 'text') {
            blocks[bi] = { ...blk, cache_control: { type: 'ephemeral' } };
            firstUser.content = blocks;
            break;
          }
        }
      }
    }

    /** @type {Record<string, unknown>} */
    const body = {
      model: candidate.model,
      max_tokens: request.maxTokens ?? 1024,
      temperature: request.temperature ?? 0.1,
      messages,
    };
    if (request.systemPrompt) {
      if (enablePromptCache && (request.systemPrompt.length >= 1024 || hasTools)) {
        body.system = [{ type: 'text', text: request.systemPrompt, cache_control: { type: 'ephemeral' } }];
      } else {
        body.system = request.systemPrompt;
      }
    }
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map((t, idx) => ({
        name: t.name,
        description: t.description,
        input_schema: t.parameters,
        ...(enablePromptCache && idx === (request.tools?.length ?? 0) - 1
          ? { cache_control: { type: 'ephemeral' } }
          : {}),
      }));
    }

    const res = await this._fetch(joinUrl(candidate.baseUrl, '/messages'), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': candidate.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
      signal,
    });

    const rawText = await res.text();
    if (!res.ok) {
      throw new Error(this._redactSecrets(`${candidate.name} HTTP ${res.status}: ${rawText.slice(0, 220)}`));
    }

    const parsed = /** @type {Record<string, unknown>} */ (JSON.parse(rawText));
    const contentBlocks = Array.isArray(parsed.content) ? parsed.content : [];

    let textOut = '';
    /** @type {LlmToolCall[]} */
    const toolCalls = [];

    for (let i = 0; i < contentBlocks.length; i++) {
      const blk = /** @type {Record<string, unknown>} */ (contentBlocks[i]);
      if (blk.type === 'text' && typeof blk.text === 'string') {
        textOut += blk.text;
      } else if (blk.type === 'tool_use' && typeof blk.name === 'string') {
        const input =
          blk.input && typeof blk.input === 'object' && !Array.isArray(blk.input)
            ? /** @type {Record<string, unknown>} */ (blk.input)
            : {};
        toolCalls.push({
          id: typeof blk.id === 'string' && blk.id ? blk.id : `anthropic_call_${i + 1}`,
          name: blk.name,
          arguments: input,
        });
      }
    }

    const rawUsage =
      parsed.usage && typeof parsed.usage === 'object' ? /** @type {Record<string, unknown>} */ (parsed.usage) : null;
    const usage = rawUsage
      ? normalizeTokenUsage({
          inputTokens: rawUsage.input_tokens,
          outputTokens: rawUsage.output_tokens,
          cacheReadTokens: rawUsage.cache_read_input_tokens,
          cacheWriteTokens: rawUsage.cache_creation_input_tokens,
        })
      : undefined;

    return usage ? { text: textOut, toolCalls, usage } : { text: textOut, toolCalls };
  }

  /**
   * Executes a single candidate completion call with timeout + caller abort support.
   *
   * @param {ResolvedCandidate} candidate
   * @param {LlmCompletionRequest} request
   * @param {AbortSignal} [callerSignal]
   * @param {string} [serviceId='browser']
   * @returns {Promise<{ text: string, toolCalls: LlmToolCall[], usage?: LlmTokenUsage }>}
   */
  async _executeCandidate(candidate, request, callerSignal, serviceId = 'browser') {
    const settings = this._getSettings();
    const ta = resolveTaskAgentSettings(settings, serviceId);
    const { signal, cleanup } = createTimeoutAbortSignal(ta.llmTimeoutMs, callerSignal);
    const effectiveRequest =
      !isVisionCapableModel(candidate.id, candidate.model) && request.messages.some((m) => Boolean(m.imageBase64))
        ? {
            ...request,
            messages: request.messages.map((m) =>
              m.imageBase64 ? { ...m, imageBase64: undefined, imageMimeType: undefined } : m
            ),
          }
        : request;
    try {
      if (candidate.protocol === 'gemini' || candidate.protocol === 'vertex') {
        return await this._callGeminiProtocol(candidate, effectiveRequest, signal);
      }
      if (candidate.protocol === 'anthropic') {
        return await this._callAnthropicProtocol(candidate, effectiveRequest, signal);
      }
      return await this._callOpenAiCompatible(candidate, effectiveRequest, signal);
    } catch (err) {
      throw new Error(this._redactSecrets(err));
    } finally {
      cleanup();
    }
  }

  /**
   * Completes an LLM turn with automatic local-first failover across enabled configured cloud providers.
   *
   * @param {LlmCompletionRequest} request
   * @param {AbortSignal} [callerSignal]
   * @param {{ serviceId?: string }} [options]
   * @returns {Promise<LlmCompletionResponse>}
   */
  async completeWithFallback(request, callerSignal, options = {}) {
    const serviceId = options?.serviceId || 'browser';
    let candidates = await this.resolveCandidates({ serviceId });
    if (candidates.length === 0) {
      throw new Error(
        'No enabled local LLM runner or configured cloud fallback provider is available. Start LM Studio/Ollama or configure a cloud API key in the Dashboard.'
      );
    }
    if (request.preferVision) {
      const vision = candidates.filter((c) => isVisionCapableModel(c.id, c.model));
      const nonVision = candidates.filter((c) => !isVisionCapableModel(c.id, c.model));
      if (vision.length > 0 && nonVision.length > 0) {
        candidates = [...vision, ...nonVision];
      }
    }

    /** @type {LlmAttemptRecord[]} */
    const attempts = [];
    let lastError = 'Unknown LLM error';

    for (let i = 0; i < candidates.length; i++) {
      if (callerSignal?.aborted) {
        throw new Error('Task aborted by caller or operator.');
      }
      const candidate = candidates[i];
      const t0 = Date.now();
      try {
        const result = await this._executeCandidate(candidate, request, callerSignal, serviceId);
        const latencyMs = Date.now() - t0;
        attempts.push({ providerId: candidate.id, model: candidate.model, ok: true, latencyMs, error: null });
        return {
          text: result.text,
          toolCalls: result.toolCalls,
          providerId: candidate.id,
          providerName: candidate.name,
          kind: candidate.kind,
          model: candidate.model,
          latencyMs,
          fellBack: i > 0,
          attempts,
          ...(result.usage ? { usage: result.usage } : {}),
        };
      } catch (err) {
        const latencyMs = Date.now() - t0;
        if (callerSignal?.aborted) {
          throw new Error('Task aborted by caller or operator.');
        }
        const message = this._redactSecrets(err);
        lastError = message;
        attempts.push({ providerId: candidate.id, model: candidate.model, ok: false, latencyMs, error: message });
      }
    }

    throw new Error(
      this._redactSecrets(
        `All configured LLM providers failed (${attempts.map((a) => `${a.providerId}: ${a.error}`).join('; ') || lastError})`
      )
    );
  }

  /**
   * Runs a lightweight `"Reply with OK"` connectivity test against either a specific provider or the active fallback chain.
   *
   * @param {ToggleableProviderId} [providerId]
   * @returns {Promise<{ ok: boolean, providerId: string | null, model: string | null, latencyMs: number, reply: string | null, error: string | null }>}
   */
  async testProvider(providerId) {
    const t0 = Date.now();
    try {
      if (providerId) {
        const summary = await this.probeAll({ force: true });
        const settings = this._getSettings();
        const local = summary.localRunners.find((r) => r.id === providerId);
        const cloud = summary.cloudProviders.find((c) => c.id === providerId);
        const dummySettings = {
          ...settings,
          agentEnabled: true,
          agentProvider: providerId,
          agentFallbackEnabled: Boolean(cloud),
          agentDisabledProviders: settings.agentDisabledProviders.filter((id) => id !== providerId),
          services: {
            ...settings.services,
            browser: {
              ...settings.services.browser,
              taskAgent: {
                ...resolveTaskAgentSettings(settings, 'browser'),
                enabled: true,
                provider: providerId,
                fallbackEnabled: Boolean(cloud),
              },
            },
          },
        };
        const candidates = this._buildCandidatesFromProbe(dummySettings, local ? [local] : [], cloud ? [cloud] : []);
        if (candidates.length === 0) {
          return {
            ok: false,
            providerId,
            model: null,
            latencyMs: Date.now() - t0,
            reply: null,
            error: local?.error || cloud?.error || 'Provider unavailable or not configured',
          };
        }
        const cand = candidates[0];
        const res = await this._executeCandidate(cand, {
          systemPrompt: 'Respond with OK only.',
          messages: [{ role: 'user', content: 'Reply with OK.' }],
          maxTokens: 16,
          temperature: 0,
        });
        return {
          ok: true,
          providerId: cand.id,
          model: cand.model,
          latencyMs: Date.now() - t0,
          reply: res.text.trim() || 'OK',
          error: null,
        };
      }

      const res = await this.completeWithFallback({
        systemPrompt: 'Respond with OK only.',
        messages: [{ role: 'user', content: 'Reply with OK.' }],
        maxTokens: 16,
        temperature: 0,
      });
      return {
        ok: true,
        providerId: res.providerId,
        model: res.model,
        latencyMs: Date.now() - t0,
        reply: res.text.trim() || 'OK',
        error: null,
      };
    } catch (err) {
      return {
        ok: false,
        providerId: providerId ?? null,
        model: null,
        latencyMs: Date.now() - t0,
        reply: null,
        error: this._redactSecrets(err),
      };
    }
  }

  /**
   * Discovers embedding-capable models from enabled local runners (distinct from chat-model ranking).
   *
   * @param {{ signal?: AbortSignal }} [opts]
   * @returns {Promise<Array<{ providerId: string, baseUrl: string, isLoopback: boolean, models: string[] }>>}
   */
  async discoverEmbeddingModels(opts = {}) {
    void opts;
    const settings = this._getSettings();
    /** @type {Set<string>} */
    const disabled = new Set(Array.isArray(settings.agentDisabledProviders) ? settings.agentDisabledProviders : []);
    /** @type {Array<{ providerId: string, baseUrl: string, isLoopback: boolean, models: string[] }>} */
    const out = [];

    for (const runner of LOCAL_RUNNERS) {
      if (disabled.has(runner.id)) continue;
      const baseUrl = String(
        (runner.id === 'custom_local' ? settings.agentCustomLocalUrl : runner.defaultBaseUrl) || ''
      ).replace(/\/+$/, '');
      if (!baseUrl) continue;
      try {
        if (runner.id === 'ollama') {
          const res = await this._probeJson(`${baseUrl}/api/tags`);
          const data = /** @type {any} */ (res.ok ? res.json : null);
          const rawModels = Array.isArray(data?.models)
            ? data.models.map((/** @type {any} */ m) => String(m?.name || m?.model || '')).filter(Boolean)
            : [];
          const ranked = rankEmbeddingModels(rawModels);
          if (ranked.length > 0) {
            out.push({ providerId: runner.id, baseUrl, isLoopback: isLoopbackProviderUrl(baseUrl), models: ranked });
          }
        } else {
          const res = await this._probeJson(`${baseUrl}/v1/models`);
          const data = /** @type {any} */ (res.ok ? res.json : null);
          const rawModels = Array.isArray(data?.data)
            ? data.data.map((/** @type {any} */ m) => String(m?.id || '')).filter(Boolean)
            : [];
          const ranked = rankEmbeddingModels(rawModels);
          if (ranked.length > 0) {
            out.push({ providerId: runner.id, baseUrl, isLoopback: isLoopbackProviderUrl(baseUrl), models: ranked });
          }
        }
      } catch {
        // Runner not running or unreachable; skip silently
      }
    }
    return out;
  }

  /**
   * Generates dense float embeddings for a batch of text chunks via Ollama (/api/embed) or an OpenAI-compatible (/v1/embeddings) endpoint.
   *
   * @param {string[]} texts
   * @param {{ model?: string, providerId?: string, signal?: AbortSignal, timeoutMs?: number }} [opts]
   * @returns {Promise<{ vectors: number[][], dims: number, providerId: string, model: string, isLoopback: boolean }>}
   */
  async embedTexts(texts, opts = {}) {
    if (!Array.isArray(texts) || texts.length === 0) {
      return { vectors: [], dims: 0, providerId: opts.providerId || 'none', model: opts.model || '', isLoopback: true };
    }
    const settings = this._getSettings();
    /** @type {Set<string>} */
    const disabled = new Set(Array.isArray(settings.agentDisabledProviders) ? settings.agentDisabledProviders : []);
    const timeoutMs = Math.max(2_000, Math.min(120_000, Number(opts.timeoutMs) || 30_000));

    /** @type {Array<{ providerId: string, baseUrl: string, apiKey: string | null, model: string, kind: 'ollama' | 'openai' }>} */
    const candidates = [];

    const requestedProvider =
      typeof opts.providerId === 'string' && opts.providerId.trim() ? opts.providerId.trim() : null;
    const requestedModel = typeof opts.model === 'string' && opts.model.trim() ? opts.model.trim() : null;

    const addLocalCandidate = (
      /** @type {string} */ id,
      /** @type {string} */ defaultBase,
      /** @type {'ollama' | 'openai'} */ kind,
      /** @type {string} */ fallbackModel
    ) => {
      if (requestedProvider && requestedProvider !== id) return;
      if (disabled.has(id)) return;
      const baseUrl = String(defaultBase || '').replace(/\/+$/, '');
      if (!baseUrl) return;
      candidates.push({ providerId: id, baseUrl, apiKey: null, model: requestedModel || fallbackModel, kind });
    };

    // 1. Discovered local embedding models first
    if (!requestedProvider || LOCAL_RUNNER_IDS.includes(/** @type {LocalRunnerId} */ (requestedProvider))) {
      const discovered = await this.discoverEmbeddingModels({ signal: opts.signal }).catch(() => []);
      for (const entry of discovered) {
        if (requestedProvider && entry.providerId !== requestedProvider) continue;
        const kind = entry.providerId === 'ollama' ? 'ollama' : 'openai';
        candidates.push({
          providerId: entry.providerId,
          baseUrl: entry.baseUrl,
          apiKey: null,
          model: requestedModel || entry.models[0],
          kind,
        });
      }
      if (candidates.length === 0 && requestedModel) {
        addLocalCandidate('ollama', 'http://127.0.0.1:11434', 'ollama', requestedModel);
        addLocalCandidate('lmstudio', 'http://127.0.0.1:1234', 'openai', requestedModel);
      }
    }

    // 2. OpenAI / OpenRouter / custom_cloud if configured
    /** @type {CloudProviderId[]} */
    const cloudEmbeddingIds = ['openai', 'openrouter', 'custom_cloud'];
    for (const cloudId of cloudEmbeddingIds) {
      if (requestedProvider && requestedProvider !== cloudId) continue;
      if (disabled.has(cloudId)) continue;
      const apiKey = this._secretsStore ? this._secretsStore.getSecret(cloudId).value : null;
      if (!apiKey) continue;
      const meta = CLOUD_PROVIDER_MAP.get(cloudId);
      const baseUrl = String((cloudId === 'custom_cloud' ? settings.agentCustomCloudUrl : meta?.baseUrl) || '').replace(
        /\/+$/,
        ''
      );
      if (!baseUrl) continue;
      const model =
        requestedModel || (cloudId === 'openai' ? 'text-embedding-3-small' : 'openai/text-embedding-3-small');
      candidates.push({ providerId: cloudId, baseUrl, apiKey, model, kind: 'openai' });
    }

    if (candidates.length === 0) {
      throw new Error('No embedding provider or embedding model is available.');
    }

    /** @type {string[]} */
    const errors = [];
    for (const cand of candidates) {
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), timeoutMs);
      // Keep awaited timer ref'd until cleared in finally (Node 22 safety).
      const onCallerAbort = () => ac.abort();
      opts.signal?.addEventListener('abort', onCallerAbort, { once: true });

      try {
        /** @type {Record<string, string>} */
        const headers = { 'content-type': 'application/json' };
        if (cand.apiKey) {
          headers.authorization = `Bearer ${cand.apiKey}`;
        }
        const url = cand.kind === 'ollama' ? `${cand.baseUrl}/api/embed` : `${cand.baseUrl}/v1/embeddings`;
        /** @type {Record<string, unknown>} */
        const fetchOpts = {
          method: 'POST',
          headers,
          body: JSON.stringify({ model: cand.model, input: texts }),
          signal: ac.signal,
        };
        if (cand.providerId === 'custom_cloud' || cand.providerId === 'custom_local') {
          const ssrfCheck = await validateOutboundUrl(
            url,
            cand.providerId === 'custom_local' ? { allowPrivate: true, blockMetadataIps: true } : undefined
          );
          if (!ssrfCheck.ok) {
            throw new Error(`${cand.providerId} embedding URL blocked by SSRF guard: ${ssrfCheck.reason}`);
          }
          fetchOpts.redirect = 'error';
          if (this._fetch === fetch && ssrfCheck.resolvedIps.length > 0) {
            fetchOpts.dispatcher = getPinnedPool(ssrfCheck.url, ssrfCheck.resolvedIps[0]);
          }
        }
        const res = await this._fetch(url, /** @type {RequestInit} */ (fetchOpts));
        if (!res.ok) {
          const bodyText = await res.text().catch(() => '');
          throw new Error(`HTTP ${res.status}: ${bodyText.slice(0, 200)}`);
        }
        const json = /** @type {any} */ (await res.json());
        /** @type {number[][]} */
        let vectors = [];
        if (cand.kind === 'ollama' && Array.isArray(json?.embeddings)) {
          vectors = json.embeddings;
        } else if (Array.isArray(json?.data)) {
          vectors = json.data
            .slice()
            .sort((/** @type {any} */ a, /** @type {any} */ b) => (Number(a?.index) || 0) - (Number(b?.index) || 0))
            .map((/** @type {any} */ item) => item?.embedding);
        }
        if (vectors.length !== texts.length || !Array.isArray(vectors[0]) || vectors[0].length === 0) {
          throw new Error('Embedding response did not contain expected vectors.');
        }
        return {
          vectors,
          dims: vectors[0].length,
          providerId: cand.providerId,
          model: cand.model,
          isLoopback: isLoopbackProviderUrl(cand.baseUrl),
        };
      } catch (err) {
        errors.push(`${cand.providerId}: ${this._redactSecrets(err)}`);
      } finally {
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onCallerAbort);
      }
    }

    throw new Error(`All embedding providers failed: ${errors.join('; ')}`);
  }
}
