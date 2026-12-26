// @ts-check
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  NON_GRANTABLE_BROWSER_TOOLS,
  buildBrowserScopeKey,
  evaluateToolCallPolicy,
  extractToolCallItems,
} from '../../src/local-browser/policy-engine.js';
import { buildUpstreamHeaders } from '../../src/local-browser/browser-proxy.js';
import { isBlockedHotkey } from '../../src/local-desktop/input-adapter.js';
import { createDesktopInputTools } from '../../src/local-desktop/input-tools.js';
import { createDesktopTools } from '../../src/local-desktop/tools.js';
import { decide } from '../../src/local-connector/policy.js';
import { isPrivateLanIp } from '../../src/shared/dashboard-server.js';
import { LocalTerminalService } from '../../src/local-terminal/service.js';
import { extractSqlIdentifiers, FORBIDDEN_READ_FUNCTIONS, validateReadOnlySql } from '../../src/shared/sql-guard.js';
import { assertNoBlockedTablesInSql } from '../../src/local-db/drivers/driver-manager.js';
import { validateDuckDbSqlPolicy } from '../../src/local-db/drivers/duckdb-driver.js';
import { validateMysqlConnectionString } from '../../src/local-db/drivers/mysql-driver.js';
import { isSelfFederationUrl } from '../../src/local-connector/mcp-federation.js';
import { WebhookSecretStore } from '../../src/local-automation/webhook-trigger.js';
import { buildMinimalSubprocessEnv } from '../../src/shared/subprocess-env.js';
import { buildPlaywrightArgs, buildPlaywrightEnv } from '../../src/local-browser/playwright-manager.js';
import { WorkflowStore } from '../../src/local-automation/workflow-store.js';
import { AuditStore, inferService } from '../../src/shared/audit-store.js';
import { defaultProfileDirForEngine, parseConfig } from '../../src/shared/config.js';
import { resolveGcloudBinaryWin32 } from '../../src/shared/llm-providers.js';
import { evaluatePredicate } from '../../src/local-automation/template-engine.js';
import { WorkflowRunner } from '../../src/local-automation/workflow-runner.js';
import { sanitizeAndCapRows } from '../../src/local-db/drivers/driver-manager.js';
import { buildRedisOptions } from '../../src/local-db/drivers/redis-driver.js';

describe('Wave 1 audit remediation regressions', () => {
  it('SH-17: isPrivateLanIp matches IPv6 ULA (fc00::/7) and link-local (fe80::/10) without over-matching', () => {
    assert.equal(isPrivateLanIp('fc00::1'), true);
    assert.equal(isPrivateLanIp('fd12:3456:789a::1'), true);
    assert.equal(isPrivateLanIp('fe80::1'), true);
    assert.equal(isPrivateLanIp('febf::1'), true);
    assert.equal(isPrivateLanIp('fec0::1'), false);
    assert.equal(isPrivateLanIp('ff02::1'), false);
    assert.equal(isPrivateLanIp('2001:4860:4860::8888'), false);
  });

  it('SC-01 / SC-31: browser approval policy uses per-item scope keys, non-grantable set, and strips Authorization', () => {
    assert.equal(NON_GRANTABLE_BROWSER_TOOLS.has('browser_evaluate'), true);
    assert.equal(NON_GRANTABLE_BROWSER_TOOLS.has('browser_run_code'), true);
    assert.equal(NON_GRANTABLE_BROWSER_TOOLS.has('browser_file_upload'), true);
    assert.equal(NON_GRANTABLE_BROWSER_TOOLS.has('browser_install'), true);
    assert.equal(NON_GRANTABLE_BROWSER_TOOLS.has('browser_close'), true);

    assert.equal(
      buildBrowserScopeKey('browser_navigate', { url: 'https://Example.COM/login?token=1' }),
      'browser:browser_navigate@example.com'
    );
    assert.equal(buildBrowserScopeKey('browser_evaluate', { expression: '1+1' }), 'browser:browser_evaluate');

    const items = extractToolCallItems(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'browser_navigate', arguments: { url: 'https://example.com' } },
      })
    );
    assert.equal(items.length, 1);
    assert.equal(items[0].toolName, 'browser_navigate');
    assert.equal(items[0].args?.url, 'https://example.com');

    const basePolicy = {
      readOnlyMode: false,
      blockInternalUrls: true,
      blockedDomains: /** @type {string[]} */ ([]),
      allowedDomains: /** @type {string[]} */ ([]),
      approvalEnabled: true,
      approvalTools: /** @type {string[]} */ ([]),
    };
    const disabledRes = evaluateToolCallPolicy(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'Browser_Evaluate', arguments: {} },
      }),
      { ...basePolicy, disabledTools: ['browser_evaluate'] }
    );
    assert.equal(disabledRes.action, 'block');
    const approvalRes = evaluateToolCallPolicy(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'Browser_Click', arguments: {} },
      }),
      { ...basePolicy, approvalTools: ['browser_click'] }
    );
    assert.equal(approvalRes.action, 'require_approval');

    const upstream = buildUpstreamHeaders(
      {
        authorization: 'Bearer secret-master-key',
        'content-type': 'application/json',
        accept: 'application/json',
      },
      9999,
      12,
      'sess-1'
    );
    assert.equal('authorization' in upstream, false);
    assert.equal(upstream['mcp-session-id'], 'sess-1');
  });

  it('SC-07 / SC-08: desktop hotkey blocklist is order-independent and input/window tools fail closed without approval queue', async () => {
    assert.equal(isBlockedHotkey(['alt', 'ctrl'], 'delete'), true);
    assert.equal(isBlockedHotkey(['ctrl', 'alt'], 'del'), true);
    assert.equal(isBlockedHotkey(['win'], 'l'), true);
    assert.equal(isBlockedHotkey(['l'], 'meta'), true);
    assert.equal(isBlockedHotkey(['ctrl'], 'c'), false);

    const inputTools = createDesktopInputTools({
      getAdapter: () =>
        /** @type {any} */ ({
          isElevated: false,
          mouse: async () => ({ ok: true }),
          keyboard: async () => ({ ok: true }),
        }),
    });
    const mouseTool = inputTools.find((t) => t.name === 'desktop_mouse');
    assert.ok(mouseTool);
    await assert.rejects(
      () =>
        mouseTool.handler(
          { action: 'click', x: 10, y: 10 },
          /** @type {any} */ ({
            getDesktopSecurity: () => ({ readOnly: false, allowDesktopInput: true }),
          })
        ),
      /approval queue is unavailable/i
    );

    const desktopTools = createDesktopTools({
      window: {
        list: async () => ({ supported: true, windows: [] }),
        focus: async () => ({ focused: true }),
        resize: async () => ({ resized: true }),
      },
    });
    const focusTool = desktopTools.find((t) => t.name === 'window_focus');
    assert.ok(focusTool);
    await assert.rejects(
      () =>
        focusTool.handler(
          { id: '1' },
          /** @type {any} */ ({
            getDesktopSecurity: () => ({ readOnly: false, allowWindowControl: true }),
          })
        ),
      /approval queue is unavailable/i
    );
  });

  it('SC-11: terminal_kill is blocked in Read-Only mode', async () => {
    const svc = new LocalTerminalService({ approvalRequired: false });
    svc.readOnly = true;
    await assert.rejects(
      () => svc.callTool('terminal_kill', { sessionId: 's1' }, { scopes: ['terminal:write'] }),
      /Read-Only/i
    );
    await svc.stop();
  });

  it('SE-01: REST POST with a query field is not classified as read-only GraphQL unless connection/content-type is GraphQL', () => {
    const restConn = /** @type {any} */ ({
      id: 'rest-api',
      name: 'REST API',
      kind: 'rest',
      enabled: true,
      baseUrl: 'https://api.example.com',
      allowedMethods: ['GET', 'POST'],
      writePolicy: 'deny',
    });
    const res = decide({
      conn: restConn,
      method: 'POST',
      path: '/items',
      body: { query: 'query { viewer { id } }' },
      contentType: 'application/json',
      globalReadOnly: true,
      serviceReadOnly: false,
    });
    assert.equal(res.allowed, false);
    assert.equal(res.isWrite, true);

    const gqlConn = /** @type {any} */ ({
      ...restConn,
      id: 'gql-api',
      kind: 'graphql',
    });
    const extraKeyRes = decide({
      conn: gqlConn,
      method: 'POST',
      path: '/graphql',
      body: { query: 'query { viewer { id } }', evilExtra: true },
      contentType: 'application/json',
      globalReadOnly: true,
      serviceReadOnly: false,
    });
    assert.equal(extraKeyRes.allowed, false);
    assert.equal(extraKeyRes.isWrite, true);

    const validGqlRes = decide({
      conn: gqlConn,
      method: 'POST',
      path: '/graphql',
      body: { query: 'query { viewer { id } }', variables: {} },
      contentType: 'application/json',
      globalReadOnly: true,
      serviceReadOnly: false,
    });
    assert.equal(validGqlRes.allowed, true);
    assert.equal(validGqlRes.isWrite, false);
  });
});

describe('Wave 2 audit remediation regressions', () => {
  it('SH-08 / SE-15: blocks Postgres file/dblink functions, MySQL comment tricks, and schema-qualified blockedTables', () => {
    for (const fn of ['PG_STAT_FILE', 'LO_IMPORT', 'LO_EXPORT', 'LO_GET', 'LO_FROM_BYTEA', 'DBLINK', 'DBLINK_EXEC']) {
      assert.equal(FORBIDDEN_READ_FUNCTIONS.has(fn), true, `Missing ${fn}`);
    }
    const pgRes = validateReadOnlySql("SELECT pg_stat_file('/etc/passwd')", { dialect: 'postgres' });
    assert.equal(pgRes.ok, false);

    const mysqlIdents = extractSqlIdentifiers('SELECT /*!50000 secret_tbl */ FROM `users` # ignored_tbl', {
      dialect: 'mysql',
    });
    assert.equal(mysqlIdents.includes('secret_tbl'), true);
    assert.equal(mysqlIdents.includes('ignored_tbl'), false);

    assert.throws(
      () => assertNoBlockedTablesInSql('SELECT * FROM public.secrets', ['public.secrets'], 'postgres'),
      /blockedTables/i
    );
    assert.throws(
      () => assertNoBlockedTablesInSql('SELECT /*!50000 * FROM secrets */', ['secrets'], 'mysql'),
      /blockedTables/i
    );
  });

  it('SE-04: DuckDB policy rejects string-literal replacement scans', () => {
    assert.throws(
      () => validateDuckDbSqlPolicy("SELECT * FROM '/etc/passwd'", { allowMountedFiles: true, mountedRoots: ['/tmp'] }),
      /replacement scans/i
    );
  });

  it('SE-05: MySQL connection string validation rejects multipleStatements, localInfile, flags, and JSON/weak ssl', () => {
    assert.throws(
      () => validateMysqlConnectionString('mysql://u:p@127.0.0.1:3306/db?multipleStatements=true', false),
      /forbidden/i
    );
    assert.throws(
      () => validateMysqlConnectionString('mysql://u:p@127.0.0.1:3306/db?localInfile=true', false),
      /forbidden/i
    );
    assert.throws(
      () => validateMysqlConnectionString('mysql://u:p@127.0.0.1:3306/db?flags=+FOUND_ROWS', false),
      /forbidden/i
    );
    assert.throws(
      () => validateMysqlConnectionString('mysql://u:p@127.0.0.1:3306/db?ssl={"rejectUnauthorized":false}', true),
      /JSON|weaken/i
    );
    assert.throws(
      () => validateMysqlConnectionString('mysql://u:p@127.0.0.1:3306/db?sslmode=skip-verify', true),
      /conflicts with TLS/i
    );
    assert.doesNotThrow(() => validateMysqlConnectionString('mysql://u:p@127.0.0.1:3306/db', true));
  });

  it('SE-07: isSelfFederationUrl catches loopback variants via isLocalHostIp', () => {
    const blocked = new Set([8931, 8933]);
    assert.equal(isSelfFederationUrl('http://127.0.0.2:8931/mcp', blocked), true);
    assert.equal(isSelfFederationUrl('http://[::ffff:127.0.0.1]:8931/mcp', blocked), true);
    assert.equal(isSelfFederationUrl('https://api.example.com:8931/mcp', blocked), false);
  });

  it('SE-10: webhook replay detection cannot be bypassed by mutating unsigned deliveryId', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'lmcp-w2-wh-'));
    try {
      const store = new WebhookSecretStore(path.join(dir, 'secrets.json'));
      const secret = store.generateSecret('wf-1');
      const body = Buffer.from('{"hello":"world"}', 'utf8');
      const ts = String(Math.floor(Date.now() / 1000));
      const sig =
        'sha256=' +
        crypto
          .createHmac('sha256', secret)
          .update(Buffer.concat([Buffer.from(`${ts}.`, 'utf8'), body]))
          .digest('hex');

      const first = store.verifySignature('wf-1', body, sig, ts, { deliveryId: 'deliv-a' });
      assert.equal(first.ok, true);

      const forgedReplay = store.verifySignature('wf-1', body, sig, ts, { deliveryId: 'deliv-b-forged' });
      assert.equal(forgedReplay.ok, false);
      assert.equal(forgedReplay.reason, 'replay_detected');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('SC-09 / SC-31: subprocess env allowlist strips ambient secrets and Playwright blocks --cdp-endpoint', () => {
    const fakeEnv = {
      PATH: '/usr/bin',
      SystemRoot: 'C:\\Windows',
      OPENAI_API_KEY: 'sk-secret-123',
      GITHUB_TOKEN: 'ghp_secret',
      NODE_OPTIONS: '--require=/tmp/evil.js',
      GIT_SSH_COMMAND: 'evil',
      PLAYWRIGHT_BROWSERS_PATH: '/opt/pw',
    };
    const minEnv = buildMinimalSubprocessEnv({ GIT_TERMINAL_PROMPT: '0' }, fakeEnv);
    assert.equal(minEnv.PATH, '/usr/bin');
    assert.equal(minEnv.SystemRoot, 'C:\\Windows');
    assert.equal(minEnv.GIT_TERMINAL_PROMPT, '0');
    assert.equal('OPENAI_API_KEY' in minEnv, false);
    assert.equal('GITHUB_TOKEN' in minEnv, false);
    assert.equal('NODE_OPTIONS' in minEnv, false);
    assert.equal('GIT_SSH_COMMAND' in minEnv, false);

    const pwEnv = buildPlaywrightEnv('ext-tok', fakeEnv);
    assert.equal(pwEnv?.PLAYWRIGHT_MCP_EXTENSION_TOKEN, 'ext-tok');
    assert.equal(pwEnv?.PLAYWRIGHT_BROWSERS_PATH, '/opt/pw');
    assert.equal('OPENAI_API_KEY' in (pwEnv ?? {}), false);

    assert.throws(
      () =>
        buildPlaywrightArgs(
          /** @type {any} */ ({
            port: 8932,
            browserMode: 'managed',
            browserEngine: 'chromium',
            cdpEndpoint: '',
            allowRemoteCdp: false,
            stealthPreset: 'off',
            storageStatePath: '',
            profileDir: '',
            headless: true,
            sharedBrowserContext: false,
            playwrightExtraArgs: ['--cdp-endpoint=http://169.254.169.254'],
            playwrightIgnoreRoots: [],
            playwrightNavigationTimeoutMs: 30_000,
            playwrightActionTimeoutMs: 10_000,
            playwrightSettleTimeoutMs: 0,
            playwrightCaps: [],
            playwrightViewportSize: '',
            playwrightConsoleLevel: 'info',
            playwrightRedactUrlParams: true,
            playwrightBlockServiceWorkers: false,
            playwrightBackground: false,
            playwrightNoTabGroup: false,
            playwrightOutputDir: '',
          })
        ),
      /--cdp-endpoint/i
    );
  });
});

describe('Wave 3 audit remediation — orchestrator lifecycle, audit store, config & gcloud', () => {
  it('WorkflowStore resolves auditStore lazily via getAuditStore after construction', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-w3-wf-'));
    try {
      /** @type {AuditStore | null} */
      let lateStore = null;
      const wfStore = new WorkflowStore({
        dataDir: tmpDir,
        getAuditStore: () => lateStore,
      });

      lateStore = new AuditStore(path.join(tmpDir, 'audit.db'));

      wfStore.recordRun({
        runId: 'run-lazy-1',
        workflowId: 'wf-lazy',
        workflowName: 'Lazy Test',
        trigger: 'manual',
        status: 'completed',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 12,
        steps: {},
        error: null,
      });

      const runs = wfStore.listRuns({ workflowId: 'wf-lazy', limit: 5 });
      assert.equal(runs.length, 1);
      assert.equal(runs[0].runId, 'run-lazy-1');
      lateStore.close();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('AuditStore escapes LIKE wildcards in filter.tool and inferService recognizes unprefixed folder tools', async () => {
    assert.equal(inferService('read_file', '/mcp'), 'folder');
    assert.equal(inferService('git_status', '/mcp'), 'folder');
    assert.equal(inferService('batch_edit', '/mcp'), 'folder');
    assert.equal(inferService('semantic_search', '/mcp'), 'folder');
    assert.equal(inferService('pdf_fill_form', '/mcp'), 'folder');

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-w3-audit-'));
    try {
      const store = new AuditStore(path.join(tmpDir, 'audit.db'));
      store.insert({
        id: 1,
        timestamp: new Date().toISOString(),
        clientIp: '127.0.0.1',
        transport: 'streamable-http',
        httpMethod: 'POST',
        path: '/mcp',
        statusCode: 200,
        outcome: 'allowed',
        rpcMethod: 'tools/call',
        toolName: 'read_file',
        argsSummary: '',
        note: '',
        durationMs: 5,
      });
      store.insert({
        id: 2,
        timestamp: new Date().toISOString(),
        clientIp: '127.0.0.1',
        transport: 'streamable-http',
        httpMethod: 'POST',
        path: '/mcp',
        statusCode: 200,
        outcome: 'allowed',
        rpcMethod: 'tools/call',
        toolName: 'readXfile',
        argsSummary: '',
        note: '',
        durationMs: 5,
      });
      // Underscore in filter.tool must be treated literally, not as a single-char wildcard
      const res = store.query({ tool: 'read_file' });
      assert.equal(res.entries.length, 1);
      assert.equal(res.entries[0].toolName, 'read_file');
      assert.equal(res.entries[0].service, 'folder');

      // Percent sign must not match arbitrary tool names
      const pctRes = store.query({ tool: '%' });
      assert.equal(pctRes.entries.length, 0);
      store.close();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('parseConfig --data-dir preserves browserEngine profile directory naming', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-w3-cfg-'));
    try {
      await writeFile(path.join(tmpDir, 'config.json'), JSON.stringify({ browserEngine: 'msedge' }), 'utf8');
      const cfg = parseConfig(['--data-dir', tmpDir], {});
      assert.equal(cfg.profileDir, defaultProfileDirForEngine(tmpDir, 'msedge'));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolveGcloudBinaryWin32 skips relative/empty PATH entries and returns null when absent', () => {
    assert.equal(resolveGcloudBinaryWin32('.;relative\\dir;;'), null);
    assert.equal(resolveGcloudBinaryWin32('C:\\DefinitelyMissingGcloudDir_12345'), null);
  });
});

describe('Wave 4 audit remediation — service bugs, schemas & bounds', () => {
  it('template-engine handles quoted operators, ===/!==, and null numeric comparisons', () => {
    const ctx = { a: 'x == y', b: null, n: 5 };
    assert.equal(evaluatePredicate("a === 'x == y'", ctx), true);
    assert.equal(evaluatePredicate("a !== 'other'", ctx), true);
    assert.equal(evaluatePredicate("a == 'x == y' && n > 2", ctx), true);
    assert.equal(evaluatePredicate('b >= 0', ctx), false);
    assert.equal(evaluatePredicate('b <= 0', ctx), false);
  });

  it('WorkflowRunner treats isError: true tool responses as step failures', async () => {
    const runner = new WorkflowRunner({
      workflowStore: /** @type {any} */ ({ recordRun: () => {} }),
      dispatchTool: async () => ({ isError: true, content: [{ type: 'text', text: 'boom from tool' }] }),
      inspectTool: () => ({ isReadOnly: true, requiredScope: 'folder:read', isFederatedUntrusted: false }),
      isReadOnly: () => false,
    });
    const rec = await runner.run(
      {
        id: 'wf-err',
        name: 'Err WF',
        description: '',
        enabled: true,
        exposeAsTool: false,
        inputs: {},
        steps: [
          {
            id: 's1',
            service: 'folder',
            tool: 'read_file',
            args: {},
            dependsOn: [],
            onError: 'fail',
            retries: 0,
            timeoutMs: 5000,
          },
        ],
      },
      { callerScopes: ['folder:read'], trigger: 'manual' }
    );
    assert.equal(rec.status, 'failed');
    assert.match(String(rec.error || ''), /boom from tool/i);
  });

  it('buildRedisOptions validates connectionString scheme/TLS and omits host/port overrides', () => {
    assert.throws(
      () =>
        buildRedisOptions(
          /** @type {any} */ ({
            id: 'r1',
            driver: 'redis',
            ssl: true,
            secrets: { connectionString: 'redis://127.0.0.1:6379/0' },
          })
        ),
      /plaintext redis:\/\//i
    );
    assert.throws(
      () =>
        buildRedisOptions(
          /** @type {any} */ ({
            id: 'r2',
            driver: 'redis',
            ssl: false,
            secrets: { connectionString: 'http://127.0.0.1:6379' },
          })
        ),
      /Unsupported Redis connectionString scheme/i
    );
    const opts = buildRedisOptions(
      /** @type {any} */ ({
        id: 'r3',
        driver: 'redis',
        host: 'ignored-host',
        port: 9999,
        ssl: true,
        secrets: { connectionString: 'rediss://127.0.0.1:6380/2' },
      })
    );
    assert.equal(opts.connectionString, 'rediss://127.0.0.1:6380/2');
    assert.equal('host' in opts, false);
    assert.equal('port' in opts, false);
  });

  it('sanitizeAndCapRows caps oversized row 0 instead of bypassing maxOutputBytes', () => {
    const huge = 'x'.repeat(10_000);
    const res = sanitizeAndCapRows(['big'], [{ big: huge }], [], false, 512);
    assert.equal(res.truncated, true);
    assert.equal(res.rows.length, 1);
    assert.ok(String(res.rows[0].big).includes('[truncated]'));
    assert.ok(String(res.rows[0].big).length < 1000);
  });
});
