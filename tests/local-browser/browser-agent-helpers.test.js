// @ts-check
import assert from 'node:assert/strict';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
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
import { RecipeStore } from '../../src/local-browser/recipe-store.js';
import { DEFAULT_USER_SETTINGS, mergeUserSettings } from '../../src/shared/settings-store.js';

describe('BrowserTaskAgent (handoff & truncation)', () => {
  it('returns handoff immediately on Stage A/B policy blocks, handles extract/scroll errors, and keeps even pairs on conversation truncation', async (t) => {
    const tmpDir = await createTempDir('lbm-agent-flow-', t);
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
          capabilities: { inspect: true, interact: true, eval: true },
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
        args: { start_url: 'http://127.0.0.1:8080/secret', task: 'Open internal page' },
        clientIp: '127.0.0.1',
        activeToken: 'TOK',
        upstreamCall: async () => ({ jsonrpc: '2.0', id: 1, result: { content: [] } }),
      });
      assert.equal(JSON.parse(stageARes.content[0].text).status, 'handoff');
      assert.equal(llmCalls, 0);

      // 2. Stage B recipe policy block returns handoff immediately without invoking LLM
      const stageBRes = await agent.runTask({
        args: { start_url: 'https://shop.example.com/', task: 'Run blocked recipe' },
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
        args: { steps: 1, include_snapshot: false },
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
