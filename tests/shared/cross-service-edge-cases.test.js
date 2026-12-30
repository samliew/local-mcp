// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildDraftMacroFromAuditCalls,
  renderAutomationDashboardView,
} from '../../src/local-automation/dashboard-view.js';
import { CronScheduler } from '../../src/local-automation/scheduler.js';
import {
  WorkflowRunner,
  unwrapToolOutput,
  verifyWorkflowApprovalGrant,
} from '../../src/local-automation/workflow-runner.js';
import { WorkflowStore } from '../../src/local-automation/workflow-store.js';
import {
  McpFederationManager,
  buildMinimalStdioEnv,
  evaluateFederatedToolPolicy,
  isSelfFederationUrl,
  matchesToolGlob,
  resolveExecutablePath,
  sanitizeFederatedToolName,
  sanitizeUpstreamDescription,
  scrubMcpPayload,
} from '../../src/local-connector/mcp-federation.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import {
  describeDbTable,
  executeDbWrite,
  executeRedisDbCommand,
  explainDb,
  scanRedisDb,
  listDbSchemas,
  queryDb,
  sanitizeAndCapRows,
  testDbConnection,
} from '../../src/local-db/drivers/driver-manager.js';
import { resolveSafeDuckDbPath, validateDuckDbSqlPolicy } from '../../src/local-db/drivers/duckdb-driver.js';
import {
  MountSemanticIndex,
  chunkFileContent,
  classifyIndexableFile,
  computeMountHash,
  cosineSimilarity,
  parseVectorSidecar,
  serializeVectorSidecar,
} from '../../src/local-folder/semantic-index.js';
import { createMcpFederationTools } from '../../src/local-connector/mcp-federation-tools.js';
import {
  closeRedisPool,
  closeRedisPools,
  executeRedisCommand,
  scanRedisKeys,
  setRedisClientFactory,
  testRedisConnection,
} from '../../src/local-db/drivers/redis-driver.js';
import { runClientConfigCommand } from '../../src/shared/client-config-generator.js';
import { buildInitSettingsPatch, runInitWizard } from '../../src/shared/init-wizard.js';
import { DEFAULT_AUTOMATION_SETTINGS } from '../../src/shared/settings-store.js';

describe('v1.7 branch coverage — Automation Dashboard, WorkflowRunner, MCP Federation & Init Wizard', () => {
  it('renders Local Automation dashboard across all workflow, schedule, run, and read-only states', () => {
    const html = renderAutomationDashboardView({
      settings: {
        readOnlyMode: true,
        services: { automation: { ...DEFAULT_AUTOMATION_SETTINGS, enabled: true, readOnly: true } },
      },
      status: { serviceId: 'automation', name: 'Local Automation', enabled: true, state: 'running', readOnly: true },
      workflows: [
        {
          id: 'wf-ro',
          name: 'Single Step RO',
          description: 'Read-only workflow',
          enabled: true,
          exposeAsTool: true,
          stepCount: 1,
          writeStepCount: 0,
          schedule: { enabled: true, cron: '0 * * * *', timezone: 'UTC', allowUnattendedWrite: false },
        },
        {
          id: 'wf-wr',
          name: 'Multi Step Write',
          description: '',
          enabled: false,
          exposeAsTool: false,
          stepCount: 3,
          writeStepCount: 2,
          schedule: { enabled: false, cron: '*/15 * * * *', timezone: 'Australia/Perth', allowUnattendedWrite: true },
        },
        {
          id: 'wf-manual',
          name: '',
          enabled: true,
          exposeAsTool: false,
          stepCount: 2,
          writeStepCount: 0,
          schedule: null,
        },
      ],
      schedules: [
        {
          workflowId: 'wf-ro',
          workflowName: 'Single Step RO',
          cron: '0 * * * *',
          timezone: 'UTC',
          enabled: true,
          allowUnattendedWrite: false,
          nextRunAt: '2026-12-23T12:00:00Z',
          lastRunAt: '2026-12-23T11:00:00Z',
          lastStatus: 'completed',
        },
        {
          workflowId: 'wf-wr',
          workflowName: 'Multi Step Write',
          cron: '*/15 * * * *',
          timezone: 'Australia/Perth',
          enabled: false,
          allowUnattendedWrite: true,
          nextRunAt: null,
          lastRunAt: null,
          lastStatus: 'failed',
          lastError: 'Boom',
        },
      ],
      activeRuns: [
        {
          runId: 'run-live-1',
          workflowId: 'wf-ro',
          workflowName: 'Single Step RO',
          trigger: 'cron',
          status: 'running',
          startedAt: '2026-12-23T11:00:00Z',
          steps: [{ stepId: 's1', status: 'running' }],
        },
      ],
      recentRuns: [
        {
          runId: 'run-1',
          workflowId: 'wf-ro',
          workflowName: 'Single Step RO',
          trigger: 'manual',
          status: 'completed',
          startedAt: '2026-12-23T10:00:00Z',
          durationMs: 120,
          steps: [{ stepId: 's1', status: 'completed' }],
        },
        {
          runId: 'run-2',
          workflowId: 'wf-wr',
          workflowName: 'Multi Step Write',
          trigger: 'mcp',
          status: 'failed',
          startedAt: '2026-12-23T09:00:00Z',
          durationMs: 45,
          error: 'Step failed',
          steps: [{ stepId: 's1', status: 'failed' }],
        },
        {
          runId: 'run-3',
          workflowId: 'wf-manual',
          workflowName: 'wf-manual',
          trigger: 'rest',
          status: 'cancelled',
          startedAt: '2026-12-23T08:00:00Z',
          durationMs: 10,
          steps: [],
        },
      ],
      recentToolCalls: [
        { id: 'c1', service: 'folder', toolName: 'folder_list', argsSummary: '{"path":"."}' },
        { service: 'unknown_svc', toolName: 'custom_tool', argsSummary: '' },
      ],
      tools: [
        { name: 'automation_workflow_list', category: 'automation', readOnlyAllowed: true },
        { name: 'macro_wf-ro', category: 'macro', readOnlyAllowed: true },
      ],
      services: [{ serviceId: 'automation', name: 'Local Automation', enabled: true, state: 'running' }],
    });
    assert.ok(html.includes('wf-ro'));
    assert.ok(html.includes('wf-wr'));
    assert.ok(html.includes('run-live-1'));
    assert.ok(html.includes('failed'));

    const draft = buildDraftMacroFromAuditCalls(
      [
        { service: 'not-a-real-service', toolName: 'tool_a' },
        { service: 'db', toolName: 'db_query' },
      ],
      { name: '   ' }
    );
    assert.equal(draft.workflow.steps[0].service, 'folder');
    assert.equal(draft.workflow.name, 'Saved Audit Macro');
  });

  it('exercises WorkflowRunner conditional skip, retry, onError continue, and cron skipApproval grant', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmcp-wf-br-'));
    try {
      const store = new WorkflowStore({ dataDir: tmpDir });
      const approvalQueue = new ApprovalQueue();
      let retryAttempts = 0;
      let grantSeen = false;

      const runner = new WorkflowRunner({
        workflowStore: store,
        approvalQueue,
        dispatchTool: async (_svc, tool, _args, opts) => {
          if (opts.grantToken && verifyWorkflowApprovalGrant(opts.grantToken, opts.workflowRunId, opts.stepId)) {
            approvalQueue.runWithWorkflowGrant({ runId: opts.workflowRunId, stepId: opts.stepId }, async () => true);
            grantSeen = true;
          }
          if (tool === 'flaky_tool') {
            retryAttempts += 1;
            if (retryAttempts === 1) throw new Error('transient error');
            return { content: [{ type: 'text', text: '{"ok":true}' }] };
          }
          if (tool === 'always_fail') {
            throw new Error('non-fatal failure');
          }
          return { content: [{ type: 'text', text: '{"val":42}' }] };
        },
        inspectTool: (_svc, tool) => ({
          isReadOnly: tool !== 'write_tool',
          requiredScope: tool === 'write_tool' ? 'folder:write' : 'folder:read',
          isFederatedUntrusted: false,
        }),
      });

      const wf = store.upsert({
        id: 'branch-wf',
        name: 'Branch WF',
        schedule: { enabled: true, cron: '0 * * * *', timezone: 'UTC', allowUnattendedWrite: true },
        inputs: {
          runOptional: { type: 'boolean', default: false },
        },
        steps: [
          { id: 's1', service: 'folder', tool: 'flaky_tool', retries: 1, readOnlyHint: true },
          {
            id: 's2',
            service: 'folder',
            tool: 'skipped_tool',
            dependsOn: ['s1'],
            when: 'inputs.runOptional',
            readOnlyHint: true,
          },
          {
            id: 's3',
            service: 'folder',
            tool: 'always_fail',
            dependsOn: ['s1'],
            onError: 'continue',
            readOnlyHint: true,
          },
          {
            id: 's4',
            service: 'folder',
            tool: 'write_tool',
            dependsOn: ['s3'],
          },
        ],
      });

      const dry = runner.dryRun(wf, {});
      assert.equal(dry.layers.length >= 2, true);

      const rec = await runner.run(wf, {
        trigger: 'cron',
        callerScopes: ['folder:read', 'folder:write'],
        skipApproval: true,
      });
      assert.equal(rec.status, 'completed');
      assert.equal(rec.steps.s4?.ok, true);
      assert.equal(retryAttempts, 2);
      assert.equal(grantSeen, true);
      assert.equal(rec.steps.s2?.skipped, true);
      assert.equal(rec.steps.s3?.ok, false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('exercises MCP federation pure helper edge cases and init-wizard exposure/provider combinations', () => {
    assert.equal(sanitizeFederatedToolName('', ''), 'mcp_srv_tool');
    const longName = sanitizeFederatedToolName(
      'very_long_prefix_name',
      'extremely_long_upstream_tool_name_exceeding_limit'
    );
    assert.ok(longName.length <= 64);

    assert.equal(matchesToolGlob('list_issues', ''), false);
    assert.equal(matchesToolGlob('list_issues', '*'), true);
    assert.equal(matchesToolGlob('get_1', 'get_?'), true);
    assert.equal(matchesToolGlob('get_12', 'get_?'), false);

    const connBase = /** @type {any} */ ({
      blockedTools: ['delete_*'],
      allowedTools: ['list_*', 'get_*'],
      readOnlyTools: ['list_*'],
      trustUpstreamAnnotations: true,
    });
    assert.deepEqual(evaluateFederatedToolPolicy(connBase, 'delete_repo', null), {
      allowed: false,
      effectiveReadOnly: false,
    });
    assert.deepEqual(evaluateFederatedToolPolicy(connBase, 'create_repo', null), {
      allowed: false,
      effectiveReadOnly: false,
    });
    assert.deepEqual(evaluateFederatedToolPolicy(connBase, 'list_repos', null), {
      allowed: true,
      effectiveReadOnly: true,
    });
    assert.deepEqual(evaluateFederatedToolPolicy(connBase, 'get_repo', { readOnlyHint: true }), {
      allowed: true,
      effectiveReadOnly: true,
    });

    assert.throws(() => resolveExecutablePath(''), /empty/);
    assert.throws(() => resolveExecutablePath('node; rm -rf /'), /metacharacters/);
    const winRes = resolveExecutablePath('mytool', {
      platform: 'win32',
      env: { PATH: 'C:\\bin', PATHEXT: '.EXE;.CMD' },
      existsSyncFn: (p) => p.endsWith('mytool.CMD') || p.endsWith('mytool.cmd'),
    });
    assert.ok(winRes.toLowerCase().endsWith('mytool.cmd'));

    const env = buildMinimalStdioEnv({ CUSTOM_KEY: 'abc' }, { PATH: '/usr/bin', SECRET_LEAK: 'nope' });
    assert.equal(env.PATH, '/usr/bin');
    assert.equal(env.CUSTOM_KEY, 'abc');
    assert.equal(env.SECRET_LEAK, undefined);

    assert.equal(isSelfFederationUrl('http://127.0.0.1:4100/mcp', [4100]), true);
    assert.equal(isSelfFederationUrl('https://api.example.com/mcp', [4100]), false);
    assert.equal(isSelfFederationUrl('not a url', [4100]), true);

    assert.equal(sanitizeUpstreamDescription(''), '');
    assert.ok(sanitizeUpstreamDescription('x'.repeat(700)).length <= 503);

    const scrubbed = scrubMcpPayload({ text: 'ok', big: 'a'.repeat(500) }, ['secret-val']);
    assert.ok(scrubbed !== null);

    // Init wizard exposure & provider combinations
    for (const exposureMode of /** @type {const} */ (['local-only', 'tailscale-funnel', 'cloudflare-tunnel'])) {
      for (const llmProvider of /** @type {const} */ (['auto', 'ollama', 'lmstudio', 'none'])) {
        const patch = buildInitSettingsPatch({
          enabledServices: ['browser', 'folder', 'automation'],
          mountPaths: [],
          readOnlyMode: false,
          exposureMode,
          llmProvider,
          existingServices: {},
          reset: false,
        });
        assert.ok(patch && typeof patch === 'object');
      }
    }
  });

  it('exercises driver-manager, DuckDB policy, and semantic-index helper branches', async () => {
    // sanitizeAndCapRows byte truncation + redaction + Buffer/BigInt/Date handling
    const capped = sanitizeAndCapRows(
      ['id', 'secret', 'payload', 'ts', 'big'],
      [
        { id: 1, secret: 's1', payload: Buffer.from('abc'), ts: new Date('2026-01-01T00:00:00Z'), big: 10n },
        { id: 2, secret: 's2', payload: 'x'.repeat(500), ts: null, big: 20n },
        { id: 3, secret: 's3', payload: 'y'.repeat(500), ts: null, big: 30n },
      ],
      ['secret'],
      false,
      300
    );
    assert.equal(capped.truncated, true);
    assert.equal(capped.rows[0].secret, '[REDACTED]');
    assert.equal(capped.rows[0].big, '10');

    // Redis and unsupported driver dispatch rejections
    const redisConn = /** @type {any} */ ({ id: 'r1', driver: 'redis', blockedTables: [], allowWrites: true });
    const badConn = /** @type {any} */ ({
      id: 'b1',
      driver: 'oracle',
      blockedTables: ['secret_tbl'],
      allowWrites: true,
    });
    await assert.rejects(() => testDbConnection(badConn), /Unsupported driver/);
    await assert.rejects(() => listDbSchemas(redisConn), /Redis connections/);
    await assert.rejects(() => listDbSchemas(badConn), /Unsupported driver/);
    await assert.rejects(() => describeDbTable(badConn, 'secret_tbl'), /blockedTables/);
    await assert.rejects(() => describeDbTable(redisConn, 'users'), /Redis connections/);
    await assert.rejects(() => describeDbTable(badConn, 'users'), /Unsupported driver/);
    await assert.rejects(() => queryDb(redisConn, 'SELECT 1'), /Redis connections/);
    await assert.rejects(() => queryDb(badConn, 'SELECT 1'), /Unsupported driver/);
    await assert.rejects(() => explainDb(redisConn, 'SELECT 1'), /Redis connections/);
    await assert.rejects(() => explainDb(badConn, 'SELECT 1'), /Unsupported driver/);
    await assert.rejects(() => executeDbWrite(redisConn, 'INSERT INTO t VALUES (1)'), /Redis connections/);
    await assert.rejects(() => executeDbWrite(badConn, 'INSERT INTO t VALUES (1)'), /Unsupported driver/);

    // DuckDB policy & path guard branches
    for (const sql of [
      "SELECT * FROM parquet_metadata('/tmp/a.parquet')",
      'SELECT * FROM duckdb_secrets()',
      "SELECT * FROM which_secret('x', 's3')",
      "SELECT * FROM sqlite_attach('/tmp/a.db')",
      "SELECT * FROM iceberg_scan('/tmp/i')",
      "SELECT * FROM delta_scan('/tmp/d')",
      "SELECT * FROM sniff_csv('/tmp/a.csv')",
    ]) {
      assert.throws(
        () => validateDuckDbSqlPolicy(sql, { allowMountedFiles: true, mountedRoots: ['/tmp'] }),
        /blocked/i
      );
    }
    assert.throws(
      () => validateDuckDbSqlPolicy("SELECT * FROM read_json_auto('/tmp/a.json')", { allowMountedFiles: false }),
      /Mounted file functions.*disabled/i
    );
    assert.throws(() => resolveSafeDuckDbPath(''), /missing filePath/i);
    assert.throws(() => resolveSafeDuckDbPath('bad\0path.duckdb'), /forbidden control characters/i);

    // Semantic index pure helpers
    assert.equal(classifyIndexableFile('Dockerfile'), 'text');
    assert.equal(classifyIndexableFile('Makefile'), 'text');
    assert.equal(classifyIndexableFile('README'), 'text');
    assert.equal(classifyIndexableFile('LICENSE'), 'text');
    assert.equal(classifyIndexableFile('notes.md'), 'text');
    assert.equal(classifyIndexableFile('report.pdf'), 'doc');
    assert.equal(classifyIndexableFile('archive.bin'), null);
    assert.equal(computeMountHash('/tmp/a').length, 16);

    assert.deepEqual(chunkFileContent('m', 'empty.md', '   ', 100), []);
    const md = ['# Intro', 'alpha '.repeat(40), '## Details', 'beta '.repeat(40), '### Deep', 'gamma '.repeat(40)].join(
      '\n'
    );
    const chunks = chunkFileContent('m', 'doc.md', md, 100, { targetChars: 150, overlapChars: 30, maxChunks: 5 });
    assert.ok(chunks.length >= 2 && chunks.length <= 5);
    const singleLong = chunkFileContent('m', 'code.js', 'const x = "' + 'z'.repeat(400) + '";', 100, {
      targetChars: 150,
    });
    assert.equal(singleLong.length, 1);
  });

  it('exercises MCP federation tool policy, dynamic scopes, rate-limit, and TOCTOU branches', async () => {
    /** @type {Record<string, any>} */
    const conns = {
      ok: {
        id: 'ok',
        name: 'OK MCP',
        kind: 'mcp-http',
        enabled: true,
        readOnly: false,
        requireApproval: 'writes',
        rateLimitPerMin: 5,
        allowedTools: [],
        blockedTools: ['blocked_*'],
      },
      off: {
        id: 'off',
        name: 'Disabled MCP',
        kind: 'mcp-http',
        enabled: false,
        readOnly: false,
        requireApproval: 'off',
      },
    };
    let globalReadOnly = false;
    let rateAllowed = true;
    /** @type {Array<{ upstreamName: string, effectiveReadOnly: boolean, upstreamAnnotations?: any }>} */
    const discovered = [
      { upstreamName: 'get_item', effectiveReadOnly: true, upstreamAnnotations: { readOnlyHint: true } },
      { upstreamName: 'create_item', effectiveReadOnly: false, upstreamAnnotations: { readOnlyHint: false } },
      { upstreamName: 'blocked_op', effectiveReadOnly: true, upstreamAnnotations: { readOnlyHint: true } },
    ];
    /** @type {(() => void) | null} */
    let onApprovalHook = null;

    const tools = createMcpFederationTools({
      getStore: () => /** @type {any} */ ({ get: (/** @type {string} */ id) => conns[id] ?? null }),
      getFederation: () =>
        /** @type {any} */ ({
          getStatus: () => [{ connectionId: 'ok', status: 'connected', tools: [], stderrTail: [] }],
          getDiscoveredTools: (/** @type {string} */ id) => (id === 'ok' ? discovered : []),
          refreshTools: async () => discovered,
          sanitizeArgsForAudit: (/** @type {unknown} */ a) => a,
          callTool: async () => ({ content: [{ type: 'text', text: 'done' }] }),
        }),
      getRateLimiter: () => /** @type {any} */ ({ consume: () => ({ allowed: rateAllowed }) }),
      isEffectiveReadOnly: () => globalReadOnly,
      requireApproval: async () => {
        if (onApprovalHook) onApprovalHook();
      },
    });
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    const localCtx = { isLocalhost: true };

    // connector_mcp_inspect not found
    await assert.rejects(
      () => byName.connector_mcp_inspect.handler({ connectionId: 'missing' }, localCtx),
      /not found/
    );

    // Dynamic scope checks on connector_mcp_call
    await assert.rejects(
      () =>
        byName.connector_mcp_call.handler(
          { connectionId: 'ok', toolName: 'get_item', arguments: {} },
          { isLocalhost: true, authContext: { scopes: ['folder:read'] } }
        ),
      /connector:read/
    );
    await assert.rejects(
      () =>
        byName.connector_mcp_call.handler(
          { connectionId: 'ok', toolName: 'create_item', arguments: {} },
          { isLocalhost: true, authContext: { scopes: ['connector:read'] } }
        ),
      /connector:write/
    );

    // Missing / disabled / blocked / rate-limited
    await assert.rejects(
      () => byName.connector_mcp_call.handler({ connectionId: 'nope', toolName: 'get_item' }, localCtx),
      /not found/
    );
    await assert.rejects(
      () => byName.connector_mcp_call.handler({ connectionId: 'off', toolName: 'get_item' }, localCtx),
      /disabled/
    );
    await assert.rejects(
      () => byName.connector_mcp_call.handler({ connectionId: 'ok', toolName: 'blocked_op' }, localCtx),
      /blocked/
    );
    rateAllowed = false;
    await assert.rejects(
      () => byName.connector_mcp_call.handler({ connectionId: 'ok', toolName: 'get_item' }, localCtx),
      /Rate limit/
    );
    rateAllowed = true;

    // Post-approval TOCTOU: disabled during approval
    onApprovalHook = () => {
      conns.ok.enabled = false;
    };
    await assert.rejects(
      () => byName.connector_mcp_call.handler({ connectionId: 'ok', toolName: 'create_item' }, localCtx),
      /disabled while awaiting approval/
    );
    conns.ok.enabled = true;

    // Post-approval TOCTOU: blocked during approval
    onApprovalHook = () => {
      conns.ok.blockedTools = ['create_*'];
    };
    await assert.rejects(
      () => byName.connector_mcp_call.handler({ connectionId: 'ok', toolName: 'create_item' }, localCtx),
      /blocked by policy while awaiting approval/
    );
    conns.ok.blockedTools = ['blocked_*'];

    // Post-approval TOCTOU: Read-Only enabled during approval
    onApprovalHook = () => {
      globalReadOnly = true;
    };
    await assert.rejects(
      () => byName.connector_mcp_call.handler({ connectionId: 'ok', toolName: 'create_item' }, localCtx),
      /Read-Only Mode was enabled while awaiting approval/
    );
    globalReadOnly = false;
    onApprovalHook = null;
  });

  it('exercises Redis driver error, truncation, pool teardown, and SCAN branches', async () => {
    let pingReply = 'NOPE';
    const infoThrows = true;
    let scanReply = /** @type {any} */ ('bad');
    let getReply = /** @type {any} */ ('x'.repeat(70000));
    let quitThrows = false;
    let hasQuit = true;
    let connected = false;

    setRedisClientFactory(() => ({
      status: 'wait',
      on: (/** @type {string} */ _evt, /** @type {(err: Error) => void} */ cb) => {
        // Trigger error listener to ensure it is a no-op
        if (typeof cb === 'function') cb(new Error('transient'));
      },
      connect: async () => {
        connected = true;
      },
      call: async (/** @type {string} */ cmd) => {
        if (cmd === 'PING') return pingReply;
        if (cmd === 'INFO') {
          if (infoThrows) throw new Error('ACL restricted');
          return 'redis_version:7.2.0';
        }
        if (cmd === 'SCAN') return scanReply;
        return getReply;
      },
      ...(hasQuit
        ? {
            quit: async () => {
              if (quitThrows) throw new Error('quit failed');
            },
          }
        : {}),
      disconnect: () => {},
    }));

    try {
      const conn = /** @type {any} */ ({
        id: 'redis-branch',
        driver: 'redis',
        host: '127.0.0.1',
        port: 6379,
        secrets: { connectionString: 'redis://127.0.0.1:6379/0' },
        blockedKeyPrefixes: ['secret:'],
      });

      await assert.rejects(() => testRedisConnection(conn), /Unexpected Redis PING/);
      assert.equal(connected, true);

      pingReply = 'PONG';
      const ok = await testRedisConnection(conn);
      assert.equal(ok.ok, true);
      assert.equal(ok.version, 'Redis');

      // SCAN control characters, bad reply, and maxKeys truncation
      await assert.rejects(() => scanRedisKeys(conn, { match: 'bad\npattern' }), /control characters/);
      await assert.rejects(() => scanRedisKeys(conn, { match: '*' }), /Unexpected Redis SCAN/);
      scanReply = ['5', ['secret:1', 'a', 'a', 'b', 'c']];
      const scanned = await scanRedisKeys(conn, { maxKeys: 2 });
      assert.equal(scanned.truncated, true);
      assert.equal(scanned.filteredCount, 1);
      assert.deepEqual(scanned.keys, ['a', 'b']);

      // Blocked & unsupported commands
      await assert.rejects(() => executeRedisCommand(conn, 'FLUSHALL'), /permanently blocked/);
      await assert.rejects(() => executeRedisCommand(conn, 'NOTACMD'), /not in the Local DB allowlist/);

      // Output capping: large string, large array, large object
      const strRes = await executeRedisCommand(conn, 'GET', ['big']);
      assert.equal(strRes.truncated, true);

      getReply = Array.from({ length: 200 }, (_, i) => `${i}:${'v'.repeat(500)}`);
      const arrRes = await executeRedisCommand(conn, 'LRANGE', ['list', '0', '-1']);
      assert.equal(arrRes.truncated, true);

      getReply = { blob: 'z'.repeat(70000) };
      const objRes = await executeRedisCommand(conn, 'HGETALL', ['hash']);
      assert.equal(objRes.truncated, true);

      // Pool teardown when quit throws and when quit is absent
      quitThrows = true;
      await closeRedisPool('redis-branch');
      quitThrows = false;
      hasQuit = false;
      await testRedisConnection(conn);
      await closeRedisPools();
    } finally {
      setRedisClientFactory(null);
    }
  });

  it('exercises init-wizard unsafe mount rejection and interactive cancel branches', async () => {
    assert.throws(
      () =>
        buildInitSettingsPatch({
          enabledServices: ['folder'],
          mountPaths: [os.homedir()],
          readOnlyMode: false,
          exposureMode: 'local-only',
        }),
      /Unsafe mount path/
    );

    const CANCEL = Symbol('cancel');
    const baseEnv = {
      nodeVersion: 'v22.0.0',
      tailscaleAvailable: false,
      cloudflaredAvailable: false,
      ollamaRunning: false,
      lmStudioRunning: true,
      meshcentralInstalled: false,
      mdmInstalled: false,
    };
    const fakeStore = { load: async () => ({}), update: async () => ({}) };

    const makePrompt = (/** @type {Record<string, unknown>} */ overrides) =>
      /** @type {any} */ ({
        intro: () => {},
        note: () => {},
        cancel: () => {},
        outro: () => {},
        isCancel: (/** @type {unknown} */ v) => v === CANCEL,
        multiselect: async () => ['folder'],
        text: async (/** @type {{ validate?: (s: string) => unknown }} */ opts) => {
          opts.validate?.('');
          opts.validate?.(os.homedir());
          opts.validate?.(path.join(os.tmpdir(), 'local-mcp-init-ok'));
          return path.join(os.tmpdir(), 'local-mcp-init-ok');
        },
        confirm: async () => false,
        select: async () => 'local-only',
        ...overrides,
      });

    for (const override of [
      { text: async () => CANCEL },
      { confirm: async () => CANCEL },
      { select: async () => CANCEL },
      {
        select: (() => {
          let n = 0;
          return async () => (++n === 1 ? 'local-only' : CANCEL);
        })(),
      },
    ]) {
      const res = await runInitWizard({
        config: {},
        settingsStore: fakeStore,
        isTTY: true,
        detectEnvFn: async () => baseEnv,
        promptApi: makePrompt(override),
      });
      assert.equal(res.cancelled, true);
    }

    const done = await runInitWizard({
      config: {},
      settingsStore: fakeStore,
      isTTY: true,
      detectEnvFn: async () => baseEnv,
      promptApi: makePrompt({}),
    });
    assert.equal(done.ok, true);
  });

  it('exercises WorkflowRunner helpers, WorkflowStore edge cases, and CronScheduler branches', async () => {
    // unwrapToolOutput branches
    assert.equal(unwrapToolOutput(null), null);
    assert.equal(unwrapToolOutput(42), 42);
    assert.deepEqual(unwrapToolOutput({ structuredContent: { a: 1 } }), { a: 1 });
    assert.equal(unwrapToolOutput({ content: [{ type: 'text', text: 'plain-text-not-json' }] }), 'plain-text-not-json');
    const rawObj = { other: true };
    assert.equal(unwrapToolOutput(rawObj), rawObj);

    // verifyWorkflowApprovalGrant negative branches
    assert.equal(verifyWorkflowApprovalGrant(null, 'r1', 's1'), false);
    assert.equal(verifyWorkflowApprovalGrant({}, 'r1', 's1'), false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmcp-sched-br-'));
    try {
      const store = new WorkflowStore({ dataDir: tmpDir });
      assert.equal(store.get('missing'), null);
      assert.equal(store.delete('missing'), false);
      assert.deepEqual(store.listRuns({ workflowId: 'missing' }), []);

      const runnerNoInspect = new WorkflowRunner({
        workflowStore: store,
        dispatchTool: async () => ({ content: [{ type: 'text', text: '{"ok":true}' }] }),
      });
      assert.equal(
        runnerNoInspect.classifyStep(/** @type {any} */ ({ id: 'a', service: 'connector', tool: 'mcp_gh_create' }))
          .isFederatedUntrusted,
        true
      );
      assert.equal(
        runnerNoInspect.classifyStep(
          /** @type {any} */ ({ id: 'b', service: 'folder', tool: 'read_file', readOnlyHint: true })
        ).isReadOnly,
        true
      );
      assert.equal(runnerNoInspect.cancelRun('no-such-run'), false);
      runnerNoInspect.cancelAll();

      const runnerWithInspect = new WorkflowRunner({
        workflowStore: store,
        dispatchTool: async () => ({ content: [{ type: 'text', text: '{"ok":true}' }] }),
        inspectTool: (_svc, tool) =>
          tool === 'fed' ? { isReadOnly: true, requiredScope: 'connector:read', isFederatedUntrusted: true } : null,
      });
      assert.equal(
        runnerWithInspect.classifyStep(/** @type {any} */ ({ id: 'c', service: 'connector', tool: 'fed' })).isReadOnly,
        false
      );
      assert.equal(
        runnerWithInspect.classifyStep(/** @type {any} */ ({ id: 'd', service: 'folder', tool: 'unknown_tool' }))
          .isReadOnly,
        false
      );

      // Scheduler branches: disabled schedule, invalid cron, valid cron, stop/start
      store.upsert({
        id: 'wf-sched-ok',
        name: 'Valid Cron',
        enabled: true,
        schedule: { enabled: true, cron: '*/5 * * * *', timezone: 'UTC', allowUnattendedWrite: false },
        steps: [{ id: 's1', service: 'folder', tool: 'list_mounts', readOnlyHint: true }],
      });
      store.upsert({
        id: 'wf-sched-off',
        name: 'Disabled Cron',
        enabled: true,
        schedule: { enabled: false, cron: '*/5 * * * *', timezone: 'UTC', allowUnattendedWrite: false },
        steps: [{ id: 's1', service: 'folder', tool: 'list_mounts', readOnlyHint: true }],
      });
      const scheduler = new CronScheduler({
        workflowStore: store,
        workflowRunner: runnerNoInspect,
        dataDir: tmpDir,
        isReadOnly: () => false,
      });
      scheduler.start();
      const list = scheduler.listSchedules();
      assert.ok(list.length >= 1);
      scheduler.stop();

      assert.equal(store.delete('wf-sched-off'), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('exercises Automation dashboard empty/active/stopped states and WorkflowRunner cancellation branches', async () => {
    // Empty / default fallbacks in renderAutomationDashboardView
    const emptyHtml = renderAutomationDashboardView(/** @type {any} */ ({}));
    assert.ok(emptyHtml.includes('Local Automation'));

    const stoppedHtml = renderAutomationDashboardView({
      settings: { readOnlyMode: false, services: { automation: { enabled: false, readOnly: false } } },
      status: { serviceId: 'automation', name: 'Local Automation', enabled: false, state: 'stopped', readOnly: false },
      workflows: [],
      schedules: [],
      recentRuns: [
        {
          runId: 'r-run',
          workflowId: 'wf-1',
          workflowName: 'Running WF',
          trigger: 'manual',
          status: 'running',
          startedAt: '2026-12-23T00:00:00Z',
          finishedAt: null,
          durationMs: 0,
          steps: {},
          error: null,
        },
        {
          runId: 'r-can',
          workflowId: 'wf-2',
          workflowName: 'Cancelled WF',
          trigger: 'rest',
          status: 'cancelled',
          startedAt: '2026-12-23T00:00:00Z',
          finishedAt: '2026-12-23T00:00:02Z',
          durationMs: 2000,
          steps: {},
          error: 'Cancelled by operator',
        },
      ],
      activeRuns: [
        {
          runId: 'r-run',
          workflowId: 'wf-1',
          workflowName: 'Running WF',
          trigger: 'manual',
          startedAt: '2026-12-23T00:00:00Z',
        },
      ],
    });
    assert.ok(stoppedHtml.includes('Cancelled WF'));
    assert.ok(stoppedHtml.includes('Running WF'));

    // buildDraftMacroFromAuditCalls edge cases
    assert.throws(() => buildDraftMacroFromAuditCalls([]), /at least 2/i);
    const draft = buildDraftMacroFromAuditCalls([
      { service: 'folder', toolName: 'read_file', argsSummary: '{"path":"a.txt"}' },
      { toolName: 'bad_no_dot', argsSummary: '{}' },
      { service: 'browser', toolName: 'navigate', argsSummary: '{"url":"https://example.com"}' },
    ]);
    assert.ok(draft.workflow.steps.length >= 1);

    // WorkflowRunner read-only target, pre-aborted signal, listActiveRuns, cancelRun, cancelAll
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmcp-wr-can-'));
    try {
      const store = new WorkflowStore({ dataDir: tmpDir });
      const wfWrite = store.upsert({
        id: 'wf-ro-target',
        name: 'RO Target',
        steps: [{ id: 'w1', service: 'folder', tool: 'write_file', readOnlyHint: false }],
      });
      const roRunner = new WorkflowRunner({
        workflowStore: store,
        isReadOnly: (svc) => svc === 'folder',
        dispatchTool: async () => ({ content: [{ type: 'text', text: '{}' }] }),
      });
      await assert.rejects(
        () => roRunner.run(wfWrite, { callerScopes: ['folder:write'], skipApproval: true }),
        /Read-Only Mode/
      );

      // Pre-aborted signal
      const preAborted = new AbortController();
      preAborted.abort(new Error('already aborted'));
      const wfRead = store.upsert({
        id: 'wf-read-slow',
        name: 'Slow Read',
        steps: [{ id: 'r1', service: 'folder', tool: 'slow_read', readOnlyHint: true }],
      });
      const abortRunner = new WorkflowRunner({
        workflowStore: store,
        dispatchTool: async (_s, _t, _a, opts) => {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 2000);
            opts.signal?.addEventListener('abort', () => {
              clearTimeout(timer);
              reject(new Error('aborted'));
            });
          });
          return { content: [{ type: 'text', text: '{}' }] };
        },
      });
      const abortedRec = await abortRunner.run(wfRead, {
        callerScopes: ['folder:read'],
        signal: preAborted.signal,
      });
      assert.equal(abortedRec.status, 'cancelled');

      // Active run listing & cancelRun
      const runPromise = abortRunner.run(wfRead, { callerScopes: ['folder:read'] });
      await new Promise((r) => setTimeout(r, 25));
      const active = abortRunner.getActiveRuns();
      assert.equal(active.length, 1);
      assert.equal(abortRunner.cancelRun(active[0].runId), true);
      const cancelledRec = await runPromise;
      assert.equal(cancelledRec.status, 'cancelled');

      // Active run cancelAll
      const runPromise2 = abortRunner.run(wfRead, { callerScopes: ['folder:read'] });
      await new Promise((r) => setTimeout(r, 25));
      abortRunner.cancelAll();
      const cancelledRec2 = await runPromise2;
      assert.equal(cancelledRec2.status, 'cancelled');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('exercises WorkflowStore fallbacks, WorkflowRunner audit/TOCTOU, and DuckDB path/SQL guards', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmcp-wfs-ddb-'));
    try {
      // WorkflowStore updateSchedule + failing auditStore fallback
      const throwingAudit = /** @type {any} */ ({
        saveWorkflowRun: () => {
          throw new Error('sqlite unavailable');
        },
        listWorkflowRuns: () => {
          throw new Error('sqlite unavailable');
        },
      });
      const store = new WorkflowStore({ dataDir: tmpDir, auditStore: throwingAudit });
      assert.throws(() => store.updateSchedule('missing', { enabled: true }), /not found/);
      store.upsert({
        id: 'wf-nosched',
        name: 'No Schedule',
        steps: [{ id: 's1', service: 'folder', tool: 'list_mounts', readOnlyHint: true }],
      });
      assert.throws(() => store.updateSchedule('wf-nosched', { enabled: true }), /no schedule/);
      store.upsert({
        id: 'wf-sched',
        name: 'With Schedule',
        schedule: { enabled: false, cron: '0 * * * *', timezone: 'UTC', allowUnattendedWrite: false },
        steps: [{ id: 's1', service: 'folder', tool: 'list_mounts', readOnlyHint: true }],
      });
      const toggled = store.updateSchedule('wf-sched', { enabled: true, allowUnattendedWrite: true });
      assert.equal(toggled.schedule?.enabled, true);
      assert.equal(toggled.schedule?.allowUnattendedWrite, true);

      store.recordRun({
        runId: 'r-mem-1',
        workflowId: 'wf-sched',
        workflowName: 'With Schedule',
        trigger: 'manual',
        status: 'completed',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 10,
        steps: {},
        error: null,
      });
      assert.equal(store.listRuns({ workflowId: 'wf-sched', limit: 5 }).length, 1);

      // WorkflowRunner with auditLog + mid-run Read-Only activation before write step
      /** @type {Array<Record<string, unknown>>} */
      const auditEvents = [];
      let roActive = false;
      const toctouWf = store.upsert({
        id: 'wf-toctou',
        name: 'TOCTOU WF',
        steps: [
          { id: 'r1', service: 'folder', tool: 'read_step', readOnlyHint: true },
          { id: 'w1', service: 'folder', tool: 'write_step', dependsOn: ['r1'], readOnlyHint: false },
        ],
      });
      const runner = new WorkflowRunner({
        workflowStore: store,
        isReadOnly: () => roActive,
        auditLog: /** @type {any} */ ({
          record: (/** @type {Record<string, unknown>} */ evt) => {
            auditEvents.push(evt);
          },
        }),
        dispatchTool: async (_svc, tool) => {
          if (tool === 'read_step') {
            roActive = true;
            return { content: [{ type: 'text', text: '{"ok":true}' }] };
          }
          return { content: [{ type: 'text', text: '{}' }] };
        },
      });
      const rec = await runner.run(toctouWf, { callerScopes: ['folder:read', 'folder:write'], skipApproval: true });
      assert.equal(rec.status, 'failed');
      assert.ok(String(rec.error || '').includes('Read-Only Mode'));
      assert.ok(auditEvents.length >= 1);

      // DuckDB resolveSafeDuckDbPath branches
      assert.throws(() => resolveSafeDuckDbPath(':memory:'), /In-memory/);
      assert.throws(() => resolveSafeDuckDbPath(tmpDir), /not a regular file/);
      assert.throws(
        () => resolveSafeDuckDbPath(path.join(tmpDir, 'missing.duckdb'), { mustExist: true }),
        /does not exist/
      );
      assert.throws(() => resolveSafeDuckDbPath(path.join(tmpDir, '.env')), /SecretGuard/);
      assert.ok(resolveSafeDuckDbPath(path.join(tmpDir, 'ok.duckdb')).endsWith('ok.duckdb'));

      // DuckDB validateDuckDbSqlPolicy branches
      assert.throws(() => validateDuckDbSqlPolicy("SELECT * FROM GLOB('*')"), /GLOB/);
      assert.throws(
        () =>
          validateDuckDbSqlPolicy("SELECT * FROM read_parquet('/tmp/a.parquet')", {
            allowMountedFiles: true,
            mountedRoots: [],
          }),
        /at least one Local Folder mount/
      );
      assert.throws(
        () =>
          validateDuckDbSqlPolicy("SELECT * FROM read_csv_auto('https://example.com/a.csv')", {
            allowMountedFiles: true,
            mountedRoots: [tmpDir],
          }),
        /remote URLs/
      );
      assert.throws(
        () =>
          validateDuckDbSqlPolicy(`SELECT * FROM read_csv_auto('${path.join(tmpDir, '.env').replace(/\\/g, '/')}')`, {
            allowMountedFiles: true,
            mountedRoots: [tmpDir],
          }),
        /SecretGuard/
      );
      assert.throws(
        () =>
          validateDuckDbSqlPolicy("SELECT * FROM read_csv_auto('/outside/secret.csv')", {
            allowMountedFiles: true,
            mountedRoots: [tmpDir],
          }),
        /outside configured/
      );
      assert.throws(
        () =>
          validateDuckDbSqlPolicy("SELECT * FROM read_csv_auto('/tmp/a*.csv')", {
            allowMountedFiles: true,
            mountedRoots: [tmpDir],
          }),
        /wildcards/
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('exercises McpFederationManager auth/fetch guards and driver-manager validation branches', async () => {
    // driver-manager remaining guard branches
    const sqliteConn = /** @type {any} */ ({
      id: 'c-sqlite',
      driver: 'sqlite',
      allowWrites: true,
    });
    await assert.rejects(() => explainDb(sqliteConn, 'DELETE FROM t'), /read-only|SELECT/i);
    await assert.rejects(() => executeDbWrite(sqliteConn, '   '), /empty/i);
    await assert.rejects(() => scanRedisDb(sqliteConn), /not redis/i);
    await assert.rejects(() => executeRedisDbCommand(sqliteConn, 'GET', ['k']), /not redis/i);

    // McpFederationManager _buildAuthHeaders branches
    const mgr = new McpFederationManager(
      /** @type {any} */ ({
        oauthManager: { getAccessToken: async () => 'oauth-tok-1' },
        getBlockedLocalPorts: () => new Set([9100]),
        lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
        fetchFn: async (/** @type {any} */ _url, /** @type {any} */ init) => {
          return new Response(JSON.stringify({ headers: init?.headers ?? {} }), { status: 200 });
        },
      })
    );

    const bearerHeaders = await mgr._buildAuthHeaders(
      /** @type {any} */ ({
        id: 'b',
        defaultHeaders: { 'X-Custom': '1' },
        auth: { type: 'bearer' },
        secrets: { apiKey: 'sec-b' },
      })
    );
    assert.equal(bearerHeaders.Authorization, 'Bearer sec-b');
    assert.equal(bearerHeaders['X-Custom'], '1');

    const basicHeaders = await mgr._buildAuthHeaders(
      /** @type {any} */ ({
        id: 'ba',
        auth: { type: 'basic' },
        secrets: { username: 'u', password: 'p' },
      })
    );
    assert.ok(basicHeaders.Authorization?.startsWith('Basic '));

    const apiKeyHeaders = await mgr._buildAuthHeaders(
      /** @type {any} */ ({
        id: 'ak',
        auth: { type: 'apiKey', apiKey: { in: 'header', name: 'X-Token', prefix: 'Token' } },
        secrets: { apiKey: 'abc' },
      })
    );
    assert.equal(apiKeyHeaders['X-Token'], 'Token abc');

    const oauthHeaders = await mgr._buildAuthHeaders(
      /** @type {any} */ ({
        id: 'oa',
        auth: { type: 'oauth2' },
        secrets: {},
      })
    );
    assert.equal(oauthHeaders.Authorization, 'Bearer oauth-tok-1');

    const mgrNoOauth = new McpFederationManager(/** @type {any} */ ({}));
    const oauthFallbackHeaders = await mgrNoOauth._buildAuthHeaders(
      /** @type {any} */ ({
        id: 'oa2',
        auth: { type: 'oauth2' },
        secrets: { accessToken: 'fallback-tok' },
      })
    );
    assert.equal(oauthFallbackHeaders.Authorization, 'Bearer fallback-tok');

    // McpFederationManager _createGuardedFetch branches
    const guardedFetch = mgr._createGuardedFetch(
      /** @type {any} */ ({
        id: 'gf',
        baseUrl: 'https://api.example.com',
        allowPrivate: false,
        auth: { type: 'apiKey', apiKey: { in: 'header', name: 'X-Custom-Key' } },
      })
    );
    await assert.rejects(() => guardedFetch('http://127.0.0.1:9100/mcp'), /self-federation/i);

    const mgrSsrf = new McpFederationManager(
      /** @type {any} */ ({
        getBlockedLocalPorts: () => new Set(),
        lookupFn: async () => [{ address: '10.0.0.1', family: 4 }],
        fetchFn: async () => new Response('ok', { status: 200 }),
      })
    );
    const ssrfFetch = mgrSsrf._createGuardedFetch(
      /** @type {any} */ ({
        id: 'sf',
        baseUrl: 'https://api.example.com',
        allowPrivate: false,
      })
    );
    await assert.rejects(() => ssrfFetch('https://internal.example.com/mcp'), /SSRF guard/i);

    // Headers instance + cross-origin strip
    const res1 = await guardedFetch(new URL('https://other.example.com/mcp'), {
      headers: new Headers({
        Authorization: 'Bearer secret',
        'X-Custom-Key': 'custom-sec',
        Accept: 'application/json',
      }),
    });
    const body1 = /** @type {any} */ (await res1.json());
    assert.equal(body1.headers.authorization, undefined);
    assert.equal(body1.headers['x-custom-key'], undefined);
    assert.equal(body1.headers.accept, 'application/json');

    // Array headers + same origin preserved
    const res2 = await guardedFetch('https://api.example.com/mcp', {
      headers: [
        ['Authorization', 'Bearer keep'],
        ['X-Trace', '1'],
      ],
    });
    const body2 = /** @type {any} */ (await res2.json());
    assert.equal(body2.headers.Authorization, 'Bearer keep');
    assert.equal(body2.headers['X-Trace'], '1');
  });

  it('exercises semantic-index vector sidecar and CronScheduler guard/notify branches', async () => {
    // cosineSimilarity edge cases
    assert.equal(cosineSimilarity([], [1, 2]), 0);
    assert.equal(cosineSimilarity([0, 0], [1, 2]), 0);
    assert.ok(Math.abs(cosineSimilarity([1, 0], [1, 0]) - 1) < 1e-6);

    // serializeVectorSidecar & parseVectorSidecar edge cases
    const goodVec = new Float32Array([1, 2, 3]);
    const wrongVec = new Float32Array([1, 2]);
    const vecMap = new Map([
      ['a', goodVec],
      ['skip', wrongVec],
    ]);
    const meta = { embeddingsMode: 'local', embeddingModel: 'm1', dims: 3 };
    const buf = serializeVectorSidecar(meta, vecMap);
    const parsed = parseVectorSidecar(buf, meta);
    assert.ok(parsed);
    assert.equal(parsed.dims, 3);
    assert.equal(parsed.vectors.size, 1);
    assert.ok(parsed.vectors.has('a'));
    assert.equal(parseVectorSidecar(/** @type {any} */ ('not-a-buffer'), meta), null);
    assert.equal(parseVectorSidecar(Buffer.from('bad'), meta), null);
    assert.equal(parseVectorSidecar(Buffer.from('WRONGMAGIC00000000'), meta), null);
    assert.equal(parseVectorSidecar(buf, { embeddingsMode: 'remote', embeddingModel: 'm1' }), null);
    assert.equal(parseVectorSidecar(buf, { embeddingsMode: 'local', embeddingModel: 'other' }), null);
    assert.equal(parseVectorSidecar(buf.subarray(0, buf.length - 4), meta), null);

    // Build a truncated header-length buffer and corrupt-JSON buffer
    const magic = buf.subarray(0, 4);
    const hugeLen = Buffer.alloc(4);
    hugeLen.writeUInt32BE(99999, 0);
    assert.equal(parseVectorSidecar(Buffer.concat([magic, hugeLen]), meta), null);
    const badJson = Buffer.from('{bad', 'utf8');
    const badJsonLen = Buffer.alloc(4);
    badJsonLen.writeUInt32BE(badJson.length, 0);
    assert.equal(parseVectorSidecar(Buffer.concat([magic, badJsonLen, badJson]), meta), null);

    // CronScheduler corrupt state, invalid cron, guard skips, and webhook alert paths
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v17-sched-'));
    try {
      const statePath = path.join(tmpDir, 'sched-state.json');
      fs.writeFileSync(statePath, '{corrupt', 'utf8');

      const store = new WorkflowStore({ dataDir: tmpDir });
      const runner = new WorkflowRunner({
        workflowStore: store,
        dispatchTool: async (_svc, tool) => {
          if (tool === 'fail_step') throw new Error('boom');
          return { content: [{ type: 'text', text: '{"ok":true}' }] };
        },
      });
      const notified = [];
      let roSvc = '';
      const sched = new CronScheduler({
        workflowStore: store,
        workflowRunner: runner,
        statePath,
        isReadOnly: (svc) => roSvc === svc,
        webhookNotifier: /** @type {any} */ ({
          notify: async (/** @type {string} */ evt, /** @type {string} */ title) => {
            notified.push({ evt, title });
            if (title.includes('Throw')) throw new Error('webhook down');
          },
        }),
      });

      // Invalid cron + disabled workflow in syncSchedules
      store.upsert({
        id: 'wf-disabled',
        name: 'Disabled',
        enabled: false,
        steps: [{ id: 's1', service: 'folder', tool: 'read_step', readOnlyHint: true }],
        schedule: { cron: '* * * * *', enabled: true, timezone: 'UTC' },
      });
      store.upsert({
        id: 'wf-bad-cron',
        name: 'Bad Cron',
        enabled: true,
        steps: [{ id: 's1', service: 'folder', tool: 'read_step', readOnlyHint: true }],
        schedule: { cron: 'not a valid cron', enabled: true, timezone: 'UTC' },
      });
      sched.start();
      sched.stop();

      // Disabled skip
      const rDisabled = await sched.executeScheduledWorkflow('wf-disabled');
      assert.equal(rDisabled.executed, false);

      // Blocked unattended write
      store.upsert({
        id: 'wf-write-block',
        name: 'Write Block',
        enabled: true,
        steps: [{ id: 'w1', service: 'folder', tool: 'write_step', readOnlyHint: false }],
        schedule: { cron: '* * * * *', enabled: true, allowUnattendedWrite: false },
      });
      const rBlock = await sched.executeScheduledWorkflow('wf-write-block', new Date('2026-12-23T01:00:00Z'));
      assert.equal(rBlock.executed, false);
      assert.match(String(rBlock.skippedReason), /allowUnattendedWrite/i);

      // Automation Read-Only Mode skip
      store.upsert({
        id: 'wf-write-ok',
        name: 'Write OK',
        enabled: true,
        steps: [{ id: 'w1', service: 'folder', tool: 'write_step', readOnlyHint: false }],
        schedule: { cron: '* * * * *', enabled: true, allowUnattendedWrite: true },
      });
      roSvc = 'automation';
      const rRoAuto = await sched.executeScheduledWorkflow('wf-write-ok', new Date('2026-12-23T01:05:00Z'));
      assert.equal(rRoAuto.executed, false);
      assert.match(String(rRoAuto.skippedReason), /Global or Automation/i);

      // Target service Read-Only Mode skip
      roSvc = 'folder';
      const rRoSvc = await sched.executeScheduledWorkflow('wf-write-ok', new Date('2026-12-23T01:10:00Z'));
      assert.equal(rRoSvc.executed, false);
      assert.match(String(rRoSvc.skippedReason), /target service/i);
      roSvc = '';

      // Notify on failure + webhook error swallowed
      store.upsert({
        id: 'wf-throw-notify',
        name: 'Throw Notify',
        enabled: true,
        steps: [{ id: 'f1', service: 'folder', tool: 'fail_step', readOnlyHint: true }],
        schedule: { cron: '* * * * *', enabled: true, notifyOn: 'failure' },
      });
      const rFail = await sched.executeScheduledWorkflow('wf-throw-notify', new Date('2026-12-23T01:15:00Z'));
      assert.equal(rFail.executed, true);
      assert.equal(rFail.run?.status, 'failed');
      assert.ok(notified.length >= 1);

      // Duplicate slot dedup
      const rDup = await sched.executeScheduledWorkflow('wf-throw-notify', new Date('2026-12-23T01:15:00Z'));
      assert.equal(rDup.executed, false);
      assert.match(String(rDup.skippedReason), /Duplicate scheduled slot/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('exercises runClientConfigCommand and McpFederationManager ensureConnected/raw-response branches', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v17-ccg-'));
    try {
      /** @type {string[]} */
      const out = [];
      /** @type {string[]} */
      const err = [];
      const targetPath = path.join(tmpDir, 'mcp.json');

      // Preview with redacted token
      const prevRes = await runClientConfigCommand({
        client: 'cursor',
        gatewayPort: 9100,
        token: 'secret-token-123',
        write: false,
        reveal: false,
        stdout: (m) => out.push(m),
        stderr: (m) => err.push(m),
      });
      assert.equal(prevRes.ok, true);
      assert.ok(err.some((m) => m.includes('redacted')));

      // Write cancelled by confirmFn
      const cancelRes = await runClientConfigCommand({
        client: 'cursor',
        gatewayPort: 9100,
        customPath: targetPath,
        write: true,
        yes: false,
        confirmFn: async () => false,
        stdout: (m) => out.push(m),
        stderr: (m) => err.push(m),
      });
      assert.equal(cancelRes.ok, false);
      assert.equal(cancelRes.exitCode, 1);

      // Write confirmed to customPath (creates file) then updates with backup
      const writeRes1 = await runClientConfigCommand({
        client: 'cursor',
        gatewayPort: 9100,
        customPath: targetPath,
        write: true,
        yes: true,
        stdout: (m) => out.push(m),
        stderr: (m) => err.push(m),
      });
      assert.equal(writeRes1.ok, true);
      assert.equal(fs.existsSync(targetPath), true);

      const writeRes2 = await runClientConfigCommand({
        client: 'cursor',
        gatewayPort: 9100,
        customPath: targetPath,
        write: true,
        yes: true,
        force: true,
        stdout: (m) => out.push(m),
        stderr: (m) => err.push(m),
      });
      assert.equal(writeRes2.ok, true);
      assert.ok(writeRes2.backupPath);

      // No default path error (unknown client without --path)
      await assert.rejects(
        () =>
          runClientConfigCommand({
            client: 'generic',
            gatewayPort: 9100,
            write: true,
            yes: true,
            stdout: () => {},
            stderr: () => {},
          }),
        /No default config file path/i
      );

      // McpFederationManager _createGuardedFetch raw object response wrapping (204 & 200)
      let respMode = '200';
      const mgr = new McpFederationManager(
        /** @type {any} */ ({
          connectionStore: {
            get: (/** @type {string} */ id) => {
              if (id === 'disabled') return { id: 'disabled', kind: 'mcp-http', enabled: false };
              if (id === 'boom') {
                return {
                  id: 'boom',
                  kind: 'mcp-http',
                  baseUrl: 'https://api.example.com',
                  enabled: true,
                  maxRestarts: 0,
                  secrets: { apiKey: 'top-secret' },
                };
              }
              return null;
            },
            recordHealth: () => {},
          },
          getBlockedLocalPorts: () => new Set(),
          lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
          fetchFn: async () => {
            if (respMode === '204') return { status: 204, headers: { 'x-ok': '1' } };
            return { status: 200, headers: { 'content-type': 'text/plain', 'x-empty': undefined }, body: 'hi' };
          },
          clientFactory: async () => {
            throw new Error('upstream failed with top-secret');
          },
        })
      );

      const gf = mgr._createGuardedFetch(
        /** @type {any} */ ({ id: 'gf', baseUrl: 'https://api.example.com', allowPrivate: false })
      );
      const r200 = await gf('https://api.example.com/mcp');
      assert.equal(r200.status, 200);
      assert.equal(await r200.text(), 'hi');
      respMode = '204';
      const r204 = await gf('https://api.example.com/mcp');
      assert.equal(r204.status, 204);

      // ensureConnected missing, disabled, error-scrub, maxRestarts
      await assert.rejects(() => mgr.ensureConnected('missing'), /not found/i);
      await assert.rejects(() => mgr.ensureConnected('disabled'), /disabled/i);
      await assert.rejects(
        () => mgr.ensureConnected('boom'),
        (/** @type {any} */ e) => {
          assert.ok(!String(e.message).includes('top-secret'));
          return true;
        }
      );
      await assert.rejects(() => mgr.ensureConnected('boom'), /exceeded max restarts/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('exercises MountSemanticIndex watcher/flush/drop and McpFederationManager refresh/call missing branches', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'v17-semidx-'));
    const dataDir = path.join(tmpDir, 'data');
    const mountRoot = path.join(tmpDir, 'mount');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(mountRoot, { recursive: true });
    fs.writeFileSync(path.join(mountRoot, 'alpha.md'), '# Alpha\nSemantic search test document.\n', 'utf8');
    fs.writeFileSync(path.join(mountRoot, '.env'), 'SECRET=123\n', 'utf8');
    fs.writeFileSync(path.join(mountRoot, 'image.png'), 'binary', 'utf8');
    fs.writeFileSync(path.join(mountRoot, '.gitignore'), 'ignored.md\n', 'utf8');
    fs.writeFileSync(path.join(mountRoot, 'ignored.md'), 'should ignore\n', 'utf8');

    const idx = new MountSemanticIndex({
      cacheDir: dataDir,
      getMounts: () => [{ name: 'testm', rootPath: mountRoot, readOnly: true, addedAt: new Date().toISOString() }],
      getSettings: () => ({
        enabled: true,
        embeddingsMode: 'none',
        embeddingModel: 'none',
        maxFilesPerMount: 100,
        maxFileBytes: 1024 * 1024,
        maxIndexBytes: 10 * 1024 * 1024,
        chunkChars: 600,
        chunkOverlap: 100,
        maxChunksPerFile: 200,
      }),
      getSecretGuardEnabled: () => true,
      watchDebounceMs: 20,
    });
    try {
      await idx.rebuildMount('testm');
      // Exercise handleWatcherChange + _flushPendingUpdates (create/update/delete/SecretGuard/gitignore/non-indexable)
      fs.writeFileSync(path.join(mountRoot, 'beta.md'), '# Beta\nSecond document.\n', 'utf8');
      idx.handleWatcherChange({
        mountName: 'testm',
        rootPath: mountRoot,
        events: [
          { type: 'create', relPath: 'beta.md' },
          { type: 'update', relPath: 'alpha.md' },
          { type: 'delete', relPath: 'gone.md' },
          { type: 'create', relPath: '.env' },
          { type: 'create', relPath: 'ignored.md' },
          { type: 'create', relPath: 'image.png' },
        ],
      });
      await new Promise((r) => setTimeout(r, 80));

      // Search with glob + plain query
      const hits = await idx.search({ query: 'document', mount: 'testm', limit: 5 });
      assert.ok(Array.isArray(hits.results));

      // Unknown mount watcher event & unmounted dropMount
      idx.handleWatcherChange({ mountName: 'unknown', rootPath: mountRoot, events: [] });
      idx.handleWatcherChange({ mountName: 'testm', rootPath: mountRoot, unmounted: true, events: [] });
      await new Promise((r) => setTimeout(r, 40));

      // McpFederationManager missing connection branches for refreshTools & callTool
      const mgr = new McpFederationManager(
        /** @type {any} */ ({
          connectionStore: { get: () => null, list: () => [], recordHealth: () => {} },
        })
      );
      await assert.rejects(() => mgr.refreshTools('missing'), /not found/i);
      await assert.rejects(() => mgr.callTool('missing', 'tool', {}), /not found/i);
    } finally {
      idx.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
