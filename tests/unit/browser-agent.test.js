// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import sharp from 'sharp';
import { ApprovalQueue } from '../../src/approval-queue.js';
import { AuditLog } from '../../src/audit-log.js';
import {
  BrowserTaskAgent,
  compactAriaSnapshot,
  extractEmbeddedSnapshot,
  redactSecretsInText,
  selectCompactToolSpecs,
  substituteSecrets,
} from '../../src/browser-agent.js';
import { LlmProviderRouter } from '../../src/llm-providers.js';
import { LlmSecretsStore } from '../../src/llm-secrets-store.js';
import { ScreenshotGallery } from '../../src/mcp-transform.js';
import { RecipeStore } from '../../src/recipe-store.js';
import { DEFAULT_USER_SETTINGS, mergeUserSettings } from '../../src/settings-store.js';
import { TelemetryTracker } from '../../src/telemetry.js';

describe('BrowserTaskAgent', () => {
  it('substitutes {{secret}} placeholders only at Playwright dispatch while keeping secrets out of LLM & audit logs', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-agent-'));
    try {
      const secretsStore = new LlmSecretsStore(path.join(tmpDir, 'config.json'), {});
      await secretsStore.load();

      const settings = mergeUserSettings({ agentMaxSteps: 8 }, DEFAULT_USER_SETTINGS);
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
          blockInternalUrls: true,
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
      await rm(tmpDir, { recursive: true, force: true });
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
      await rm(tmpDir, { recursive: true, force: true });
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
      let settings = mergeUserSettings({ agentTimeoutMs: 10_000 }, DEFAULT_USER_SETTINGS);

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
      settings = { ...settings, agentTimeoutMs: 120 };
      const timeoutRes = await agent.runTask({
        args: { task: 'Hang forever' },
        clientIp: '198.51.100.12',
        activeToken: 'TOK_1234',
        upstreamCall,
      });
      const timeoutOut = JSON.parse(timeoutRes.content[0].text);
      assert.equal(timeoutOut.status, 'timeout');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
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
      await rm(tmpDir, { recursive: true, force: true });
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
      await rm(tmpDir, { recursive: true, force: true });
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
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('runs browser_run_task via zero-LLM fast-path and self-healing semantic recipe cache', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-fast-recipe-'));
    try {
      const secretsStore = new LlmSecretsStore(path.join(tmpDir, 'config.json'), {});
      const recipeStore = new RecipeStore(path.join(tmpDir, 'recipes.json'));
      await recipeStore.load();

      let llmCalls = 0;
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
      await rm(tmpDir, { recursive: true, force: true });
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
      await rm(tmpDir, { recursive: true, force: true });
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
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
