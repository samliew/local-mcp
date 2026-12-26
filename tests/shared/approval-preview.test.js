// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ApprovalQueue,
  MAX_PREVIEW_BYTES,
  redactPreviewText,
  sanitizeApprovalPreview,
} from '../../src/shared/approval-queue.js';

describe('Approval preview sanitisation & queue integration', () => {
  it('redacts tokens, private keys, and inline credentials in preview text', () => {
    const raw = [
      'Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig',
      'token=ghp_1234567890abcdefghij1234567890abcd',
      'openai=sk-proj-abcdefghijklmnopqrstuvwxyz123456',
      'password="superSecretPassword123"',
      '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
    ].join('\n');

    const redacted = redactPreviewText(raw);
    assert.ok(!redacted.includes('eyJhbGci'), 'Bearer token should be redacted');
    assert.ok(!redacted.includes('ghp_1234'), 'GitHub PAT should be redacted');
    assert.ok(!redacted.includes('sk-proj-'), 'OpenAI key should be redacted');
    assert.ok(!redacted.includes('superSecretPassword123'), 'password value should be redacted');
    assert.ok(!redacted.includes('MIIEowIBAAKCAQEA'), 'private key body should be redacted');
    assert.match(redacted, /\[REDACTED PRIVATE KEY\]/);
  });

  it('rejects invalid preview kinds and non-objects', () => {
    assert.equal(sanitizeApprovalPreview(null), null);
    assert.equal(sanitizeApprovalPreview('diff'), null);
    assert.equal(sanitizeApprovalPreview([]), null);
    assert.equal(sanitizeApprovalPreview({ kind: 'unknown' }), null);
  });

  it('sanitises diff, sql, and structured previews and enforces 64 KiB cap', () => {
    const hugeDiff = '--- a/file.js\n+++ b/file.js\n@@ -1,1 +1,1 @@\n+' + 'a'.repeat(MAX_PREVIEW_BYTES + 2048);
    const diffPreview = sanitizeApprovalPreview({
      kind: 'diff',
      title: 'Edit file.js',
      filePath: 'src/file.js',
      language: 'javascript',
      unifiedDiff: hugeDiff,
    });
    assert.ok(diffPreview);
    assert.equal(diffPreview.kind, 'diff');
    assert.equal(diffPreview.truncated, true);
    assert.ok(Buffer.byteLength(diffPreview.unifiedDiff || '', 'utf8') <= MAX_PREVIEW_BYTES);

    const sqlPreview = sanitizeApprovalPreview({
      kind: 'sql',
      title: 'Update rows',
      sql: "UPDATE users SET api_key = 'sk-live-abcdefghijklmnopqrstuvwxyz123456' WHERE id = 1;",
    });
    assert.ok(sqlPreview);
    assert.equal(sqlPreview.kind, 'sql');
    assert.ok(!sqlPreview.sql?.includes('sk-live-'));

    /** @type {Record<string, string>} */
    const manyFields = {};
    for (let i = 0; i < 50; i += 1) {
      manyFields[`field_${i}`] = `value_${i}`;
    }
    const structured = sanitizeApprovalPreview({ kind: 'structured', fields: manyFields });
    assert.ok(structured);
    assert.equal(structured.truncated, true);
    assert.equal(Object.keys(structured.fields || {}).length, 40);
  });

  it('normalises array-form { label, value } preview fields (CODE-02)', () => {
    const clean = sanitizeApprovalPreview({
      kind: 'structured',
      title: 'Approve Workflow: Deploy',
      fields: /** @type {any} */ ([
        { label: 'Workflow ID', value: 'wf_deploy' },
        { label: 'Trigger', value: 'manual' },
      ]),
    });
    assert.ok(clean);
    assert.deepEqual(clean.fields, { 'Workflow ID': 'wf_deploy', Trigger: 'manual' });
  });

  it('attaches sanitised preview to requested event and getPending() snapshot', async () => {
    const queue = new ApprovalQueue();
    /** @type {import('../../src/shared/approval-queue.js').PendingApprovalSnapshot[]} */
    const emittedList = [];
    queue.on('requested', (snap) => {
      emittedList.push(snap);
    });

    const pendingPromise = queue.requestApproval({
      toolName: 'write_file',
      argsSummary: 'src/example.js',
      clientIp: '127.0.0.1',
      timeoutMs: 5_000,
      preview: {
        kind: 'diff',
        title: 'Write src/example.js',
        filePath: 'src/example.js',
        unifiedDiff: '@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;',
      },
    });

    assert.equal(emittedList.length, 1);
    const emitted = emittedList[0];
    assert.equal(emitted.preview?.kind, 'diff');
    assert.equal(emitted.preview?.filePath, 'src/example.js');

    const pending = queue.getPending();
    assert.equal(pending.length, 1);
    assert.equal(pending[0].preview?.unifiedDiff, '@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;');

    queue.decide(emitted.id, true);
    const decision = await pendingPromise;
    assert.equal(decision.approved, true);
  });

  it('binds workflow approval grants to the expected toolName (CODE-10)', async () => {
    const queue = new ApprovalQueue();
    const resMatch = await queue.runWithWorkflowGrant({ runId: 'r1', stepId: 's1', toolName: 'write_file' }, () =>
      queue.requestApproval({ toolName: 'write_file', argsSummary: null, clientIp: '127.0.0.1', timeoutMs: 500 })
    );
    assert.equal(resMatch.approved, true);

    const ac = new AbortController();
    const pendingPromise = queue.runWithWorkflowGrant({ runId: 'r1', stepId: 's1', toolName: 'write_file' }, () =>
      queue.requestApproval({
        toolName: 'delete_file',
        argsSummary: null,
        clientIp: '127.0.0.1',
        timeoutMs: 500,
        signal: ac.signal,
      })
    );
    assert.equal(queue.getPending().length, 1);
    ac.abort();
    const resMismatch = await pendingPromise;
    assert.equal(resMismatch.approved, false);
  });
});
