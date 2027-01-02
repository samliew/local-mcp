// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import { installMdmPortable } from '../../src/local-download/mdm-installer.js';
import { validateDownloadUrl } from '../../src/local-download/policy.js';
import { LocalDownloadService } from '../../src/local-download/service.js';
import { createDownloadTaskAgentTools } from '../../src/local-download/task-agent.js';
import { createDownloadTools } from '../../src/local-download/tools.js';

describe('local-download Wave 1 regressions', () => {
  it('High 2: scopes ftps:// origins by protocol//host and marks magnet/multi-origin batches non-grantable', async () => {
    /** @type {Array<Record<string, unknown>>} */
    const captured = [];
    const svc = new LocalDownloadService({
      enabled: true,
      readOnly: false,
      approvalQueue: /** @type {any} */ ({
        requestApproval: async (/** @type {Record<string, unknown>} */ req) => {
          captured.push(req);
          return { approved: false, reason: 'stop' };
        },
      }),
    });
    const ctx = /** @type {any} */ (svc._buildToolContext({}));

    await ctx.requestApproval('download_add', { url: 'ftps://files.example.com/a.bin' });
    assert.equal(captured[0].scopeKey, 'origin:ftps://files.example.com');
    assert.equal(captured[0].grantable, true);

    await ctx.requestApproval('download_add_batch', {
      urls: ['https://example.com/a.bin', 'magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567'],
    });
    assert.equal(captured[1].grantable, false);

    await ctx.requestApproval('download_add_batch', {
      urls: ['https://a.example.com/1', 'https://b.example.com/2'],
    });
    assert.equal(captured[2].grantable, false);

    await ctx.requestApproval('download_add_batch', {
      urls: ['https://same.example.com/1', 'https://same.example.com/2'],
    });
    assert.equal(captured[3].scopeKey, 'origin:https://same.example.com');
    assert.equal(captured[3].grantable, true);
  });

  it('High 3: validateDownloadUrl attaches catch to FTP lookupPromise on timeout/error', async () => {
    /** @type {unknown[]} */
    const unhandled = [];
    const onUnhandled = (/** @type {unknown} */ err) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
      const res = await validateDownloadUrl(
        'ftp://slow.example.com/file.bin',
        /** @type {any} */ ({ allowFtp: true }),
        {
          lookupFn: /** @type {any} */ (
            async () => {
              await new Promise((r) => setTimeout(r, 10));
              throw new Error('ENOTFOUND slow.example.com');
            }
          ),
        }
      );
      assert.equal(res.ok, false);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(unhandled.length, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('High 4: download_run_task does not emit unhandledRejection when inner handler rejects after abort', async () => {
    /** @type {unknown[]} */
    const unhandled = [];
    const onUnhandled = (/** @type {unknown} */ err) => unhandled.push(err);
    process.on('unhandledRejection', onUnhandled);
    try {
      const controller = new AbortController();
      const tools = createDownloadTaskAgentTools({
        getLlmRouter: () =>
          /** @type {any} */ ({
            isConfigured: () => true,
            completeWithFallback: async () => ({
              content: '',
              toolCalls: [{ id: 'tc1', name: 'download_status', arguments: {} }],
              stopReason: 'tool_calls',
              provider: 'mock',
              model: 'mock',
            }),
          }),
        getReadOnly: () => false,
        getSettings: () => /** @type {any} */ ({}),
        getTaskAgentSettings: () => ({
          enabled: true,
          maxSteps: 3,
          timeoutMs: 5000,
          providerId: '',
          fallbackEnabled: false,
          llmTimeoutMs: 5000,
          visionFallback: false,
          localFallbackOrder: [],
          cloudFallbackOrder: [],
        }),
        getToolsMap: () =>
          new Map([
            [
              'download_status',
              /** @type {any} */ ({
                name: 'download_status',
                description: 'status',
                inputSchema: { type: 'object', properties: {} },
                handler: async () => {
                  setTimeout(() => controller.abort(), 5);
                  await new Promise((r) => setTimeout(r, 25));
                  throw new Error('late inner rejection');
                },
              }),
            ],
          ]),
        buildContext: () => ({}),
      });
      const taskTool = tools[0];
      await assert.rejects(
        () =>
          taskTool.handler(
            { task: 'check status' },
            {
              signal: controller.signal,
              requestApproval: async () => ({ approved: true }),
            }
          ),
        /cancelled|timed out|abort/i
      );
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(unhandled.length, 0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('High 5: download_add_batch handles not-yet-created subfolder post-approval via ipc.list().free / ancestor statfs', async (t) => {
    const tmpDir = await createTempDir('lmcp-dl-batch-', t);
    const newSubdir = path.join(tmpDir, 'nested', 'new-folder');
    const tools = createDownloadTools({
      getSettings: () =>
        /** @type {any} */ ({
          enabled: true,
          readOnly: false,
          allowedDownloadDirs: [tmpDir],
          defaultDir: tmpDir,
          allowFtp: false,
          allowTorrents: false,
          allowCustomHeaders: false,
          requireApprovalForAdd: true,
          minFreeDiskBytes: 1024,
        }),
      getIpcClient: () =>
        /** @type {any} */ ({
          list: async () => ({ downloads: [], free: 100 * 1024 * 1024 }),
          add: async () => ({ id: 42 }),
        }),
      getCliClient: () => /** @type {any} */ ({}),
      getManager: () => null,
      getLookupFn: () => /** @type {any} */ (async () => [{ address: '93.184.216.34', family: 4 }]),
      getProbeFn: () =>
        /** @type {any} */ (
          async (/** @type {string} */ url) => ({
            finalUrl: url,
            status: 200,
            headers: {},
            contentType: 'application/octet-stream',
            contentLength: 100,
          })
        ),
    });
    const batchTool = tools.find((tool) => tool.name === 'download_add_batch');
    assert.ok(batchTool);
    const result = /** @type {any} */ (
      await batchTool.handler(
        {
          urls: ['https://example.com/file.bin'],
          dir: newSubdir,
        },
        {
          requestApproval: async () => ({ approved: true }),
          getSecurity: () => ({ readOnly: false }),
        }
      )
    );
    assert.equal(result.added.length, 1);
    assert.equal(result.added[0].id, 42);
  });

  it('High 1: installMdmPortable streams archive via pipeline and propagates byte-limit/write errors cleanly', async (t) => {
    const tmpDir = await createTempDir('lmcp-mdm-pipe-', t);
    const bigChunk = Buffer.alloc(1024 * 64, 'x');
    const sha = crypto.createHash('sha256').update(bigChunk).digest('hex');
    await assert.rejects(
      () =>
        installMdmPortable({
          version: '0.6.0',
          binDir: tmpDir,
          platform: 'linux',
          arch: 'x64',
          fetchFn: /** @type {any} */ (
            async (/** @type {string} */ url) => {
              if (url.endsWith('SHA256SUMS.txt')) {
                return new Response(`${sha}  MisterDownloadManager-0.6.0-linux-x86_64.tar.gz\n`, { status: 200 });
              }
              const stream = new ReadableStream({
                start(controller) {
                  controller.enqueue(bigChunk);
                  controller.error(new Error('simulated stream IO failure'));
                },
              });
              return new Response(stream, { status: 200 });
            }
          ),
        }),
      /simulated stream IO failure/i
    );
    await fs.access(tmpDir);
  });
});
