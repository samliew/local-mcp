// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { classifyPolicyError, PolicyError, requireApprovalAndRevalidate } from '../../src/shared/approval-guard.js';

describe('requireApprovalAndRevalidate', () => {
  it('fails before requesting approval when already in Read-Only mode', async () => {
    let approvalCalled = false;
    await assert.rejects(
      () =>
        requireApprovalAndRevalidate({
          ctx: {
            requestApproval: async () => {
              approvalCalled = true;
              return { approved: true };
            },
          },
          toolName: 'delete_file',
          summary: { path: 'a.txt' },
          getReadOnly: () => true,
        }),
      /blocked in Read-Only mode/i
    );
    assert.equal(approvalCalled, false);
  });

  it('fails closed when ctx.requestApproval is missing by default', async () => {
    await assert.rejects(
      () =>
        requireApprovalAndRevalidate({
          ctx: {},
          toolName: 'write_file',
          summary: 'write a.txt',
        }),
      /approval queue is unavailable/i
    );

    await assert.rejects(
      () =>
        requireApprovalAndRevalidate({
          ctx: undefined,
          toolName: 'write_file',
          summary: 'write a.txt',
        }),
      /approval queue is unavailable/i
    );
  });

  it('allows explicit trusted bypass when allowMissingApproval is true and still runs post-checks', async () => {
    let revalidated = false;
    const decision = await requireApprovalAndRevalidate({
      ctx: {},
      toolName: 'internal_op',
      summary: 'trusted',
      allowMissingApproval: true,
      getReadOnly: () => false,
      revalidate: async () => {
        revalidated = true;
      },
    });
    assert.deepEqual(decision, { approved: true, bypassed: true });
    assert.equal(revalidated, true);
  });

  it('throws with reason when operator denies approval', async () => {
    await assert.rejects(
      () =>
        requireApprovalAndRevalidate({
          ctx: {
            requestApproval: async () => ({ approved: false, reason: 'unsafe path' }),
          },
          toolName: 'delete_file',
          summary: 'rm a.txt',
          opts: { grantable: false },
        }),
      /Approval denied for "delete_file": unsafe path/
    );
  });

  it('aborts when Read-Only mode is enabled while awaiting approval (TOCTOU)', async () => {
    let readOnly = false;
    let revalidated = false;
    await assert.rejects(
      () =>
        requireApprovalAndRevalidate({
          ctx: {
            requestApproval: async () => {
              readOnly = true;
              return { approved: true };
            },
          },
          toolName: 'apply_patch',
          summary: 'patch foo.js',
          getReadOnly: () => readOnly,
          revalidate: async () => {
            revalidated = true;
          },
        }),
      /entered Read-Only mode while awaiting approval/i
    );
    assert.equal(revalidated, false);
  });

  it('propagates revalidate() rejection after approval resolves', async () => {
    let approvedCalled = false;
    await assert.rejects(
      () =>
        requireApprovalAndRevalidate({
          ctx: {
            requestApproval: async () => {
              approvedCalled = true;
              return { approved: true };
            },
          },
          toolName: 'git_push',
          summary: 'push main',
          getReadOnly: () => false,
          revalidate: async () => {
            throw new Error('Target mount was removed during approval.');
          },
        }),
      /Target mount was removed during approval/
    );
    assert.equal(approvedCalled, true);
  });

  it('forwards toolName, summary, and opts and returns the approval decision on success', async () => {
    /** @type {Array<unknown>} */
    const seen = [];
    const decision = await requireApprovalAndRevalidate({
      ctx: {
        requestApproval: async (toolName, summary, opts) => {
          seen.push(toolName, summary, opts);
          return { approved: true };
        },
      },
      toolName: 'connector_run_task',
      summary: { task: 'sync' },
      opts: { grantable: false, scopeKey: 'conn-1' },
      getReadOnly: () => false,
      revalidate: async () => {},
    });
    assert.deepEqual(decision, { approved: true });
    assert.deepEqual(seen, ['connector_run_task', { task: 'sync' }, { grantable: false, scopeKey: 'conn-1' }]);
  });

  it('classifyPolicyError prefers explicit PolicyError metadata and falls back for legacy messages', () => {
    const pe = new PolicyError('blocked op', 'CUSTOM_POLICY', 'Change setting X.');
    assert.deepEqual(classifyPolicyError(pe), {
      blocked: true,
      code: 'CUSTOM_POLICY',
      remediationHint: 'Change setting X.',
    });
    assert.equal(classifyPolicyError(new Error('Secret Guard blocked .env')).code, 'SECRET_GUARD');
    assert.equal(classifyPolicyError(new Error('network timeout')).blocked, false);
  });
});
