// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ApprovalQueue,
  MAX_PREVIEW_BYTES,
  redactPreviewText,
  sanitizeApprovalPreview,
} from '../../src/shared/approval-queue.js';

describe('ApprovalQueue', () => {
  it('approves and denies pending tool calls cleanly', async () => {
    const queue = new ApprovalQueue();
    /** @type {string[]} */
    const requestedIds = [];
    queue.on('requested', (item) => requestedIds.push(item.id));

    const p1 = queue.requestApproval({
      toolName: 'browser_evaluate',
      argsSummary: '{"fn":"document.title"}',
      clientIp: '198.51.100.5',
      timeoutMs: 5_000,
    });
    assert.equal(queue.getPending().length, 1);
    assert.equal(queue.decide(requestedIds[0], true), true);
    const r1 = await p1;
    assert.equal(r1.approved, true);
    assert.equal(queue.getPending().length, 0);

    const p2 = queue.requestApproval({
      toolName: 'browser_file_upload',
      argsSummary: '{"paths":["a.txt"]}',
      clientIp: '198.51.100.5',
      timeoutMs: 5_000,
    });
    assert.equal(queue.decide(requestedIds[1], false, 'Nope'), true);
    const r2 = await p2;
    assert.equal(r2.approved, false);
    assert.equal(r2.reason, 'Nope');
  });

  it('rejects pending requests on rejectAll() and on timeout', async () => {
    const queue = new ApprovalQueue();
    const p1 = queue.requestApproval({
      toolName: 'browser_fill_form',
      argsSummary: null,
      clientIp: '127.0.0.1',
      timeoutMs: 5_000,
    });
    queue.rejectAll('Kill-Switch engaged');
    const r1 = await p1;
    assert.equal(r1.approved, false);
    assert.match(r1.reason, /Kill-Switch/);

    const p2 = queue.requestApproval({
      toolName: 'browser_evaluate',
      argsSummary: null,
      clientIp: '127.0.0.1',
      timeoutMs: 80,
    });
    const r2 = await p2;
    assert.equal(r2.approved, false);
    assert.match(r2.reason, /timed out/i);

    // AbortSignal cancels pending approval immediately on client disconnect
    const ac = new AbortController();
    const p3 = queue.requestApproval({
      toolName: 'browser_evaluate',
      argsSummary: null,
      clientIp: '127.0.0.1',
      timeoutMs: 5_000,
      signal: ac.signal,
    });
    assert.equal(queue.getPending().length, 1);
    ac.abort();
    const r3 = await p3;
    assert.equal(r3.approved, false);
    assert.match(r3.reason, /disconnected/i);
    assert.equal(queue.getPending().length, 0);
  });

  it('supports scoped, time-boxed approval grants with expiry, maxUses, grantable:false, and kill-switch revocation', async () => {
    let now = 1_700_000_000_000;
    const queue = new ApprovalQueue(() => now);
    /** @type {string[]} */
    const events = [];
    queue.on('grant_created', () => events.push('created'));
    queue.on('grant_used', () => events.push('used'));
    queue.on('grant_revoked', () => events.push('revoked'));
    queue.on('grants_cleared', () => events.push('cleared'));

    // 1. Mint a 5-minute grant with maxUses: 2 scoped to (terminal_exec, cwd:/repo-a)
    const p1 = queue.requestApproval({
      toolName: 'terminal_exec',
      argsSummary: 'npm test',
      clientIp: '127.0.0.1',
      timeoutMs: 5_000,
      scopeKey: 'cwd:/repo-a',
    });
    const pending1 = queue.getPending()[0];
    assert.equal(pending1.scopeKey, 'cwd:/repo-a');
    assert.equal(pending1.grantable, true);
    assert.equal(queue.decide(pending1.id, true, 'Approved with grant', { durationMs: 300_000, maxUses: 2 }), true);
    const r1 = await p1;
    assert.equal(r1.approved, true);
    assert.ok(r1.grantId && r1.grantId.startsWith('gr_'));
    assert.equal(queue.listGrants().length, 1);

    // 2. Matching (toolName, scopeKey) auto-approves immediately without queueing
    const auto1 = await queue.requestApproval({
      toolName: 'terminal_exec',
      argsSummary: 'npm run lint',
      clientIp: '127.0.0.1',
      timeoutMs: 5_000,
      scopeKey: 'cwd:/repo-a',
    });
    assert.equal(auto1.approved, true);
    assert.equal(auto1.grantId, r1.grantId);
    assert.equal(queue.listGrants()[0].uses, 1);

    // 3. Different scopeKey does NOT match and still queues for operator approval
    const diffScope = queue.requestApproval({
      toolName: 'terminal_exec',
      argsSummary: 'npm test',
      clientIp: '127.0.0.1',
      timeoutMs: 5_000,
      scopeKey: 'cwd:/repo-b',
    });
    assert.equal(queue.getPending().length, 1);
    queue.decide(queue.getPending()[0].id, false, 'Wrong repo');
    assert.equal((await diffScope).approved, false);

    // 4. Second auto-use hits maxUses (2) and auto-revokes the grant
    const auto2 = await queue.requestApproval({
      toolName: 'terminal_exec',
      argsSummary: 'npm run typecheck',
      clientIp: '127.0.0.1',
      timeoutMs: 5_000,
      scopeKey: 'cwd:/repo-a',
    });
    assert.equal(auto2.approved, true);
    assert.equal(queue.listGrants().length, 0);

    // 5. grantable: false never mints a grant even if grantOptions are passed
    const powerReq = queue.requestApproval({
      toolName: 'remote_desktop_power',
      argsSummary: '{"action":"sleep"}',
      clientIp: '127.0.0.1',
      timeoutMs: 5_000,
      scopeKey: 'desktop:remote_desktop_power',
      grantable: false,
    });
    const powerPending = queue.getPending()[0];
    assert.equal(powerPending.grantable, false);
    queue.decide(powerPending.id, true, 'Allow once', { durationMs: 900_000 });
    const powerRes = await powerReq;
    assert.equal(powerRes.approved, true);
    assert.equal(powerRes.grantId, undefined);
    assert.equal(queue.listGrants().length, 0);

    // 6. Expiry prunes grant after duration elapses
    const pExp = queue.requestApproval({
      toolName: 'browser_evaluate',
      argsSummary: 'doc.title',
      clientIp: '127.0.0.1',
      timeoutMs: 5_000,
      scopeKey: 'domain:example.com',
    });
    queue.decide(queue.getPending()[0].id, true, undefined, { durationMs: 60_000 });
    await pExp;
    assert.equal(queue.listGrants().length, 1);
    now += 61_000;
    assert.equal(queue.listGrants().length, 0);

    // 7. revokeGrant() and rejectAll() clear active grants immediately
    const pRev = queue.requestApproval({
      toolName: 'browser_click',
      argsSummary: 'btn',
      clientIp: '127.0.0.1',
      timeoutMs: 5_000,
      scopeKey: 'domain:example.com',
    });
    queue.decide(queue.getPending()[0].id, true, undefined, { durationMs: 900_000 });
    const resRev = await pRev;
    assert.equal(queue.revokeGrant(String(resRev.grantId)), true);
    assert.equal(queue.revokeGrant(String(resRev.grantId)), false);

    const pKill = queue.requestApproval({
      toolName: 'browser_click',
      argsSummary: 'btn',
      clientIp: '127.0.0.1',
      timeoutMs: 5_000,
      scopeKey: 'domain:example.com',
    });
    queue.decide(queue.getPending()[0].id, true, undefined, { durationMs: 900_000 });
    await pKill;
    assert.equal(queue.listGrants().length, 1);
    queue.rejectAll('Pause Kill-Switch');
    assert.equal(queue.listGrants().length, 0);
    assert.ok(
      events.includes('created') && events.includes('used') && events.includes('revoked') && events.includes('cleared')
    );
  });
});

it('ApprovalQueue.runWithWorkflowGrant auto-approves non-elevated requests inside grant context', async () => {
  const q = new ApprovalQueue();
  const res = await q.runWithWorkflowGrant({ runId: 'run-123', stepId: 'step_1', toolName: 'folder_write_file' }, () =>
    q.requestApproval({
      toolName: 'folder_write_file',
      argsSummary: 'test.txt',
      clientIp: '127.0.0.1',
      timeoutMs: 5000,
    })
  );
  assert.equal(res.approved, true);
  assert.match(res.reason || '', /Pre-approved by workflow run run-123/);
  assert.equal(q.getPending().length, 0);

  // Missing toolName must fail closed (not wildcard auto-approve)
  const denied = await q.runWithWorkflowGrant({ runId: 'run-123', stepId: 'step_2' }, () =>
    q.requestApproval({
      toolName: 'folder_write_file',
      argsSummary: 'test.txt',
      clientIp: '127.0.0.1',
      timeoutMs: 30,
    })
  );
  assert.equal(denied.approved, false);
});

it('ApprovalQueue enforces maxGrantTtlMs on snapshots and clamps granted TTLs (including Infinity)', async () => {
  const now = 1_700_000_000_000;
  const queue = new ApprovalQueue(() => now);

  // Clamps longer requested duration to maxGrantTtlMs
  const p1 = queue.requestApproval({
    toolName: 'terminal_exec',
    argsSummary: 'echo hi',
    clientIp: '127.0.0.1',
    timeoutMs: 5_000,
    scopeKey: 'cwd:/repo',
    maxGrantTtlMs: 120_000,
  });
  const snap1 = queue.getPending()[0];
  assert.equal(snap1.maxGrantTtlMs, 120_000);
  assert.equal(queue.decide(snap1.id, true, 'ok', { durationMs: 900_000 }), true);
  const r1 = await p1;
  assert.ok(r1.grantId);
  assert.equal(queue.listGrants()[0].remainingMs, 120_000);

  // Clamps Infinity to finite non-zero maxGrantTtlMs
  const p2 = queue.requestApproval({
    toolName: 'browser_click',
    argsSummary: 'btn',
    clientIp: '127.0.0.1',
    timeoutMs: 5_000,
    scopeKey: 'domain:example.com',
    maxGrantTtlMs: 30_000,
  });
  const snap2 = queue.getPending()[0];
  assert.equal(snap2.maxGrantTtlMs, 30_000);
  assert.equal(queue.decide(snap2.id, true, 'ok', { durationMs: Infinity }), true);
  await p2;
  const g2 = queue.listGrants().find((g) => g.toolName === 'browser_click');
  assert.ok(g2 && g2.remainingMs === 30_000);

  // Preserves shorter requested duration below maxGrantTtlMs
  const p3 = queue.requestApproval({
    toolName: 'folder_write',
    argsSummary: 'a.txt',
    clientIp: '127.0.0.1',
    timeoutMs: 5_000,
    scopeKey: 'mount:docs',
    maxGrantTtlMs: 180_000,
  });
  const snap3 = queue.getPending()[0];
  assert.equal(queue.decide(snap3.id, true, 'ok', { durationMs: 45_000 }), true);
  await p3;
  const g3 = queue.listGrants().find((g) => g.toolName === 'folder_write');
  assert.ok(g3 && g3.remainingMs === 45_000);

  // Ignores non-positive / invalid maxGrantTtlMs and omits from snapshot
  const p4 = queue.requestApproval({
    toolName: 'ssh_exec',
    argsSummary: 'ls',
    clientIp: '127.0.0.1',
    timeoutMs: 5_000,
    scopeKey: 'host:a',
    maxGrantTtlMs: -100,
  });
  const snap4 = queue.getPending()[0];
  assert.equal(snap4.maxGrantTtlMs, undefined);
  queue.decide(snap4.id, false, 'cancel');
  await p4;
});

it('ApprovalQueue fails closed on invalid grantOptions.maxUses', async () => {
  const queue = new ApprovalQueue();
  for (const bad of [0, -1, 1.5, Number.NaN]) {
    const p = queue.requestApproval({
      toolName: 'terminal_exec',
      argsSummary: 'ls',
      clientIp: '127.0.0.1',
      timeoutMs: 5_000,
      scopeKey: 'cwd:/repo',
    });
    const pending = queue.getPending()[0];
    assert.throws(() => queue.decide(pending.id, true, 'bad', { durationMs: 60_000, maxUses: bad }), RangeError);
    queue.decide(pending.id, false, 'cleanup');
    await p;
  }
});

it('ApprovalQueue redacts PEM keys linearly, redacts filePath, and caps sql strictly to remaining budget', () => {
  const pem = 'before -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAK\n-----END RSA PRIVATE KEY----- after';
  assert.equal(redactPreviewText(pem), 'before [REDACTED PRIVATE KEY] after');

  const pathOnly = '-----BEGIN PRIVATE KEY-----'.repeat(200);
  const start = Date.now();
  assert.equal(redactPreviewText(pathOnly), pathOnly);
  assert.ok(Date.now() - start < 200);

  const craftedPem = '-----BEGIN PRIVATE KEY-----'.repeat(1000) + '-----END invalid PRIVATE KEY-----'.repeat(1000);
  const craftedStart = Date.now();
  assert.equal(redactPreviewText(craftedPem), craftedPem);
  assert.ok(Date.now() - craftedStart < 200);

  const preview = sanitizeApprovalPreview({
    kind: 'sql',
    filePath: '/tmp/secret.txt?api_key=supersecretvalue123',
    unifiedDiff: 'a'.repeat(MAX_PREVIEW_BYTES),
    sql: 'SELECT * FROM users',
  });
  assert.ok(preview);
  assert.match(preview.filePath || '', /\[REDACTED\]/);
  assert.equal(preview.sql, undefined);
  assert.equal(preview.truncated, true);
});

it('ApprovalQueue.runWithWorkflowGrant enforces scopeKey binding when set', async () => {
  const q = new ApprovalQueue();
  const ok = await q.runWithWorkflowGrant(
    { runId: 'run-sk', stepId: 's1', toolName: 'folder_write_file', scopeKey: 'mount:docs' },
    () =>
      q.requestApproval({
        toolName: 'folder_write_file',
        argsSummary: 'a.txt',
        clientIp: '127.0.0.1',
        timeoutMs: 5000,
        scopeKey: 'mount:docs',
      })
  );
  assert.equal(ok.approved, true);

  const mismatch = await q.runWithWorkflowGrant(
    { runId: 'run-sk', stepId: 's1', toolName: 'folder_write_file', scopeKey: 'mount:docs' },
    () =>
      q.requestApproval({
        toolName: 'folder_write_file',
        argsSummary: 'b.txt',
        clientIp: '127.0.0.1',
        timeoutMs: 50,
        scopeKey: 'mount:other',
      })
  );
  assert.equal(mismatch.approved, false);
});
