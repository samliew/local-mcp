// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { handleInboundWebhook, WebhookSecretStore } from '../../src/local-automation/webhook-trigger.js';
import { checkSecretGuard } from '../../src/local-folder/secret-guard.js';
import { RateLimiter } from '../../src/shared/rate-limiter.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmcp-webhook-test-'));
after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function createReq(/** @type {Buffer} */ bodyBuf, /** @type {Record<string, string>} */ headers = {}) {
  const req = /** @type {any} */ (new EventEmitter());
  req.method = 'POST';
  req.headers = headers;
  req.socket = { remoteAddress: '127.0.0.1' };
  req.pause = () => {};
  req.destroy = () => {};
  queueMicrotask(() => {
    req.emit('data', bodyBuf);
    req.emit('end');
  });
  return req;
}

function createRes() {
  /** @type {{ statusCode: number, headers: Record<string, string>, body: string }} */
  const state = { statusCode: 0, headers: {}, body: '' };
  const res = /** @type {any} */ ({
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader(/** @type {string} */ k, /** @type {string} */ v) {
      state.headers[k.toLowerCase()] = String(v);
    },
    writeHead(/** @type {number} */ code, /** @type {Record<string, string>} */ hdrs = {}) {
      state.statusCode = code;
      for (const [k, v] of Object.entries(hdrs)) state.headers[k.toLowerCase()] = String(v);
      this.headersSent = true;
    },
    end(/** @type {string | Buffer | undefined} */ chunk) {
      if (chunk !== undefined) state.body += chunk.toString();
      this.writableEnded = true;
    },
  });
  return { res, state };
}

function sign(/** @type {string} */ secret, /** @type {Buffer} */ body, /** @type {string | null} */ ts = null) {
  const input = ts ? Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), body]) : body;
  return `sha256=${crypto.createHmac('sha256', secret).update(input).digest('hex')}`;
}

describe('local-automation inbound HMAC-SHA256 webhooks', () => {
  it('blocks webhook-secrets.json in Secret Guard', () => {
    const check = checkSecretGuard('/home/user/.local-mcp/automation/webhook-secrets.json');
    assert.equal(check.blocked, true);
  });

  it('persists secrets, verifies X-LMCP-Signature and X-Hub-Signature-256, rejects skew & replay', () => {
    const storePath = path.join(tmpDir, 'webhook-secrets.json');
    const store = new WebhookSecretStore(storePath);
    const secret = store.generateSecret('wf-1');
    assert.equal(secret.length, 64);
    assert.equal(store.hasSecret('wf-1'), true);

    // Reload from disk verifies persistence
    const reloaded = new WebhookSecretStore(storePath);
    assert.equal(reloaded.hasSecret('wf-1'), true);

    const body = Buffer.from('{"event":"push"}', 'utf8');
    const nowMs = 1_750_000_000_000;
    const nowSec = String(Math.floor(nowMs / 1000));

    // Valid timestamped signature
    const okTs = reloaded.verifySignature('wf-1', body, sign(secret, body, nowSec), nowSec, {
      maxSkewSeconds: 300,
      requireTimestamp: true,
      nowMs,
    });
    assert.equal(okTs.ok, true);

    // Replay of identical timestamp + signature rejected
    const replay = reloaded.verifySignature('wf-1', body, sign(secret, body, nowSec), nowSec, {
      maxSkewSeconds: 300,
      requireTimestamp: true,
      nowMs,
    });
    assert.equal(replay.ok, false);
    assert.equal(replay.reason, 'replay_detected');

    // Stale timestamp rejected
    const staleSec = String(Math.floor(nowMs / 1000) - 600);
    const stale = reloaded.verifySignature('wf-1', body, sign(secret, body, staleSec), staleSec, {
      maxSkewSeconds: 300,
      nowMs,
    });
    assert.equal(stale.ok, false);
    assert.equal(stale.reason, 'timestamp_skew');

    // GitHub-style signature without timestamp + delivery ID deduplication
    const ghSig = sign(secret, body, null);
    assert.equal(reloaded.verifySignature('wf-1', body, ghSig, null, { deliveryId: 'deliv-1', nowMs }).ok, true);
    assert.equal(reloaded.verifySignature('wf-1', body, ghSig, null, { deliveryId: 'deliv-1', nowMs }).ok, false);

    assert.equal(reloaded.deleteSecret('wf-1'), true);
    assert.equal(reloaded.hasSecret('wf-1'), false);
  });

  it('enforces pause (503), bad signature (401 + strike), payload limit (413), fail-closed write (403), and 202 async dispatch', async () => {
    const store = new WebhookSecretStore(path.join(tmpDir, 'webhook-secrets-2.json'));
    const secret = store.generateSecret('read-wf');
    const writeSecret = store.generateSecret('write-wf');
    const rateLimiter = new RateLimiter({ maxFailures: 5, windowMs: 60_000, lockoutMs: 60_000 });

    /** @type {any[]} */
    const runs = [];
    const mockRunner = /** @type {any} */ ({
      analyzeWorkflow(/** @type {any} */ wf) {
        const writeSteps = (wf.steps || []).filter((/** @type {any} */ s) => String(s.tool).startsWith('write_'));
        return { writeSteps, requiredScopes: [] };
      },
      async run(/** @type {any} */ wf, /** @type {any} */ opts) {
        runs.push({ wfId: wf.id, opts });
        return { runId: 'run-123', status: 'succeeded' };
      },
    });

    /** @type {Record<string, any>} */
    const workflows = {
      'read-wf': {
        id: 'read-wf',
        name: 'Read Workflow',
        enabled: true,
        steps: [{ id: 's1', service: 'folder', tool: 'list_directory', args: {} }],
        webhook: {
          enabled: true,
          allowUnattendedWrite: false,
          maxPayloadBytes: 1024,
          maxSkewSeconds: 300,
          requireTimestamp: false,
        },
      },
      'write-wf': {
        id: 'write-wf',
        name: 'Write Workflow',
        enabled: true,
        steps: [{ id: 's1', service: 'folder', tool: 'write_file', args: {} }],
        webhook: {
          enabled: true,
          allowUnattendedWrite: false,
          maxPayloadBytes: 1024,
          maxSkewSeconds: 300,
          requireTimestamp: false,
        },
      },
    };

    const body = Buffer.from('{"branch":"main"}', 'utf8');

    // 1. Paused -> 503
    const rPaused = createRes();
    await handleInboundWebhook(createReq(body, {}), rPaused.res, 'read-wf', {
      isPaused: () => true,
      rateLimiter,
      secretStore: store,
      getWorkflow: (id) => workflows[id] ?? null,
      workflowRunner: mockRunner,
    });
    assert.equal(rPaused.state.statusCode, 503);

    // 2. Bad signature -> 401
    const rBad = createRes();
    await handleInboundWebhook(
      createReq(body, { 'x-lmcp-signature': 'sha256=' + '0'.repeat(64) }),
      rBad.res,
      'read-wf',
      {
        isPaused: () => false,
        rateLimiter,
        secretStore: store,
        getWorkflow: (id) => workflows[id] ?? null,
        workflowRunner: mockRunner,
      }
    );
    assert.equal(rBad.state.statusCode, 401);

    // 3. Oversized payload -> 413
    const rBig = createRes();
    const bigBuf = Buffer.alloc(2048, 'a');
    await handleInboundWebhook(
      createReq(bigBuf, { 'x-hub-signature-256': sign(secret, bigBuf) }),
      rBig.res,
      'read-wf',
      {
        isPaused: () => false,
        rateLimiter,
        secretStore: store,
        getWorkflow: (id) => workflows[id] ?? null,
        workflowRunner: mockRunner,
      }
    );
    assert.equal(rBig.state.statusCode, 413);

    // 4. Write workflow with allowUnattendedWrite: false -> 403 fail-closed
    const rWrite = createRes();
    await handleInboundWebhook(
      createReq(body, { 'x-hub-signature-256': sign(writeSecret, body) }),
      rWrite.res,
      'write-wf',
      {
        isPaused: () => false,
        rateLimiter,
        secretStore: store,
        getWorkflow: (id) => workflows[id] ?? null,
        workflowRunner: mockRunner,
      }
    );
    assert.equal(rWrite.state.statusCode, 403);

    // 5. Valid read-only webhook -> 202 Accepted + dispatched with trigger: 'webhook'
    const rOk = createRes();
    await handleInboundWebhook(createReq(body, { 'x-hub-signature-256': sign(secret, body) }), rOk.res, 'read-wf', {
      isPaused: () => false,
      rateLimiter,
      secretStore: store,
      getWorkflow: (id) => workflows[id] ?? null,
      workflowRunner: mockRunner,
    });
    assert.equal(rOk.state.statusCode, 202);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].wfId, 'read-wf');
    assert.equal(runs[0].opts.trigger, 'webhook');
    assert.deepEqual(runs[0].opts.inputs, { branch: 'main' });
  });

  it('prevents unauthenticated maxPayloadBytes enumeration, enforces concurrency cap, sync timeout 504, and notifyOn', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmcp-wh-adv-'));
    const store = new WebhookSecretStore(path.join(dir, 'webhook-secrets.json'));
    const secret = store.generateSecret('wf-adv');
    const rateLimiter = new RateLimiter({ maxFailures: 50, windowMs: 60_000, lockoutMs: 60_000 });
    /** @type {Array<{ event: string, title: string }>} */
    const notifications = [];
    /** @type {Array<Record<string, unknown>>} */
    const auditEntries = [];
    const mockNotifier = /** @type {any} */ ({
      notify: async (/** @type {string} */ event, /** @type {string} */ title) => {
        notifications.push({ event, title });
      },
    });
    const mockAudit = /** @type {any} */ ({
      record: (/** @type {Record<string, unknown>} */ entry) => auditEntries.push(entry),
    });

    const wf = /** @type {any} */ ({
      id: 'wf-adv',
      name: 'Advanced Webhook',
      enabled: true,
      steps: [{ id: 's1', service: 'folder', tool: 'list_dir', args: {} }],
      webhook: {
        enabled: true,
        allowUnattendedWrite: false,
        maxPayloadBytes: 1024,
        maxSkewSeconds: 300,
        requireTimestamp: false,
        notifyOn: 'always',
      },
    });

    const mockRunner = /** @type {any} */ ({
      analyzeWorkflow: () => ({ writeSteps: [] }),
      run: async (/** @type {any} */ _w, /** @type {any} */ opts) => {
        if (opts?.inputs?.hang) {
          await new Promise((_resolve, reject) => {
            opts.signal?.addEventListener('abort', () => reject(opts.signal.reason ?? new Error('aborted')));
          });
        }
        return { runId: 'run-adv-1', status: 'completed', durationMs: 5, error: null };
      },
    });

    // 1. Unauthenticated payload exceeding per-workflow maxPayloadBytes (but <= 256 KB hard cap) -> 401 (no enumeration)
    const bigBuf = Buffer.alloc(2048, 'b');
    const rEnum = createRes();
    await handleInboundWebhook(
      createReq(bigBuf, { 'x-hub-signature-256': 'sha256=' + '0'.repeat(64) }),
      rEnum.res,
      'wf-adv',
      {
        isPaused: () => false,
        rateLimiter,
        secretStore: store,
        getWorkflow: (id) => (id === 'wf-adv' ? wf : null),
        workflowRunner: mockRunner,
      }
    );
    assert.equal(rEnum.state.statusCode, 401);

    // 2. Concurrency cap -> 429 with Retry-After
    const body = Buffer.from('{"ok":true}', 'utf8');
    const rCap = createRes();
    await handleInboundWebhook(createReq(body, { 'x-hub-signature-256': sign(secret, body) }), rCap.res, 'wf-adv', {
      isPaused: () => false,
      rateLimiter,
      secretStore: store,
      getWorkflow: (id) => (id === 'wf-adv' ? wf : null),
      workflowRunner: mockRunner,
      maxConcurrentRuns: 1,
      inFlightCounter: { count: 1 },
    });
    assert.equal(rCap.state.statusCode, 429);

    // 3. Sync timeout -> 504 + failure notification
    const hangBody = Buffer.from('{"hang":true}', 'utf8');
    const rTimeout = createRes();
    await handleInboundWebhook(
      createReq(hangBody, { 'x-hub-signature-256': sign(secret, hangBody) }),
      rTimeout.res,
      'wf-adv',
      {
        isPaused: () => false,
        rateLimiter,
        secretStore: store,
        getWorkflow: (id) => (id === 'wf-adv' ? wf : null),
        workflowRunner: mockRunner,
        webhookNotifier: mockNotifier,
        sync: true,
        syncTimeoutMs: 60,
        inFlightCounter: { count: 0 },
      }
    );
    assert.equal(rTimeout.state.statusCode, 504);
    assert.equal(notifications.length, 1);

    // 4. Async 202 records audit log and triggers notifyOn: 'always'
    const asyncBody = Buffer.from('{"ok":true,"run":"async"}', 'utf8');
    const rAsync = createRes();
    await handleInboundWebhook(
      createReq(asyncBody, { 'x-hub-signature-256': sign(secret, asyncBody), 'x-hub-delivery': 'deliv-async-1' }),
      rAsync.res,
      'wf-adv',
      {
        isPaused: () => false,
        rateLimiter,
        secretStore: store,
        getWorkflow: (id) => (id === 'wf-adv' ? wf : null),
        workflowRunner: mockRunner,
        webhookNotifier: mockNotifier,
        auditLog: mockAudit,
        inFlightCounter: { count: 0 },
      }
    );
    assert.equal(rAsync.state.statusCode, 202);
    assert.equal(
      auditEntries.some((e) => e.statusCode === 202 && e.outcome === 'allowed'),
      true
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(notifications.length, 2);
  });
});
