// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createRemoteDesktopTools } from '../../src/local-desktop/remote-desktop-tools.js';

describe('remote-desktop-tools.js coverage', () => {
  it('remote_desktop_status and remote_desktop_revoke_all handle null/stopped manager', async () => {
    const tools = createRemoteDesktopTools(
      /** @type {any} */ ({ getManager: () => null, getClient: () => null, getSettings: () => ({ readOnly: false }) })
    );
    const map = new Map(tools.map((t) => [t.name, t]));
    const statusTool = map.get('remote_desktop_status');
    const revokeTool = map.get('remote_desktop_revoke_all');
    assert.ok(statusTool && revokeTool);

    const ctx = /** @type {any} */ ({
      getMeshCentralManager: () => null,
      recordAudit: () => {},
    });

    const status = /** @type {any} */ (await statusTool.handler({}, ctx));
    assert.ok(status);

    await assert.rejects(() => revokeTool.handler({}, ctx), /not configured/i);
  });
});
