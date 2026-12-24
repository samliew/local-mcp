// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LlmProviderRouter, normalizeTokenUsage } from '../../src/shared/llm-providers.js';
import { TelemetryTracker } from '../../src/shared/telemetry.js';

describe('LLM prompt caching, token usage parsing, and TelemetryTracker', () => {
  it('normalises partial or null token usage defensively', () => {
    assert.equal(normalizeTokenUsage({}), undefined);
    assert.deepEqual(
      normalizeTokenUsage({ inputTokens: '120', outputTokens: 30, cacheReadTokens: null, cacheWriteTokens: 10 }),
      { inputTokens: 120, outputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 10, totalTokens: 160 }
    );
  });

  it('emits Anthropic cache_control breakpoints (<=3, no empty blocks) and parses usage', async () => {
    /** @type {any} */
    let capturedBody = null;
    const router = new LlmProviderRouter({
      getSettings: () => /** @type {any} */ ({}),
      secretsStore: /** @type {any} */ ({ getSecret: () => null, listConfiguredIds: () => [] }),
      fetchFn: /** @type {any} */ (
        async (/** @type {unknown} */ _url, /** @type {any} */ init) => {
          capturedBody = JSON.parse(String(init?.body ?? '{}'));
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                content: [{ type: 'text', text: 'Done' }],
                usage: {
                  input_tokens: 200,
                  output_tokens: 45,
                  cache_read_input_tokens: 800,
                  cache_creation_input_tokens: 100,
                },
              }),
          };
        }
      ),
    });

    const res = await router._callAnthropicProtocol(
      /** @type {any} */ ({
        id: 'anthropic',
        name: 'Anthropic',
        kind: 'cloud',
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com/v1',
        apiKey: 'sk-ant-test',
        model: 'claude-sonnet-4-20250514',
      }),
      {
        systemPrompt: 'You are a helpful agent.',
        tools: [{ name: 'ping', description: 'Ping', parameters: { type: 'object', properties: {} } }],
        messages: [
          { role: 'user', content: 'TASK: run ping' },
          { role: 'assistant', content: 'Checking...' },
          { role: 'user', content: 'Step 2' },
        ],
      },
      new AbortController().signal
    );

    assert.ok(Array.isArray(capturedBody.system));
    assert.deepEqual(capturedBody.system[0].cache_control, { type: 'ephemeral' });
    assert.deepEqual(capturedBody.tools[0].cache_control, { type: 'ephemeral' });
    assert.deepEqual(capturedBody.messages[0].content[0].cache_control, { type: 'ephemeral' });
    assert.deepEqual(res.usage, {
      inputTokens: 200,
      outputTokens: 45,
      cacheReadTokens: 800,
      cacheWriteTokens: 100,
      totalTokens: 1145,
    });
  });

  it('parses OpenAI-compatible usage and Gemini usageMetadata and records in TelemetryTracker', async () => {
    const oaiRouter = new LlmProviderRouter({
      getSettings: () => /** @type {any} */ ({}),
      secretsStore: /** @type {any} */ ({ getSecret: () => null, listConfiguredIds: () => [] }),
      fetchFn: /** @type {any} */ (
        async () => ({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              choices: [{ message: { content: 'ok' } }],
              usage: {
                prompt_tokens: 300,
                completion_tokens: 50,
                total_tokens: 350,
                prompt_tokens_details: { cached_tokens: 120 },
              },
            }),
        })
      ),
    });
    const oai = await oaiRouter._callOpenAiCompatible(
      /** @type {any} */ ({
        id: 'openai',
        name: 'OpenAI',
        kind: 'cloud',
        protocol: 'openai',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test',
        model: 'gpt-4o-mini',
      }),
      { systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi' }] },
      new AbortController().signal
    );
    assert.equal(oai.usage?.cacheReadTokens, 120);

    const gemRouter = new LlmProviderRouter({
      getSettings: () => /** @type {any} */ ({}),
      secretsStore: /** @type {any} */ ({ getSecret: () => null, listConfiguredIds: () => [] }),
      fetchFn: /** @type {any} */ (
        async () => ({
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              candidates: [{ content: { parts: [{ text: 'hello' }] } }],
              usageMetadata: {
                promptTokenCount: 400,
                candidatesTokenCount: 60,
                cachedContentTokenCount: 250,
                totalTokenCount: 460,
              },
            }),
        })
      ),
    });
    const gem = await gemRouter._callGeminiProtocol(
      /** @type {any} */ ({
        id: 'gemini',
        name: 'Gemini',
        kind: 'cloud',
        protocol: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        apiKey: 'gem-key',
        model: 'gemini-2.5-flash',
      }),
      { systemPrompt: 'sys', messages: [{ role: 'user', content: 'hi' }] },
      new AbortController().signal
    );
    assert.equal(gem.usage?.cacheReadTokens, 250);

    const tracker = new TelemetryTracker();
    tracker.recordLlmUsage(oai.usage);
    tracker.recordLlmUsage(gem.usage);
    tracker.recordSnapshotDiff(1400);
    const snap = tracker.getSnapshot();
    assert.equal(snap.llmInputTokens, 700);
    assert.equal(snap.llmOutputTokens, 110);
    assert.equal(snap.llmCacheReadTokens, 370);
    assert.equal(snap.snapshotDiffHits, 1);
    assert.equal(snap.snapshotCharsSaved, 1400);
  });
});
