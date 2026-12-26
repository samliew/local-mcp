// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { handleSshRoutes } from '../../src/shared/dashboard-routes/ssh-routes.js';

/**
 * Builds a minimal mock `DomainRouteContext` for unit-testing `handleSshRoutes`.
 *
 * @param {string} method
 * @param {string} pathname
 * @param {Record<string, unknown>} [body]
 * @param {Record<string, unknown>} [controllerOverrides]
 */
function makeCtx(method, pathname, body = {}, controllerOverrides = {}) {
  /** @type {{ status: number, payload: any } | null} */
  let sent = null;
  let broadcastCount = 0;
  const ctx = /** @type {any} */ ({
    req: {},
    res: {},
    method,
    pathname,
    controller: {
      getStatusSnapshot: async () => ({ ok: true }),
      ...controllerOverrides,
    },
    broadcastState: () => {
      broadcastCount += 1;
    },
    readJsonBody: async () => body,
    sendJson: (/** @type {any} */ _res, /** @type {number} */ status, /** @type {any} */ payload) => {
      sent = { status, payload };
    },
    formatSafeErrorMessage: (/** @type {unknown} */ err) => (err instanceof Error ? err.message : String(err)),
  });
  return { ctx, getSent: () => sent, getBroadcastCount: () => broadcastCount };
}

describe('handleSshRoutes (/api/ssh/*)', () => {
  it('ignores non-SSH routes and returns 501 when Local SSH controller methods are absent', async () => {
    const nonSsh = makeCtx('GET', '/api/db/state');
    assert.equal(await handleSshRoutes(nonSsh.ctx), false);
    assert.equal(nonSsh.getSent(), null);

    const endpoints = [
      ['GET', '/api/ssh/state'],
      ['POST', '/api/ssh/settings'],
      ['POST', '/api/ssh/hosts'],
      ['POST', '/api/ssh/hosts/delete'],
      ['POST', '/api/ssh/secrets'],
      ['POST', '/api/ssh/test'],
      ['POST', '/api/ssh/import'],
      ['POST', '/api/ssh/exec-batch'],
    ];
    for (const [method, pathname] of endpoints) {
      const { ctx, getSent } = makeCtx(method, pathname);
      assert.equal(await handleSshRoutes(ctx), true);
      assert.equal(getSent()?.status, 501);
      assert.equal(getSent()?.payload?.ok, false);
    }

    const unknownSsh = makeCtx('GET', '/api/ssh/nonexistent');
    assert.equal(await handleSshRoutes(unknownSsh.ctx), false);
  });

  it('handles state, settings, host CRUD, secrets, test, import, and exec-batch happy paths', async () => {
    const stateCase = makeCtx('GET', '/api/ssh/state', {}, { getSshDashboardState: async () => ({ hosts: [] }) });
    assert.equal(await handleSshRoutes(stateCase.ctx), true);
    assert.equal(stateCase.getSent()?.status, 200);
    assert.deepEqual(stateCase.getSent()?.payload?.hosts, []);

    const settingsCase = makeCtx(
      'POST',
      '/api/ssh/settings',
      { allowAiCommands: true },
      { updateSshSettings: async (/** @type {any} */ patch) => patch }
    );
    assert.equal(await handleSshRoutes(settingsCase.ctx), true);
    assert.equal(settingsCase.getSent()?.status, 200);
    assert.equal(settingsCase.getBroadcastCount(), 1);

    const upsertCase = makeCtx(
      'POST',
      '/api/ssh/hosts',
      { name: 'web-1', hostname: '10.0.0.5', username: 'deploy' },
      { sshUpsertHost: async (/** @type {any} */ h) => ({ id: 'h1', ...h }) }
    );
    assert.equal(await handleSshRoutes(upsertCase.ctx), true);
    assert.equal(upsertCase.getSent()?.status, 200);
    assert.equal(upsertCase.getSent()?.payload?.host?.id, 'h1');

    const delCase = makeCtx(
      'POST',
      '/api/ssh/hosts/delete',
      { id: 'h1' },
      { sshDeleteHost: async (/** @type {string} */ id) => ({ deleted: id }) }
    );
    assert.equal(await handleSshRoutes(delCase.ctx), true);
    assert.equal(delCase.getSent()?.status, 200);
    assert.equal(delCase.getSent()?.payload?.deleted, 'h1');

    const secCase = makeCtx(
      'POST',
      '/api/ssh/secrets',
      { id: 'h1', secrets: { password: 'pw' } },
      { sshSetSecrets: async (/** @type {string} */ id) => ({ updated: id }) }
    );
    assert.equal(await handleSshRoutes(secCase.ctx), true);
    assert.equal(secCase.getSent()?.status, 200);
    assert.equal(secCase.getSent()?.payload?.updated, 'h1');

    const testOk = makeCtx(
      'POST',
      '/api/ssh/test',
      { id: 'h1', pinHostKey: true },
      { sshTestHost: async () => ({ ok: true, fingerprint: 'SHA256:abc' }) }
    );
    assert.equal(await handleSshRoutes(testOk.ctx), true);
    assert.equal(testOk.getSent()?.status, 200);

    const testFail = makeCtx(
      'POST',
      '/api/ssh/test',
      { id: 'h1' },
      { sshTestHost: async () => ({ ok: false, error: 'Host key mismatch' }) }
    );
    assert.equal(await handleSshRoutes(testFail.ctx), true);
    assert.equal(testFail.getSent()?.status, 503);

    const importCase = makeCtx(
      'POST',
      '/api/ssh/import',
      { format: 'ansible', content: '[web]\n10.0.0.1' },
      { sshImportConfig: async (/** @type {any} */ opts) => ({ format: opts.format, imported: 1 }) }
    );
    assert.equal(await handleSshRoutes(importCase.ctx), true);
    assert.equal(importCase.getSent()?.status, 200);
    assert.equal(importCase.getSent()?.payload?.format, 'ansible');

    const batchCase = makeCtx(
      'POST',
      '/api/ssh/exec-batch',
      { hosts: ['h1'], command: 'uptime' },
      { sshExecBatch: async (/** @type {string[]} */ hosts) => ({ total: hosts.length, succeeded: 1 }) }
    );
    assert.equal(await handleSshRoutes(batchCase.ctx), true);
    assert.equal(batchCase.getSent()?.status, 200);
    assert.equal(batchCase.getSent()?.payload?.succeeded, 1);
  });

  it('returns 400/503 with safe error messages when controller handlers throw', async () => {
    const err = new Error('validation failed');
    const cases = [
      ['POST', '/api/ssh/settings', 'updateSshSettings', 400],
      ['POST', '/api/ssh/hosts', 'sshUpsertHost', 400],
      ['POST', '/api/ssh/hosts/delete', 'sshDeleteHost', 400],
      ['POST', '/api/ssh/secrets', 'sshSetSecrets', 400],
      ['POST', '/api/ssh/test', 'sshTestHost', 503],
      ['POST', '/api/ssh/import', 'sshImportConfig', 400],
      ['POST', '/api/ssh/exec-batch', 'sshExecBatch', 400],
    ];
    for (const [method, pathname, fnName, expectedStatus] of cases) {
      const { ctx, getSent } = makeCtx(
        String(method),
        String(pathname),
        {},
        {
          [String(fnName)]: async () => {
            throw err;
          },
        }
      );
      assert.equal(await handleSshRoutes(ctx), true);
      assert.equal(getSent()?.status, expectedStatus);
      assert.equal(getSent()?.payload?.ok, false);
      assert.match(String(getSent()?.payload?.error), /validation failed/);
    }
  });
});
