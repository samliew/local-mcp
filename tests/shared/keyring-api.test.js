// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AuditLog } from '../../src/shared/audit-log.js';
import { DashboardServer } from '../../src/shared/dashboard-server.js';
import { getFreePort } from '../helpers/test-utils.js';

/**
 * Helper to POST JSON with CSRF/Origin headers against a loopback DashboardServer.
 *
 * @param {string} baseUrl
 * @param {string} urlPath
 * @param {Record<string, unknown>} body
 * @param {string} csrfToken
 */
async function postJson(baseUrl, urlPath, body, csrfToken) {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      'X-CSRF-Token': csrfToken,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: /** @type {any} */ (await res.json()) };
}

describe('Phase 3.1: /api/keyring/add and /api/keyring/update', () => {
  it('passes toolProfile, allowedTools, dynamicTools, expiresAt, rateLimitPerMin and updates keys', async () => {
    /** @type {Array<{ name: string, allowedServices?: string[] | null, allowedScopes?: string[] | null, extra?: Record<string, unknown> }>} */
    const added = [];
    /** @type {Array<{ keyId: string, patch: Record<string, unknown> }>} */
    const updated = [];

    const port = await getFreePort();
    const srv = new DashboardServer(
      /** @type {any} */ ({
        port,
        host: '127.0.0.1',
        auditLog: new AuditLog(),
        controller: {
          getStatusSnapshot: async () => ({
            version: '3.4.0',
            paused: false,
            readOnlyMode: false,
            services: [],
            keys: [],
            oauthClients: [],
            approvals: [],
          }),
          addKeyringKey: async (
            /** @type {string} */ name,
            /** @type {string[] | null | undefined} */ allowedServices,
            /** @type {string[] | null | undefined} */ allowedScopes,
            /** @type {Record<string, unknown> | undefined} */ extra
          ) => {
            added.push({ name, allowedServices, allowedScopes, extra });
            return {
              id: 'k-new',
              name,
              secret: 'dev-secret-value',
              toolProfile: extra?.toolProfile ?? 'all',
              allowedTools: extra?.allowedTools ?? null,
              dynamicTools: Boolean(extra?.dynamicTools),
            };
          },
          updateKeyringKey: async (/** @type {string} */ keyId, /** @type {Record<string, unknown>} */ patch) => {
            updated.push({ keyId, patch });
            return { id: keyId, ...patch };
          },
        },
      })
    );

    const actualPort = await srv.start();
    const baseUrl = `http://127.0.0.1:${actualPort}`;
    try {
      const csrf = /** @type {any} */ (srv)._csrfToken || '';

      // Invalid toolProfile rejected with 400
      const bad = await postJson(baseUrl, '/api/keyring/add', { name: 'Bad', toolProfile: 'not_a_real_profile' }, csrf);
      assert.equal(bad.status, 400);

      // Valid /api/keyring/add
      const addRes = await postJson(
        baseUrl,
        '/api/keyring/add',
        {
          name: 'Codex Key',
          allowedServices: ['folder', 'terminal'],
          toolProfile: 'codex_compat',
          allowedTools: ['read_file', 'apply_patch'],
          dynamicTools: true,
          expiresAt: '2028-01-01T00:00:00.000Z',
          rateLimitPerMin: 60,
        },
        csrf
      );
      assert.equal(addRes.status, 200);
      assert.equal(addRes.json.result.toolProfile, 'codex_compat');
      assert.equal(added.length, 1);
      assert.deepEqual(added[0].extra, {
        toolProfile: 'codex_compat',
        allowedTools: ['read_file', 'apply_patch'],
        dynamicTools: true,
        expiresAt: '2028-01-01T00:00:00.000Z',
        rateLimitPerMin: 60,
      });

      // Missing keyId on /api/keyring/update returns 400
      const badUpd = await postJson(baseUrl, '/api/keyring/update', { toolProfile: 'auto' }, csrf);
      assert.equal(badUpd.status, 400);

      // Valid /api/keyring/update
      const updRes = await postJson(
        baseUrl,
        '/api/keyring/update',
        {
          keyId: 'k-new',
          toolProfile: 'auto',
          dynamicTools: false,
          allowedTools: ['read_file'],
        },
        csrf
      );
      assert.equal(updRes.status, 200);
      assert.equal(updated.length, 1);
      assert.deepEqual(updated[0], {
        keyId: 'k-new',
        patch: {
          toolProfile: 'auto',
          dynamicTools: false,
          allowedTools: ['read_file'],
        },
      });
    } finally {
      await srv.stop();
    }
  });
});
