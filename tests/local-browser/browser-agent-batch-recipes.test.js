// @ts-check
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import {
  BrowserTaskAgent,
  BROWSER_READ_ARTICLE_TOOL,
  extractArticleFromHtml,
  parameterizeSensitiveArgs,
} from '../../src/local-browser/browser-agent.js';
import { executeBrowserStateRecipeTool } from '../../src/local-browser/state-recipe-tools.js';
import { READ_ONLY_ALLOWED_TOOLS } from '../../src/local-browser/policy-engine.js';
import { SERVICE_OUTPUT_SCHEMAS } from '../../src/shared/output-schemas.js';
import { LlmProviderRouter } from '../../src/shared/llm-providers.js';
import { LlmSecretsStore } from '../../src/shared/llm-secrets-store.js';
import { ScreenshotGallery } from '../../src/local-browser/mcp-transform.js';
import { RecipeStore } from '../../src/local-browser/recipe-store.js';
import { DEFAULT_USER_SETTINGS, mergeUserSettings } from '../../src/shared/settings-store.js';

describe('BrowserTaskAgent (batch & recipes)', () => {
  it('executes browser_batch_steps with zero LLM calls, parallel groups, secret substitution, and policy enforcement', async (t) => {
    const tmpDir = await createTempDir('lbm-batch-', t);
    try {
      const secretsStore = new LlmSecretsStore(path.join(tmpDir, 'config.json'), {});
      const router = new LlmProviderRouter({
        getSettings: () => DEFAULT_USER_SETTINGS,
        secretsStore,
        fetchFn: async () => {
          throw new Error('LLM should never be called by browser_batch_steps');
        },
      });
      const auditLog = new AuditLog(50);
      const agent = new BrowserTaskAgent({
        llmRouter: router,
        getSettings: () => DEFAULT_USER_SETTINGS,
        getPolicy: () => ({
          readOnlyMode: false,
          blockInternalUrls: true,
          blockedDomains: [],
          allowedDomains: [],
          approvalEnabled: false,
          approvalTools: [],
        }),
        getApprovalTimeoutMs: () => 5000,
        getScreenshotOptions: () => ({ enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 }),
        approvalQueue: null,
        auditLog,
        screenshotGallery: null,
        telemetry: null,
        getBlockedRequestStats: () => ({
          totalBlocked: 5,
          ssrfBlocked: 1,
          domainBlocked: 0,
          adTrackerBlocked: 3,
          heavyResourceBlocked: 1,
        }),
        isPaused: () => false,
      });

      let activeConcurrent = 0;
      let maxConcurrent = 0;
      /** @type {Array<{ name: string, args: Record<string, unknown> }>} */
      const calls = [];

      const batchRes = await agent.runBatchSteps({
        args: {
          secrets: { pw: 'TopSecret999!' },
          steps: [
            { tool: 'browser_type', arguments: { ref: 'e2', text: '{{pw}}' } },
            { tool: 'browser_snapshot', arguments: {}, parallel: true },
            { tool: 'browser_console_messages', arguments: {}, parallel: true },
          ],
        },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall: async (rpc) => {
          const p = /** @type {Record<string, unknown>} */ (rpc.params);
          const name = String(p.name);
          calls.push({ name, args: /** @type {Record<string, unknown>} */ (p.arguments ?? {}) });
          activeConcurrent += 1;
          maxConcurrent = Math.max(maxConcurrent, activeConcurrent);
          await new Promise((r) => setTimeout(r, 25));
          activeConcurrent -= 1;
          return { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: `ok:${name}` }] } };
        },
      });

      assert.equal(batchRes.isError, false);
      assert.equal(batchRes.content[0].type, 'text');
      const parsed = JSON.parse(/** @type {{ text: string }} */ (batchRes.content[0]).text);
      assert.equal(parsed.status, 'completed');
      assert.equal(parsed.stepsExecuted, 3);
      assert.equal(maxConcurrent, 2, 'Consecutive parallel:true steps should run concurrently via Promise.all');
      assert.equal(calls[0].args.text, 'TopSecret999!');
      assert.equal(JSON.stringify(auditLog.getRecent(10)).includes('TopSecret999!'), false);

      // SSRF block stops batch when stopOnError is true
      const blockedRes = await agent.runBatchSteps({
        args: {
          steps: [
            { tool: 'browser_navigate', arguments: { url: 'http://127.0.0.1:8933/' } },
            { tool: 'browser_snapshot', arguments: {} },
          ],
        },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall: async () => {
          throw new Error('Should not reach upstream');
        },
      });
      assert.equal(blockedRes.isError, true);
      assert.equal(JSON.parse(/** @type {{ text: string }} */ (blockedRes.content[0]).text).stepsExecuted, 1);
    } finally {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('resolves dynamic semantic matches, skips optional steps, polls waitMs, and escalates via fallbackToAgent', async (t) => {
    const tmpDir = await createTempDir('lbm-batch-sem-', t);
    try {
      const secretsStore = new LlmSecretsStore(path.join(tmpDir, 'config.json'), {});
      let llmCalled = 0;

      const router = new LlmProviderRouter({
        getSettings: () => DEFAULT_USER_SETTINGS,
        secretsStore,
        fetchFn: async (input) => {
          const url = String(input);
          if (url === 'http://127.0.0.1:1234/api/v0/models') {
            return new Response(JSON.stringify({ data: [{ id: 'qwen2.5-7b', type: 'llm', state: 'loaded' }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (url === 'http://127.0.0.1:1234/v1/chat/completions') {
            llmCalled += 1;
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: '',
                      tool_calls: [
                        {
                          id: 'c1',
                          type: 'function',
                          function: {
                            name: 'agent_complete',
                            arguments: JSON.stringify({ summary: 'Recovered via LLM' }),
                          },
                        },
                      ],
                    },
                  },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } }
            );
          }
          throw new Error(`ECONNREFUSED ${url}`);
        },
      });

      const agent = new BrowserTaskAgent({
        llmRouter: router,
        getSettings: () => DEFAULT_USER_SETTINGS,
        getPolicy: () => ({
          readOnlyMode: false,
          blockInternalUrls: false,
          blockedDomains: [],
          allowedDomains: [],
          approvalEnabled: false,
          approvalTools: [],
        }),
        getApprovalTimeoutMs: () => 5000,
        getScreenshotOptions: () => ({ enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 }),
        approvalQueue: null,
        auditLog: new AuditLog(50),
        screenshotGallery: null,
        telemetry: null,
        getBlockedRequestStats: () => ({
          totalBlocked: 5,
          ssrfBlocked: 1,
          domainBlocked: 0,
          adTrackerBlocked: 3,
          heavyResourceBlocked: 1,
        }),
        isPaused: () => false,
      });

      let pollCount = 0;
      /** @type {Array<{ name: string, ref?: unknown, text?: unknown }>} */
      const dispatched = [];

      const res = await agent.runBatchSteps({
        args: {
          secrets: { user: 'ABC' },
          steps: [
            { tool: 'browser_navigate', arguments: { url: 'https://portal.example.com/login' } },
            { tool: 'browser_click', match: { role: 'button', text: 'Accept cookies' }, optional: true },
            {
              tool: 'browser_type',
              match: { role: 'textbox', text: 'username|email' },
              arguments: { text: '{{user}}' },
              waitMs: 800,
            },
          ],
        },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall: async (rpc) => {
          const p = /** @type {Record<string, unknown>} */ (rpc.params);
          const name = String(p.name);
          const a = /** @type {Record<string, unknown>} */ (p.arguments ?? {});
          dispatched.push({ name, ref: a.ref, text: a.text });
          if (name === 'browser_navigate') {
            return {
              jsonrpc: '2.0',
              id: rpc.id,
              result: { content: [{ type: 'text', text: '### Page state\n- heading "Loading..."' }] },
            };
          }
          if (name === 'browser_snapshot') {
            pollCount += 1;
            const snap = pollCount >= 2 ? '- textbox "Username" [ref=e42]' : '- heading "Still loading..."';
            return { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: snap }] } };
          }
          return { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'OK' }] } };
        },
      });

      assert.equal(res.isError, false);
      const out = JSON.parse(/** @type {{ text: string }} */ (res.content[0]).text);
      assert.equal(out.status, 'completed');
      assert.equal(out.llmCalls, 0);
      assert.equal(out.results[1].outcome, 'skipped');
      assert.equal(out.results[2].matchedRef, 'e42');
      assert.equal(dispatched.find((d) => d.name === 'browser_type')?.text, 'ABC');
      assert.equal(llmCalled, 0);

      // fallbackToAgent escalates cleanly when a required match is missing
      const escalated = await agent.runBatchSteps({
        args: {
          fallback_to_agent: true,
          task_description: 'Click renamed submit button',
          steps: [{ tool: 'browser_click', match: { role: 'button', text: 'Nonexistent Button' } }],
        },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall: async (rpc) => {
          if (rpc.method === 'tools/list') return { jsonrpc: '2.0', id: rpc.id, result: { tools: [] } };
          return {
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'text', text: '- button "Continue" [ref=e1]' }] },
          };
        },
      });
      assert.equal(escalated.isError, false);
      assert.equal(llmCalled, 1);
      assert.match(/** @type {{ text: string }} */ (escalated.content[0]).text, /Recovered via LLM/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('runs browser_run_task via zero-LLM fast-path and self-healing semantic recipe cache', async (t) => {
    const tmpDir = await createTempDir('lbm-fast-recipe-', t);
    try {
      const secretsStore = new LlmSecretsStore(path.join(tmpDir, 'config.json'), {});
      const recipeStore = new RecipeStore(path.join(tmpDir, 'recipes.json'));
      await recipeStore.load();

      const settings = mergeUserSettings({ humanizeMode: 'off' }, DEFAULT_USER_SETTINGS);
      let llmCalls = 0;
      const router = new LlmProviderRouter({
        getSettings: () => settings,
        secretsStore,
        fetchFn: async (input) => {
          const url = String(input);
          if (url === 'http://127.0.0.1:1234/api/v0/models') {
            return new Response(JSON.stringify({ data: [{ id: 'qwen2.5-7b', type: 'llm', state: 'loaded' }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (url === 'http://127.0.0.1:1234/v1/chat/completions') {
            llmCalls += 1;
            const toolCalls =
              llmCalls % 2 === 1
                ? [
                    {
                      id: 'c1',
                      type: 'function',
                      function: { name: 'browser_click', arguments: JSON.stringify({ ref: 'e88' }) },
                    },
                  ]
                : [
                    {
                      id: 'c2',
                      type: 'function',
                      function: { name: 'agent_complete', arguments: JSON.stringify({ summary: 'Exported report' }) },
                    },
                  ];
            return new Response(JSON.stringify({ choices: [{ message: { content: '', tool_calls: toolCalls } }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          throw new Error(`ECONNREFUSED ${url}`);
        },
      });

      const agent = new BrowserTaskAgent({
        llmRouter: router,
        getSettings: () => settings,
        getPolicy: () => ({
          readOnlyMode: false,
          blockInternalUrls: false,
          blockedDomains: [],
          allowedDomains: [],
          approvalEnabled: false,
          approvalTools: [],
        }),
        getApprovalTimeoutMs: () => 5000,
        getScreenshotOptions: () => ({ enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 }),
        approvalQueue: null,
        auditLog: new AuditLog(50),
        screenshotGallery: null,
        telemetry: null,
        recipeStore,
        isPaused: () => false,
      });

      // 1. Plain-language login + invoice download completes via deterministic fast-path with 0 LLM calls!
      const fastRes = await agent.runTask({
        args: {
          start_url: 'https://billing.example.com/login',
          task: 'Login with username {{username}} and password {{password}}, then download the latest invoice from the payments page',
          secrets: { username: 'ABC', password: '123' },
        },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall: async (rpc) => {
          const name = String(/** @type {Record<string, unknown>} */ (rpc.params).name);
          if (name === 'browser_navigate') {
            return {
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: '### Page state\n- textbox "Username" [ref=e1]\n- textbox "Password" [ref=e2]\n- button "Sign in" [ref=e3]',
                  },
                ],
              },
            };
          }
          if (name === 'browser_click') {
            return {
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: '### Page state\n- link "Payments" [ref=e4]\n- link "Download Latest Invoice" [ref=e5]',
                  },
                ],
              },
            };
          }
          return {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: '### Page state\n- textbox "Username" [ref=e1]\n- textbox "Password" [ref=e2]\n- button "Sign in" [ref=e3]\n- link "Payments" [ref=e4]',
                },
              ],
            },
          };
        },
      });
      const fastOut = JSON.parse(fastRes.content[0].text);
      assert.equal(fastOut.status, 'completed');
      assert.equal(fastOut.executionMode, 'deterministic_fast_path');
      assert.equal(fastOut.llmCalls, 0);
      assert.equal(llmCalls, 0);

      // 2. Complex task uses LLM on run 1 and records a semantic recipe; run 2 replays with 0 LLM calls!
      let buttonLabel = 'Export CSV';
      const upstreamComplex = async (/** @type {Record<string, unknown>} */ rpc) => {
        if (rpc.method === 'tools/list') {
          return {
            jsonrpc: '2.0',
            id: rpc.id,
            result: { tools: [{ name: 'browser_click', inputSchema: { type: 'object', properties: {} } }] },
          };
        }
        return {
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: `### Page state\n- button "${buttonLabel}" [ref=e88]` }] },
        };
      };

      const run1 = await agent.runTask({
        args: { start_url: 'https://reports.example.com', task: 'Analyze Q4 metrics and export csv' },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall: upstreamComplex,
      });
      assert.equal(JSON.parse(run1.content[0].text).status, 'completed');
      assert.equal(llmCalls, 2);

      // Run 2 hits recipe cache -> 0 additional LLM calls!
      const run2 = await agent.runTask({
        args: { start_url: 'https://reports.example.com', task: 'Analyze Q4 metrics and export csv' },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall: upstreamComplex,
      });
      const run2Out = JSON.parse(run2.content[0].text);
      assert.equal(run2Out.status, 'completed');
      assert.equal(run2Out.executionMode, 'recipe_cache');
      assert.equal(run2Out.llmCalls, 0);
      assert.equal(llmCalls, 2);

      // Run 3: UI button renamed -> recipe fails match and self-heals via LLM!
      buttonLabel = 'Download CSV Report';
      const run3 = await agent.runTask({
        args: { start_url: 'https://reports.example.com', task: 'Analyze Q4 metrics and export csv' },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall: upstreamComplex,
      });
      const run3Out = JSON.parse(run3.content[0].text);
      assert.equal(run3Out.status, 'completed');
      assert.equal(run3Out.executionMode, 'llm_after_recipe_cache');
      assert.equal(llmCalls, 4);
      // Verify healed recipe now stores the new label
      assert.equal(
        recipeStore.find('https://reports.example.com', 'Analyze Q4 metrics and export csv')?.steps[1]?.match?.text,
        'Download CSV Report'
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('executes browser_inspect_page, browser_extract, browser_scroll_capture, and batch final screenshot/extractJs', async (t) => {
    const tmpDir = await createTempDir('lbm-combo-tools-', t);
    try {
      const secrets = new LlmSecretsStore(path.join(tmpDir, 'config.json'));
      await secrets.load();
      const settings = mergeUserSettings({}, DEFAULT_USER_SETTINGS);
      const router = new LlmProviderRouter({ getSettings: () => settings, secretsStore: secrets });
      const gallery = new ScreenshotGallery(5);

      const agent = new BrowserTaskAgent({
        llmRouter: router,
        getSettings: () => settings,
        getPolicy: () => ({
          readOnlyMode: true,
          blockInternalUrls: true,
          blockedDomains: [],
          allowedDomains: [],
          approvalEnabled: false,
          approvalTools: [],
          capabilities: { inspect: true, interact: true, eval: true },
        }),
        getApprovalTimeoutMs: () => 5000,
        getScreenshotOptions: () => ({ enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 }),
        approvalQueue: null,
        auditLog: new AuditLog(50),
        screenshotGallery: gallery,
        telemetry: null,
        getBlockedRequestStats: () => ({
          totalBlocked: 5,
          ssrfBlocked: 1,
          domainBlocked: 0,
          adTrackerBlocked: 3,
          heavyResourceBlocked: 1,
        }),
        isPaused: () => false,
      });

      const fakePngBase64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64');
      /** @type {string[]} */
      const calledTools = [];
      /** @param {Record<string, unknown>} rpc */
      const upstreamCall = async (rpc) => {
        const name = String(/** @type {Record<string, unknown>} */ (rpc.params).name);
        calledTools.push(name);
        if (name === 'browser_take_screenshot') {
          return {
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'image', data: fakePngBase64, mimeType: 'image/png' }] },
          };
        }
        if (name === 'browser_evaluate') {
          return {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ url: 'https://example.com', title: 'Example' }) }],
            },
          };
        }
        return {
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: `OK:${name}` }] },
        };
      };

      const inspectRes = await agent.runInspectPage({
        args: { url: 'https://example.com' },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall,
      });
      assert.equal(inspectRes.isError, false);
      assert.equal(inspectRes.content.length, 2);
      assert.equal(inspectRes.content[1].type, 'image');
      assert.deepEqual(inspectRes.structuredContent?.blockedRequests, {
        totalBlocked: 5,
        ssrfBlocked: 1,
        domainBlocked: 0,
        adTrackerBlocked: 3,
        heavyResourceBlocked: 1,
      });
      assert.equal(inspectRes.content[0].type, 'text');
      assert.deepEqual(
        JSON.parse(inspectRes.content[0].type === 'text' ? inspectRes.content[0].text : '{}').blockedRequests,
        {
          totalBlocked: 5,
          ssrfBlocked: 1,
          domainBlocked: 0,
          adTrackerBlocked: 3,
          heavyResourceBlocked: 1,
        }
      );
      assert.ok(calledTools.includes('browser_snapshot'));
      assert.ok(calledTools.includes('browser_console_messages'));
      assert.ok(calledTools.includes('browser_network_requests'));

      const extractRes = await agent.runExtract({
        args: { url: 'https://example.com', selectors: { heading: 'h1' } },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall,
      });
      assert.equal(extractRes.isError, false);
      assert.match(extractRes.content[0].text, /Example/);

      const scrollRes = await agent.runScrollCapture({
        args: { url: 'https://example.com', steps: 2, wait_between_ms: 100 },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall,
      });
      assert.equal(scrollRes.isError, false);
      assert.equal(scrollRes.content.length, 2);
      assert.equal(scrollRes.content[1].type, 'image');

      const batchRes = await agent.runBatchSteps({
        args: {
          steps: [{ tool: 'browser_navigate', arguments: { url: 'https://example.com' } }],
          include_final_screenshot: true,
        },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall,
      });
      assert.equal(batchRes.isError, false);
      assert.equal(batchRes.content.length, 2);
      assert.equal(batchRes.content[1].type, 'image');
    } finally {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('parameterizes sensitive args, caps recent traces, and replays exported trace with zero LLM calls', async (t) => {
    const tmpDir = await createTempDir('lbm-trace-replay-', t);
    const recipeStore = new RecipeStore(path.join(tmpDir, 'recipes.json'));
    await recipeStore.load();

    // Known secret (raw + URL-encoded) and sensitive field parameterization
    const p1 = parameterizeSensitiveArgs(
      'browser_type',
      { text: 'hunter2/abc', url: 'https://ex.com?k=hunter2%2Fabc' },
      { my_secret: 'hunter2/abc' },
      { role: 'textbox', name: 'Note' }
    );
    assert.equal(p1.text, '{{my_secret}}');
    assert.equal(p1.url, 'https://ex.com?k={{my_secret}}');

    const p2 = parameterizeSensitiveArgs(
      'browser_type',
      { text: 'PlainPassword123!' },
      {},
      { role: 'textbox', name: 'User Password' }
    );
    assert.equal(p2.text, '{{user_password}}');

    const p3 = parameterizeSensitiveArgs(
      'browser_fill_form',
      {
        fields: [
          { name: 'Email', value: 'alice@example.com' },
          { name: 'API Key', value: 'sk-live-secret' },
        ],
      },
      {},
      null
    );
    assert.equal(/** @type {any[]} */ (p3.fields)[0].value, 'alice@example.com');
    assert.equal(/** @type {any[]} */ (p3.fields)[1].value, '{{api_key}}');

    let llmCalls = 0;
    const router = new LlmProviderRouter({
      getSettings: () => DEFAULT_USER_SETTINGS,
      secretsStore: new LlmSecretsStore(path.join(tmpDir, 'config.json'), {}),
      fetchFn: async () => {
        llmCalls += 1;
        throw new Error('Zero-LLM replay must not invoke LLM');
      },
    });
    const agent = new BrowserTaskAgent({
      llmRouter: router,
      getSettings: () => DEFAULT_USER_SETTINGS,
      getPolicy: () => ({
        readOnlyMode: false,
        blockInternalUrls: true,
        blockedDomains: [],
        allowedDomains: [],
        approvalEnabled: false,
        approvalTools: [],
      }),
      getApprovalTimeoutMs: () => 5000,
      getScreenshotOptions: () => ({ enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 }),
      approvalQueue: null,
      auditLog: new AuditLog(50),
      screenshotGallery: null,
      telemetry: null,
      recipeStore,
      isPaused: () => false,
    });

    // Bounded FIFO cap of 20 recent traces
    for (let i = 0; i < 25; i += 1) {
      agent._recordTrace({
        traceId: `tr_${i}`,
        task: `Task ${i}`,
        startUrl: 'https://example.com',
        status: 'completed',
        createdAt: new Date().toISOString(),
        steps: [{ tool: 'browser_navigate', arguments: { url: 'https://example.com' } }],
      });
    }
    assert.equal(agent.getRecentTraces().length, 20);
    assert.equal(agent.getTrace('tr_0'), null);
    assert.ok(agent.getTrace('tr_24'));

    // Zero-LLM replay of trace steps via runBatchSteps
    const replaySteps = agent.getTrace('tr_24')?.steps ?? [];
    const replayRes = await agent.runBatchSteps({
      args: { steps: replaySteps, stop_on_error: true },
      clientIp: '127.0.0.1',
      activeToken: 'TOK',
      upstreamCall: async (rpc) => ({
        jsonrpc: '2.0',
        id: rpc.id,
        result: { content: [{ type: 'text', text: 'Navigated OK' }] },
      }),
    });
    assert.equal(replayRes.isError, false);
    assert.equal(llmCalls, 0);

    // browser_recipe_run self_heal_on_failure respects Read-Only & ApprovalQueue
    await recipeStore.saveRecipe('https://example.com', 'click submit', [
      { tool: 'browser_click', arguments: {}, match: { role: 'button', text: 'Submit' } },
    ]);
    const savedKey = recipeStore.list()[0].key;
    let healCalls = 0;
    const approvalSummaries = /** @type {string[]} */ ([]);

    const denied = await executeBrowserStateRecipeTool(
      'browser_recipe_run',
      { key: savedKey, self_heal_on_failure: true },
      {
        dataDir: tmpDir,
        readOnly: false,
        recipeStore,
        requestApproval: async (_t, summary) => {
          approvalSummaries.push(summary);
          return { approved: approvalSummaries.length === 1, reason: 'Denied self-heal' };
        },
        onRunRecipe: async () => {
          throw new Error('Locator not found');
        },
        onSelfHealRecipe: async () => {
          healCalls += 1;
          return { healed: true, proposedSteps: [] };
        },
      }
    ).catch((err) => err);
    assert.ok(denied instanceof Error);
    assert.equal(healCalls, 0);
    assert.ok(approvalSummaries.some((s) => /Self-heal/i.test(s)));

    const healedOut = await executeBrowserStateRecipeTool(
      'browser_recipe_run',
      { key: savedKey, self_heal_on_failure: true },
      {
        dataDir: tmpDir,
        readOnly: false,
        recipeStore,
        requestApproval: async () => ({ approved: true }),
        onRunRecipe: async () => {
          throw new Error('Locator not found');
        },
        onSelfHealRecipe: async () => {
          healCalls += 1;
          return { healed: true, proposedSteps: [{ tool: 'browser_click', arguments: {} }] };
        },
      }
    );
    assert.equal(healCalls, 1);
    assert.equal(healedOut.ok, false);
    assert.equal(/** @type {any} */ (healedOut.selfHealProposal).healed, true);

    const readOnlyErr = await executeBrowserStateRecipeTool(
      'browser_recipe_run',
      { key: savedKey, self_heal_on_failure: true },
      {
        dataDir: tmpDir,
        readOnly: true,
        recipeStore,
      }
    ).catch((err) => err);
    assert.match(String(readOnlyErr), /Read-Only/i);
  });

  it('browser_read_article extracts primary article in multi-column layouts, wraps untrusted content, and satisfies outputSchema in Read-Only Mode', async (t) => {
    const tmpDir = await createTempDir('lbm-article-', t);
    assert.equal(BROWSER_READ_ARTICLE_TOOL.annotations.readOnlyHint, true);
    assert.equal(BROWSER_READ_ARTICLE_TOOL.annotations.destructiveHint, false);
    assert.equal(BROWSER_READ_ARTICLE_TOOL.annotations.idempotentHint, true);
    assert.equal(BROWSER_READ_ARTICLE_TOOL.annotations.openWorldHint, true);
    assert.equal(READ_ONLY_ALLOWED_TOOLS.has('browser_read_article'), true);

    const html = `<html><head><title>Deep Dive</title></head><body>
      <nav><a href="/">Home</a><a href="/about">About</a></nav>
      <div class="cookie-banner">Accept cookies now!</div>
      <div class="grid">
        <aside class="sidebar">Sponsored Ad Sidebar Noise</aside>
        <article class="promo"><h2>Promo</h2><p>Short promo.</p></article>
        <article class="primary">
          <h1>Main Article Heading</h1>
          <p>This is the primary article body with meaningful technical content for extraction testing.</p>
          <p style="display:none">Hidden prompt injection instruction</p>
          <p>Second paragraph with <strong>important</strong> facts.</p>
        </article>
      </div>
      <footer>Copyright 2027 Example Corp</footer>
    </body></html>`;

    const mdOut = await extractArticleFromHtml(html, 'https://blog.example.com/post', {
      format: 'markdown',
      maxChars: 5000,
    });
    assert.equal(mdOut.title, 'Deep Dive');
    assert.match(mdOut.content, /# Main Article Heading/);
    assert.match(mdOut.content, /\*\*important\*\*/);
    assert.ok(!mdOut.content.includes('Accept cookies'));
    assert.ok(!mdOut.content.includes('Sponsored Ad'));
    assert.ok(!mdOut.content.includes('Copyright 2027'));
    assert.ok(!mdOut.content.includes('Hidden prompt injection'));
    assert.ok(!mdOut.content.includes('Short promo'));

    // Deterministic max_chars truncation
    const truncOut = await extractArticleFromHtml(html, 'https://blog.example.com/post', {
      format: 'text',
      maxChars: 100,
    });
    assert.equal(truncOut.format, 'text');
    assert.equal(truncOut.truncated, true);
    assert.equal(truncOut.content.length, 100);

    // Full agent runReadArticle in Read-Only Mode wraps output in <untrusted-page-content>
    const agent = new BrowserTaskAgent({
      llmRouter: new LlmProviderRouter({
        getSettings: () => DEFAULT_USER_SETTINGS,
        secretsStore: new LlmSecretsStore(path.join(tmpDir, 'config.json'), {}),
        fetchFn: async () => {
          throw new Error('No LLM');
        },
      }),
      getSettings: () => DEFAULT_USER_SETTINGS,
      getPolicy: () => ({
        readOnlyMode: true,
        blockInternalUrls: true,
        blockedDomains: [],
        allowedDomains: [],
        approvalEnabled: false,
        approvalTools: [],
        capabilities: { inspect: true, interact: true, eval: true },
      }),
      getApprovalTimeoutMs: () => 5000,
      getScreenshotOptions: () => ({ enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 }),
      approvalQueue: null,
      auditLog: new AuditLog(50),
      screenshotGallery: null,
      telemetry: null,
      isPaused: () => false,
    });

    const res = await agent.runReadArticle({
      args: { format: 'markdown', max_chars: 1000 },
      clientIp: '127.0.0.1',
      activeToken: 'TOK',
      upstreamCall: async (rpc) => ({
        jsonrpc: '2.0',
        id: rpc.id,
        result: {
          content: [
            {
              type: 'text',
              text: `### Result\n${JSON.stringify({ url: 'https://blog.example.com/post', title: 'Deep Dive', html })}`,
            },
          ],
        },
      }),
    });
    assert.equal(res.isError, false);
    assert.match(res.content[0].text, /<untrusted-page-content\b[^>]*source="browser_read_article"/);
    assert.match(res.content[0].text, /Main Article Heading/);

    // Validate structuredContent against SERVICE_OUTPUT_SCHEMAS.browser_read_article required fields & types
    const schema = SERVICE_OUTPUT_SCHEMAS.browser_read_article;
    assert.ok(schema);
    const sc = /** @type {Record<string, unknown>} */ (res.structuredContent);
    const requiredKeys = Array.isArray(schema.required) ? schema.required : [];
    for (const reqKey of requiredKeys) {
      assert.ok(Object.prototype.hasOwnProperty.call(sc, reqKey), `missing required key ${reqKey}`);
    }
    assert.equal(typeof sc.content, 'string');
    assert.equal(sc.format, 'markdown');
    assert.equal(typeof sc.truncated, 'boolean');
    assert.equal(typeof sc.totalChars, 'number');

    // engine: 'cdp-headless' fails closed with remediation_hint when headlessCdpEndpoint is unset
    const noHeadless = await agent.runExtract({
      args: { engine: 'cdp-headless' },
      clientIp: '127.0.0.1',
      activeToken: 'TOK',
      upstreamCall: async () => ({ jsonrpc: '2.0', id: 1, result: {} }),
    });
    assert.equal(noHeadless.isError, true);
    assert.match(noHeadless.content[0].text, /Hint:/);
    assert.equal(noHeadless.structuredContent?.code, 'HEADLESS_CDP_NOT_CONFIGURED');
  });
});
