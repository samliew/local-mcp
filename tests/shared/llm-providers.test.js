// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  CLOUD_PROVIDER_IDS,
  LOCAL_RUNNER_IDS,
  LlmProviderRouter,
  parseFallbackToolCallsFromText,
  rankLocalModels,
  isVisionCapableModel,
  sanitizeSchemaForGemini,
} from '../../src/shared/llm-providers.js';
import { LlmSecretsStore } from '../../src/shared/llm-secrets-store.js';
import { DEFAULT_USER_SETTINGS, mergeUserSettings } from '../../src/shared/settings-store.js';

/**
 * Helper to create a mocked Fetch Response object.
 *
 * @param {number} status
 * @param {unknown} payload
 * @returns {Response}
 */
function mockJsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('LlmProviderRouter — local runners, cloud fallbacks & per-provider toggles', () => {
  it('ranks non-embedding tool models first and extracts fallback JSON tool calls from text', () => {
    const ranked = rankLocalModels(['nomic-embed-text:latest', 'custom-model:7b', 'qwen2.5:14b-instruct']);
    assert.equal(ranked[0], 'qwen2.5:14b-instruct');
    assert.equal(ranked.includes('nomic-embed-text:latest'), false);

    const parsed = parseFallbackToolCallsFromText(
      'Sure, clicking now:\n```json\n{"name":"browser_click","arguments":{"element":"Login","ref":"e12"}}\n```'
    );
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].name, 'browser_click');
    assert.deepEqual(parsed[0].arguments, { element: 'Login', ref: 'e12' });
  });

  it('auto-detects all local runners (LM Studio loaded models, Ollama /api/ps, custom local) and respects per-provider toggles', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-llm-'));
    try {
      const secrets = new LlmSecretsStore(path.join(tmpDir, 'config.json'), {
        GEMINI_API_KEY: 'AIzaSyTestKey123456',
      });
      await secrets.load();

      let settings = mergeUserSettings(
        {
          agentCustomLocalUrl: 'http://127.0.0.1:9999/v1',
          agentCustomLocalModel: 'my-custom-fast',
        },
        DEFAULT_USER_SETTINGS
      );

      /** @type {typeof fetch} */
      const fakeFetch = async (input) => {
        const url = String(input);
        if (url === 'http://127.0.0.1:1234/api/v0/models') {
          return mockJsonResponse(200, {
            data: [
              { id: 'text-embedding-nomic', type: 'embeddings', state: 'loaded' },
              { id: 'qwen2.5-14b-instruct', type: 'llm', state: 'loaded' },
              { id: 'other-not-loaded', type: 'llm', state: 'not-loaded' },
            ],
          });
        }
        if (url === 'http://127.0.0.1:11434/api/ps') {
          return mockJsonResponse(200, { models: [{ name: 'llama3.2:latest' }] });
        }
        if (url === 'http://127.0.0.1:11434/api/tags') {
          return mockJsonResponse(200, { models: [{ name: 'llama3.2:latest' }, { name: 'qwen2.5:7b' }] });
        }
        if (url === 'http://127.0.0.1:9999/v1/models') {
          return mockJsonResponse(200, { data: [{ id: 'my-custom-fast' }] });
        }
        throw new Error(`ECONNREFUSED ${url}`);
      };

      const router = new LlmProviderRouter({
        getSettings: () => settings,
        secretsStore: secrets,
        fetchFn: fakeFetch,
      });

      const summary = await router.probeAll({ force: true });
      assert.equal(summary.localRunners.length, LOCAL_RUNNER_IDS.length);
      assert.equal(summary.cloudProviders.length, CLOUD_PROVIDER_IDS.length);
      assert.equal(summary.available, true);
      // Custom local is checked first when configured & online
      assert.equal(summary.activeProvider, 'custom_local');
      assert.equal(summary.activeModel, 'my-custom-fast');

      const lm = summary.localRunners.find((r) => r.id === 'lmstudio');
      assert.ok(lm?.online);
      // Loaded model ranked first, followed by other discovered non-embedding models
      assert.deepEqual(lm?.models, ['qwen2.5-14b-instruct', 'other-not-loaded']);

      // User can switch LM Studio to another discovered model via agentLocalModels
      settings = mergeUserSettings(
        { agentDisabledProviders: ['custom_local'], agentLocalModels: { lmstudio: 'other-not-loaded' } },
        settings
      );
      router.invalidateCache();
      const switched = await router.probeAll({ force: true });
      assert.equal(switched.activeProvider, 'lmstudio');
      assert.equal(switched.activeModel, 'other-not-loaded');

      // Reordering agentLocalFallbackOrder prioritizes ollama over lmstudio
      settings = mergeUserSettings({ agentLocalFallbackOrder: ['ollama', 'lmstudio'] }, settings);
      router.invalidateCache();
      const reordered = await router.probeAll({ force: true });
      assert.equal(reordered.activeProvider, 'ollama');
      assert.equal(reordered.activeModel, 'llama3.2:latest');

      // Restore lmstudio-first order before disabling tests
      settings = mergeUserSettings({ agentLocalFallbackOrder: ['lmstudio', 'ollama'] }, settings);

      // Dynamically disable custom_local and lmstudio -> automatically selects ollama
      settings = mergeUserSettings({ agentDisabledProviders: ['custom_local', 'lmstudio'] }, settings);
      router.invalidateCache();
      const afterDisable = await router.probeAll({ force: true });
      assert.equal(afterDisable.activeProvider, 'ollama');
      assert.equal(afterDisable.activeModel, 'llama3.2:latest');

      // Disable ollama AND google_ai_studio -> no enabled available providers remain -> available=false
      settings = mergeUserSettings(
        { agentDisabledProviders: ['custom_local', 'lmstudio', 'ollama', 'google_ai_studio'] },
        settings
      );
      router.invalidateCache();
      assert.equal(await router.hasAvailableProvider(), false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('automatically fails over from failing local runner to Google AI Studio, OpenRouter, OpenAI, Vertex ADC, and Anthropic', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-llm-failover-'));
    try {
      const secrets = new LlmSecretsStore(path.join(tmpDir, 'config.json'), {
        GEMINI_API_KEY: 'AIzaSyFailoverTest1234',
        OPENROUTER_API_KEY: 'sk-or-test-123456',
        OPENAI_API_KEY: 'sk-openai-test-123456',
        ANTHROPIC_API_KEY: 'sk-ant-test-123456',
      });
      await secrets.load();

      let settings = mergeUserSettings(
        {
          agentVertexProject: 'demo-gcp-proj',
          agentVertexLocation: 'us-central1',
          agentCloudFallbackOrder: [
            'google_ai_studio',
            'openrouter',
            'openai',
            'google_vertex',
            'anthropic',
            'custom_cloud',
          ],
        },
        DEFAULT_USER_SETTINGS
      );

      /** @type {string[]} */
      const calledUrls = [];

      /** @type {typeof fetch} */
      const fakeFetch = async (input, init) => {
        const url = String(input);
        calledUrls.push(url);
        if (url === 'http://127.0.0.1:1234/api/v0/models') {
          return mockJsonResponse(200, { data: [{ id: 'qwen2.5-7b', type: 'llm', state: 'loaded' }] });
        }
        if (url === 'http://127.0.0.1:1234/v1/chat/completions') {
          return mockJsonResponse(500, { error: 'Out of VRAM' });
        }
        if (url.startsWith('https://generativelanguage.googleapis.com/')) {
          return mockJsonResponse(429, { error: { message: 'Quota exceeded' } });
        }
        if (url === 'https://openrouter.ai/api/v1/chat/completions') {
          const parsedBody = JSON.parse(String(init?.body ?? '{}'));
          assert.equal(parsedBody.model, 'google/gemini-2.5-flash');
          return mockJsonResponse(200, {
            choices: [
              {
                message: {
                  content: '',
                  tool_calls: [
                    {
                      id: 'tc_1',
                      type: 'function',
                      function: { name: 'browser_click', arguments: JSON.stringify({ ref: 'e5', element: 'Sign in' }) },
                    },
                  ],
                },
              },
            ],
          });
        }
        if (url.includes('-aiplatform.googleapis.com/')) {
          const auth = new Headers(init?.headers).get('authorization');
          assert.equal(auth, 'Bearer adc-mock-token');
          return mockJsonResponse(200, {
            candidates: [
              {
                content: {
                  parts: [{ functionCall: { name: 'agent_complete', args: { summary: 'Done via Vertex ADC' } } }],
                },
              },
            ],
          });
        }
        if (url === 'https://api.anthropic.com/v1/messages') {
          return mockJsonResponse(200, {
            content: [{ type: 'tool_use', id: 'tu_1', name: 'agent_complete', input: { summary: 'Done via Claude' } }],
          });
        }
        throw new Error(`ECONNREFUSED ${url}`);
      };

      const router = new LlmProviderRouter({
        getSettings: () => settings,
        secretsStore: secrets,
        fetchFn: fakeFetch,
        execFileFn: async () => ({ stdout: 'adc-mock-token\n' }),
      });

      // 1. Local LM Studio errors 500 -> Google AI Studio 429 -> OpenRouter succeeds
      const res = await router.completeWithFallback({
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Click sign in' }],
        tools: [{ name: 'browser_click', description: 'Click', parameters: { type: 'object', properties: {} } }],
      });
      assert.equal(res.providerId, 'openrouter');
      assert.equal(res.fellBack, true);
      assert.equal(res.attempts.length, 3);
      assert.equal(res.attempts[0].providerId, 'lmstudio');
      assert.equal(res.attempts[1].providerId, 'google_ai_studio');
      assert.equal(res.attempts[2].providerId, 'openrouter');
      assert.equal(res.toolCalls[0].name, 'browser_click');

      // 2. Direct Vertex AI (via gcloud ADC) protocol test (with local runner disabled)
      settings = mergeUserSettings(
        {
          agentDisabledProviders: ['lmstudio'],
          agentCloudFallbackOrder: ['google_vertex'],
          agentFallbackEnabled: true,
        },
        settings
      );
      router.invalidateCache();
      const vertexRes = await router.completeWithFallback({
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Finish', imageBase64: 'AAAA', imageMimeType: 'image/jpeg' }],
        tools: [
          {
            name: 'agent_complete',
            description: 'Done',
            parameters: { type: 'object', properties: { summary: { type: 'string' } }, additionalProperties: false },
          },
        ],
      });
      assert.equal(vertexRes.providerId, 'google_vertex');
      assert.equal(vertexRes.toolCalls[0].name, 'agent_complete');

      // 3. Direct Anthropic Messages API protocol test (with local runner disabled)
      settings = mergeUserSettings(
        {
          agentDisabledProviders: ['lmstudio'],
          agentCloudFallbackOrder: ['anthropic'],
          agentFallbackEnabled: true,
        },
        settings
      );
      router.invalidateCache();
      const claudeRes = await router.completeWithFallback({
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'Finish', imageBase64: 'AAAA', imageMimeType: 'image/jpeg' }],
        tools: [{ name: 'agent_complete', description: 'Done', parameters: { type: 'object', properties: {} } }],
      });
      assert.equal(claudeRes.providerId, 'anthropic');
      assert.equal(claudeRes.toolCalls[0].name, 'agent_complete');
      assert.ok(calledUrls.some((u) => u.includes('openrouter.ai')));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('sends Gemini keys via x-goog-api-key header, redacts errors, strips images for text-only fallback, deduplicates shared ports, and scopes agentModel', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-llm-hardening-'));
    try {
      const secrets = new LlmSecretsStore(path.join(tmpDir, 'config.json'), {
        GEMINI_API_KEY: 'AIzaSySecretHeaderOnly99',
        OPENAI_API_KEY: 'sk-openai-secret-9999',
        LBM_CUSTOM_LOCAL_API_KEY: 'local-secret-xyz',
      });
      await secrets.load();

      let settings = mergeUserSettings(
        {
          agentProvider: 'openai',
          agentModel: 'gpt-4.1-mini',
          agentFallbackEnabled: true,
          agentCloudFallbackOrder: ['google_ai_studio', 'openai'],
        },
        DEFAULT_USER_SETTINGS
      );

      /** @type {string[]} */
      const seenGeminiUrls = [];
      /** @type {string | null} */
      let seenGeminiHeader = null;
      let fallbackSawImage = false;

      /** @type {typeof fetch} */
      const fakeFetch = async (input, init) => {
        const url = String(input);
        if (url === 'http://127.0.0.1:1234/api/v0/models') {
          return mockJsonResponse(200, { data: [{ id: 'qwen2.5-vl-7b', type: 'llm', state: 'loaded' }] });
        }
        if (url === 'http://127.0.0.1:1234/v1/chat/completions') {
          return mockJsonResponse(500, { error: 'LM Studio vision crashed' });
        }
        // Port 8080 shared by llamacpp and mlx
        if (url === 'http://127.0.0.1:8080/v1/models') {
          return mockJsonResponse(200, { data: [{ id: 'my-llama-3b' }] });
        }
        if (url === 'http://127.0.0.1:8080/v1/chat/completions') {
          const body = JSON.parse(String(init?.body ?? '{}'));
          fallbackSawImage = JSON.stringify(body.messages).includes('image_url');
          return mockJsonResponse(200, {
            choices: [{ message: { content: 'text-only fallback ok' } }],
          });
        }
        if (url.startsWith('https://generativelanguage.googleapis.com/')) {
          seenGeminiUrls.push(url);
          seenGeminiHeader = new Headers(init?.headers).get('x-goog-api-key');
          return mockJsonResponse(400, {
            error: { message: 'Rejected AIzaSySecretHeaderOnly99 at ?key=AIzaSySecretHeaderOnly99' },
          });
        }
        throw new Error(`ECONNREFUSED ${url}`);
      };

      const router = new LlmProviderRouter({
        getSettings: () => settings,
        secretsStore: secrets,
        fetchFn: fakeFetch,
      });

      // 1. Global agentModel for openai must NOT overwrite local runner's selectedModel; secrets summary includes custom_local
      const summary = await router.probeAll({ force: true });
      const llama = summary.localRunners.find((r) => r.id === 'llamacpp');
      assert.equal(llama?.selectedModel, 'my-llama-3b');
      assert.equal(summary.secrets.custom_local.configured, true);

      // 2. Shared port (:8080 llamacpp + mlx) deduplicates to a single local candidate
      settings = mergeUserSettings({ agentProvider: 'auto', agentModel: '', agentFallbackEnabled: false }, settings);
      router.invalidateCache();
      const candidates = await router.resolveCandidates({ forceProbe: true });
      assert.equal(candidates.filter((c) => c.baseUrl === 'http://127.0.0.1:8080/v1').length, 1);

      // 3. Gemini uses x-goog-api-key header (never ?key= in URL) & error redacts secrets
      settings = mergeUserSettings(
        {
          agentDisabledProviders: ['lmstudio', 'llamacpp', 'mlx', 'openai'],
          agentCloudFallbackOrder: ['google_ai_studio'],
          agentFallbackEnabled: true,
        },
        settings
      );
      router.invalidateCache();
      await assert.rejects(
        () =>
          router.completeWithFallback({
            systemPrompt: 'sys',
            messages: [{ role: 'user', content: 'hi' }],
          }),
        (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          assert.equal(msg.includes('AIzaSySecretHeaderOnly99'), false);
          assert.match(msg, /\[REDACTED\]/);
          return true;
        }
      );
      assert.equal(seenGeminiHeader, 'AIzaSySecretHeaderOnly99');
      assert.equal(
        seenGeminiUrls.some((u) => u.includes('key=')),
        false
      );

      // 4. Failing vision primary (lmstudio qwen2.5-vl-7b) -> non-vision local fallback (llamacpp my-llama-3b) strips imageBase64
      settings = mergeUserSettings(
        { agentDisabledProviders: [], agentProvider: 'auto', agentModel: '', agentFallbackEnabled: false },
        settings
      );
      router.invalidateCache();
      const textOnlyRes = await router.completeWithFallback({
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'describe', imageBase64: 'AAAA', imageMimeType: 'image/jpeg' }],
      });
      assert.equal(textOnlyRes.providerId, 'llamacpp');
      assert.equal(textOnlyRes.fellBack, true);
      assert.equal(fallbackSawImage, false, 'Non-vision model must not receive image_url payload');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('redacts cached ADC/Bearer tokens, prevents stale probeAll cache overwrites, separates custom_local probeKey, joins array content, validates vertexLocation, and coalesces same-role turns', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-llm-hardening2-'));
    try {
      const secrets = new LlmSecretsStore(path.join(tmpDir, 'config.json'), {
        OPENAI_API_KEY: 'sk-openai-hardening-secret',
        ANTHROPIC_API_KEY: 'sk-ant-hardening-secret',
      });
      await secrets.load();

      // 1. Redact cached Vertex ADC token (raw + encodeURIComponent) and Bearer tokens in errors
      const adcSecret = 'ya29.adc+secret/tok=1';
      let settings = mergeUserSettings(
        {
          agentVertexProject: 'demo-proj',
          agentVertexLocation: 'us-central1',
          agentCloudFallbackOrder: ['google_vertex'],
          agentDisabledProviders: ['openai', 'anthropic'],
          agentFallbackEnabled: true,
        },
        DEFAULT_USER_SETTINGS
      );

      let vertexFetchCalled = 0;
      const router = new LlmProviderRouter({
        getSettings: () => settings,
        secretsStore: secrets,
        execFileFn: async () => ({ stdout: `${adcSecret}\n` }),
        fetchFn: async (input) => {
          const url = String(input);
          if (url.includes('-aiplatform.googleapis.com/')) {
            vertexFetchCalled += 1;
            return mockJsonResponse(500, {
              error: {
                message: `Leak raw=${adcSecret} enc=${encodeURIComponent(adcSecret)} Authorization: Bearer sk-bearer-leak-987654`,
              },
            });
          }
          throw new Error(`ECONNREFUSED ${url}`);
        },
      });

      await assert.rejects(
        () => router.completeWithFallback({ systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi' }] }),
        (/** @type {any} */ err) => {
          const msg = String(err?.message ?? '');
          assert.equal(msg.includes(adcSecret), false);
          assert.equal(msg.includes(encodeURIComponent(adcSecret)), false);
          assert.equal(msg.includes('sk-bearer-leak-987654'), false);
          assert.equal(msg.includes('Bearer [REDACTED]'), true);
          return true;
        }
      );
      assert.equal(vertexFetchCalled, 1);

      // 2. Reject invalid agentVertexLocation before issuing fetch
      vertexFetchCalled = 0;
      settings = { ...settings, agentVertexLocation: 'us-central1/../../evil' };
      await assert.rejects(
        () => router.completeWithFallback({ systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi' }] }),
        /Invalid Google Cloud Vertex AI location/
      );
      assert.equal(vertexFetchCalled, 0);

      // 3. probeAll race guard: stale in-flight probe must not overwrite cache invalidated mid-flight
      let lmProbeModel = 'stale-model';
      /** @type {() => void} */
      let releaseSlowProbe = () => {};
      let holdFirstProbe = true;
      const raceRouter = new LlmProviderRouter({
        getSettings: () =>
          mergeUserSettings(
            {
              agentDisabledProviders: ['ollama', 'llamacpp', 'mlx', 'custom_local'],
            },
            DEFAULT_USER_SETTINGS
          ),
        secretsStore: secrets,
        fetchFn: async (input) => {
          const url = String(input);
          if (url === 'http://127.0.0.1:1234/api/v0/models') {
            if (holdFirstProbe) {
              holdFirstProbe = false;
              await new Promise((resolve) => {
                releaseSlowProbe = () => resolve(undefined);
              });
              return mockJsonResponse(200, { data: [{ id: 'stale-model', type: 'llm', state: 'loaded' }] });
            }
            return mockJsonResponse(200, { data: [{ id: lmProbeModel, type: 'llm', state: 'loaded' }] });
          }
          throw new Error(`ECONNREFUSED ${url}`);
        },
      });

      const stalePromise = raceRouter.probeAll();
      await new Promise((r) => setTimeout(r, 15));
      raceRouter.invalidateCache();
      lmProbeModel = 'fresh-model';
      const freshSummary = await raceRouter.probeAll();
      assert.equal(freshSummary.activeModel, 'fresh-model');
      releaseSlowProbe();
      await stalePromise;
      const cachedSummary = await raceRouter.probeAll();
      assert.equal(cachedSummary.activeModel, 'fresh-model');

      // 4. custom_local sharing :8080 with llamacpp uses distinct probeKey so fallback works + OpenAI array content
      /** @type {string[]} */
      const modelsAttempted = [];
      const customRouter = new LlmProviderRouter({
        getSettings: () =>
          mergeUserSettings(
            {
              agentProvider: 'auto',
              agentCustomLocalUrl: 'http://127.0.0.1:8080/v1',
              agentCustomLocalModel: 'custom-local-model',
              agentDisabledProviders: ['lmstudio', 'ollama', 'mlx'],
              agentFallbackEnabled: false,
            },
            DEFAULT_USER_SETTINGS
          ),
        secretsStore: secrets,
        fetchFn: async (input, init) => {
          const url = String(input);
          if (url === 'http://127.0.0.1:8080/v1/models') {
            return mockJsonResponse(200, { data: [{ id: 'llama-shared-port' }] });
          }
          if (url === 'http://127.0.0.1:8080/v1/chat/completions') {
            const body = JSON.parse(String(init?.body ?? '{}'));
            modelsAttempted.push(body.model);
            if (body.model === 'custom-local-model') {
              return mockJsonResponse(500, { error: 'custom_local failed' });
            }
            return mockJsonResponse(200, {
              choices: [
                {
                  message: {
                    content: [
                      { type: 'text', text: 'Array part 1 ' },
                      { type: 'text', text: 'Array part 2' },
                    ],
                  },
                },
              ],
            });
          }
          throw new Error(`ECONNREFUSED ${url}`);
        },
      });
      const arrayRes = await customRouter.completeWithFallback({
        systemPrompt: 'sys',
        messages: [{ role: 'user', content: 'hello' }],
      });
      assert.deepEqual(modelsAttempted, ['custom-local-model', 'llama-shared-port']);
      assert.equal(arrayRes.providerId, 'llamacpp');
      assert.equal(arrayRes.text, 'Array part 1 Array part 2');

      // 5. Gemini (Vertex) & Anthropic coalesce consecutive identical-role messages
      /** @type {any} */
      let seenVertexBody = null;
      /** @type {any} */
      let seenAnthropicBody = null;
      let protoSettings = mergeUserSettings(
        {
          agentVertexProject: 'demo-proj',
          agentVertexLocation: 'us-central1',
          agentCloudFallbackOrder: ['google_vertex'],
          agentDisabledProviders: ['openai', 'anthropic'],
          agentFallbackEnabled: true,
        },
        DEFAULT_USER_SETTINGS
      );
      const protoRouter = new LlmProviderRouter({
        getSettings: () => protoSettings,
        secretsStore: secrets,
        execFileFn: async () => ({ stdout: 'adc-ok\n' }),
        fetchFn: async (input, init) => {
          const url = String(input);
          if (url.includes('-aiplatform.googleapis.com/')) {
            seenVertexBody = JSON.parse(String(init?.body ?? '{}'));
            return mockJsonResponse(200, {
              candidates: [{ content: { parts: [{ text: 'coalesced gemini ok' }] } }],
            });
          }
          if (url === 'https://api.anthropic.com/v1/messages') {
            seenAnthropicBody = JSON.parse(String(init?.body ?? '{}'));
            return mockJsonResponse(200, {
              content: [{ type: 'text', text: 'coalesced claude ok' }],
            });
          }
          throw new Error(`ECONNREFUSED ${url}`);
        },
      });

      await protoRouter.completeWithFallback({
        systemPrompt: 'sys',
        messages: [
          { role: 'user', content: 'first user turn' },
          { role: 'user', content: 'second user turn' },
          { role: 'assistant', content: 'assistant reply' },
          { role: 'user', content: 'third user turn' },
        ],
      });
      assert.equal(seenVertexBody.contents.length, 3);
      assert.equal(seenVertexBody.contents[0].role, 'user');
      assert.equal(seenVertexBody.contents[0].parts.length, 2);

      protoSettings = mergeUserSettings(
        {
          agentCloudFallbackOrder: ['anthropic'],
          agentDisabledProviders: ['openai', 'google_vertex'],
          agentFallbackEnabled: true,
        },
        protoSettings
      );
      protoRouter.invalidateCache();
      await protoRouter.completeWithFallback({
        systemPrompt: 'sys',
        messages: [
          { role: 'user', content: 'first user turn' },
          { role: 'user', content: 'second user turn' },
          { role: 'assistant', content: 'assistant reply' },
          { role: 'user', content: 'third user turn' },
        ],
      });
      assert.equal(seenAnthropicBody.messages.length, 3);
      assert.equal(seenAnthropicBody.messages[0].role, 'user');
      assert.equal(Array.isArray(seenAnthropicBody.messages[0].content), true);
      assert.equal(seenAnthropicBody.messages[0].content.length, 2);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('aborts _probeJson when a local provider returns more than 512 KiB', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-llm-cap-'));
    try {
      const secrets = new LlmSecretsStore(path.join(tmpDir, 'secrets.json'));
      let cancelled = false;
      const oversizedChunk = new Uint8Array(300 * 1024).fill(97);
      let chunkCount = 0;
      const fakeFetch = async () => ({
        ok: true,
        body: {
          getReader() {
            return {
              async read() {
                chunkCount += 1;
                if (chunkCount <= 3) return { done: false, value: oversizedChunk };
                return { done: true, value: undefined };
              },
              async cancel() {
                cancelled = true;
              },
              releaseLock() {},
            };
          },
        },
      });
      const router = new LlmProviderRouter({
        getSettings: () => mergeUserSettings({}),
        secretsStore: secrets,
        fetchFn: /** @type {any} */ (fakeFetch),
      });
      const result = await router._probeJson('http://127.0.0.1:11434/api/tags');
      assert.equal(result.json, null);
      assert.equal(cancelled, true);
      assert.equal(chunkCount, 2, 'should stop reading once 512 KiB cap is hit');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('llm-providers pure helper branch coverage', () => {
  it('covers rankLocalModels deduplication, non-chat filtering, and fallback pool', () => {
    const ranked = rankLocalModels([
      /** @type {any} */ (null),
      '  ',
      'nomic-embed-text',
      'custom-model',
      'qwen2.5-7b-instruct',
      'qwen2.5-7b-instruct',
    ]);
    assert.equal(ranked[0], 'qwen2.5-7b-instruct');
    assert.equal(ranked.includes('nomic-embed-text'), false);

    // Fallback when all models are non-chat
    const embedOnly = rankLocalModels(['nomic-embed-text', 'bge-small-en']);
    assert.equal(embedOnly.length, 2);
  });

  it('covers isVisionCapableModel across cloud and local provider/model combinations', () => {
    assert.equal(isVisionCapableModel('google_ai_studio', 'gemini-2.5-flash'), true);
    assert.equal(isVisionCapableModel('google_vertex', 'gemini-2.5-pro'), true);
    assert.equal(isVisionCapableModel('anthropic', 'claude-3-7-sonnet'), true);
    assert.equal(isVisionCapableModel('openai', 'gpt-4o'), true);
    assert.equal(isVisionCapableModel('openai', 'o4-mini'), true);
    assert.equal(isVisionCapableModel('openai', 'text-davinci-003'), false);
    assert.equal(isVisionCapableModel('ollama', 'qwen2.5-vl-7b'), true);
    assert.equal(isVisionCapableModel('ollama', 'llama3-8b'), false);
  });

  it('covers parseFallbackToolCallsFromText across fenced JSON, raw JSON, embedded braces, function wrapper, and malformed inputs', () => {
    assert.deepEqual(parseFallbackToolCallsFromText(''), []);
    assert.deepEqual(parseFallbackToolCallsFromText(/** @type {any} */ (123)), []);

    const fenced = parseFallbackToolCallsFromText('```json\n{"name":"search","arguments":"{\\"q\\":\\"hi\\"}"}\n```');
    assert.equal(fenced.length, 1);
    assert.deepEqual(fenced[0].arguments, { q: 'hi' });

    const arr = parseFallbackToolCallsFromText(
      JSON.stringify([
        null,
        { id: 'c1', tool: 'read', args: { path: 'a.txt' } },
        { function: { name: 'write', arguments: '{bad-json' } },
        { name: '' },
      ])
    );
    assert.equal(arr.length, 2);
    assert.equal(arr[0].id, 'c1');
    assert.deepEqual(arr[1].arguments, {});

    const embedded = parseFallbackToolCallsFromText('Sure! {"name":"ping","input":{"n":1}} done');
    assert.equal(embedded.length, 1);
    assert.deepEqual(embedded[0].arguments, { n: 1 });

    assert.deepEqual(parseFallbackToolCallsFromText('no json here at all'), []);
    assert.deepEqual(parseFallbackToolCallsFromText('{not valid json}'), []);
  });

  it('covers sanitizeSchemaForGemini recursive stripping and union type normalisation', () => {
    const cleaned = /** @type {any} */ (
      sanitizeSchemaForGemini({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        type: 'object',
        additionalProperties: false,
        default: {},
        properties: {
          title: { type: ['string', 'null'], default: 'x' },
          onlyNull: { type: ['null'] },
          tags: { type: 'array', items: [{ type: 'string', additionalProperties: false }] },
        },
      })
    );
    assert.equal(cleaned.$schema, undefined);
    assert.equal(cleaned.additionalProperties, undefined);
    assert.equal(cleaned.default, undefined);
    assert.equal(cleaned.properties.title.type, 'string');
    assert.equal(cleaned.properties.onlyNull.type, 'string');
    assert.equal(cleaned.properties.tags.items[0].additionalProperties, undefined);
  });
});
