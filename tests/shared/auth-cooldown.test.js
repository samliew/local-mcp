// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { LocalConnectorService } from '../../src/local-connector/service.js';
import {
  AuthCooldownTracker,
  clampAuthCooldownMs,
  computeCredentialFingerprint,
  isDbAuthFailureError,
} from '../../src/shared/auth-cooldown.js';

describe('Phase 2 — Failed-Auth Cooldown / Account-Lockout Guard', () => {
  it('activates cooldown on auth failure, bypasses immediately on credential change, and expires after window', () => {
    let nowMs = 1_000_000;
    /** @type {Array<Record<string, unknown>>} */
    const triggered = [];
    const tracker = new AuthCooldownTracker({
      cooldownMs: 900_000,
      now: () => nowMs,
      onCooldownTriggered: (entry) => triggered.push(entry),
    });

    const fp1 = computeCredentialFingerprint(['postgres', 'wrong-pass']);
    const fp2 = computeCredentialFingerprint(['postgres', 'updated-pass']);
    assert.notEqual(fp1, fp2);
    assert.equal(tracker.check('db', 'prod-pg', fp1).blocked, false);

    tracker.recordAuthFailure('db', 'prod-pg', fp1, 'password authentication failed');
    assert.equal(triggered.length, 1);

    // Same credential fingerprint is blocked
    const check1 = tracker.check('db', 'prod-pg', fp1);
    assert.equal(check1.blocked, true);
    assert.equal(check1.remainingMs, 900_000);
    assert.throws(
      () => tracker.assertNotBlocked('db', 'prod-pg', fp1, 'Prod Postgres'),
      /paused for 15m after a rejected credential to prevent account lockout/i
    );
    assert.equal(tracker.listActiveCooldowns().length, 1);

    // Updated credential fingerprint immediately bypasses & clears cooldown
    const check2 = tracker.check('db', 'prod-pg', fp2);
    assert.equal(check2.blocked, false);
    assert.equal(tracker.listActiveCooldowns().length, 0);

    // Re-trigger and test expiry
    tracker.recordAuthFailure('db', 'prod-pg', fp2, 'bad password again');
    nowMs += 900_001;
    assert.equal(tracker.check('db', 'prod-pg', fp2).blocked, false);
    assert.equal(tracker.listActiveCooldowns().length, 0);

    // Manual clearTarget
    tracker.recordAuthFailure('ssh', 'pq-vps', fp2, 'All configured authentication methods failed');
    assert.equal(tracker.clearTarget('ssh', 'pq-vps'), true);
    assert.equal(tracker.check('ssh', 'pq-vps', fp2).blocked, false);
  });

  it('clamps cooldown bounds and classifies Postgres, MySQL, and Redis auth errors', () => {
    assert.equal(clampAuthCooldownMs(10_000), 60_000);
    assert.equal(clampAuthCooldownMs(9_999_999), 3_600_000);
    assert.equal(clampAuthCooldownMs('invalid'), 900_000);

    assert.equal(isDbAuthFailureError('postgres', { code: '28P01', message: 'auth failed' }), true);
    assert.equal(isDbAuthFailureError('postgres', { code: '28000', message: 'invalid auth spec' }), true);
    assert.equal(isDbAuthFailureError('postgres', { code: '42P01', message: 'relation does not exist' }), false);

    assert.equal(isDbAuthFailureError('mysql', { code: 'ER_ACCESS_DENIED_ERROR', errno: 1045 }), true);
    assert.equal(isDbAuthFailureError('mysql', { code: 'ER_NO_SUCH_TABLE', errno: 1146 }), false);

    assert.equal(isDbAuthFailureError('redis', { message: 'WRONGPASS invalid username-password pair' }), true);
    assert.equal(isDbAuthFailureError('redis', { message: 'NOAUTH Authentication required.' }), true);
    assert.equal(isDbAuthFailureError('redis', { message: 'ERR unknown command' }), false);
  });

  it('pauses local-connector static bearer connection after HTTP 401 and resumes when token changes', async () => {
    let fetchCalls = 0;
    const tracker = new AuthCooldownTracker({ cooldownMs: 900_000 });
    let token = 'bad-secret-token';

    const svc = new LocalConnectorService({
      enabled: true,
      authCooldown: tracker,
      fetchFn: /** @type {any} */ (
        async () => {
          fetchCalls += 1;
          const ok = token !== 'bad-secret-token';
          return {
            status: ok ? 200 : 401,
            headers: { 'content-type': 'application/json' },
            contentType: 'application/json',
            body: Buffer.from(JSON.stringify({ ok })),
            truncated: false,
          };
        }
      ),
      getConnectorSettings: () => ({
        enabled: true,
        trayEnabled: false,
        readOnly: false,
        disabledTools: [],
        enableOpenApi: false,
        maxResponseBytes: 512_000,
        timeoutMs: 15_000,
        defaultRateLimitPerMin: 60,
        taskAgent: {
          enabled: false,
          fallbackEnabled: false,
          maxSteps: 10,
          timeoutMs: 60_000,
          llmTimeoutMs: 30_000,
          visionFallback: false,
          localFallbackOrder: [],
          cloudFallbackOrder: [],
        },
        connections: [
          {
            id: 'demo-api',
            name: 'Demo API',
            kind: 'rest',
            enabled: true,
            baseUrl: 'https://api.example.com',
            auth: { type: 'bearer' },
            defaultHeaders: {},
            pathAllowlist: [],
            readOnly: true,
            allowRemoteMcp: false,
            requireApproval: 'off',
            rateLimitPerMin: 60,
            presetId: '',
            actions: [],
            secrets: { apiKey: token },
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
    });

    // First call hits upstream and gets 401 -> activates cooldown
    const res1 = /** @type {any} */ (
      await svc.callTool(
        'connection_call_api',
        { connection_id: 'demo-api', method: 'GET', path: '/me' },
        { scopes: ['connector:read', 'connector:write'], isLocalhost: true }
      )
    );
    assert.equal(res1.status, 401);
    assert.equal(fetchCalls, 1);

    // Second call with same bad token is blocked BEFORE touching upstream
    await assert.rejects(
      () =>
        svc.callTool(
          'connection_call_api',
          { connection_id: 'demo-api', method: 'GET', path: '/me' },
          { scopes: ['connector:read', 'connector:write'], isLocalhost: true }
        ),
      /paused for 15m after a rejected credential/i
    );
    assert.equal(fetchCalls, 1);

    // Updating the token immediately bypasses cooldown and succeeds
    token = 'good-secret-token';
    const res2 = /** @type {any} */ (
      await svc.callTool(
        'connection_call_api',
        { connection_id: 'demo-api', method: 'GET', path: '/me' },
        { scopes: ['connector:read', 'connector:write'], isLocalhost: true }
      )
    );
    assert.equal(res2.status, 200);
    assert.equal(fetchCalls, 2);
  });

  it('withDbAuthCooldown pauses Postgres on 28P01 auth failure and unblocks when password changes', async () => {
    const { withDbAuthCooldown } = await import('../../src/local-db/drivers/driver-manager.js');
    const tracker = new AuthCooldownTracker({ cooldownMs: 900_000 });
    /** @type {any} */
    const conn = {
      id: 'pg-main',
      name: 'Main Postgres',
      driver: 'postgres',
      host: '127.0.0.1',
      port: 5432,
      database: 'app',
      username: 'app_user',
      secrets: { password: 'wrong' },
    };
    let attempts = 0;
    await assert.rejects(
      () =>
        withDbAuthCooldown(conn, tracker, async () => {
          attempts += 1;
          throw Object.assign(new Error('password authentication failed for user "app_user"'), { code: '28P01' });
        }),
      /password authentication failed/i
    );
    assert.equal(attempts, 1);

    // Second attempt is blocked without calling the driver
    await assert.rejects(
      () =>
        withDbAuthCooldown(conn, tracker, async () => {
          attempts += 1;
          return 'ok';
        }),
      /paused for 15m after a rejected credential/i
    );
    assert.equal(attempts, 1);

    // Updating the password immediately unblocks
    conn.secrets = { password: 'correct' };
    const result = await withDbAuthCooldown(conn, tracker, async () => {
      attempts += 1;
      return 'ok';
    });
    assert.equal(result, 'ok');
    assert.equal(attempts, 2);
  });

  it('run() wraps async operations, redacts stored reasons, and bounds maxEntries with expiry/FIFO eviction', async () => {
    let nowMs = 2_000_000;
    const tracker = new AuthCooldownTracker({ cooldownMs: 60_000, maxEntries: 2, now: () => nowMs });
    const fp = computeCredentialFingerprint(['ssh', 'key-1']);
    const isAuthErr = (/** @type {unknown} */ err) => err instanceof Error && /auth/i.test(err.message);

    // Non-auth error is rethrown without triggering cooldown
    await assert.rejects(
      () =>
        tracker.run('ssh', 'host-1', fp, isAuthErr, async () => {
          throw new Error('network timeout');
        }),
      /network timeout/
    );
    assert.equal(tracker.check('ssh', 'host-1', fp).blocked, false);

    // Auth error triggers cooldown and redacts inline credentials in stored/listed reason
    await assert.rejects(
      () =>
        tracker.run('ssh', 'host-1', fp, isAuthErr, async () => {
          throw new Error('auth rejected: password=SuperSecretPassword99 token=ghp_1234567890abcdef');
        }),
      /auth rejected/
    );
    const active = tracker.listActiveCooldowns();
    assert.equal(active.length, 1);
    assert.equal(active[0].reason.includes('SuperSecretPassword99'), false);
    assert.equal(active[0].reason.includes('ghp_1234567890abcdef'), false);

    // Subsequent run() with same fingerprint is blocked before calling fn
    let called = false;
    await assert.rejects(
      () =>
        tracker.run('ssh', 'host-1', fp, isAuthErr, async () => {
          called = true;
          return 'ok';
        }),
      /paused for 1m/i
    );
    assert.equal(called, false);

    // Null/empty fingerprint bypasses cooldown tracking cleanly
    const bypass = await tracker.run('ssh', 'host-1', null, isAuthErr, async () => 'bypass-ok');
    assert.equal(bypass, 'bypass-ok');

    // maxEntries = 2: adding host-2 fills cap; adding host-3 evicts oldest (host-1)
    tracker.recordAuthFailure('ssh', 'host-2', fp, 'denied');
    nowMs += 1_000;
    tracker.recordAuthFailure('ssh', 'host-3', fp, 'denied');
    const remaining = tracker
      .listActiveCooldowns()
      .map((e) => e.targetId)
      .sort();
    assert.deepEqual(remaining, ['host-2', 'host-3']);

    // Expired entries are pruned before evicting active entries
    nowMs += 59_001; // host-2 expired, host-3 still active (expires at +60_000 from 2_001_000)
    tracker.recordAuthFailure('ssh', 'host-4', fp, 'denied');
    const afterPrune = tracker
      .listActiveCooldowns()
      .map((e) => e.targetId)
      .sort();
    assert.deepEqual(afterPrune, ['host-3', 'host-4']);
  });
});
