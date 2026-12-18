// @ts-check
import assert from 'node:assert/strict';
import test from 'node:test';
import { TuiApiClient } from '../../src/shared/tui/client.js';

test('TuiApiClient GET and POST methods send expected requests and handle errors', async () => {
  /** @type {Array<{ url: string, method: string, body?: string }>} */
  const calls = [];
  let nextOk = true;
  let nextStatus = 200;
  let nextBody = /** @type {any} */ ({ ok: true });

  const client = new TuiApiClient(8933, {
    fetchFn: async (url, init) => {
      calls.push({
        url: String(url),
        method: String(init?.method || 'GET'),
        body: init?.body ? String(init.body) : undefined,
      });
      return /** @type {any} */ ({
        ok: nextOk,
        status: nextStatus,
        json: async () => nextBody,
      });
    },
  });

  await client.getStatus();
  await client.getApprovals();
  await client.decideApproval('a/1', true);
  await client.getSnapshots();
  await client.rollbackSnapshot('s1', true);
  await client.getAudit({ limit: 50, outcome: 'blocked' });
  await client.getAudit();
  await client.setPaused(true);
  await client.regenerateTunnel();

  assert.equal(calls[0].url, 'http://127.0.0.1:8933/api/status');
  assert.equal(calls[2].url, 'http://127.0.0.1:8933/api/approvals/a%2F1/decide');
  assert.equal(calls[2].body, JSON.stringify({ approved: true }));
  assert.equal(calls[5].url, 'http://127.0.0.1:8933/api/audit?limit=50&outcome=blocked');
  assert.equal(calls[6].url, 'http://127.0.0.1:8933/api/audit');
  assert.equal(calls[7].body, JSON.stringify({ paused: true }));

  nextOk = false;
  nextStatus = 500;
  nextBody = { error: 'boom' };
  await assert.rejects(() => client.getStatus(), /boom/);

  nextBody = {};
  await assert.rejects(() => client.setPaused(false), /HTTP 500/);
});
