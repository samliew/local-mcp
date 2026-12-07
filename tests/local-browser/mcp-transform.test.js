// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import sharp from 'sharp';
import {
  optimizeScreenshotBuffer,
  ScreenshotGallery,
  transformMcpResponsePayload,
} from '../../src/local-browser/mcp-transform.js';
import { TelemetryTracker } from '../../src/shared/telemetry.js';

describe('MCP response transform, sharp screenshot optimizer, gallery & telemetry', () => {
  it('filters mutating tools out of tools/list in both JSON and Streamable HTTP SSE frames', async () => {
    const rpc = {
      jsonrpc: '2.0',
      id: 1,
      result: {
        tools: [
          { name: 'browser_snapshot', description: 'Read DOM' },
          { name: 'browser_click', description: 'Click element' },
          { name: 'browser_evaluate', description: 'Run JS' },
          { name: 'browser_take_screenshot', description: 'Screenshot' },
        ],
      },
    };

    const jsonRes = await transformMcpResponsePayload(JSON.stringify(rpc), 'application/json', {
      readOnlyMode: true,
      rpcMethod: 'tools/list',
      toolName: null,
      screenshotOptions: { enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 },
      gallery: null,
    });
    assert.equal(jsonRes.modified, true);
    assert.equal(jsonRes.toolsFiltered, 2);
    const parsedJson = JSON.parse(jsonRes.text);
    assert.deepEqual(
      parsedJson.result.tools.map((/** @type {{ name: string }} */ t) => t.name),
      ['browser_snapshot', 'browser_take_screenshot']
    );

    const ssePayload = `event: message\ndata: ${JSON.stringify(rpc)}\n\n`;
    const sseRes = await transformMcpResponsePayload(ssePayload, 'text/event-stream', {
      readOnlyMode: true,
      rpcMethod: 'tools/list',
      toolName: null,
      screenshotOptions: { enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 },
      gallery: null,
    });
    assert.equal(sseRes.modified, true);
    assert.equal(sseRes.toolsFiltered, 2);
    assert.equal(sseRes.text.includes('browser_click'), false);
    assert.equal(sseRes.text.includes('browser_snapshot'), true);

    const injectedRes = await transformMcpResponsePayload(JSON.stringify(rpc), 'application/json', {
      readOnlyMode: true,
      rpcMethod: 'tools/list',
      toolName: null,
      screenshotOptions: { enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 },
      gallery: null,
      extraTools: [{ name: 'browser_run_task', description: 'Run task' }],
    });
    assert.equal(injectedRes.modified, true);
    assert.deepEqual(
      JSON.parse(injectedRes.text).result.tools.map((/** @type {{ name: string }} */ t) => t.name),
      ['browser_snapshot', 'browser_take_screenshot', 'browser_run_task']
    );
  });

  it('optimizes large base64 PNG screenshots to resized JPEG via sharp and records them in ScreenshotGallery', async () => {
    // Generate a 1600x900 realistic high-entropy PNG so PNG deflate cannot trivially RLE-compress it
    const rawPixels = crypto.randomBytes(1600 * 900 * 3);
    const largePng = await sharp(rawPixels, { raw: { width: 1600, height: 900, channels: 3 } })
      .png()
      .toBuffer();

    const opt = await optimizeScreenshotBuffer(largePng, 'image/png', {
      enabled: true,
      format: 'jpeg',
      maxWidth: 1280,
      quality: 80,
    });
    assert.equal(opt.mimeType, 'image/jpeg');
    assert.ok(
      opt.optimizedBytes < opt.originalBytes,
      `Expected JPEG (${opt.optimizedBytes}) < PNG (${opt.originalBytes})`
    );

    const meta = await sharp(opt.buffer).metadata();
    assert.equal(meta.width, 1280);

    const gallery = new ScreenshotGallery(2);
    const rpc = {
      jsonrpc: '2.0',
      id: 2,
      result: {
        content: [{ type: 'image', data: largePng.toString('base64'), mimeType: 'image/png' }],
      },
    };
    const res = await transformMcpResponsePayload(JSON.stringify(rpc), 'application/json', {
      readOnlyMode: false,
      rpcMethod: 'tools/call',
      toolName: 'browser_take_screenshot',
      screenshotOptions: { enabled: true, format: 'jpeg', maxWidth: 1280, quality: 80 },
      gallery,
    });
    assert.equal(res.modified, true);
    assert.ok(res.bytesSaved > 0);
    assert.equal(gallery.list().length, 1);
    const stored = gallery.get(gallery.list()[0].id);
    assert.ok(stored && stored.mimeType === 'image/jpeg');
  });

  it('computes telemetry latency percentiles, bandwidth savings, top tools, and recovered sessions', () => {
    const tel = new TelemetryTracker(100);
    for (const ms of [10, 20, 30, 40, 50, 60, 70, 80, 90, 200]) {
      tel.recordRequest(ms, ms <= 50 ? 'browser_snapshot' : 'browser_navigate');
    }
    tel.recordHttpCompression(100_000, 15_000);
    tel.recordScreenshotSavings(500_000);
    tel.recordSessionRecovered();

    const snap = tel.getSnapshot();
    assert.equal(snap.sampleCount, 10);
    assert.equal(snap.p50Ms, 50);
    assert.equal(snap.p95Ms, 200);
    assert.equal(snap.httpBytesSaved, 85_000);
    assert.equal(snap.screenshotBytesSaved, 500_000);
    assert.equal(snap.totalBytesSaved, 585_000);
    assert.equal(snap.sessionsRecovered, 1);
    assert.equal(snap.topTools.length, 2);
  });

  it('hydrates saved screenshot file links into inline optimized image blocks for remote callers', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-shot-file-'));
    try {
      const rawPixels = crypto.randomBytes(800 * 600 * 3);
      const pngBuf = await sharp(rawPixels, { raw: { width: 800, height: 600, channels: 3 } })
        .png()
        .toBuffer();
      const shotPath = path.join(tmpDir, 'saved-shot.png');
      await writeFile(shotPath, pngBuf);

      const gallery = new ScreenshotGallery(2);
      const rpc = {
        jsonrpc: '2.0',
        id: 9,
        result: {
          content: [{ type: 'text', text: `### Result\n- [Screenshot of viewport](${shotPath})` }],
        },
      };
      const res = await transformMcpResponsePayload(JSON.stringify(rpc), 'application/json', {
        readOnlyMode: false,
        rpcMethod: 'tools/call',
        toolName: 'browser_take_screenshot',
        screenshotOptions: { enabled: true, format: 'jpeg', maxWidth: 1280, quality: 80 },
        gallery,
      });
      assert.equal(res.modified, true);
      const parsed = JSON.parse(res.text);
      const imgBlock = parsed.result.content.find((/** @type {{ type: string }} */ b) => b.type === 'image');
      assert.ok(
        imgBlock && imgBlock.mimeType === 'image/jpeg' && typeof imgBlock.data === 'string' && imgBlock.data.length > 0
      );
      assert.equal(gallery.list().length, 1);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('inlines saved .yml ARIA snapshot files into browser_navigate responses for remote callers', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lbm-snap-file-'));
    try {
      const snapPath = path.join(tmpDir, 'page-test.yml');
      await writeFile(snapPath, '- heading "Example Domain" [level=1] [ref=e2]\n- link "More info" [ref=e4]', 'utf8');
      const rpc = {
        jsonrpc: '2.0',
        id: 10,
        result: {
          content: [{ type: 'text', text: `### Snapshot\n- [Snapshot](${snapPath})` }],
        },
      };
      const res = await transformMcpResponsePayload(JSON.stringify(rpc), 'application/json', {
        readOnlyMode: false,
        rpcMethod: 'tools/call',
        toolName: 'browser_navigate',
        screenshotOptions: { enabled: true, format: 'jpeg', maxWidth: 1280, quality: 80 },
        gallery: null,
      });
      assert.equal(res.modified, true);
      const parsed = JSON.parse(res.text);
      const text = parsed.result.content[0].text;
      assert.match(text, /```yaml/);
      assert.match(text, /heading "Example Domain"/);

      // Also inlines console log links
      const logPath = path.join(tmpDir, 'console-test.log');
      await writeFile(logPath, '[error] TypeError: Cannot read properties of null', 'utf8');
      const logRpc = {
        jsonrpc: '2.0',
        id: 11,
        result: {
          content: [{ type: 'text', text: `### Events\n- New console entries: ${logPath}#L1` }],
        },
      };
      const logRes = await transformMcpResponsePayload(JSON.stringify(logRpc), 'application/json', {
        readOnlyMode: false,
        rpcMethod: 'tools/call',
        toolName: 'browser_navigate',
        screenshotOptions: { enabled: true, format: 'jpeg', maxWidth: 1280, quality: 80 },
        gallery: null,
      });
      assert.equal(logRes.modified, true);
      const logText = JSON.parse(logRes.text).result.content[0].text;
      assert.match(logText, /```log/);
      assert.match(logText, /TypeError: Cannot read properties of null/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
