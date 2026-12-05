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
import { BrowserTaskAgent, redactSecretsInText, substituteSecrets } from '../../src/browser-agent.js';
import { LlmProviderRouter } from '../../src/llm-providers.js';
import { LlmSecretsStore } from '../../src/llm-secrets-store.js';
import { ScreenshotGallery } from '../../src/mcp-transform.js';
import { DEFAULT_USER_SETTINGS, mergeUserSettings } from '../../src/settings-store.js';
import { TelemetryTracker } from '../../src/telemetry.js';

describe('BrowserTaskAgent', () => {
  it('substitutes {{secret}} placeholders only at Playwright dispatch while keeping secrets out of LLM & audit logs', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-agent-'));
    try {
      const secretsStore = new LlmSecretsStore(path.join(tmpDir, 'llm-secrets.json'), {});
      await secretsStore.load();

      let settings = mergeUserSettings({ agentMaxSteps: 8 }, DEFAULT_USER_SETTINGS);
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
          let toolCalls = [];
          if (llmTurn === 1) {
            toolCalls = [
              { id: 'c1', type: 'function', function: { name: 'browser_type', arguments: JSON.stringify({ element: 'Username', ref: 'e1', text: '{{username}}' }) } },
              { id: 'c2', type: 'function', function: { name: 'browser_type', arguments: JSON.stringify({ element: 'Password', ref: 'e2', text: '{{password}}', submit: true }) } },
            ];
          } else if (llmTurn === 2) {
            toolCalls = [
              { id: 'c3', type: 'function', function: { name: 'browser_click', arguments: JSON.stringify({ element: 'Download latest invoice', ref: 'e9' }) } },
            ];
          } else {
            toolCalls = [
              { id: 'c4', type: 'function', function: { name: 'agent_complete', arguments: JSON.stringify({ summary: 'Logged in and downloaded INV-2026-12.pdf' }) } },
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
                  { name: 'browser_navigate', inputSchema: { type: 'object', properties: { url: { type: 'string' } } } },
                  { name: 'browser_snapshot', inputSchema: { type: 'object', properties: {} } },
                  { name: 'browser_type', inputSchema: { type: 'object', properties: { element: { type: 'string' }, ref: { type: 'string' }, text: { type: 'string' } } } },
                  { name: 'browser_click', inputSchema: { type: 'object', properties: { element: { type: 'string' }, ref: { type: 'string' } } } },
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
      assert.deepEqual(substituteSecrets({ url: 'https://x.test?u={{u}}' }, { u: 'bob' }), { url: 'https://x.test?u=bob' });
      assert.equal(redactSecretsInText('token=SuperSecretPassword123!', { p: 'SuperSecretPassword123!' }), 'token=[REDACTED]');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces PolicyEngine SSRF/domain checks, ApprovalQueue, and vision fallback for sparse pages', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-agent-sec-'));
    try {
      const secretsStore = new LlmSecretsStore(path.join(tmpDir, 'llm-secrets.json'), {});
      await secretsStore.load();
      const settings = mergeUserSettings({ agentVisionFallback: true }, DEFAULT_USER_SETTINGS);

      const rawPixels = crypto.randomBytes(800 * 600 * 3);
      const samplePng = await sharp(rawPixels, { raw: { width: 800, height: 600, channels: 3 } }).png().toBuffer();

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
            sawImageAttached = body.messages[1].content.some((/** @type {Record<string, unknown>} */ c) => c.type === 'image_url');
          }
          turn += 1;
          const toolCalls =
            turn === 1
              ? [{ id: 'c1', type: 'function', function: { name: 'browser_navigate', arguments: JSON.stringify({ url: '{{secretInternalUrl}}' }) } }]
              : [{ id: 'c2', type: 'function', function: { name: 'browser_evaluate', arguments: JSON.stringify({ function: '() => 1' }) } }];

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
      const secretsStore = new LlmSecretsStore(path.join(tmpDir, 'llm-secrets.json'), {});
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
          toolNamesSentToLlm = (body.tools ?? []).map((/** @type {{ function?: { name?: string } }} */ t) => t.function?.name ?? '');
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
});
