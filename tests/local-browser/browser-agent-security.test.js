// @ts-check
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import {
  BrowserTaskAgent,
  extractEmbeddedSnapshot,
  redactSecretsInText,
  substituteSecrets,
} from '../../src/local-browser/browser-agent.js';
import { LlmProviderRouter } from '../../src/shared/llm-providers.js';
import { LlmSecretsStore } from '../../src/shared/llm-secrets-store.js';
import { ScreenshotGallery } from '../../src/local-browser/mcp-transform.js';
import { DEFAULT_USER_SETTINGS, mergeUserSettings } from '../../src/shared/settings-store.js';
import { TelemetryTracker } from '../../src/shared/telemetry.js';

describe('BrowserTaskAgent (security & humanize)', () => {
  it('humanizeMode respects {{secret}} non-fragmentation, decomposes fill_form, and uses notch scroll', async (t) => {
    const tmpDir = await createTempDir('lbm-agent-human-', t);
    const auditLog = new AuditLog({ logDir: path.join(tmpDir, 'logs'), retentionDays: 7 });
    const policy = {
      readOnlyMode: false,
      blockInternalUrls: false,
      blockedDomains: [],
      allowedDomains: [],
      approvalEnabled: false,
      approvalTools: [],
      capabilities: { inspect: true, interact: true, eval: true },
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
          humanize_mode: 'default',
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
          humanize_mode: 'default',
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
        args: { steps: 1, wait_between_ms: 100, humanize_mode: 'default', include_snapshot: false },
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

  it('enforces single-pass secret substitution, URL-encoded redaction, strict embedded snapshot check, and blocks all 8 synthetic tools from recursion', async (t) => {
    const tmpDir = await createTempDir('lbm-agent-sec-', t);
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

  it('approves humanized browser_type and browser_fill_form once, avoids index-0 typos, honors getPlaywrightOutputDir, and rejects SVG images', async (t) => {
    const tmpDir = await createTempDir('lbm-agent-hum-app-', t);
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
          humanize_mode: 'default',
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
            humanize_mode: 'default',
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
          humanize_mode: 'off',
          steps: [{ tool: 'browser_snapshot', arguments: {} }],
          include_screenshot: true,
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
});
