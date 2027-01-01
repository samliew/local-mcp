// @ts-check
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import sharp from 'sharp';
import { AuditLog } from '../../src/shared/audit-log.js';
import { RateLimiter } from '../../src/shared/rate-limiter.js';
import { AuthProxyServer, BROWSER_SCREENSHOT_DIFF_TOOL } from '../../src/local-browser/browser-proxy.js';
import { READ_ONLY_ALLOWED_TOOLS } from '../../src/local-browser/policy-engine.js';
import { RecipeStore } from '../../src/local-browser/recipe-store.js';
import { BrowserSessionRegistry, BROWSER_SESSION_TOOL_DEFS } from '../../src/local-browser/session-registry.js';
import { BROWSER_STATE_RECIPE_TOOL_DEFS } from '../../src/local-browser/state-recipe-tools.js';
import { SERVICE_OUTPUT_SCHEMAS } from '../../src/shared/output-schemas.js';
import { createTempDir } from '../helpers/test-utils.js';

/**
 * @param {[number, number, number, number]} rgba
 */
async function solidPng(rgba) {
  return sharp({
    create: {
      width: 4,
      height: 4,
      channels: 4,
      background: { r: rgba[0], g: rgba[1], b: rgba[2], alpha: rgba[3] / 255 },
    },
  })
    .png()
    .toBuffer();
}

describe('local-browser state-recipe-tools and visual-diff wiring', () => {
  it('registers all 8 state/recipe tools and browser_screenshot_diff with accurate descriptions and read-only gating', () => {
    const names = BROWSER_STATE_RECIPE_TOOL_DEFS.map((t) => t.name);
    assert.deepEqual(names, [
      'browser_profile_list',
      'browser_state_list',
      'browser_state_save',
      'browser_state_load',
      'browser_state_export',
      'browser_recipe_list',
      'browser_recipe_run',
      'browser_recipe_delete',
    ]);

    const saveDef = BROWSER_STATE_RECIPE_TOOL_DEFS.find((t) => t.name === 'browser_state_save');
    assert.ok(saveDef);
    assert.match(saveDef.description, /profiles\/<engine>\/states\/<name>\.json/);

    assert.equal(BROWSER_SCREENSHOT_DIFF_TOOL.name, 'browser_screenshot_diff');
    for (const roTool of [
      'browser_profile_list',
      'browser_state_list',
      'browser_state_export',
      'browser_recipe_list',
      'browser_screenshot_diff',
    ]) {
      assert.equal(READ_ONLY_ALLOWED_TOOLS.has(roTool), true, `${roTool} must be allowed in Read-Only Mode`);
    }
    for (const rwTool of ['browser_state_save', 'browser_state_load', 'browser_recipe_run', 'browser_recipe_delete']) {
      assert.equal(READ_ONLY_ALLOWED_TOOLS.has(rwTool), false, `${rwTool} must be blocked in Read-Only Mode`);
    }
  });

  it('exposes and executes state/recipe tools and browser_screenshot_diff via AuthProxyServer', async (t) => {
    const dataDir = await createTempDir('lmcp-browser-wire-', t);
    const recipeStore = new RecipeStore(path.join(dataDir, 'recipes.json'));
    await recipeStore.saveRecipe('example.com', 'login flow', [
      { tool: 'browser_navigate', arguments: { url: 'https://example.com' } },
    ]);

    let approvalCalls = 0;
    const proxy = new AuthProxyServer({
      listenPort: 0,
      upstreamPort: 0,
      getActiveToken: () => 'test-token',
      rateLimiter: new RateLimiter({ maxFailures: 100, windowMs: 60_000, lockoutMs: 60_000 }),
      auditLog: new AuditLog({ maxEntries: 50 }),
      dataDir,
      getBrowserEngine: () => 'chrome',
      getRecipeStore: () => recipeStore,
      approvalQueue: /** @type {any} */ ({
        listPending: () => [],
        requestApproval: async () => {
          approvalCalls += 1;
          return { approved: true, reason: 'ok' };
        },
      }),
    });

    const injected = await proxy._buildInjectedTools(true);
    const injectedNames = new Set(injected.map((item) => String(item.name)));
    assert.ok(injectedNames.has('browser_screenshot_diff'));
    for (const def of BROWSER_STATE_RECIPE_TOOL_DEFS) {
      assert.ok(injectedNames.has(def.name), `${def.name} missing from _buildInjectedTools`);
    }

    const statusList = proxy.getSyntheticToolsStatus(false);
    const statusNames = new Set(statusList.map((s) => s.name));
    assert.ok(statusNames.has('browser_screenshot_diff'));
    for (const def of BROWSER_STATE_RECIPE_TOOL_DEFS) {
      assert.ok(statusNames.has(def.name), `${def.name} missing from getSyntheticToolsStatus`);
    }

    // Save state -> requires approval
    const saveRes = await proxy._executeLocalUtilityTool(
      'browser_state_save',
      { name: 'sess1', state: { cookies: [{ name: 'sid', value: 'secret', domain: 'example.com' }], origins: [] } },
      { isLocalhost: true, forceReadOnly: false, clientIp: '127.0.0.1' }
    );
    assert.equal(saveRes.isError, false);
    assert.equal(approvalCalls, 1);

    // Read-only blocks mutating state save
    const roBlocked = await proxy._executeLocalUtilityTool(
      'browser_state_save',
      { name: 'sess2', state: { cookies: [], origins: [] } },
      { isLocalhost: true, forceReadOnly: true, clientIp: '127.0.0.1' }
    );
    assert.equal(roBlocked.isError, true);

    // List and redacted export work without approval
    const listRes = await proxy._executeLocalUtilityTool(
      'browser_state_list',
      {},
      { isLocalhost: true, forceReadOnly: true, clientIp: '127.0.0.1' }
    );
    assert.equal(listRes.isError, false);
    assert.equal(/** @type {any} */ (listRes.structuredContent).count, 1);

    const exportRedacted = await proxy._executeLocalUtilityTool(
      'browser_state_export',
      { name: 'sess1' },
      { isLocalhost: true, forceReadOnly: true, clientIp: '127.0.0.1' }
    );
    assert.equal(exportRedacted.isError, false);
    assert.equal(/** @type {any} */ (exportRedacted.structuredContent).redacted, true);

    // Recipe list
    const recipesRes = await proxy._executeLocalUtilityTool(
      'browser_recipe_list',
      { domain: 'example.com' },
      { isLocalhost: true, forceReadOnly: true, clientIp: '127.0.0.1' }
    );
    assert.equal(recipesRes.isError, false);
    assert.equal(/** @type {any} */ (recipesRes.structuredContent).count, 1);

    // Visual diff via base64 PNGs
    const red = await solidPng([255, 0, 0, 255]);
    const blue = await solidPng([0, 0, 255, 255]);
    const diffRes = await proxy._executeLocalUtilityTool(
      'browser_screenshot_diff',
      {
        before_base64: red.toString('base64'),
        after_base64: blue.toString('base64'),
        output_diff_png: true,
      },
      { isLocalhost: true, forceReadOnly: true, clientIp: '127.0.0.1' }
    );
    assert.equal(diffRes.isError, false);
    const sc = /** @type {any} */ (diffRes.structuredContent);
    assert.equal(sc.matched, false);
    assert.equal(sc.diffRatio, 1);
    assert.ok(typeof sc.diffPngBase64 === 'string' && sc.diffPngBase64.length > 0);
  });

  it('manages explicit browser session handles with maxSessions, idle TTL eviction, Read-Only gating, and outputSchema parity', async () => {
    let nowMs = 1_000_000;
    /** @type {string[]} */
    const evicted = [];
    const registry = new BrowserSessionRegistry({
      maxSessions: 2,
      idleTtlMs: 5_000,
      nowFn: () => nowMs,
      onEvict: (id) => {
        evicted.push(id);
      },
    });

    const sA = registry.createSession({ sessionId: 'agent-a', isolated: true });
    const sB = registry.createSession({ isolated: true });
    assert.equal(sA.sessionId, 'agent-a');
    assert.equal(sA.mode, 'isolated');
    assert.equal(sB.isolated, true);
    assert.throws(() => registry.createSession({ sessionId: 'agent-c' }), /Maximum active browser sessions/);

    // Touching agent-a keeps it alive while agent-b idles out
    nowMs += 4_000;
    registry.getOrTouch('agent-a');
    nowMs += 2_000;
    const evictedIds = registry.evictIdle();
    assert.deepEqual(evictedIds, [sB.sessionId]);
    assert.deepEqual(evicted, [sB.sessionId]);

    // Default session cannot be closed
    assert.equal(registry.closeSession('default').ok, false);
    assert.equal(registry.closeSession('agent-a').closed, true);

    // Verify sweeper starts and stops cleanly without hanging handles
    registry.startSweeper(10_000);
    registry.stopSweeper();

    // Proxy wiring + Read-Only gating + outputSchema validation
    const proxy = new AuthProxyServer({
      listenPort: 0,
      upstreamPort: 19999,
      getActiveToken: () => 'tok',
      rateLimiter: new RateLimiter({ maxFailures: 10, windowMs: 60_000, lockoutMs: 60_000 }),
      auditLog: new AuditLog(20),
      sessionRegistry: registry,
    });

    for (const def of BROWSER_SESSION_TOOL_DEFS) {
      assert.ok(SERVICE_OUTPUT_SCHEMAS[def.name], `missing outputSchema for ${def.name}`);
      assert.equal(typeof def.annotations.readOnlyHint, 'boolean');
      assert.equal(typeof def.annotations.destructiveHint, 'boolean');
      assert.equal(typeof def.annotations.idempotentHint, 'boolean');
      assert.equal(typeof def.annotations.openWorldHint, 'boolean');
    }
    assert.equal(READ_ONLY_ALLOWED_TOOLS.has('browser_session_list'), true);
    assert.equal(READ_ONLY_ALLOWED_TOOLS.has('browser_session_new'), false);
    assert.equal(READ_ONLY_ALLOWED_TOOLS.has('browser_session_close'), false);

    const roNew = await proxy._executeLocalUtilityTool(
      'browser_session_new',
      { session_id: 'ro-blocked' },
      { isLocalhost: true, forceReadOnly: true, clientIp: '127.0.0.1' }
    );
    assert.equal(roNew.isError, true);

    const roList = await proxy._executeLocalUtilityTool(
      'browser_session_list',
      {},
      { isLocalhost: true, forceReadOnly: true, clientIp: '127.0.0.1' }
    );
    assert.equal(roList.isError, false);
    assert.ok(Array.isArray(/** @type {any} */ (roList.structuredContent).sessions));

    const created = await proxy._executeLocalUtilityTool(
      'browser_session_new',
      { session_id: 'worker-1', isolated: true },
      { isLocalhost: true, forceReadOnly: false, clientIp: '127.0.0.1' }
    );
    assert.equal(created.isError, false);
    assert.equal(/** @type {any} */ (created.structuredContent).sessionId, 'worker-1');

    // engine: 'cdp-headless' fails closed with Hint: & remediation_hint when unset
    const noHeadlessSession = await proxy._executeLocalUtilityTool(
      'browser_session_new',
      { session_id: 'headless-1', engine: 'cdp-headless' },
      { isLocalhost: true, forceReadOnly: false, clientIp: '127.0.0.1' }
    );
    assert.equal(noHeadlessSession.isError, true);
    assert.match(String(noHeadlessSession.content[0].text), /Hint:/);
    assert.equal(/** @type {any} */ (noHeadlessSession.structuredContent)?.code, 'HEADLESS_CDP_NOT_CONFIGURED');

    // Seed per-session state and confirm close cleans it up without touching another session
    proxy._getOrCreateRefRegistry('clientA::worker-1');
    proxy._getOrCreateRefRegistry('clientA::worker-2');
    proxy._getOrCreateOwnedTabs('clientA::worker-1').add(2);
    proxy._snapshotBaselineCache.set('clientA::worker-1::0', {
      hash: 'h1',
      url: 'https://example.com',
      originPath: 'https://example.com/',
      title: 'Example',
      lines: ['snap1'],
      timestamp: Date.now(),
    });
    // Sibling session ID sharing the same prefix must NOT be evicted when worker-1 closes.
    proxy._snapshotBaselineCache.set('clientA::worker-10::0', {
      hash: 'h10',
      url: 'https://example.com/10',
      originPath: 'https://example.com/10',
      title: 'Example 10',
      lines: ['snap10'],
      timestamp: Date.now(),
    });
    proxy._snapshotBaselineCache.set('clientA::worker-10:0', {
      hash: 'h10b',
      url: 'https://example.com/10b',
      originPath: 'https://example.com/10b',
      title: 'Example 10b',
      lines: ['snap10b'],
      timestamp: Date.now(),
    });
    const closed = await proxy._executeLocalUtilityTool(
      'browser_session_close',
      { session_id: 'worker-1' },
      { isLocalhost: true, forceReadOnly: false, clientIp: '127.0.0.1' }
    );
    assert.equal(closed.isError, false);
    assert.equal(/** @type {any} */ (closed.structuredContent).closed, true);
    assert.equal(proxy._sessionRefRegistries.has('clientA::worker-1'), false);
    assert.equal(proxy._sessionRefRegistries.has('clientA::worker-2'), true);
    assert.equal(proxy._sessionOwnedTabs.has('clientA::worker-1'), false);
    assert.equal(proxy._snapshotBaselineCache.get('clientA::worker-1::0'), null);
    assert.equal(proxy._snapshotBaselineCache.get('clientA::worker-10::0')?.hash, 'h10');
    assert.equal(proxy._snapshotBaselineCache.get('clientA::worker-10:0')?.hash, 'h10b');
    await proxy.stop();
  });
});
