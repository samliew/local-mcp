// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { handleAuditRoutes } from '../../src/shared/dashboard-routes/audit-routes.js';
import { handleAutomationRoutes } from '../../src/shared/dashboard-routes/automation-routes.js';
import { handleConnectorRoutes } from '../../src/shared/dashboard-routes/connector-routes.js';
import { handleDbRoutes } from '../../src/shared/dashboard-routes/db-routes.js';
import { handleDownloadRoutes } from '../../src/shared/dashboard-routes/download-routes.js';
import { handleOauthRoutes } from '../../src/shared/dashboard-routes/oauth-routes.js';
import { handleSettingsRoutes } from '../../src/shared/dashboard-routes/settings-routes.js';
import { handleTerminalRoutes } from '../../src/shared/dashboard-routes/terminal-routes.js';
import { encryptBackupBundle } from '../../src/shared/backup-manager.js';
import { createMockRes } from '../helpers/test-utils.js';

/**
 * @param {string} method
 * @param {string} urlPath
 * @param {{ body?: Record<string, unknown>, controller?: Record<string, any>, isTrusted?: boolean, isSameMachine?: boolean, auditLog?: any, registry?: any, extra?: Record<string, any> }} [opts]
 */
function makeCtx(method, urlPath, opts = {}) {
  const parsedUrl = new URL(`http://127.0.0.1:8080${urlPath}`);
  const { res, state } = createMockRes();
  res.setTimeout = () => res;
  const req = /** @type {any} */ (
    Object.assign(new EventEmitter(), {
      socket: { remoteAddress: '127.0.0.1' },
      headers: {},
      setTimeout: () => req,
    })
  );
  /** @type {Array<{ status: number, payload: any, opts?: any }>} */
  const jsonCalls = [];
  /** @type {Array<Record<string, unknown>>} */
  const broadcasts = [];
  /** @type {Array<{ status: number, html: string }>} */
  const htmlCalls = [];
  const controller = {
    getStatusSnapshot: async () => ({ version: '1.0.0', settings: { theme: 'dark' } }),
    ...(opts.controller ?? {}),
  };
  const trusted = opts.isTrusted ?? true;
  const sameMachine = opts.isSameMachine ?? true;
  const ctx = /** @type {any} */ ({
    req,
    res,
    method,
    pathname: parsedUrl.pathname,
    parsedUrl,
    controller,
    broadcastState: (/** @type {Record<string, unknown>} */ snap) => broadcasts.push(snap),
    readJsonBody: async () => opts.body ?? {},
    sendJson: (/** @type {any} */ _r, /** @type {number} */ status, /** @type {any} */ payload) => {
      jsonCalls.push({ status, payload });
    },
    sendCompressedJson: async (
      /** @type {any} */ _req,
      /** @type {any} */ _res,
      /** @type {number} */ status,
      /** @type {any} */ payload,
      /** @type {any} */ cOpts
    ) => {
      jsonCalls.push({ status, payload, opts: cOpts });
    },
    formatSafeErrorMessage: (/** @type {unknown} */ err) => (err instanceof Error ? err.message : String(err)),
    isSameMachineRequest: () => sameMachine,
    isTrustedLocalRequest: () => trusted,
    normalizeIp: (/** @type {string} */ ip) => ip,
    auditLog: opts.auditLog,
    registry: opts.registry,
    getPort: () => 8765,
    isUiOnlySettingsPatch: (/** @type {any} */ body) => Boolean(body && body.uiOnly),
    sendDashboardHtml: async (
      /** @type {any} */ _req,
      /** @type {any} */ _res,
      /** @type {number} */ status,
      /** @type {string} */ html
    ) => {
      htmlCalls.push({ status, html });
    },
    ...(opts.extra ?? {}),
  });
  return {
    ctx,
    req,
    res,
    state,
    jsonCalls,
    broadcasts,
    htmlCalls,
    lastJson: () => jsonCalls[jsonCalls.length - 1],
    rawBody: () => Buffer.concat(state.chunks).toString('utf8'),
  };
}

describe('handleAutomationRoutes coverage', () => {
  it('handles unmatched path, cron-preview, and 501 guards', async () => {
    assert.equal(await handleAutomationRoutes(makeCtx('GET', '/api/other').ctx), false);
    const preview = makeCtx('GET', '/api/automation/cron-preview?expr=0%209%20*%20*%201-5');
    assert.equal(await handleAutomationRoutes(preview.ctx), true);
    assert.equal(preview.lastJson().status, 200);
    assert.equal(preview.lastJson().payload.valid, true);

    const previewEmpty = makeCtx('GET', '/api/automation/cron-preview');
    await handleAutomationRoutes(previewEmpty.ctx);
    assert.equal(previewEmpty.lastJson().payload.valid, false);

    /** @type {Array<[string, string]>} */
    const guarded = [
      ['GET', '/api/automation/state'],
      ['POST', '/api/automation/settings'],
      ['POST', '/api/automation/workflows'],
      ['POST', '/api/automation/workflows/wf1/webhook-secret/rotate'],
      ['DELETE', '/api/automation/workflows/wf1/webhook-secret'],
      ['POST', '/api/automation/workflows/delete'],
      ['POST', '/api/automation/workflows/dry-run'],
      ['POST', '/api/automation/workflows/run'],
      ['POST', '/api/automation/runs/cancel'],
      ['POST', '/api/automation/schedules/toggle'],
    ];
    for (const [m, p] of guarded) {
      const c = makeCtx(m, p);
      assert.equal(await handleAutomationRoutes(c.ctx), true);
      assert.equal(c.lastJson().status, 501, `${m} ${p}`);
    }
    assert.equal(await handleAutomationRoutes(makeCtx('GET', '/api/automation/unknown').ctx), false);
  });

  it('handles success, malformed URI, and error branches', async () => {
    const okCtrl = {
      getAutomationDashboardState: async () => ({ workflows: [] }),
      updateAutomationSettings: async () => ({ saved: true }),
      automationSaveWorkflow: async () => ({ id: 'wf1' }),
      automationRotateWebhookSecret: async () => ({ rotated: true }),
      automationDeleteWebhookSecret: async () => ({ deleted: true }),
      automationDeleteWorkflow: async () => ({ deleted: true }),
      automationDryRunWorkflow: async () => ({ steps: [] }),
      automationRunWorkflow: async () => ({ runId: 'r1' }),
      automationCancelRun: async () => ({ cancelled: true }),
      automationToggleSchedule: async () => ({ enabled: true }),
    };
    const errCtrl = {
      getAutomationDashboardState: async () => {
        throw new Error('state boom');
      },
      updateAutomationSettings: async () => {
        throw new Error('settings boom');
      },
      automationSaveWorkflow: async () => {
        throw new Error('save boom');
      },
      automationRotateWebhookSecret: async () => {
        throw new Error('rotate boom');
      },
      automationDeleteWebhookSecret: async () => {
        throw new Error('del secret boom');
      },
      automationDeleteWorkflow: async () => {
        throw new Error('del wf boom');
      },
      automationDryRunWorkflow: async () => {
        throw new Error('dry boom');
      },
      automationRunWorkflow: async () => {
        throw new Error('run boom');
      },
      automationCancelRun: async () => {
        throw new Error('cancel boom');
      },
      automationToggleSchedule: async () => {
        throw new Error('toggle boom');
      },
    };
    /** @type {Array<[string, string, Record<string, unknown>, number]>} */
    const cases = [
      ['GET', '/api/automation/state', {}, 500],
      ['POST', '/api/automation/settings', { a: 1 }, 400],
      ['POST', '/api/automation/workflows', { name: 'x' }, 400],
      ['POST', '/api/automation/workflows/wf1/webhook-secret/rotate', {}, 400],
      ['DELETE', '/api/automation/workflows/wf1/webhook-secret', {}, 400],
      ['POST', '/api/automation/workflows/delete', { id: 'wf1' }, 400],
      ['POST', '/api/automation/workflows/dry-run', { id: 'wf1', inputs: { k: 1 } }, 400],
      ['POST', '/api/automation/workflows/run', { id: 'wf1', inputs: [] }, 400],
      ['POST', '/api/automation/runs/cancel', { runId: 'r1' }, 400],
      ['POST', '/api/automation/schedules/toggle', { id: 's1', enabled: true }, 400],
    ];
    for (const [m, p, body, errStatus] of cases) {
      const ok = makeCtx(m, p, { body, controller: okCtrl });
      await handleAutomationRoutes(ok.ctx);
      assert.equal(ok.lastJson().status, 200, `ok ${m} ${p}`);
      const fail = makeCtx(m, p, { body, controller: errCtrl });
      await handleAutomationRoutes(fail.ctx);
      assert.equal(fail.lastJson().status, errStatus, `err ${m} ${p}`);
    }
    const badRot = makeCtx('POST', '/api/automation/workflows/%E0%A4%A/webhook-secret/rotate', { controller: okCtrl });
    await handleAutomationRoutes(badRot.ctx);
    assert.equal(badRot.lastJson().status, 400);
    const badDel = makeCtx('DELETE', '/api/automation/workflows/%E0%A4%A/webhook-secret', { controller: okCtrl });
    await handleAutomationRoutes(badDel.ctx);
    assert.equal(badDel.lastJson().status, 400);
  });
});

describe('handleDbRoutes coverage', () => {
  it('handles unmatched path and 501/200/400/500/503 branches', async () => {
    assert.equal(await handleDbRoutes(makeCtx('GET', '/api/nope').ctx), false);
    assert.equal(await handleDbRoutes(makeCtx('GET', '/api/db/unknown').ctx), false);
    /** @type {Array<[string, string, number]>} */
    const endpoints = [
      ['GET', '/api/db/state', 500],
      ['POST', '/api/db/settings', 400],
      ['POST', '/api/db/connections', 400],
      ['POST', '/api/db/secrets', 400],
      ['POST', '/api/db/delete', 400],
      ['POST', '/api/db/toggle', 400],
      ['POST', '/api/db/test', 503],
    ];
    for (const [m, p] of endpoints) {
      const c501 = makeCtx(m, p);
      assert.equal(await handleDbRoutes(c501.ctx), true);
      assert.equal(c501.lastJson().status, 501);
    }
    const okCtrl = {
      getDbDashboardState: async () => ({ connections: [] }),
      updateDbSettings: async () => ({ ok: true }),
      dbUpsert: async () => ({ id: 'db1' }),
      dbSetSecrets: async () => ({ saved: true }),
      dbDelete: async () => ({ deleted: true }),
      dbToggle: async () => ({ enabled: false }),
      dbTest: async () => ({ ok: true }),
    };
    const errCtrl = {
      getDbDashboardState: async () => {
        throw new Error('e');
      },
      updateDbSettings: async () => {
        throw new Error('e');
      },
      dbUpsert: async () => {
        throw new Error('e');
      },
      dbSetSecrets: async () => {
        throw new Error('e');
      },
      dbDelete: async () => {
        throw new Error('e');
      },
      dbToggle: async () => {
        throw new Error('e');
      },
      dbTest: async () => {
        throw new Error('e');
      },
    };
    for (const [m, p, errCode] of endpoints) {
      const ok = makeCtx(m, p, { controller: okCtrl, body: { id: 'db1', secrets: { pw: 'x' }, enabled: true } });
      await handleDbRoutes(ok.ctx);
      assert.equal(ok.lastJson().status, 200);
      const bad = makeCtx(m, p, { controller: errCtrl, body: { id: 123, secrets: [] } });
      await handleDbRoutes(bad.ctx);
      assert.equal(bad.lastJson().status, errCode);
    }
    const testFail = makeCtx('POST', '/api/db/test', {
      controller: { dbTest: async () => ({ ok: false, error: 'down' }) },
      body: { id: 'db1' },
    });
    await handleDbRoutes(testFail.ctx);
    assert.equal(testFail.lastJson().status, 503);
  });
});

describe('handleDownloadRoutes coverage', () => {
  it('handles 403/501/400/200/statusCode error paths', async () => {
    assert.equal(await handleDownloadRoutes(makeCtx('GET', '/api/other').ctx), false);
    assert.equal(await handleDownloadRoutes(makeCtx('GET', '/api/download/nope').ctx), false);

    for (const p of ['settings', 'install', 'update-helpers', 'restart', 'pick-folder']) {
      const f = makeCtx('POST', `/api/download/${p}`, { isTrusted: false });
      assert.equal(await handleDownloadRoutes(f.ctx), true);
      assert.equal(f.lastJson().status, 403);
    }
    for (const [m, p] of [
      ['GET', '/api/download/status'],
      ['GET', '/api/download/logs'],
      ['POST', '/api/download/settings'],
      ['POST', '/api/download/install'],
      ['POST', '/api/download/self-check'],
      ['POST', '/api/download/update-helpers'],
      ['POST', '/api/download/restart'],
      ['POST', '/api/download/pick-folder'],
      ['POST', '/api/download/add'],
      ['POST', '/api/download/action'],
      ['POST', '/api/download/queue'],
    ]) {
      const c = makeCtx(m, p);
      assert.equal(await handleDownloadRoutes(c.ctx), true);
      assert.equal(c.lastJson().status, 501);
    }
    const statusErr = new Error('custom');
    /** @type {any} */ (statusErr).statusCode = 422;
    const okCtrl = {
      getDownloadDashboardState: async () => ({ mdm: { ok: true }, downloads: [1], speed: 5 }),
      getMdmLogs: async () => ({ lines: [] }),
      updateDownloadSettings: async () => ({ ok: true }),
      installMdmSidecar: async () => ({ ok: true, statusCode: 201 }),
      runMdmSelfCheck: async () => ({ ok: false }),
      updateMdmHelpers: async () => ({ ok: true }),
      restartMdmSidecar: async () => ({ ok: true }),
      pickDownloadFolder: async () => ({ ok: true, folder: '/tmp' }),
      addDownloadFromDashboard: async () => ({ ok: true }),
      actDownloadFromDashboard: async () => ({ ok: true }),
      controlDownloadQueueFromDashboard: async () => ({ ok: true }),
    };
    const st = makeCtx('GET', '/api/download/status', { controller: okCtrl });
    await handleDownloadRoutes(st.ctx);
    assert.equal(st.lastJson().status, 200);
    const logs = makeCtx('GET', '/api/download/logs?limit=999', { controller: okCtrl });
    await handleDownloadRoutes(logs.ctx);
    assert.equal(logs.lastJson().status, 200);
    const logsNaN = makeCtx('GET', '/api/download/logs?limit=abc', { controller: okCtrl });
    await handleDownloadRoutes(logsNaN.ctx);
    assert.equal(logsNaN.lastJson().status, 200);
    const inst = makeCtx('POST', '/api/download/install', { controller: okCtrl, body: { version: '1.2.3' } });
    await handleDownloadRoutes(inst.ctx);
    assert.equal(inst.lastJson().status, 201);
    const selfChk = makeCtx('POST', '/api/download/self-check', { controller: okCtrl });
    await handleDownloadRoutes(selfChk.ctx);
    assert.equal(selfChk.lastJson().status, 400);
    for (const p of ['settings', 'update-helpers', 'restart', 'pick-folder', 'add', 'queue']) {
      const c = makeCtx('POST', `/api/download/${p}`, { controller: okCtrl, body: { url: 'https://x', later: true } });
      await handleDownloadRoutes(c.ctx);
      assert.equal(c.lastJson().status, 200);
    }
    const actBadType = makeCtx('POST', '/api/download/action', { controller: okCtrl, body: { ids: 'not-arr' } });
    await handleDownloadRoutes(actBadType.ctx);
    assert.equal(actBadType.lastJson().status, 400);
    const actTooMany = makeCtx('POST', '/api/download/action', {
      controller: okCtrl,
      body: { ids: Array.from({ length: 201 }, (_, i) => i) },
    });
    await handleDownloadRoutes(actTooMany.ctx);
    assert.equal(actTooMany.lastJson().status, 400);
    const actBadId = makeCtx('POST', '/api/download/action', { controller: okCtrl, body: { ids: [''] } });
    await handleDownloadRoutes(actBadId.ctx);
    assert.equal(actBadId.lastJson().status, 400);
    const actOk = makeCtx('POST', '/api/download/action', {
      controller: okCtrl,
      body: { action: 'pause', ids: ['a', 2] },
    });
    await handleDownloadRoutes(actOk.ctx);
    assert.equal(actOk.lastJson().status, 200);

    const failCtrl = {
      getDownloadDashboardState: async () => {
        throw statusErr;
      },
      getMdmLogs: async () => {
        throw new Error('fail');
      },
      updateDownloadSettings: async () => {
        throw statusErr;
      },
      installMdmSidecar: async () => {
        throw statusErr;
      },
      runMdmSelfCheck: async () => {
        throw statusErr;
      },
      updateMdmHelpers: async () => {
        throw statusErr;
      },
      restartMdmSidecar: async () => {
        throw statusErr;
      },
      pickDownloadFolder: async () => {
        throw statusErr;
      },
      addDownloadFromDashboard: async () => {
        throw statusErr;
      },
      actDownloadFromDashboard: async () => {
        throw statusErr;
      },
      controlDownloadQueueFromDashboard: async () => {
        throw statusErr;
      },
    };
    const e1 = makeCtx('GET', '/api/download/status', { controller: failCtrl });
    await handleDownloadRoutes(e1.ctx);
    assert.equal(e1.lastJson().status, 422);
    const e2 = makeCtx('GET', '/api/download/logs', { controller: failCtrl });
    await handleDownloadRoutes(e2.ctx);
    assert.equal(e2.lastJson().status, 500);
    for (const p of [
      'settings',
      'install',
      'self-check',
      'update-helpers',
      'restart',
      'pick-folder',
      'add',
      'action',
      'queue',
    ]) {
      const e = makeCtx('POST', `/api/download/${p}`, { controller: failCtrl });
      await handleDownloadRoutes(e.ctx);
      assert.equal(e.lastJson().status, 422);
    }
  });
});

describe('handleOauthRoutes coverage', () => {
  it('handles start, callback, decide, revoke, 403/501/400/302', async () => {
    assert.equal(await handleOauthRoutes(makeCtx('GET', '/api/other').ctx), false);
    assert.equal(await handleOauthRoutes(makeCtx('GET', '/api/oauth/unknown').ctx), false);

    assert.equal(
      await (async () => {
        const c = makeCtx('GET', '/connector/oauth/start', { isSameMachine: false });
        await handleOauthRoutes(c.ctx);
        return c.lastJson().status;
      })(),
      403
    );
    const s501 = makeCtx('GET', '/connector/oauth/start');
    await handleOauthRoutes(s501.ctx);
    assert.equal(s501.lastJson().status, 501);

    const sOk = makeCtx('GET', '/connector/oauth/start?id=c1', {
      controller: { connectorOauthStart: async () => ({ authorizeUrl: 'https://example.com/auth' }) },
    });
    await handleOauthRoutes(sOk.ctx);
    assert.equal(sOk.state.statusCode, 302);

    const sBadProto = makeCtx('GET', '/connector/oauth/start?id=c1', {
      controller: { connectorOauthStart: async () => ({ authorizeUrl: 'javascript:alert(1)' }) },
    });
    await handleOauthRoutes(sBadProto.ctx);
    assert.equal(sBadProto.htmlCalls[0].status, 400);

    const sNoHtml = makeCtx('GET', '/connector/oauth/start?id=c1', {
      controller: { connectorOauthStart: async () => ({ authorizeUrl: 'bad\r\nurl' }) },
      extra: { sendDashboardHtml: undefined },
    });
    await handleOauthRoutes(sNoHtml.ctx);
    assert.equal(sNoHtml.state.statusCode, 400);

    const cb403 = makeCtx('GET', '/connector/oauth/callback', { isSameMachine: false });
    await handleOauthRoutes(cb403.ctx);
    assert.equal(cb403.lastJson().status, 403);
    const cb501 = makeCtx('GET', '/connector/oauth/callback');
    await handleOauthRoutes(cb501.ctx);
    assert.equal(cb501.lastJson().status, 501);
    const cbOk = makeCtx('GET', '/connector/oauth/callback?state=s&code=c', {
      controller: { connectorOauthCallback: async () => ({ connectionId: 'c1' }) },
    });
    await handleOauthRoutes(cbOk.ctx);
    assert.equal(cbOk.state.statusCode, 302);
    assert.equal(cbOk.broadcasts.length, 1);
    const cbErr = makeCtx('GET', '/connector/oauth/callback?error=denied', {
      controller: {
        connectorOauthCallback: async () => {
          throw new Error('denied');
        },
      },
      extra: { sendDashboardHtml: undefined },
    });
    await handleOauthRoutes(cbErr.ctx);
    assert.equal(cbErr.state.statusCode, 400);

    const d501 = makeCtx('POST', '/api/oauth/pending/req_1');
    await handleOauthRoutes(d501.ctx);
    assert.equal(d501.lastJson().status, 501);
    const d400 = makeCtx('POST', '/api/oauth/pending/req_1', {
      controller: { decideOAuth: async () => ({}) },
      body: { approve: 'yes' },
    });
    await handleOauthRoutes(d400.ctx);
    assert.equal(d400.lastJson().status, 400);
    const dOk = makeCtx('POST', '/api/oauth/pending/req_1', {
      controller: { decideOAuth: async () => ({ approved: true }) },
      body: { approve: true, grantedScopes: ['read'] },
    });
    await handleOauthRoutes(dOk.ctx);
    assert.equal(dOk.lastJson().status, 200);

    const r501 = makeCtx('POST', '/api/oauth/clients/cli_1/revoke');
    await handleOauthRoutes(r501.ctx);
    assert.equal(r501.lastJson().status, 501);
    const rOk = makeCtx('POST', '/api/oauth/clients/cli_1/revoke', {
      controller: { revokeOAuthClient: async () => ({ revoked: true }) },
    });
    await handleOauthRoutes(rOk.ctx);
    assert.equal(rOk.lastJson().status, 200);
  });
});

describe('handleSettingsRoutes coverage', () => {
  it('handles export/import/update and encrypted backup export/inspect/restore', async () => {
    assert.equal(await handleSettingsRoutes(makeCtx('GET', '/api/other').ctx), false);
    assert.equal(await handleSettingsRoutes(makeCtx('GET', '/api/settings/unknown').ctx), false);

    const exp403 = makeCtx('GET', '/api/settings/export?includeSecrets=1', { isTrusted: false });
    await handleSettingsRoutes(exp403.ctx);
    assert.equal(exp403.lastJson().status, 403);
    const expOk = makeCtx('GET', '/api/settings/export');
    await handleSettingsRoutes(expOk.ctx);
    assert.equal(expOk.state.statusCode, 200);

    const imp501 = makeCtx('POST', '/api/settings/import');
    await handleSettingsRoutes(imp501.ctx);
    assert.equal(imp501.lastJson().status, 501);
    const impOk = makeCtx('POST', '/api/settings/import', {
      controller: { applySettings: async () => ({ applied: true }) },
    });
    await handleSettingsRoutes(impOk.ctx);
    assert.equal(impOk.lastJson().status, 200);

    const upd501 = makeCtx('POST', '/api/settings');
    await handleSettingsRoutes(upd501.ctx);
    assert.equal(upd501.lastJson().status, 501);
    const upd403 = makeCtx('POST', '/api/settings', {
      controller: { updateSettings: async () => ({}) },
      isTrusted: false,
      body: { nonUi: true },
    });
    await handleSettingsRoutes(upd403.ctx);
    assert.equal(upd403.lastJson().status, 403);
    const updUi = makeCtx('POST', '/api/settings', {
      controller: { updateSettings: async () => ({ ui: true }) },
      isTrusted: false,
      body: { uiOnly: true },
    });
    await handleSettingsRoutes(updUi.ctx);
    assert.equal(updUi.lastJson().status, 200);

    for (const p of ['export', 'inspect', 'restore']) {
      const f = makeCtx('POST', `/api/backup/${p}`, { isTrusted: false });
      await handleSettingsRoutes(f.ctx);
      assert.equal(f.lastJson().status, 403);
    }
    const r501 = makeCtx('POST', '/api/backup/restore');
    await handleSettingsRoutes(r501.ctx);
    assert.equal(r501.lastJson().status, 501);

    const passphrase = 'test-passphrase-1234';
    const bExp = makeCtx('POST', '/api/backup/export', {
      body: { passphrase, includeSecrets: true },
      controller: {
        exportSettings: async () => ({ theme: 'dark', services: { ssh: { knownHostKeys: { h: 'k' } } } }),
      },
    });
    await handleSettingsRoutes(bExp.ctx);
    assert.equal(bExp.state.statusCode, 200);
    const backup = await encryptBackupBundle(
      { exportedAt: new Date().toISOString(), appVersion: '1.0.0', settings: { theme: 'light' } },
      passphrase
    );
    const bIns = makeCtx('POST', '/api/backup/inspect', { body: { passphrase, backup, includeValues: true } });
    await handleSettingsRoutes(bIns.ctx);
    assert.equal(bIns.lastJson().status, 200);
    const bRes = makeCtx('POST', '/api/backup/restore', {
      body: { passphrase, backup, mode: 'replace' },
      controller: { updateSettings: async () => ({ restored: true }) },
    });
    await handleSettingsRoutes(bRes.ctx);
    assert.equal(bRes.lastJson().status, 200);
    assert.equal(bRes.lastJson().payload.mode, 'replace');
  });
});

describe('handleTerminalRoutes coverage', () => {
  it('handles stream, input, resize, metrics, persistent, presets, kill', async () => {
    assert.equal(await handleTerminalRoutes(makeCtx('GET', '/api/other').ctx), false);
    assert.equal(await handleTerminalRoutes(makeCtx('GET', '/api/terminal/nope').ctx), false);

    const streams = new Set();
    const byIp = new Map([['127.0.0.1', 15]]);
    const s503 = makeCtx('GET', '/api/terminal/stream?id=s1', {
      extra: { terminalStreams: streams, terminalStreamsByIp: byIp, maxSseClientsPerIp: 15 },
    });
    await handleTerminalRoutes(s503.ctx);
    assert.equal(s503.lastJson().status, 503);

    const s404 = makeCtx('GET', '/api/terminal/stream');
    await handleTerminalRoutes(s404.ctx);
    assert.equal(s404.lastJson().status, 404);

    /** @type {any} */
    let onChunk = null;
    const pty = {
      getRawBuffer: () => 'hello',
      subscribe: (/** @type {string} */ _id, /** @type {(chunk: string) => void} */ cb) => {
        onChunk = cb;
        return () => {};
      },
      writeSession: async () => {},
      resizeSession: () => {},
    };
    const registry = { get: () => ({ pty }) };
    const st = makeCtx('GET', '/api/terminal/stream?id=s1', {
      registry,
      extra: {
        terminalStreams: new Set(),
        terminalStreamsByIp: new Map(),
        trackStreamClient: () => {},
        releaseStreamClient: () => {},
      },
    });
    await handleTerminalRoutes(st.ctx);
    assert.equal(st.state.statusCode, 200);
    onChunk?.('world');
    st.req.emit('close');
    assert.match(st.rawBody(), /hello/);

    const stErr = makeCtx('GET', '/api/terminal/stream?id=missing', {
      registry: {
        get: () => ({
          pty: {
            getRawBuffer: () => {
              throw new Error('Unknown terminal session');
            },
          },
        }),
      },
    });
    await handleTerminalRoutes(stErr.ctx);
    assert.equal(stErr.lastJson().status, 404);

    const in403 = makeCtx('POST', '/api/terminal/input', { isTrusted: false });
    await handleTerminalRoutes(in403.ctx);
    assert.equal(in403.lastJson().status, 403);
    const in404 = makeCtx('POST', '/api/terminal/input', { body: { id: '' } });
    await handleTerminalRoutes(in404.ctx);
    assert.equal(in404.lastJson().status, 404);
    const inOk = makeCtx('POST', '/api/terminal/input', { registry, body: { id: 's1', data: 'ls\n' } });
    await handleTerminalRoutes(inOk.ctx);
    assert.equal(inOk.lastJson().status, 200);
    const in400 = makeCtx('POST', '/api/terminal/input', {
      registry: {
        get: () => ({
          pty: {
            writeSession: async () => {
              throw new Error('Session closed');
            },
          },
        }),
      },
      body: { id: 's1', data: 'x' },
    });
    await handleTerminalRoutes(in400.ctx);
    assert.equal(in400.lastJson().status, 400);

    const rzOk = makeCtx('POST', '/api/terminal/resize', { registry, body: { id: 's1', cols: 80, rows: 24 } });
    await handleTerminalRoutes(rzOk.ctx);
    assert.equal(rzOk.lastJson().status, 200);
    const rz404 = makeCtx('POST', '/api/terminal/resize', {
      registry: {
        get: () => ({
          pty: {
            resizeSession: () => {
              throw new Error('not found');
            },
          },
        }),
      },
      body: { id: 's1' },
    });
    await handleTerminalRoutes(rz404.ctx);
    assert.equal(rz404.lastJson().status, 404);

    const hm403 = makeCtx('GET', '/api/terminal/host-metrics', { isTrusted: false });
    await handleTerminalRoutes(hm403.ctx);
    assert.equal(hm403.lastJson().status, 403);
    const hmOk = makeCtx('GET', '/api/terminal/host-metrics');
    await handleTerminalRoutes(hmOk.ctx);
    assert.equal(hmOk.lastJson().status, 200);

    const sp403 = makeCtx('POST', '/api/terminal/persistent/stop-all', { isTrusted: false });
    await handleTerminalRoutes(sp403.ctx);
    assert.equal(sp403.lastJson().status, 403);
    for (const p of ['persistent/stop-all', 'settings', 'presets', 'presets/run', 'sessions/kill']) {
      const c = makeCtx('POST', `/api/terminal/${p}`);
      await handleTerminalRoutes(c.ctx);
      assert.equal(c.lastJson().status, 501);
    }
    const okCtrl = {
      stopAllPersistentTerminalSessions: async () => {},
      updateTerminalSettings: async () => ({ saved: true }),
      updateTerminalPresets: async () => ({ saved: true }),
      runTerminalPreset: async () => ({ sessionId: 's1' }),
      killTerminalSession: async () => ({ killed: true }),
    };
    const pr400 = makeCtx('POST', '/api/terminal/presets', { controller: okCtrl, body: { presets: 'bad' } });
    await handleTerminalRoutes(pr400.ctx);
    assert.equal(pr400.lastJson().status, 400);
    const prRun400 = makeCtx('POST', '/api/terminal/presets/run', { controller: okCtrl, body: {} });
    await handleTerminalRoutes(prRun400.ctx);
    assert.equal(prRun400.lastJson().status, 400);
    const kl400 = makeCtx('POST', '/api/terminal/sessions/kill', { controller: okCtrl, body: {} });
    await handleTerminalRoutes(kl400.ctx);
    assert.equal(kl400.lastJson().status, 400);
    /** @type {Array<[string, Record<string, unknown>]>} */
    const termPosts = [
      ['persistent/stop-all', {}],
      ['settings', {}],
      ['presets', { presets: [] }],
      ['presets/run', { presetId: 'p1', cwd: '/tmp', params: { a: 1 } }],
      ['sessions/kill', { sessionId: 's1' }],
    ];
    for (const [p, body] of termPosts) {
      const c = makeCtx('POST', `/api/terminal/${p}`, { controller: okCtrl, body });
      await handleTerminalRoutes(c.ctx);
      assert.equal(c.lastJson().status, 200);
    }
  });
});

describe('handleConnectorRoutes and handleAuditRoutes coverage', () => {
  it('covers connector 501/403/404/409/500/503/200 branches', async () => {
    assert.equal(await handleConnectorRoutes(makeCtx('GET', '/api/other').ctx), false);
    assert.equal(await handleConnectorRoutes(makeCtx('GET', '/api/connector/nope').ctx), false);
    /** @type {Array<[string, string, string]>} */
    const methodMap = [
      ['GET', '/api/connector/state', 'getConnectorDashboardState'],
      ['POST', '/api/connector/settings', 'updateConnectorSettings'],
      ['POST', '/api/connector/connections', 'connectorUpsert'],
      ['POST', '/api/connector/secrets', 'connectorSetSecrets'],
      ['POST', '/api/connector/delete', 'connectorDelete'],
      ['POST', '/api/connector/toggle', 'connectorToggle'],
      ['POST', '/api/connector/test', 'connectorTest'],
      ['POST', '/api/connector/actions', 'connectorActionMutate'],
      ['POST', '/api/connector/oauth/disconnect', 'connectorOauthDisconnect'],
      ['GET', '/api/connector/mcp/status', 'getConnectorMcpStatus'],
      ['POST', '/api/connector/mcp/refresh', 'refreshConnectorMcp'],
      ['POST', '/api/connector/mcp/disconnect', 'disconnectConnectorMcp'],
      ['POST', '/api/connector/policy/dry-run', 'connectorPolicyDryRun'],
      ['POST', '/api/connector/playground', 'connectorPlayground'],
      ['POST', '/api/connector/cache/clear', 'connectorClearCache'],
      ['POST', '/api/connector/circuit/reset', 'connectorResetCircuit'],
      ['POST', '/api/connector/webhooks/ack', 'connectorAckWebhookEvent'],
      ['POST', '/api/connector/webhooks/replay', 'connectorReplayWebhookEvent'],
      ['GET', '/api/connector/credentials', 'connectorListCredentials'],
      ['POST', '/api/connector/credentials', 'connectorUpsertCredential'],
      ['POST', '/api/connector/credentials/secrets', 'connectorSetCredentialSecrets'],
      ['POST', '/api/connector/credentials/delete', 'connectorDeleteCredential'],
      ['POST', '/api/connector/credentials/from-connection', 'connectorCreateCredentialFromConnection'],
    ];
    /** @type {Record<string, any>} */
    const okCtrl = {};
    /** @type {Record<string, any>} */
    const errCtrl = {};
    for (const [, , fn] of methodMap) {
      okCtrl[fn] = async () => ({ ok: true });
      errCtrl[fn] = async () => {
        throw new Error('blocked by policy');
      };
    }
    for (const [m, p] of methodMap) {
      const c501 = makeCtx(m, p);
      assert.equal(await handleConnectorRoutes(c501.ctx), true);
      assert.equal(c501.lastJson().status, 501);
      const ok = makeCtx(m, p, { controller: okCtrl, body: { id: 'c1', secrets: { k: 'v' }, enabled: true } });
      await handleConnectorRoutes(ok.ctx);
      assert.equal(ok.lastJson().status, 200);
      const bad = makeCtx(m, p, { controller: errCtrl, body: { id: 'c1', secrets: [] } });
      await handleConnectorRoutes(bad.ctx);
      assert.ok(bad.lastJson().status >= 400);
    }
    const pg403 = makeCtx('POST', '/api/connector/playground', {
      controller: { connectorPlayground: async () => ({ ok: true }) },
      isTrusted: false,
    });
    await handleConnectorRoutes(pg403.ctx);
    assert.equal(pg403.lastJson().status, 403);
    const conflict = makeCtx('POST', '/api/connector/connections', {
      controller: {
        connectorUpsert: async () => {
          throw new Error('already exists');
        },
      },
    });
    await handleConnectorRoutes(conflict.ctx);
    assert.equal(conflict.lastJson().status, 409);
    const credInUse = Object.assign(new Error('in use'), { code: 'CREDENTIAL_IN_USE', dependentIds: ['c1'] });
    const del409 = makeCtx('POST', '/api/connector/credentials/delete', {
      controller: {
        connectorDeleteCredential: async () => {
          throw credInUse;
        },
      },
      body: { id: 'cr1' },
    });
    await handleConnectorRoutes(del409.ctx);
    assert.equal(del409.lastJson().status, 409);
    assert.deepEqual(del409.lastJson().payload.dependentIds, ['c1']);
    const credNotFound = makeCtx('POST', '/api/connector/credentials/secrets', {
      controller: {
        connectorSetCredentialSecrets: async () => {
          throw new Error('not found');
        },
      },
      body: { id: 'cr1', secrets: {} },
    });
    await handleConnectorRoutes(credNotFound.ctx);
    assert.equal(credNotFound.lastJson().status, 404);
    const fromConn = makeCtx('POST', '/api/connector/credentials/from-connection', {
      controller: {
        connectorCreateCredentialFromConnection: async () => {
          throw new Error('not found');
        },
      },
      body: { connectionId: 'c1' },
    });
    await handleConnectorRoutes(fromConn.ctx);
    assert.equal(fromConn.lastJson().status, 404);
  });

  it('covers audit 501, query, telemetry, export csv/jsonl, and clear', async () => {
    assert.equal(await handleAuditRoutes(makeCtx('GET', '/api/other').ctx), false);
    const a501 = makeCtx('GET', '/api/audit');
    await handleAuditRoutes(a501.ctx);
    assert.equal(a501.lastJson().status, 501);

    const auditLog = {
      query: (/** @type {any} */ f) => ({ entries: [], filter: f }),
      queryTelemetryHistory: () => [{ ts: 1 }],
      queryToolTelemetry: () => ({ tools: [] }),
      getLatencyPercentiles: () => ({ p50: 1, p95: 2 }),
      exportEntries: (/** @type {string} */ fmt) => (fmt === 'csv' ? 'a,b\n' : '{}\n'),
    };
    const q = makeCtx('GET', '/api/audit?service=fs&limit=10&offset=5&q=hi', { auditLog });
    await handleAuditRoutes(q.ctx);
    assert.equal(q.lastJson().status, 200);
    const h = makeCtx('GET', '/api/telemetry/history?hours=12&service=fs', { auditLog });
    await handleAuditRoutes(h.ctx);
    assert.equal(h.lastJson().payload.hours, 12);
    const t = makeCtx('GET', '/api/telemetry/tools?hours=bad&limit=bad', { auditLog });
    await handleAuditRoutes(t.ctx);
    assert.equal(t.lastJson().status, 200);
    const csv = makeCtx(
      'GET',
      '/api/audit/export?format=csv&since=2026-01-01&until=2026-01-02&service=fs&outcome=ok&tool=t&q=x',
      { auditLog }
    );
    await handleAuditRoutes(csv.ctx);
    assert.equal(csv.state.statusCode, 200);
    assert.match(csv.state.headers['content-type'], /text\/csv/);
    const jsonl = makeCtx('GET', '/api/audit/export', { auditLog });
    await handleAuditRoutes(jsonl.ctx);
    assert.match(jsonl.state.headers['content-type'], /ndjson/);
    const clr = makeCtx('POST', '/api/audit/clear', {
      auditLog,
      controller: { clearAuditLog: async () => ({ cleared: true }) },
    });
    await handleAuditRoutes(clr.ctx);
    assert.equal(clr.lastJson().status, 200);
    assert.equal(await handleAuditRoutes(makeCtx('GET', '/api/audit/unknown', { auditLog }).ctx), false);
  });
});
