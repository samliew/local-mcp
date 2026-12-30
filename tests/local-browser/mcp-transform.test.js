// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { createTempDir } from '../helpers/test-utils.js';
import sharp from 'sharp';
import {
  ALLOWED_IMAGE_MIME_TYPES,
  DEFAULT_ALLOWED_OUTPUT_ROOTS,
  inlineSavedSnapshotsInText,
  optimizeScreenshotBuffer,
  resolveSafePathWithinRoots,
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

    // Per-Tool Access disabledTools filters tools even when readOnlyMode is false
    const disabledRes = await transformMcpResponsePayload(JSON.stringify(rpc), 'application/json', {
      readOnlyMode: false,
      disabledTools: ['browser_snapshot'],
      rpcMethod: 'tools/list',
      toolName: null,
      screenshotOptions: { enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 },
      gallery: null,
    });
    assert.equal(disabledRes.modified, true);
    assert.equal(disabledRes.toolsFiltered, 1);
    assert.equal(disabledRes.text.includes('browser_snapshot'), false);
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

  it('hydrates saved screenshot file links into inline optimized image blocks for remote callers', async (t) => {
    const tmpDir = await createTempDir('lbm-shot-file-', t);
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
        allowedRoots: [tmpDir],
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

  it('inlines saved .yml ARIA snapshot files into browser_navigate responses for remote callers', async (t) => {
    const tmpDir = await createTempDir('lbm-snap-file-', t);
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
        allowedRoots: [tmpDir],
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
        allowedRoots: [tmpDir],
      });
      assert.equal(logRes.modified, true);
      const logText = JSON.parse(logRes.text).result.content[0].text;
      assert.match(logText, /```log/);
      assert.match(logText, /TypeError: Cannot read properties of null/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects symlinks escaping allowedRoots and restricts DEFAULT_ALLOWED_OUTPUT_ROOTS', async (t) => {
    const allowedDir = await createTempDir('lbm-safe-root-', t);
    const outsideDir = await createTempDir('lbm-outside-root-', t);
    try {
      const secretYml = path.join(outsideDir, 'secret.yml');
      await writeFile(secretYml, '- heading "SECRET" [ref=e1]', 'utf8');
      const linkYml = path.join(allowedDir, 'escape.yml');
      await symlink(secretYml, linkYml);

      assert.equal(await resolveSafePathWithinRoots(linkYml, [allowedDir]), null);
      const snapshotRes = await inlineSavedSnapshotsInText(`### Snapshot\n- [Snapshot](${linkYml})`, [allowedDir]);
      assert.equal(snapshotRes, null);

      const png = await sharp({
        create: { width: 100, height: 100, channels: 3, background: { r: 10, g: 20, b: 30 } },
      })
        .png()
        .toBuffer();
      const outsidePng = path.join(outsideDir, 'outside.png');
      await writeFile(outsidePng, png);
      const linkPng = path.join(allowedDir, 'escape.png');
      await symlink(outsidePng, linkPng);

      const gallery = new ScreenshotGallery(5);
      const shotRpc = {
        jsonrpc: '2.0',
        id: 21,
        result: { content: [{ type: 'text', text: `- [Screenshot](${linkPng})` }] },
      };
      const shotRes = await transformMcpResponsePayload(JSON.stringify(shotRpc), 'application/json', {
        readOnlyMode: false,
        rpcMethod: 'tools/call',
        toolName: 'browser_take_screenshot',
        screenshotOptions: { enabled: true, format: 'jpeg', maxWidth: 1280, quality: 80 },
        gallery,
        allowedRoots: [allowedDir],
      });
      assert.equal(shotRes.modified, false);
      assert.equal(gallery.list().length, 0);

      // Simulate ~/.local-mcp structure inside outsideDir and verify sibling sensitive paths are blocked
      const simOutputRoot = path.join(outsideDir, 'output');
      const simLogsDir = path.join(outsideDir, 'logs');
      await mkdir(simOutputRoot, { recursive: true });
      await mkdir(simLogsDir, { recursive: true });
      const okYml = path.join(simOutputRoot, 'ok.yml');
      const daemonLog = path.join(simLogsDir, 'daemon.log');
      const configJson = path.join(outsideDir, 'config.json');
      const tokenFile = path.join(outsideDir, 'token');
      await Promise.all([
        writeFile(okYml, '- text "ok"', 'utf8'),
        writeFile(daemonLog, 'secret log', 'utf8'),
        writeFile(configJson, '{}', 'utf8'),
        writeFile(tokenFile, 'TOK', 'utf8'),
      ]);

      assert.ok(await resolveSafePathWithinRoots(okYml, [simOutputRoot]));
      assert.equal(await resolveSafePathWithinRoots(daemonLog, [simOutputRoot]), null);
      assert.equal(await resolveSafePathWithinRoots(configJson, [simOutputRoot]), null);
      assert.equal(await resolveSafePathWithinRoots(tokenFile, [simOutputRoot]), null);
      assert.equal(await resolveSafePathWithinRoots(path.join(process.cwd(), 'package.json'), [simOutputRoot]), null);
      assert.equal(await resolveSafePathWithinRoots(secretYml, [simOutputRoot]), null);

      const defaultRoots = DEFAULT_ALLOWED_OUTPUT_ROOTS();
      assert.equal(defaultRoots.length, 1);
      assert.ok(defaultRoots[0].endsWith(path.join('.local-mcp', 'output')));
      assert.equal(await resolveSafePathWithinRoots(path.join(process.cwd(), 'package.json'), defaultRoots), null);
      assert.equal(await resolveSafePathWithinRoots(secretYml, defaultRoots), null);
    } finally {
      await rm(allowedDir, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it("preserves $&, $', and $$ literally when inlining snapshots and console logs", async (t) => {
    const tmpDir = await createTempDir('lbm-dollar-', t);
    try {
      const snapPath = path.join(tmpDir, 'snap.yml');
      const logPath = path.join(tmpDir, 'console.log');
      await writeFile(snapPath, '- text "price $$100 match $& tail $\'"', 'utf8');
      await writeFile(logPath, "warn: $$ $$1 $& $'", 'utf8');

      const input = `### Snapshot\n- [Snapshot](${snapPath})\n### Events\n- New console entries: ${logPath}#L1`;
      const inlined = await inlineSavedSnapshotsInText(input, [tmpDir]);
      assert.ok(inlined);
      assert.ok(inlined.includes('- text "price $$100 match $& tail $\'"'));
      assert.ok(inlined.includes("warn: $$ $$1 $& $'"));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects image/svg+xml blocks from optimization and gallery indexing', async () => {
    assert.equal(ALLOWED_IMAGE_MIME_TYPES.has('image/png'), true);
    assert.equal(ALLOWED_IMAGE_MIME_TYPES.has('image/jpeg'), true);
    assert.equal(ALLOWED_IMAGE_MIME_TYPES.has('image/webp'), true);
    assert.equal(ALLOWED_IMAGE_MIME_TYPES.has('image/svg+xml'), false);

    const svgBase64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString(
      'base64'
    );
    const gallery = new ScreenshotGallery(5);
    const rpc = {
      jsonrpc: '2.0',
      id: 30,
      result: {
        content: [{ type: 'image', mimeType: 'image/svg+xml', data: svgBase64 }],
      },
    };
    const res = await transformMcpResponsePayload(JSON.stringify(rpc), 'application/json', {
      readOnlyMode: false,
      rpcMethod: 'tools/call',
      toolName: 'browser_take_screenshot',
      screenshotOptions: { enabled: true, format: 'jpeg', maxWidth: 1280, quality: 80 },
      gallery,
    });
    assert.equal(res.modified, false);
    assert.equal(gallery.list().length, 0);
  });

  it('filters non-read-only extraTools in readOnlyMode as defense in depth', async () => {
    const rpc = {
      jsonrpc: '2.0',
      id: 31,
      result: {
        tools: [{ name: 'browser_snapshot' }, { name: 'browser_click' }],
      },
    };
    const res = await transformMcpResponsePayload(JSON.stringify(rpc), 'application/json', {
      readOnlyMode: true,
      rpcMethod: 'tools/list',
      toolName: null,
      screenshotOptions: { enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 },
      gallery: null,
      extraTools: [
        { name: 'browser_click', description: 'should be filtered in read-only' },
        { name: 'browser_extract', description: 'allowed read-only synthetic tool' },
      ],
    });
    assert.equal(res.modified, true);
    const names = JSON.parse(res.text).result.tools.map((/** @type {{ name: string }} */ t) => t.name);
    assert.deepEqual(names, ['browser_snapshot', 'browser_extract']);
  });

  it('redacts headers, cookies, and sensitive JSON fields in browser_network_request responses', async () => {
    const raw = [
      'GET https://api.example.com/me',
      'Authorization: Bearer super-secret-token',
      'Cookie: session=abc123; theme=dark',
      'Set-Cookie: sid=xyz789; HttpOnly',
      '{"token":"tok_live_123","password":"pw","ok":true}',
    ].join('\n');
    const rpc = {
      jsonrpc: '2.0',
      id: 32,
      result: { content: [{ type: 'text', text: raw }] },
    };
    const res = await transformMcpResponsePayload(JSON.stringify(rpc), 'application/json', {
      readOnlyMode: false,
      rpcMethod: 'tools/call',
      toolName: 'browser_network_request',
      screenshotOptions: { enabled: false, format: 'jpeg', maxWidth: 1280, quality: 80 },
      gallery: null,
    });
    assert.equal(res.modified, true);
    const out = JSON.parse(res.text).result.content[0].text;
    assert.doesNotMatch(out, /super-secret-token|abc123|xyz789|tok_live_123|"pw"/);
    assert.match(out, /Authorization: \[REDACTED\]/);
    assert.match(out, /Cookie: \[REDACTED\]/);
    assert.match(out, /Set-Cookie: \[REDACTED\]/);
    assert.match(out, /"ok":true/);
  });
});
