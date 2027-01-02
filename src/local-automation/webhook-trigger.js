// @ts-check
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getDefaultDataDir } from '../shared/runtime-info.js';
import { PayloadTooLargeError, readBoundedRawBody, sendJson } from '../shared/http-utils.js';
import { extractClientIp } from '../shared/rate-limiter.js';

const DEFAULT_REPLAY_CACHE_TTL_MS = 5 * 60_000;
const MAX_REPLAY_CACHE_TTL_MS = 3_600_000;
const REPLAY_CACHE_MAX_ENTRIES = 1024;
const SYNC_WEBHOOK_TIMEOUT_MS = 30_000;
const HARD_MAX_PAYLOAD_BYTES = 262_144;
const DEFAULT_MAX_CONCURRENT_RUNS = 8;

const defaultInFlightCounter = { count: 0 };

/**
 * Persists per-workflow HMAC-SHA256 webhook signing secrets in a write-only `0o600` JSON file.
 * Secrets are never serialised into workflow YAML or returned after initial generation/rotation.
 */
export class WebhookSecretStore {
  /**
   * @param {string} [filePath]
   * @param {{
   *   auditStore?: import('../shared/audit-store.js').AuditStore | null,
   *   getAuditStore?: () => import('../shared/audit-store.js').AuditStore | null,
   * }} [opts]
   */
  constructor(filePath, opts = {}) {
    this.filePath = filePath ?? path.join(getDefaultDataDir(), 'automation', 'webhook-secrets.json');
    /** @type {() => import('../shared/audit-store.js').AuditStore | null} */
    this._getAuditStore = opts.getAuditStore ?? (() => opts.auditStore ?? null);
    /** @type {Map<string, string>} */
    this._secrets = new Map();
    /** @type {Map<string, number>} */
    this._seenDeliveries = new Map();
    this._load();
  }

  /**
   * @returns {import('../shared/audit-store.js').AuditStore | null}
   */
  _resolveAuditStore() {
    const store = this._getAuditStore?.() ?? null;
    if (store && typeof store.recordWebhookReplay === 'function' && typeof store.pruneWebhookReplays === 'function') {
      return store;
    }
    return null;
  }

  _load() {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof k === 'string' && typeof v === 'string' && v.length >= 16) {
            this._secrets.set(k, v);
          }
        }
      }
    } catch {
      // File may not exist yet on first run.
    }
  }

  _persist() {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    /** @type {Record<string, string>} */
    const obj = {};
    for (const [k, v] of this._secrets.entries()) {
      obj[k] = v;
    }
    const tmpPath = `${this.filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(obj, null, 2)}\n`, { mode: 0o600 });
    try {
      fs.chmodSync(tmpPath, 0o600);
    } catch {
      // Best-effort on Windows.
    }
    fs.renameSync(tmpPath, this.filePath);
    try {
      fs.chmodSync(this.filePath, 0o600);
    } catch {
      // Best-effort on Windows.
    }
  }

  /**
   * Generates and persists a fresh 256-bit hex HMAC secret for `workflowId`.
   *
   * @param {string} workflowId
   * @returns {string}
   */
  generateSecret(workflowId) {
    const secret = crypto.randomBytes(32).toString('hex');
    this._secrets.set(workflowId, secret);
    this._persist();
    return secret;
  }

  /**
   * Returns `true` if `workflowId` currently has a configured webhook secret.
   *
   * @param {string} workflowId
   * @returns {boolean}
   */
  hasSecret(workflowId) {
    return this._secrets.has(workflowId);
  }

  /**
   * Lists all workflow IDs that have a configured webhook secret.
   *
   * @returns {string[]}
   */
  listConfiguredIds() {
    return [...this._secrets.keys()];
  }

  /**
   * Deletes the stored webhook secret for `workflowId` (if present).
   *
   * @param {string} workflowId
   * @returns {boolean}
   */
  deleteSecret(workflowId) {
    const deleted = this._secrets.delete(workflowId);
    if (deleted) {
      this._persist();
    }
    return deleted;
  }

  /**
   * Checks and records a delivery/replay key using persistent `AuditStore` storage when available,
   * falling back to the bounded in-memory TTL deduplication cache.
   * Returns `true` when the key has already been seen (replay detected).
   *
   * @param {string} key
   * @param {number} [now]
   * @param {number} [ttlMs]
   * @returns {boolean}
   */
  _isReplay(key, now = Date.now(), ttlMs = DEFAULT_REPLAY_CACHE_TTL_MS) {
    const safeTtlMs = Math.max(
      1000,
      Math.min(MAX_REPLAY_CACHE_TTL_MS, Math.floor(Number.isFinite(ttlMs) ? ttlMs : DEFAULT_REPLAY_CACHE_TTL_MS))
    );
    const expiresAtMs = now + safeTtlMs;

    const auditStore = this._resolveAuditStore();
    if (auditStore) {
      auditStore.pruneWebhookReplays(now);
      const recorded = auditStore.recordWebhookReplay(key, expiresAtMs, now);
      return !recorded;
    }

    if (!this._warnedNoReplayStore) {
      this._warnedNoReplayStore = true;
      console.warn(
        '[local-automation] AuditStore replay persistence unavailable; falling back to in-memory webhook replay cache.'
      );
    }

    const existingExp = this._seenDeliveries.get(key);
    if (existingExp !== undefined) {
      if (existingExp > now) return true;
      this._seenDeliveries.delete(key);
    }
    if (this._seenDeliveries.size >= REPLAY_CACHE_MAX_ENTRIES) {
      for (const [k, exp] of this._seenDeliveries.entries()) {
        if (exp <= now) this._seenDeliveries.delete(k);
      }
      while (this._seenDeliveries.size >= REPLAY_CACHE_MAX_ENTRIES) {
        const oldest = this._seenDeliveries.keys().next().value;
        if (oldest === undefined) break;
        this._seenDeliveries.delete(oldest);
      }
    }
    this._seenDeliveries.set(key, expiresAtMs);
    return false;
  }

  /**
   * Read-only replay check without recording the key.
   *
   * @param {string} key
   * @param {number} [now]
   * @returns {boolean}
   */
  _hasReplay(key, now = Date.now()) {
    const auditStore = this._resolveAuditStore();
    if (auditStore) {
      auditStore.pruneWebhookReplays(now);
      return auditStore.hasWebhookReplay(key, now);
    }
    const existingExp = this._seenDeliveries.get(key);
    if (existingExp !== undefined) {
      if (existingExp > now) return true;
      this._seenDeliveries.delete(key);
    }
    return false;
  }

  /**
   * Atomically checks and records a batch of replay keys. Returns `false` if any key is already active.
   *
   * @param {string[]} keys
   * @param {number} [now]
   * @param {number} [ttlMs]
   * @returns {boolean}
   */
  recordReplayKeys(keys, now = Date.now(), ttlMs = DEFAULT_REPLAY_CACHE_TTL_MS) {
    const list = (Array.isArray(keys) ? keys : []).filter(Boolean);
    if (list.length === 0) return true;
    for (const key of list) {
      if (this._hasReplay(key, now)) return false;
    }
    for (const key of list) {
      if (this._isReplay(key, now, ttlMs)) return false;
    }
    return true;
  }

  /**
   * Verifies an inbound HMAC-SHA256 webhook signature (`X-LMCP-Signature` or `X-Hub-Signature-256`)
   * over the exact raw request body bytes, with optional/required timestamp skew and replay protection.
   * Pass `recordReplay: false` to defer recording until after admission checks (`413`/`403`/`429`).
   *
   * @param {string} workflowId
   * @param {Buffer} rawBodyBuf
   * @param {string | undefined | null} signatureHeader
   * @param {string | undefined | null} timestampHeader
   * @param {{ maxSkewSeconds?: number, requireTimestamp?: boolean, deliveryId?: string | null, nowMs?: number, recordReplay?: boolean }} [opts]
   * @returns {{ ok: boolean, reason?: string, replayKeys?: string[], replayTtlMs?: number, nowMs?: number }}
   */
  verifySignature(workflowId, rawBodyBuf, signatureHeader, timestampHeader, opts = {}) {
    const secret = this._secrets.get(workflowId);
    if (!secret) {
      return { ok: false, reason: 'missing_secret' };
    }
    const sigRaw = typeof signatureHeader === 'string' ? signatureHeader.trim() : '';
    const match = /^sha256=([0-9a-fA-F]{64})$/.exec(sigRaw);
    if (!match) {
      return { ok: false, reason: 'invalid_signature_format' };
    }
    const providedHex = match[1].toLowerCase();
    const nowMs = opts.nowMs ?? Date.now();
    const maxSkewSeconds = Math.max(
      0,
      Number.isFinite(opts.maxSkewSeconds) ? /** @type {number} */ (opts.maxSkewSeconds) : 300
    );
    const replayTtlMs = Math.min(MAX_REPLAY_CACHE_TTL_MS, Math.max(1000, Math.floor(maxSkewSeconds * 1000)));
    const tsRaw = typeof timestampHeader === 'string' ? timestampHeader.trim() : '';

    if (opts.requireTimestamp && !tsRaw) {
      return { ok: false, reason: 'missing_timestamp' };
    }

    /** @type {Buffer} */
    let signingInput = rawBodyBuf;
    if (tsRaw) {
      if (!/^\d{9,12}$/.test(tsRaw)) {
        return { ok: false, reason: 'invalid_timestamp' };
      }
      const tsSec = Number(tsRaw);
      const nowSec = Math.floor(nowMs / 1000);
      if (Math.abs(nowSec - tsSec) > maxSkewSeconds) {
        return { ok: false, reason: 'timestamp_skew' };
      }
      signingInput = Buffer.concat([Buffer.from(`${tsRaw}.`, 'utf8'), rawBodyBuf]);
    }

    const expectedBuf = crypto.createHmac('sha256', secret).update(signingInput).digest();
    const providedBuf = Buffer.from(providedHex, 'hex');
    if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
      return { ok: false, reason: 'signature_mismatch' };
    }

    const signedReplayKey = tsRaw ? `${workflowId}:ts:${tsRaw}:${providedHex}` : `${workflowId}:sig:${providedHex}`;
    const deliveryId = typeof opts.deliveryId === 'string' ? opts.deliveryId.trim() : '';
    const replayKeys = deliveryId ? [signedReplayKey, `${workflowId}:delivery:${deliveryId}`] : [signedReplayKey];

    const shouldRecord = opts.recordReplay !== false;
    if (shouldRecord) {
      if (!this.recordReplayKeys(replayKeys, nowMs, replayTtlMs)) {
        return { ok: false, reason: 'replay_detected' };
      }
    } else {
      for (const key of replayKeys) {
        if (this._hasReplay(key, nowMs)) {
          return { ok: false, reason: 'replay_detected' };
        }
      }
    }

    return { ok: true, replayKeys, replayTtlMs, nowMs };
  }
}

/**
 * Handles `POST /automation/hook/:workflowId` on `GatewayServer`.
 *
 * Security invariants:
 * - Enforces gateway pause (`503`) and IP `RateLimiter` (`429`) before body/signature work.
 * - Reads exact raw bytes via `readBoundedRawBody` (`413` on overflow).
 * - Returns uniform `401` (with rate-limiter strike) on missing/disabled webhook or bad HMAC signature
 *   so external callers cannot enumerate workflow IDs.
 * - Enforces fail-closed `allowUnattendedWrite` (`403`) for any workflow containing write steps.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} workflowId
 * @param {{
 *   isPaused: () => boolean,
 *   rateLimiter: import('../shared/rate-limiter.js').RateLimiter,
 *   secretStore: WebhookSecretStore,
 *   getWorkflow: (id: string) => import('./schema.js').WorkflowDefinition | null,
 *   workflowRunner: import('./workflow-runner.js').WorkflowRunner,
 *   webhookNotifier?: import('../shared/webhook-notifier.js').WebhookNotifier | null,
 *   auditLog?: import('../shared/audit-log.js').AuditLog | null,
 *   sync?: boolean,
 *   syncTimeoutMs?: number,
 *   maxConcurrentRuns?: number,
 *   inFlightCounter?: { count: number },
 * }} deps
 */
export async function handleInboundWebhook(req, res, workflowId, deps) {
  const clientIp = extractClientIp(req);
  const t0 = Date.now();

  if (deps.isPaused()) {
    sendJson(res, 503, { ok: false, error: 'Server is paused by operator.' });
    return;
  }

  const limitCheck = deps.rateLimiter.check(clientIp);
  if (!limitCheck.allowed) {
    res.setHeader('Retry-After', String(limitCheck.retryAfterSec));
    sendJson(res, 429, { ok: false, error: 'Too many requests. Try again later.' });
    return;
  }

  // Read with a uniform hard cap before workflow/HMAC verification to prevent
  // unauthenticated workflow-ID or per-workflow maxPayloadBytes enumeration.
  /** @type {Buffer} */
  let rawBodyBuf;
  try {
    rawBodyBuf = await readBoundedRawBody(req, HARD_MAX_PAYLOAD_BYTES, {
      tooLargeMessage: `Webhook payload exceeds maximum allowed size (${HARD_MAX_PAYLOAD_BYTES} bytes).`,
      destroyOnOverflow: true,
    });
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      sendJson(res, 413, { ok: false, error: err.message });
      return;
    }
    sendJson(res, 400, { ok: false, error: 'Failed to read webhook request body.' });
    return;
  }

  const wf = deps.getWorkflow(workflowId);
  const webhookCfg = wf?.enabled && wf?.webhook?.enabled ? wf.webhook : null;

  const sigHeaderRaw = req.headers['x-lmcp-signature'] ?? req.headers['x-hub-signature-256'];
  const sigHeader = Array.isArray(sigHeaderRaw) ? sigHeaderRaw[0] : sigHeaderRaw;
  const tsHeaderRaw = req.headers['x-lmcp-timestamp'];
  const tsHeader = Array.isArray(tsHeaderRaw) ? tsHeaderRaw[0] : tsHeaderRaw;
  const deliveryRaw = req.headers['x-hub-delivery'] ?? req.headers['x-lmcp-delivery'];
  const deliveryId = Array.isArray(deliveryRaw) ? deliveryRaw[0] : (deliveryRaw ?? null);

  if (!wf || !webhookCfg) {
    deps.rateLimiter.recordFailure(clientIp);
    sendJson(res, 401, { ok: false, error: 'Unauthorized webhook request.' });
    return;
  }

  const isNativeLmcpSig = Boolean(req.headers['x-lmcp-signature']);
  const requireTimestamp =
    typeof webhookCfg.requireTimestamp === 'boolean' ? webhookCfg.requireTimestamp : isNativeLmcpSig;
  if (!isNativeLmcpSig && !tsHeader && !deliveryId && !requireTimestamp) {
    console.warn(
      `[local-automation] Webhook "${wf.id}" accepted X-Hub-Signature-256 without X-LMCP-Timestamp or delivery ID; replay protection is reduced.`
    );
  }
  const verify = deps.secretStore.verifySignature(wf.id, rawBodyBuf, sigHeader, tsHeader, {
    maxSkewSeconds: webhookCfg.maxSkewSeconds,
    requireTimestamp,
    deliveryId,
    recordReplay: false,
  });
  if (!verify.ok) {
    deps.rateLimiter.recordFailure(clientIp);
    deps.auditLog?.record({
      clientIp,
      httpMethod: req.method || 'POST',
      transport: 'webhook',
      path: `/automation/hook/${wf.id}`,
      rpcMethod: 'webhook',
      toolName: wf.id,
      argsSummary: `reason=${verify.reason ?? 'invalid'}`,
      statusCode: 401,
      durationMs: Date.now() - t0,
      outcome: 'denied',
      note: `Inbound webhook rejected (${verify.reason ?? 'invalid_signature'}).`,
    });
    sendJson(res, 401, { ok: false, error: 'Unauthorized webhook request.' });
    return;
  }

  deps.rateLimiter.recordSuccess(clientIp);

  const maxPayloadBytes = webhookCfg.maxPayloadBytes ?? 65_536;
  if (rawBodyBuf.length > maxPayloadBytes) {
    sendJson(res, 413, {
      ok: false,
      error: `Webhook payload exceeds maximum allowed size (${maxPayloadBytes} bytes).`,
    });
    return;
  }

  // Fail-closed unattended write guard (mirrors CronScheduler invariant)
  const analysis = deps.workflowRunner.analyzeWorkflow(wf);
  if (analysis.writeSteps.length > 0 && !webhookCfg.allowUnattendedWrite) {
    deps.auditLog?.record({
      clientIp,
      httpMethod: req.method || 'POST',
      transport: 'webhook',
      path: `/automation/hook/${wf.id}`,
      rpcMethod: 'webhook',
      toolName: wf.id,
      argsSummary: `writeSteps=${analysis.writeSteps.length}`,
      statusCode: 403,
      durationMs: Date.now() - t0,
      outcome: 'policy_blocked',
      note: 'Inbound webhook rejected: workflow contains write steps and webhook.allowUnattendedWrite is false.',
    });
    sendJson(res, 403, {
      ok: false,
      error: 'Workflow contains write steps and webhook.allowUnattendedWrite is disabled.',
    });
    return;
  }

  /** @type {Record<string, unknown>} */
  let inputs = {};
  const rawText = rawBodyBuf.toString('utf8').trim();
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        inputs = /** @type {Record<string, unknown>} */ (parsed);
      } else {
        inputs = { payload: parsed };
      }
    } catch {
      inputs = { rawBody: rawText };
    }
  }

  /** @type {Record<string, string>} */
  const safeHeaders = {};
  for (const hName of ['content-type', 'user-agent', 'x-github-event', 'x-hub-delivery', 'x-lmcp-timestamp']) {
    const v = req.headers[hName];
    if (typeof v === 'string') safeHeaders[hName] = v;
  }

  const narrowScopes = (analysis.requiredScopes ?? []).filter((s) => s !== '*');
  const runOpts = {
    inputs,
    trigger: /** @type {'webhook'} */ ('webhook'),
    triggerMeta: { headers: safeHeaders, receivedAt: new Date().toISOString() },
    callerScopes: narrowScopes,
    skipApproval: Boolean(webhookCfg.allowUnattendedWrite),
    clientIp,
  };

  const counter = deps.inFlightCounter ?? defaultInFlightCounter;
  const maxConcurrent = Math.max(1, deps.maxConcurrentRuns ?? DEFAULT_MAX_CONCURRENT_RUNS);
  if (counter.count >= maxConcurrent) {
    res.setHeader('Retry-After', '5');
    sendJson(res, 429, {
      ok: false,
      error: 'Too many concurrent webhook executions in flight. Try again later.',
    });
    return;
  }

  // Record replay keys only after all admission checks (413, 403, 429) pass
  if (!deps.secretStore.recordReplayKeys(verify.replayKeys ?? [], verify.nowMs, verify.replayTtlMs)) {
    deps.rateLimiter.recordFailure(clientIp);
    deps.auditLog?.record({
      clientIp,
      httpMethod: req.method || 'POST',
      transport: 'webhook',
      path: `/automation/hook/${wf.id}`,
      rpcMethod: 'webhook',
      toolName: wf.id,
      argsSummary: 'reason=replay_detected',
      statusCode: 401,
      durationMs: Date.now() - t0,
      outcome: 'denied',
      note: 'Inbound webhook rejected (replay_detected).',
    });
    sendJson(res, 401, { ok: false, error: 'Unauthorized webhook request.' });
    return;
  }

  const notifyCompletion = async (
    /** @type {{ runId?: string, status: string, durationMs?: number, error?: string | null }} */ runRecord
  ) => {
    const notifyOn = webhookCfg.notifyOn ?? 'failure';
    const shouldNotify =
      notifyOn === 'always' ||
      (notifyOn === 'failure' && (runRecord.status === 'failed' || runRecord.status === 'cancelled'));
    if (!shouldNotify || !deps.webhookNotifier || typeof deps.webhookNotifier.notify !== 'function') return;
    try {
      await deps.webhookNotifier.notify(
        'job_completed',
        `Local Automation (Webhook): ${wf.name} (${runRecord.status})`,
        runRecord.error
          ? `Run ${runRecord.runId ?? 'unknown'} failed: ${runRecord.error}`
          : `Run ${runRecord.runId ?? 'unknown'} completed in ${runRecord.durationMs ?? Date.now() - t0}ms.`,
        `webhook:${wf.id}:${runRecord.runId ?? Date.now()}`
      );
    } catch {
      // Best-effort outbound notification; never crash webhook dispatch.
    }
  };

  counter.count += 1;

  if (deps.sync) {
    const syncAc = new AbortController();
    const timeoutMs = Math.max(50, deps.syncTimeoutMs ?? SYNC_WEBHOOK_TIMEOUT_MS);
    const timer = setTimeout(() => syncAc.abort(new Error('Synchronous webhook execution timed out.')), timeoutMs);
    let clientDisconnected = false;
    const onClose = () => {
      if (!res.writableEnded) {
        clientDisconnected = true;
        syncAc.abort(new Error('Client disconnected during synchronous webhook execution.'));
      }
    };
    res.on?.('close', onClose);
    try {
      const runRecord = await deps.workflowRunner.run(wf, { ...runOpts, signal: syncAc.signal });
      await notifyCompletion(runRecord);
      if (res.writableEnded || clientDisconnected) return;
      if (syncAc.signal.aborted) {
        sendJson(res, 504, {
          ok: false,
          runId: runRecord.runId,
          workflowId: wf.id,
          status: runRecord.status,
          error: runRecord.error || 'Synchronous webhook execution timed out.',
        });
        return;
      }
      sendJson(res, runRecord.status === 'completed' ? 200 : 500, {
        ok: runRecord.status === 'completed',
        runId: runRecord.runId,
        workflowId: wf.id,
        status: runRecord.status,
        ...(runRecord.error ? { error: runRecord.error } : {}),
      });
    } catch (err) {
      const isTimeout = syncAc.signal.aborted;
      const errMsg = err instanceof Error ? err.message : String(err);
      await notifyCompletion({ status: 'failed', error: errMsg });
      if (res.writableEnded || clientDisconnected) return;
      sendJson(res, isTimeout ? 504 : 500, { ok: false, workflowId: wf.id, error: errMsg });
    } finally {
      res.removeListener?.('close', onClose);
      clearTimeout(timer);
      counter.count = Math.max(0, counter.count - 1);
    }
    return;
  }

  const dispatchId = `wh_${crypto.randomUUID().slice(0, 8)}`;
  deps.auditLog?.record({
    clientIp,
    httpMethod: req.method || 'POST',
    transport: 'webhook',
    path: `/automation/hook/${wf.id}`,
    rpcMethod: 'webhook',
    toolName: wf.id,
    argsSummary: `dispatchId=${dispatchId}`,
    statusCode: 202,
    durationMs: Date.now() - t0,
    outcome: 'allowed',
    note: 'Inbound webhook accepted for asynchronous workflow execution.',
  });

  void deps.workflowRunner
    .run(wf, runOpts)
    .then((runRecord) => notifyCompletion(runRecord))
    .catch(async (err) => {
      const errMsg = err instanceof Error ? err.message : String(err);
      deps.auditLog?.record({
        clientIp,
        httpMethod: req.method || 'POST',
        transport: 'webhook',
        path: `/automation/hook/${wf.id}`,
        rpcMethod: 'webhook',
        toolName: wf.id,
        argsSummary: `dispatchId=${dispatchId}`,
        statusCode: 500,
        durationMs: Date.now() - t0,
        outcome: 'error',
        note: errMsg,
      });
      await notifyCompletion({ status: 'failed', error: errMsg });
    })
    .finally(() => {
      counter.count = Math.max(0, counter.count - 1);
    });

  sendJson(res, 202, { ok: true, accepted: true, dispatchId, workflowId: wf.id });
}
