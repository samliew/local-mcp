// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import sharp from 'sharp';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import {
  BrowserTaskAgent,
  compactAriaSnapshot,
  extractEmbeddedSnapshot,
  redactSecretsInText,
  selectCompactToolSpecs,
  substituteSecrets,
  isSnapshotSparseForVision,
  redactSecretsInValue,
} from '../../src/local-browser/browser-agent.js';
import { LlmProviderRouter } from '../../src/shared/llm-providers.js';
import { LlmSecretsStore } from '../../src/shared/llm-secrets-store.js';
import { ScreenshotGallery } from '../../src/local-browser/mcp-transform.js';
import { RecipeStore } from '../../src/local-browser/recipe-store.js';
import { DEFAULT_USER_SETTINGS, mergeUserSettings } from '../../src/shared/settings-store.js';
import { TelemetryTracker } from '../../src/shared/telemetry.js';

describe('BrowserTaskAgent', () => {
  it('substitutes {{secret}} placeholders only at Playwright dispatch while keeping secrets out of LLM & audit logs', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-agent-'));
    try {
      const secretsStore = new LlmSecretsStore(path.join(tmpDir, 'config.json'), {});
      await secretsStore.load();

      const settings = mergeUserSettings({ agentMaxSteps: 8, humanizeMode: 'off' }, DEFAULT_USER_SETTINGS);
      /** @type {string[]} */
      const llmPromptsSeen = [];
      let llmTurn = 0;

      /** @type {typeof fetch} */
      const fakeFetch = async (input, init) => {
        const url = String(input);
        if (url === 'http://127.0.0.1:1234/api/v0/models') {
          return new Response(JSON.stringify({ data: [{ id: 'qwen2.5-vl-7b', type: 'llm', state: 'loaded' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url === 'http://127.0.0.1:1234/v1/chat/completions') {
          const body = JSON.parse(String(init?.body ?? '{}'));
          llmPromptsSeen.push(JSON.stringify(body.messages));
          llmTurn += 1;

          /** @type {Array<{ id: string, type: 'function', function: { name: string, arguments: string } }>} */
          let toolCalls;
          if (llmTurn === 1) {
            toolCalls = [
              {
                id: 'c1',
                type: 'function',
                function: {
                  name: 'browser_type',
                  arguments: JSON.stringify({ element: 'Username', ref: 'e1', text: '{{username}}' }),
                },
              },
              {
                id: 'c2',
                type: 'function',
                function: {
                  name: 'browser_type',
                  arguments: JSON.stringify({ element: 'Password', ref: 'e2', text: '{{password}}', submit: true }),
                },
              },
            ];
          } else if (llmTurn === 2) {
            toolCalls = [
              {
                id: 'c3',
                type: 'function',
                function: {
                  name: 'browser_click',
                  arguments: JSON.stringify({ element: 'Download latest invoice', ref: 'e9' }),
                },
              },
            ];
          } else {
            toolCalls = [
              {
                id: 'c4',
                type: 'function',
                function: {
                  name: 'agent_complete',
                  arguments: JSON.stringify({ summary: 'Logged in and downloaded INV-2026-12.pdf' }),
                },
              },
            ];
          }

          return new Response(JSON.stringify({ choices: [{ message: { content: '', tool_calls: toolCalls } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`ECONNREFUSED ${url}`);
      };

      const router = new LlmProviderRouter({
        getSettings: () => settings,
        secretsStore,
        fetchFn: fakeFetch,
      });

      const auditLog = new AuditLog(100);
      const approvalQueue = new ApprovalQueue();
      const telemetry = new TelemetryTracker(50);

      const agent = new BrowserTaskAgent({
        llmRouter: router,
        getSettings: () => settings,
        getPolicy: () => ({
          readOnlyMode: false,
          blockInternalUrls: false,
          blockedDomains: ['evil.example'],
          allowedDomains: [],
          approvalEnabled: false,
          approvalTools: ['browser_evaluate'],
        }),
        getApprovalTimeoutMs: () => 5000,
        getScreenshotOptions: () => ({ enabled: true, format: 'jpeg', maxWidth: 1280, quality: 80 }),
        approvalQueue,
        auditLog,
        screenshotGallery: new ScreenshotGallery(5),
        telemetry,
        isPaused: () => false,
      });

      /** @type {Array<{ name: string, arguments: Record<string, unknown> }>} */
      const playwrightCalls = [];
      /** @type {string[]} */
      const progressEvents = [];

      const result = await agent.runTask({
        args: {
          startUrl: 'https://billing.example.com/login',
          task: 'Login with username {{username}} and password {{password}}, then download the latest invoice from the payments page.',
          secrets: { username: 'ABC_USER', password: 'SuperSecretPassword123!' },
        },
        clientIp: '198.51.100.5',
        activeToken: 'TOK_ACTIVE_123456',
        onProgress: ({ step, message }) => progressEvents.push(`${step}:${message}`),
        upstreamCall: async (rpcPayload) => {
          if (rpcPayload.method === 'tools/list') {
            return {
              jsonrpc: '2.0',
              id: rpcPayload.id,
              result: {
                tools: [
                  {
                    name: 'browser_navigate',
                    inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
                  },
                  { name: 'browser_snapshot', inputSchema: { type: 'object', properties: {} } },
                  {
                    name: 'browser_type',
                    inputSchema: {
                      type: 'object',
                      properties: { element: { type: 'string' }, ref: { type: 'string' }, text: { type: 'string' } },
                    },
                  },
                  {
                    name: 'browser_click',
                    inputSchema: {
                      type: 'object',
                      properties: { element: { type: 'string' }, ref: { type: 'string' } },
                    },
                  },
                ],
              },
            };
          }
          const params = /** @type {Record<string, unknown>} */ (rpcPayload.params);
          const name = String(params.name);
          const callArgs = /** @type {Record<string, unknown>} */ (params.arguments ?? {});
          playwrightCalls.push({ name, arguments: callArgs });

          if (name === 'browser_snapshot') {
            return {
              jsonrpc: '2.0',
              id: rpcPayload.id,
              result: {
                content: [
                  {
                    type: 'text',
                    text: '- heading "Billing Portal"\n- textbox "Username" [ref=e1]\n- textbox "Password" [ref=e2]\n- link "Download latest invoice" [ref=e9]',
                  },
                ],
              },
            };
          }
          return {
            jsonrpc: '2.0',
            id: rpcPayload.id,
            result: { content: [{ type: 'text', text: `Executed ${name}` }] },
          };
        },
      });

      assert.equal(result.isError, false);
      const parsedOut = JSON.parse(result.content[0].text);
      assert.equal(parsedOut.status, 'completed');
      assert.equal(parsedOut.summary, 'Logged in and downloaded INV-2026-12.pdf');
      assert.equal(parsedOut.provider, 'lmstudio');
      assert.ok(progressEvents.length >= 2);

      // Verify Playwright received substituted values
      const typedUser = playwrightCalls.find((c) => c.name === 'browser_type' && c.arguments.ref === 'e1');
      const typedPass = playwrightCalls.find((c) => c.name === 'browser_type' && c.arguments.ref === 'e2');
      assert.equal(typedUser?.arguments.text, 'ABC_USER');
      assert.equal(typedPass?.arguments.text, 'SuperSecretPassword123!');

      // Verify raw secrets NEVER reached the LLM prompt or AuditLog
      const allPrompts = llmPromptsSeen.join('\n');
      assert.equal(allPrompts.includes('ABC_USER'), false);
      assert.equal(allPrompts.includes('SuperSecretPassword123!'), false);

      const allAuditText = JSON.stringify(auditLog.getRecent(50));
      assert.equal(allAuditText.includes('ABC_USER'), false);
      assert.equal(allAuditText.includes('SuperSecretPassword123!'), false);

      // Verify helper utilities directly
      assert.deepEqual(substituteSecrets({ url: 'https://x.test?u={{u}}' }, { u: 'bob' }), {
        url: 'https://x.test?u=bob',
      });
      assert.equal(
        redactSecretsInText('token=SuperSecretPassword123!', { p: 'SuperSecretPassword123!' }),
        'token=[REDACTED]'
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('enforces PolicyEngine SSRF/domain checks, ApprovalQueue, and vision fallback for sparse pages', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-agent-sec-'));
    try {
      const secretsStore = new LlmSecretsStore(path.join(tmpDir, 'config.json'), {});
      await secretsStore.load();
      const settings = mergeUserSettings({ agentVisionFallback: true }, DEFAULT_USER_SETTINGS);

      const rawPixels = crypto.randomBytes(800 * 600 * 3);
      const samplePng = await sharp(rawPixels, { raw: { width: 800, height: 600, channels: 3 } })
        .png()
        .toBuffer();

      let sawImageAttached = false;
      let turn = 0;

      /** @type {typeof fetch} */
      const fakeFetch = async (input, init) => {
        const url = String(input);
        if (url === 'http://127.0.0.1:1234/api/v0/models') {
          return new Response(JSON.stringify({ data: [{ id: 'qwen2.5-vl-7b', type: 'llm', state: 'loaded' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url === 'http://127.0.0.1:1234/v1/chat/completions') {
          const body = JSON.parse(String(init?.body ?? '{}'));
          if (Array.isArray(body.messages?.[1]?.content)) {
            sawImageAttached = body.messages[1].content.some(
              (/** @type {Record<string, unknown>} */ c) => c.type === 'image_url'
            );
          }
          turn += 1;
          const toolCalls =
            turn === 1
              ? [
                  {
                    id: 'c1',
                    type: 'function',
                    function: { name: 'browser_navigate', arguments: JSON.stringify({ url: '{{secretInternalUrl}}' }) },
                  },
                ]
              : [
                  {
                    id: 'c2',
                    type: 'function',
                    function: { name: 'browser_evaluate', arguments: JSON.stringify({ function: '() => 1' }) },
                  },
                ];

          return new Response(JSON.stringify({ choices: [{ message: { content: '', tool_calls: toolCalls } }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`ECONNREFUSED ${url}`);
      };

      const router = new LlmProviderRouter({ getSettings: () => settings, secretsStore, fetchFn: fakeFetch });
      const auditLog = new AuditLog(100);
      const approvalQueue = new ApprovalQueue();
      const gallery = new ScreenshotGallery(5);

      approvalQueue.on('requested', (item) => {
        setTimeout(() => approvalQueue.decide(item.id, false, 'Denied in test'), 15);
      });

      const agent = new BrowserTaskAgent({
        llmRouter: router,
        getSettings: () => settings,
        getPolicy: () => ({
          readOnlyMode: false,
          blockInternalUrls: true,
          blockedDomains: [],
          allowedDomains: [],
          approvalEnabled: true,
          approvalTools: ['browser_evaluate'],
        }),
        getApprovalTimeoutMs: () => 5000,
        getScreenshotOptions: () => ({ enabled: true, format: 'jpeg', maxWidth: 640, quality: 75 }),
        approvalQueue,
        auditLog,
        screenshotGallery: gallery,
        telemetry: null,
        isPaused: () => false,
      });

      const res = await agent.runTask({
        args: {
          task: 'Try internal URL then evaluate JS',
          secrets: { secretInternalUrl: 'http://127.0.0.1:8933/' },
        },
        clientIp: '198.51.100.8',
        activeToken: 'TOK_1234',
        upstreamCall: async (rpcPayload) => {
          if (rpcPayload.method === 'tools/list') {
            return { jsonrpc: '2.0', id: rpcPayload.id, result: { tools: [] } };
          }
          const params = /** @type {Record<string, unknown>} */ (rpcPayload.params);
          if (params.name === 'browser_snapshot') {
            // Sparse canvas page triggers vision fallback automatically
            return { jsonrpc: '2.0', id: rpcPayload.id, result: { content: [{ type: 'text', text: '<canvas />' }] } };
          }
          if (params.name === 'browser_take_screenshot') {
            return {
              jsonrpc: '2.0',
              id: rpcPayload.id,
              result: { content: [{ type: 'image', data: samplePng.toString('base64'), mimeType: 'image/png' }] },
            };
          }
          throw new Error('Should not execute blocked/denied tool upstream');
        },
      });

      const out = JSON.parse(res.content[0].text);
      assert.equal(out.status, 'handoff');
      assert.equal(sawImageAttached, true, 'Vision fallback should attach compressed screenshot for sparse page');
      assert.equal(gallery.list().length, 2);

      const entries = auditLog.getRecent(20);
      assert.ok(entries.some((e) => e.outcome === 'policy_blocked' && e.toolName === 'browser_navigate'));
      assert.ok(entries.some((e) => e.outcome === 'approval_denied' && e.toolName === 'browser_evaluate'));
    } finally {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('redacts secrets in extractedData, filters mutating tools in Read-Only mode, and enforces agentTimeoutMs budget', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-agent-ro-'));
    try {
      const secretsStore = new LlmSecretsStore(path.join(tmpDir, 'config.json'), {});
      await secretsStore.load();

      let hangLlm = false;
      /** @type {string[]} */
      let toolNamesSentToLlm = [];
      let settings = mergeUserSettings({ agentTimeoutMs: 10_000, humanizeMode: 'off' }, DEFAULT_USER_SETTINGS);

      /** @type {typeof fetch} */
      const fakeFetch = async (input, init) => {
        const url = String(input);
        if (url === 'http://127.0.0.1:1234/api/v0/models') {
          return new Response(JSON.stringify({ data: [{ id: 'qwen2.5-7b', type: 'llm', state: 'loaded' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url === 'http://127.0.0.1:1234/v1/chat/completions') {
          if (hangLlm) {
            return new Promise((_resolve, reject) => {
              init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
            });
          }
          const body = JSON.parse(String(init?.body ?? '{}'));
          toolNamesSentToLlm = (body.tools ?? []).map(
            (/** @type {{ function?: { name?: string } }} */ t) => t.function?.name ?? ''
          );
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
                          arguments: JSON.stringify({
                            summary: 'Done',
                            extractedData: { leaked: 'pass=UltraSecret99', nested: ['ok', 'UltraSecret99'] },
                          }),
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
      };

      const router = new LlmProviderRouter({ getSettings: () => settings, secretsStore, fetchFn: fakeFetch });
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
        }),
        getApprovalTimeoutMs: () => 5000,
        getScreenshotOptions: () => ({ enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 }),
        approvalQueue: null,
        auditLog: new AuditLog(50),
        screenshotGallery: null,
        telemetry: null,
        isPaused: () => false,
      });

      const upstreamCall = async (/** @type {Record<string, unknown>} */ rpcPayload) => {
        if (rpcPayload.method === 'tools/list') {
          return {
            jsonrpc: '2.0',
            id: rpcPayload.id,
            result: {
              tools: [{ name: 'browser_snapshot' }, { name: 'browser_click' }, { name: 'browser_evaluate' }],
            },
          };
        }
        return { jsonrpc: '2.0', id: rpcPayload.id, result: { content: [{ type: 'text', text: '- heading "Home"' }] } };
      };

      // 1. Read-Only filtering & extractedData secret redaction
      const res = await agent.runTask({
        args: { task: 'Read page', secrets: { pw: 'UltraSecret99' } },
        clientIp: '198.51.100.12',
        activeToken: 'TOK_1234',
        upstreamCall,
      });
      const parsed = JSON.parse(res.content[0].text);
      assert.equal(parsed.status, 'completed');
      assert.equal(toolNamesSentToLlm.includes('browser_snapshot'), true);
      assert.equal(toolNamesSentToLlm.includes('browser_click'), false);
      assert.equal(toolNamesSentToLlm.includes('browser_evaluate'), false);
      assert.equal(JSON.stringify(parsed.extractedData).includes('UltraSecret99'), false);
      assert.equal(parsed.extractedData.leaked, 'pass=[REDACTED]');

      // 2. Task-level deadline aborts hanging LLM call
      hangLlm = true;
      settings = {
        ...settings,
        agentTimeoutMs: 120,
        services: {
          ...settings.services,
          browser: {
            ...settings.services.browser,
            taskAgent: { ...settings.services.browser.taskAgent, timeoutMs: 120 },
          },
        },
      };
      const timeoutRes = await agent.runTask({
        args: { task: 'Hang forever' },
        clientIp: '198.51.100.12',
        activeToken: 'TOK_1234',
        upstreamCall,
      });
      const timeoutOut = JSON.parse(timeoutRes.content[0].text);
      assert.equal(timeoutOut.status, 'timeout');
    } finally {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('reuses embedded snapshots to skip redundant browser_snapshot calls, caches tools/list, and preserves KV-cache prefix', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-agent-fast-'));
    try {
      const extracted = extractEmbeddedSnapshot(
        '### Ran Playwright code\n```js\nawait page.goto();\n```\n### Page state\n- button "Pay" [ref=e4]'
      );
      assert.ok(extracted && extracted.includes('[ref=e4]'));
      const compacted = compactAriaSnapshot(
        '### Ran Playwright code\n```js\ncode\n```\n\n- generic:\n- generic:\n- button "Pay" [ref=e4]\n'
      );
      assert.equal(compacted.includes('Ran Playwright code'), false);
      assert.match(compacted, /button "Pay" \[ref=e4\]/);

      const pruned = selectCompactToolSpecs(
        [
          { name: 'browser_click', description: 'Click', parameters: {} },
          { name: 'browser_console_messages', description: 'Console', parameters: {} },
          { name: 'browser_pdf_save', description: 'PDF', parameters: {} },
        ],
        'Click the Pay button'
      );
      assert.deepEqual(
        pruned.map((t) => t.name),
        ['browser_click']
      );

      const secretsStore = new LlmSecretsStore(path.join(tmpDir, 'config.json'), {});
      await secretsStore.load();
      const settings = mergeUserSettings({ agentMaxSteps: 5, agentVisionFallback: false }, DEFAULT_USER_SETTINGS);

      /** @type {Array<Array<{ role: string, content: string }>>} */
      const seenMessageArrays = [];
      let turn = 0;

      const router = new LlmProviderRouter({
        getSettings: () => settings,
        secretsStore,
        fetchFn: async (input, init) => {
          const url = String(input);
          if (url === 'http://127.0.0.1:1234/api/v0/models') {
            return new Response(JSON.stringify({ data: [{ id: 'qwen2.5-7b', type: 'llm', state: 'loaded' }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (url === 'http://127.0.0.1:1234/v1/chat/completions') {
            const body = JSON.parse(String(init?.body ?? '{}'));
            seenMessageArrays.push(body.messages);
            turn += 1;
            const toolCalls =
              turn === 1
                ? [
                    {
                      id: 'c1',
                      type: 'function',
                      function: { name: 'browser_click', arguments: JSON.stringify({ ref: 'e4' }) },
                    },
                  ]
                : [
                    {
                      id: 'c2',
                      type: 'function',
                      function: { name: 'agent_complete', arguments: JSON.stringify({ summary: 'Paid' }) },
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
        isPaused: () => false,
      });

      let snapshotCalls = 0;
      let toolsListCalls = 0;

      const res = await agent.runTask({
        args: {
          startUrl: 'https://shop.example.com/pay',
          task: 'Verify if the payment total is correct and complete checkout',
        },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall: async (rpc) => {
          if (rpc.method === 'tools/list') {
            toolsListCalls += 1;
            return {
              jsonrpc: '2.0',
              id: rpc.id,
              result: { tools: [{ name: 'browser_click', inputSchema: { type: 'object', properties: {} } }] },
            };
          }
          const name = String(/** @type {Record<string, unknown>} */ (rpc.params).name);
          if (name === 'browser_snapshot') snapshotCalls += 1;
          return {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [{ type: 'text', text: '### Page state\n- button "Pay" [ref=e4]' }],
            },
          };
        },
      });

      assert.equal(res.isError, false);
      assert.equal(
        snapshotCalls,
        0,
        'Should reuse embedded snapshots from navigate/click without calling browser_snapshot'
      );
      assert.equal(toolsListCalls, 1);
      // Verify append-only KV-cache prefix stability between turn 1 and turn 2
      assert.equal(seenMessageArrays.length, 2);
      assert.deepEqual(seenMessageArrays[1][0], seenMessageArrays[0][0]);
      assert.deepEqual(seenMessageArrays[1][1], seenMessageArrays[0][1]);
      assert.ok(seenMessageArrays[1].length > seenMessageArrays[0].length);
    } finally {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('executes browser_batch_steps with zero LLM calls, parallel groups, secret substitution, and policy enforcement', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-batch-'));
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

  it('resolves dynamic semantic matches, skips optional steps, polls waitMs, and escalates via fallbackToAgent', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-batch-sem-'));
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
          fallbackToAgent: true,
          taskDescription: 'Click renamed submit button',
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

  it('runs browser_run_task via zero-LLM fast-path and self-healing semantic recipe cache', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-fast-recipe-'));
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
          startUrl: 'https://billing.example.com/login',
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
        args: { startUrl: 'https://reports.example.com', task: 'Analyze Q4 metrics and export csv' },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall: upstreamComplex,
      });
      assert.equal(JSON.parse(run1.content[0].text).status, 'completed');
      assert.equal(llmCalls, 2);

      // Run 2 hits recipe cache -> 0 additional LLM calls!
      const run2 = await agent.runTask({
        args: { startUrl: 'https://reports.example.com', task: 'Analyze Q4 metrics and export csv' },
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
        args: { startUrl: 'https://reports.example.com', task: 'Analyze Q4 metrics and export csv' },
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

  it('executes browser_inspect_page, browser_extract, browser_scroll_capture, and batch final screenshot/extractJs', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-combo-tools-'));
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
        }),
        getApprovalTimeoutMs: () => 5000,
        getScreenshotOptions: () => ({ enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 }),
        approvalQueue: null,
        auditLog: new AuditLog(50),
        screenshotGallery: gallery,
        telemetry: null,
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
        args: { url: 'https://example.com', steps: 2, waitBetweenMs: 100 },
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
          includeFinalScreenshot: true,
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

  it('humanizeMode respects {{secret}} non-fragmentation, decomposes fill_form, and uses notch scroll', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-agent-human-'));
    const auditLog = new AuditLog({ logDir: path.join(tmpDir, 'logs'), retentionDays: 7 });
    const policy = {
      readOnlyMode: false,
      blockInternalUrls: false,
      blockedDomains: [],
      allowedDomains: [],
      approvalEnabled: false,
      approvalTools: [],
    };
    const approvalQueue = new ApprovalQueue(() => 5000);
    const settings = mergeUserSettings({ ...DEFAULT_USER_SETTINGS, humanizeMode: 'default' });

    const agent = new BrowserTaskAgent({
      llmRouter: /** @type {any} */ ({ hasAvailableProvider: async () => false }),
      getSettings: () => settings,
      getPolicy: () => policy,
      getApprovalTimeoutMs: () => 5000,
      getScreenshotOptions: () => ({ enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 }),
      approvalQueue,
      auditLog,
      screenshotGallery: new ScreenshotGallery(),
      telemetry: new TelemetryTracker(),
      isPaused: () => false,
    });

    /** @type {Array<{ name: string, args: Record<string, unknown> }>} */
    const dispatched = [];
    const upstreamCall = async (/** @type {any} */ rpc) => {
      const name = rpc?.params?.name;
      const args = rpc?.params?.arguments ?? {};
      dispatched.push({ name, args });
      return { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: `OK:${name}` }] } };
    };

    try {
      // 1. Secret browser_type must never be split into per-keystroke browser_press_key calls
      const secretBatch = await agent.runBatchSteps({
        args: {
          humanizeMode: 'default',
          secrets: { pw: 'SuperSecret123!' },
          steps: [
            {
              tool: 'browser_type',
              arguments: { ref: 'e1', element: 'Password', text: '{{pw}}' },
            },
          ],
        },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall,
      });
      assert.equal(secretBatch.isError, false);
      assert.equal(dispatched.length, 1);
      assert.equal(dispatched[0].name, 'browser_type');
      assert.equal(dispatched[0].args.text, 'SuperSecret123!');
      assert.equal(dispatched[0].args.slowly, true);

      // 2. Multi-field browser_fill_form is decomposed into sequential 1-field calls when humanized
      dispatched.length = 0;
      const formBatch = await agent.runBatchSteps({
        args: {
          humanizeMode: 'default',
          steps: [
            {
              tool: 'browser_fill_form',
              arguments: {
                fields: [
                  { name: 'User', type: 'textbox', ref: 'e2', value: 'alice' },
                  { name: 'Note', type: 'textbox', ref: 'e3', value: 'hi' },
                ],
              },
            },
          ],
        },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall,
      });
      assert.equal(formBatch.isError, false);
      assert.equal(dispatched.length, 2);
      assert.equal(dispatched[0].name, 'browser_fill_form');
      assert.equal(/** @type {any[]} */ (dispatched[0].args.fields).length, 1);
      assert.equal(/** @type {any[]} */ (dispatched[1].args.fields).length, 1);

      // 3. browser_scroll_capture uses WheelEvent notch scroll script when humanized
      dispatched.length = 0;
      await agent.runScrollCapture({
        args: { steps: 1, waitBetweenMs: 100, humanizeMode: 'default', includeSnapshot: false },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall,
      });
      const evalCall = dispatched.find((d) => d.name === 'browser_evaluate');
      assert.ok(evalCall);
      assert.match(String(evalCall.args.function), /WheelEvent/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('enforces single-pass secret substitution, URL-encoded redaction, strict embedded snapshot check, and blocks all 8 synthetic tools from recursion', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-agent-sec-'));
    try {
      // 1. Single-pass substituteSecrets & encodeURIComponent redaction
      const substituted = substituteSecrets(
        { a: '{{first}}', nested: ['{{second}}'] },
        { first: 'val1 {{second}}', second: 'SECOND_SECRET' }
      );
      assert.deepEqual(substituted, { a: 'val1 {{second}}', nested: ['SECOND_SECRET'] });

      const encodedSecret = 'p@ss word/1';
      const redacted = redactSecretsInText(`url=?pw=${encodeURIComponent(encodedSecret)}&raw=${encodedSecret}`, {
        pw: encodedSecret,
      });
      assert.equal(redacted.includes(encodeURIComponent(encodedSecret)), false);
      assert.equal(redacted.includes(encodedSecret), false);

      // 2. extractEmbeddedSnapshot returns null on file-link-only Page state (no [ref=] and no yaml block)
      assert.equal(extractEmbeddedSnapshot('### Page state\n- [Snapshot](output/page.yml)'), null);
      assert.ok(extractEmbeddedSnapshot('### Page state\n```yaml\n- heading "OK"\n```'));
      assert.ok(extractEmbeddedSnapshot('### Page state\n- button "Pay" [ref=e4]'));

      // 3. Synthetic tools excluded from LLM tool catalog AND blocked from recursive dispatch
      const secretsStore = new LlmSecretsStore(path.join(tmpDir, 'config.json'), {});
      await secretsStore.load();
      const settings = mergeUserSettings({ agentMaxSteps: 4 }, DEFAULT_USER_SETTINGS);

      /** @type {string[]} */
      let seenLlmToolNames = [];
      let llmTurn = 0;
      const router = new LlmProviderRouter({
        getSettings: () => settings,
        secretsStore,
        fetchFn: async (input, init) => {
          const url = String(input);
          if (url === 'http://127.0.0.1:1234/api/v0/models') {
            return new Response(JSON.stringify({ data: [{ id: 'qwen2.5-7b', type: 'llm', state: 'loaded' }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (url === 'http://127.0.0.1:1234/v1/chat/completions') {
            const body = JSON.parse(String(init?.body ?? '{}'));
            seenLlmToolNames = (body.tools ?? []).map(
              (/** @type {{ function: { name: string } }} */ t) => t.function.name
            );
            llmTurn += 1;
            const toolCalls =
              llmTurn === 1
                ? [
                    {
                      id: 's1',
                      type: 'function',
                      function: { name: 'browser_run_task', arguments: JSON.stringify({ task: 'loop' }) },
                    },
                    {
                      id: 's2',
                      type: 'function',
                      function: { name: 'browser_extract', arguments: JSON.stringify({ fields: {} }) },
                    },
                    {
                      id: 's3',
                      type: 'function',
                      function: { name: 'browser_open_monitor', arguments: '{}' },
                    },
                    {
                      id: 's4',
                      type: 'function',
                      function: { name: 'browser_app_get_state', arguments: '{}' },
                    },
                    {
                      id: 's5',
                      type: 'function',
                      function: { name: 'browser_app_get_screenshot', arguments: '{}' },
                    },
                    {
                      id: 's6',
                      type: 'function',
                      function: { name: 'browser_batch_steps', arguments: JSON.stringify({ steps: [] }) },
                    },
                    {
                      id: 's7',
                      type: 'function',
                      function: { name: 'browser_inspect_page', arguments: '{}' },
                    },
                    {
                      id: 's8',
                      type: 'function',
                      function: { name: 'browser_scroll_capture', arguments: '{}' },
                    },
                  ]
                : [
                    {
                      id: 'done1',
                      type: 'function',
                      function: { name: 'agent_complete', arguments: JSON.stringify({ summary: 'Blocked ok' }) },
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
        isPaused: () => false,
      });

      /** @type {string[]} */
      const upstreamToolCalls = [];
      const res = await agent.runTask({
        args: { task: 'Attempt recursive synthetic tool call' },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall: async (rpc) => {
          if (rpc.method === 'tools/list') {
            return {
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                tools: [
                  { name: 'browser_snapshot', inputSchema: { type: 'object', properties: {} } },
                  { name: 'browser_run_task', inputSchema: { type: 'object', properties: {} } },
                  { name: 'browser_batch_steps', inputSchema: { type: 'object', properties: {} } },
                  { name: 'browser_inspect_page', inputSchema: { type: 'object', properties: {} } },
                  { name: 'browser_extract', inputSchema: { type: 'object', properties: {} } },
                  { name: 'browser_scroll_capture', inputSchema: { type: 'object', properties: {} } },
                  { name: 'browser_open_monitor', inputSchema: { type: 'object', properties: {} } },
                  { name: 'browser_app_get_state', inputSchema: { type: 'object', properties: {} } },
                  { name: 'browser_app_get_screenshot', inputSchema: { type: 'object', properties: {} } },
                ],
              },
            };
          }
          const name = String(/** @type {Record<string, unknown>} */ (rpc.params).name);
          upstreamToolCalls.push(name);
          return {
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'text', text: '### Page state\n- heading "Home"' }] },
          };
        },
      });
      assert.equal(res.isError, false);
      assert.equal(seenLlmToolNames.includes('browser_snapshot'), true);
      for (const synth of [
        'browser_run_task',
        'browser_batch_steps',
        'browser_inspect_page',
        'browser_extract',
        'browser_scroll_capture',
        'browser_open_monitor',
        'browser_app_get_state',
        'browser_app_get_screenshot',
      ]) {
        assert.equal(seenLlmToolNames.includes(synth), false);
        assert.equal(upstreamToolCalls.includes(synth), false);
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('approves humanized browser_type and browser_fill_form once, avoids index-0 typos, honors getPlaywrightOutputDir, and rejects SVG images', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-agent-hum-app-'));
    const outputDir = path.join(tmpDir, 'out');
    const outsideDir = path.join(tmpDir, 'outside');
    try {
      const { mkdir, writeFile } = await import('node:fs/promises');
      await mkdir(outputDir, { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      const insideYml = path.join(outputDir, 'inside.yml');
      const outsideYml = path.join(outsideDir, 'outside.yml');
      await writeFile(insideYml, '- heading "Inside Output" [ref=e1]', 'utf8');
      await writeFile(outsideYml, '- heading "Outside Output" [ref=e9]', 'utf8');

      const approvalQueue = new ApprovalQueue(() => 5000);
      let approvalCount = 0;
      approvalQueue.on('requested', (item) => {
        approvalCount += 1;
        approvalQueue.decide(item.id, true);
      });

      const settings = mergeUserSettings({ ...DEFAULT_USER_SETTINGS, humanizeMode: 'default' });
      const agent = new BrowserTaskAgent({
        llmRouter: /** @type {any} */ ({ hasAvailableProvider: async () => false }),
        getSettings: () => settings,
        getPolicy: () => ({
          readOnlyMode: false,
          blockInternalUrls: false,
          blockedDomains: [],
          allowedDomains: [],
          approvalEnabled: true,
          approvalTools: ['browser_type', 'browser_fill_form'],
        }),
        getApprovalTimeoutMs: () => 5000,
        getScreenshotOptions: () => ({ enabled: true, format: 'jpeg', maxWidth: 1280, quality: 80 }),
        approvalQueue,
        auditLog: new AuditLog(50),
        screenshotGallery: new ScreenshotGallery(5),
        telemetry: null,
        isPaused: () => false,
        getPlaywrightOutputDir: () => outputDir,
      });

      /** @type {Array<{ name: string, args: Record<string, unknown> }>} */
      const dispatched = [];
      const upstreamCall = async (/** @type {any} */ rpc) => {
        const name = rpc?.params?.name;
        const args = rpc?.params?.arguments ?? {};
        dispatched.push({ name, args });
        if (name === 'browser_snapshot') {
          return {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: `### Snapshot\n- [Snapshot](${insideYml})\n- [Snapshot](${outsideYml})`,
                },
              ],
            },
          };
        }
        if (name === 'browser_take_screenshot') {
          const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>').toString('base64');
          return {
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'image', mimeType: 'image/svg+xml', data: svg }] },
          };
        }
        return { jsonrpc: '2.0', id: rpc.id, result: { content: [{ type: 'text', text: 'ok' }] } };
      };

      // 1. Humanized multi-field browser_fill_form prompts ApprovalQueue ONLY ONCE
      const formRes = await agent.runBatchSteps({
        args: {
          humanizeMode: 'default',
          steps: [
            {
              tool: 'browser_fill_form',
              arguments: {
                fields: [
                  { name: 'F1', type: 'textbox', ref: 'e1', value: 'v1' },
                  { name: 'F2', type: 'textbox', ref: 'e2', value: 'v2' },
                  { name: 'F3', type: 'textbox', ref: 'e3', value: 'v3' },
                ],
              },
            },
          ],
        },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall,
      });
      assert.equal(formRes.isError, false);
      assert.equal(dispatched.length, 3);
      assert.equal(approvalCount, 1);

      // 2. Humanized browser_type prompts ApprovalQueue ONLY ONCE and never puts a typo at index 0
      for (let i = 0; i < 6; i += 1) {
        approvalCount = 0;
        dispatched.length = 0;
        const typeRes = await agent.runBatchSteps({
          args: {
            humanizeMode: 'default',
            steps: [
              {
                tool: 'browser_type',
                arguments: { ref: 'e1', element: 'Search', text: 'abcdefghij' },
              },
            ],
          },
          clientIp: '127.0.0.1',
          activeToken: 'TOK',
          upstreamCall,
        });
        assert.equal(typeRes.isError, false);
        assert.equal(approvalCount, 1);
        const first = dispatched[0];
        assert.ok(first);
        if (first.name === 'browser_press_key') {
          assert.equal(first.args.key, 'a');
        } else {
          assert.equal(String(first.args.text ?? '')[0], 'a');
        }
      }

      // 3. Inlines snapshot inside getPlaywrightOutputDir but ignores path outside it; rejects image/svg+xml screenshot capture
      const snapBatch = await agent.runBatchSteps({
        args: {
          humanizeMode: 'off',
          steps: [{ tool: 'browser_snapshot', arguments: {} }],
          includeScreenshot: true,
        },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall,
      });
      assert.equal(snapBatch.isError, false);
      const firstBlock = snapBatch.content[0];
      assert.equal(firstBlock.type, 'text');
      const batchText = firstBlock.type === 'text' ? firstBlock.text : '';
      assert.ok(batchText.includes('Inside Output'));
      assert.equal(batchText.includes('Outside Output'), false);
      assert.equal(
        snapBatch.content.some((c) => c.type === 'image'),
        false
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  it('returns handoff immediately on Stage A/B policy blocks, handles extract/scroll errors, and keeps even pairs on conversation truncation', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-agent-flow-'));
    try {
      const secretsStore = new LlmSecretsStore(path.join(tmpDir, 'config.json'), {});
      await secretsStore.load();
      const settings = mergeUserSettings({ agentMaxSteps: 14, humanizeMode: 'off' }, DEFAULT_USER_SETTINGS);

      let llmCalls = 0;
      let turnCounter = 0;
      /** @type {Array<{ role: string }[]>} */
      const capturedMessages = [];

      const router = new LlmProviderRouter({
        getSettings: () => settings,
        secretsStore,
        fetchFn: async (input, init) => {
          const url = String(input);
          if (url === 'http://127.0.0.1:1234/api/v0/models') {
            return new Response(JSON.stringify({ data: [{ id: 'qwen2.5-7b', type: 'llm', state: 'loaded' }] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            });
          }
          if (url === 'http://127.0.0.1:1234/v1/chat/completions') {
            llmCalls += 1;
            const body = JSON.parse(String(init?.body ?? '{}'));
            capturedMessages.push(body.messages);
            turnCounter += 1;
            const toolCalls =
              turnCounter < 11
                ? [
                    {
                      id: `t_${turnCounter}`,
                      type: 'function',
                      function: { name: 'browser_click', arguments: JSON.stringify({ ref: 'e1' }) },
                    },
                  ]
                : [
                    {
                      id: 't_done',
                      type: 'function',
                      function: { name: 'agent_complete', arguments: JSON.stringify({ summary: 'Finished 11 turns' }) },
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

      const recipeStore = new RecipeStore(path.join(tmpDir, 'recipes.json'));
      await recipeStore.load();
      await recipeStore.saveRecipe('https://shop.example.com/', 'Run blocked recipe', [
        { tool: 'browser_navigate', arguments: { url: 'http://127.0.0.1:9000/internal' } },
      ]);

      const agent = new BrowserTaskAgent({
        llmRouter: router,
        getSettings: () => settings,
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

      // 1. Stage A policy block returns handoff immediately without invoking LLM
      const stageARes = await agent.runTask({
        args: { startUrl: 'http://127.0.0.1:8080/secret', task: 'Open internal page' },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall: async () => ({ jsonrpc: '2.0', id: 1, result: { content: [] } }),
      });
      assert.equal(JSON.parse(stageARes.content[0].text).status, 'handoff');
      assert.equal(llmCalls, 0);

      // 2. Stage B recipe policy block returns handoff immediately without invoking LLM
      const stageBRes = await agent.runTask({
        args: { startUrl: 'https://shop.example.com/', task: 'Run blocked recipe' },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall: async (rpc) => ({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { content: [{ type: 'text', text: '### Page state\n- heading "Shop"' }] },
        }),
      });
      assert.equal(JSON.parse(stageBRes.content[0].text).status, 'handoff');
      assert.equal(llmCalls, 0);

      // 3. Long multi-turn task triggers truncation (>16 messages) keeping even assistant+tool pairing after messages[1]
      const longRes = await agent.runTask({
        args: { task: 'Click 10 times then complete' },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall: async (rpc) => {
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
            result: { content: [{ type: 'text', text: '### Page state\n- button "Next" [ref=e1]' }] },
          };
        },
      });
      assert.equal(longRes.isError, false);
      const lastMsgs = capturedMessages[capturedMessages.length - 1];
      assert.ok(lastMsgs.length <= 16);
      assert.equal(lastMsgs[0].role, 'system');
      assert.equal(lastMsgs[1].role, 'user');
      assert.equal(lastMsgs[2].role, 'assistant');
      assert.equal((lastMsgs.length - 2) % 2, 0);

      // 4. runScrollCapture surfaces scroll errors cleanly
      const scrollErrRes = await agent.runScrollCapture({
        args: { steps: 1, includeSnapshot: false },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall: async (rpc) => ({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { isError: true, content: [{ type: 'text', text: 'Scroll target detached' }] },
        }),
      });
      assert.equal(scrollErrRes.isError, true);

      // 5. runExtract wraps document.querySelector in try/catch and surfaces invalid selector errors cleanly
      let extractScript = '';
      const extractErrRes = await agent.runExtract({
        args: { fields: { item: '[[bad' } },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall: async (rpc) => {
          extractScript = String(/** @type {any} */ (rpc.params)?.arguments?.function ?? '');
          return {
            jsonrpc: '2.0',
            id: rpc.id,
            result: { content: [{ type: 'text', text: JSON.stringify({ error: 'Invalid selector' }) }] },
          };
        },
      });
      assert.ok(extractScript.includes('try') && extractScript.includes('catch'));
      assert.ok(extractErrRes.content[0].text.includes('Invalid selector'));
    } finally {
      await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('browser-agent pure helpers branch coverage', () => {
  it('covers substituteSecrets, redactSecretsInText, and redactSecretsInValue across nested types', () => {
    assert.equal(substituteSecrets('plain {{x}}', {}), 'plain {{x}}');
    assert.deepEqual(
      substituteSecrets(
        { a: 'user={{u}}&missing={{m}}', list: ['{{p}}', 42, null], ok: true },
        { u: 'alice', p: 's3cr3t!' }
      ),
      { a: 'user=alice&missing={{m}}', list: ['s3cr3t!', 42, null], ok: true }
    );

    const redText = redactSecretsInText(
      'pw=s3cr3t%20val&raw=s3cr3t val&tok=tok_abc123',
      { p: 's3cr3t val', short: 'x' },
      'tok_abc123'
    );
    assert.equal(redText.includes('s3cr3t'), false);
    assert.equal(redText.includes('tok_abc123'), false);

    const redVal = redactSecretsInValue(
      { nested: ['s3cr3t val', { k: 'tok_abc123', n: 5 }], flag: false },
      { p: 's3cr3t val' },
      'tok_abc123'
    );
    assert.equal(redVal.nested[0], '[REDACTED]');
    assert.equal(redVal.flag, false);
  });

  it('covers extractEmbeddedSnapshot, compactAriaSnapshot, isSnapshotSparseForVision, and selectCompactToolSpecs', () => {
    assert.equal(extractEmbeddedSnapshot(''), null);
    assert.equal(extractEmbeddedSnapshot('### Page state\nshort'), null);
    assert.ok(extractEmbeddedSnapshot('### Page state\n```yaml\n- button "Go" [ref=e1]\n```'));
    assert.ok(extractEmbeddedSnapshot('- link "Home" [ref=e2]'));
    assert.equal(extractEmbeddedSnapshot('just plain text without refs'), null);

    const longSnap = [
      '### Ran Playwright code',
      '```js',
      'await page.click();',
      '```',
      '',
      '- generic:',
      '- generic:',
      '- none:',
      '```yaml',
      '- button "Submit" [ref=e1]',
      '```',
      ...Array.from({ length: 40 }, (_, i) => `- item ${i} with some extra text content here`),
    ].join('\n');
    const compacted = compactAriaSnapshot(longSnap, 180);
    assert.match(compacted, /truncated/);
    assert.equal(compacted.includes('await page.click'), false);

    assert.equal(isSnapshotSparseForVision('short'), true);
    assert.equal(isSnapshotSparseForVision(`${'a'.repeat(160)} canvas element only`), true);
    assert.equal(isSnapshotSparseForVision(`${'a'.repeat(160)} canvas with button inside`), false);

    const allTools = [
      { name: 'browser_navigate', description: 'Nav'.repeat(60), parameters: {} },
      { name: 'browser_pdf_save', description: 'Save PDF', parameters: {} },
      { name: 'browser_console_messages', description: 'Console logs', parameters: {} },
      { name: 'browser_network_requests', description: 'Network reqs', parameters: {} },
      { name: 'browser_drag', description: 'Drag drop', parameters: {} },
      { name: 'browser_resize', description: 'Resize viewport', parameters: {} },
      { name: 'browser_other_unused', description: 'Other', parameters: {} },
    ];
    const selectedAll = selectCompactToolSpecs(
      allTools,
      'Save invoice pdf, check console error, inspect network api, drag slider, resize mobile viewport',
      { supportsPdf: true }
    );
    const names = selectedAll.map((t) => t.name);
    assert.ok(names.includes('browser_pdf_save'));
    assert.ok(names.includes('browser_console_messages'));
    assert.ok(names.includes('browser_network_requests'));
    assert.ok(names.includes('browser_drag'));
    assert.ok(names.includes('browser_resize'));
    assert.equal(names.includes('browser_other_unused'), false);
    assert.ok(selectedAll[0].description.endsWith('...'));

    const noPdf = selectCompactToolSpecs(allTools, 'print pdf receipt', { supportsPdf: false });
    assert.equal(
      noPdf.some((t) => t.name === 'browser_pdf_save'),
      false
    );
  });
});
