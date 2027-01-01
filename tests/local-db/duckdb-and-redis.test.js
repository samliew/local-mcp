// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { DbConnectionStore, validateDbConnectionInput } from '../../src/local-db/connection-store.js';
import { renderDbDashboardView } from '../../src/local-db/dashboard-view.js';
import {
  closeAllDbPools,
  describeDbTable,
  executeDbWrite,
  explainDb,
  listDbSchemas,
  queryDb,
  testDbConnection,
} from '../../src/local-db/drivers/driver-manager.js';
import {
  closeDuckDbPool,
  closeDuckDbPools,
  resolveSafeDuckDbPath,
  validateDuckDbSqlPolicy,
} from '../../src/local-db/drivers/duckdb-driver.js';
import { isOptionalPackageInstalled } from '../../src/shared/optional-runtime.js';
import {
  classifyRedisCommand,
  validateRedisCommandArgs,
  closeRedisPools,
  executeRedisCommand,
  scanRedisKeys,
  setRedisClientFactory,
  testRedisConnection,
} from '../../src/local-db/drivers/redis-driver.js';
import { LocalDbService } from '../../src/local-db/service.js';
import { ApprovalQueue } from '../../src/shared/approval-queue.js';
import { AuthCooldownTracker } from '../../src/shared/auth-cooldown.js';
import { DEFAULT_DB_SETTINGS, SettingsStore } from '../../src/shared/settings-store.js';
import { createTempDir } from '../helpers/test-utils.js';

/** @param {string} prefix */
async function makeTmpDir(prefix) {
  return createTempDir(prefix);
}

/**
 * Creates a lightweight in-memory mock `ioredis` client for Docker-free CI testing.
 */
function createMockRedisClient() {
  /** @type {Map<string, string>} */
  const kv = new Map([
    ['app:user:1', 'alice'],
    ['app:user:2', 'bob'],
    ['secret:token', 'top-secret'],
    ['session:abc', 'sess-data'],
  ]);
  let quitCalled = false;

  return {
    status: 'ready',
    get quitCalled() {
      return quitCalled;
    },
    async connect() {
      this.status = 'ready';
    },
    async quit() {
      quitCalled = true;
      this.status = 'end';
      return 'OK';
    },
    disconnect() {
      quitCalled = true;
      this.status = 'end';
    },
    /** @param {string} cmd @param {...string} args */
    async call(cmd, ...args) {
      const upper = cmd.toUpperCase();
      if (upper === 'PING') return 'PONG';
      if (upper === 'DBSIZE') return kv.size;
      if (upper === 'INFO') {
        const sec = String(args[0] || 'server').toLowerCase();
        return `# ${sec}\r\nredis_version:7.2.5\r\n`;
      }
      if (upper === 'GET') return kv.get(args[0]) ?? null;
      if (upper === 'MGET') return args.map((k) => kv.get(k) ?? null);
      if (upper === 'EXISTS') return args.filter((k) => kv.has(k)).length;
      if (upper === 'SET') {
        kv.set(args[0], args[1] ?? '');
        return 'OK';
      }
      if (upper === 'DEL') {
        let removed = 0;
        for (const k of args) {
          if (kv.delete(k)) removed += 1;
        }
        return removed;
      }
      if (upper === 'SCAN') {
        const cursor = Number(args[0] || '0');
        const allKeys = [...kv.keys()];
        if (cursor === 0) {
          return ['1', allKeys.slice(0, 2)];
        }
        return ['0', allKeys.slice(2)];
      }
      throw new Error(`Mock Redis unhandled command: ${upper}`);
    },
  };
}

describe('Local DB DuckDB & Redis Drivers', () => {
  afterEach(async () => {
    setRedisClientFactory(null);
    await closeAllDbPools();
  });

  it('validates DuckDB and Redis connections in connection-store', async () => {
    const tmp = await makeTmpDir('lmcp-db-cs-');
    try {
      const duckPath = path.join(tmp, 'analytics.duckdb');
      const duckConn = validateDbConnectionInput(
        {
          id: 'duck-local',
          name: 'Duck Analytics',
          driver: 'duckdb',
          filePath: duckPath,
          allowMountedFiles: true,
        },
        undefined,
        DEFAULT_DB_SETTINGS
      );
      assert.equal(duckConn.driver, 'duckdb');
      assert.equal(duckConn.allowMountedFiles, true);

      assert.throws(
        () =>
          validateDbConnectionInput(
            { id: 'duck-mem', driver: 'duckdb', filePath: ':memory:' },
            undefined,
            DEFAULT_DB_SETTINGS
          ),
        /:memory:/
      );

      const redisConn = validateDbConnectionInput(
        {
          id: 'redis-cache',
          name: 'Local Redis',
          driver: 'redis',
          host: '127.0.0.1',
          database: '2',
          ssl: true,
          blockedKeyPrefixes: 'secret:, session:',
        },
        undefined,
        DEFAULT_DB_SETTINGS
      );
      assert.equal(redisConn.driver, 'redis');
      assert.equal(redisConn.port, 6379);
      assert.equal(redisConn.database, '2');
      assert.equal(redisConn.ssl, true);
      assert.deepEqual(redisConn.blockedKeyPrefixes, ['secret:', 'session:']);

      assert.throws(
        () =>
          validateDbConnectionInput(
            { id: 'redis-bad-db', driver: 'redis', host: '127.0.0.1', database: '99' },
            undefined,
            DEFAULT_DB_SETTINGS
          ),
        /0-15/
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('runs DuckDB queries, writes, schema inspection, mounted CSV guard, and clean handle close', async (t) => {
    if (!isOptionalPackageInstalled('@duckdb/node-api')) {
      t.skip('@duckdb/node-api optional runtime is not installed');
      return;
    }
    const tmp = await makeTmpDir('lmcp-duckdb-');
    const mountDir = path.join(tmp, 'mount');
    const outsideDir = path.join(tmp, 'outside');
    await fs.mkdir(mountDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });

    const dbFile = path.join(tmp, 'test.duckdb');
    const csvInside = path.join(mountDir, 'items.csv');
    const csvOutside = path.join(outsideDir, 'secret.csv');
    await fs.writeFile(csvInside, 'id,name\n1,Widget\n2,Gadget\n', 'utf8');
    await fs.writeFile(csvOutside, 'id,name\n9,Hidden\n', 'utf8');

    const conn = validateDbConnectionInput(
      {
        id: 'duck-main',
        name: 'Duck Main',
        driver: 'duckdb',
        filePath: dbFile,
        allowWrites: true,
        allowMountedFiles: true,
        blockedTables: ['private_audit'],
        redactedColumns: ['secret_note'],
      },
      undefined,
      DEFAULT_DB_SETTINGS
    );

    try {
      // Test connection
      const testRes = await testDbConnection(conn);
      assert.equal(testRes.ok, true);
      assert.match(testRes.version, /^DuckDB /);

      // Create table & insert via write path
      await executeDbWrite(conn, 'CREATE TABLE items (id INTEGER, label VARCHAR, secret_note VARCHAR)');
      await executeDbWrite({ ...conn, blockedTables: [] }, 'CREATE TABLE private_audit (id INTEGER)');
      await executeDbWrite(conn, "INSERT INTO items VALUES (1, 'alpha', 's1'), (2, 'beta', 's2')");

      // List schemas filters blockedTables
      const schemas = await listDbSchemas(conn);
      assert.ok(schemas.some((s) => s.name === 'items'));
      assert.ok(!schemas.some((s) => s.name === 'private_audit'));

      // Describe table
      const desc = await describeDbTable(conn, 'items');
      assert.equal(desc.table, 'items');
      assert.equal(desc.columns.length, 3);

      // Read-only query + column redaction + DuckDB SUMMARIZE
      const q = await queryDb(conn, 'SELECT id, label, secret_note FROM items ORDER BY id');
      assert.equal(q.rows.length, 2);
      assert.equal(q.rows[0].secret_note, '[REDACTED]');
      assert.deepEqual(q.redactedColumns, ['secret_note']);

      const sum = await queryDb(conn, 'SUMMARIZE SELECT id, label FROM items');
      assert.ok(sum.rows.length >= 1);

      // EXPLAIN
      const plan = await explainDb(conn, 'SELECT * FROM items');
      assert.ok(Array.isArray(plan));

      // Mounted CSV allowed when static single-quoted literal is inside mountDir
      const escapedCsv = csvInside.replace(/'/g, "''");
      const csvRes = await queryDb(conn, `SELECT id, name FROM read_csv_auto('${escapedCsv}') ORDER BY id`, {
        mountedRoots: [mountDir],
      });
      assert.equal(csvRes.rows.length, 2);
      assert.equal(csvRes.rows[0].name, 'Widget');

      // Mounted CSV blocked when outside mountDir, dynamic expression, or wildcard
      const escapedOutside = csvOutside.replace(/'/g, "''");
      await assert.rejects(
        () => queryDb(conn, `SELECT * FROM read_csv_auto('${escapedOutside}')`, { mountedRoots: [mountDir] }),
        /outside configured Local Folder mounts/
      );
      assert.throws(
        () =>
          validateDuckDbSqlPolicy(`SELECT * FROM read_csv_auto('${escapedCsv}' || '')`, {
            allowMountedFiles: true,
            mountedRoots: [mountDir],
          }),
        /static single-quoted/
      );
      assert.throws(
        () =>
          validateDuckDbSqlPolicy(`SELECT * FROM read_parquet('${mountDir.replace(/'/g, "''")}/*.parquet')`, {
            allowMountedFiles: true,
            mountedRoots: [mountDir],
          }),
        /wildcards/
      );

      // Hard-blocked DuckDB statements
      for (const badSql of [
        "ATTACH '/tmp/x.db' AS x",
        "COPY items TO '/tmp/out.csv'",
        "EXPORT DATABASE '/tmp/exp'",
        'INSTALL httpfs',
        'LOAD httpfs',
      ]) {
        assert.throws(() => validateDuckDbSqlPolicy(badSql), /permanently blocked/);
      }
      assert.throws(() => resolveSafeDuckDbPath(':memory:'), /:memory:/);

      await closeDuckDbPool('duck-main');
      await closeDuckDbPools();
    } finally {
      await closeDuckDbPools();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('enforces Redis allowlist, safe INFO, bounded SCAN, multi-key blockedKeyPrefixes, and ApprovalQueue', async () => {
    const tmp = await makeTmpDir('lmcp-redis-');
    const mockClient = createMockRedisClient();
    setRedisClientFactory(() => mockClient);

    try {
      const settingsStore = new SettingsStore(path.join(tmp, 'config.json'));
      await settingsStore.load();
      const connStore = new DbConnectionStore({ settingsStore });
      await connStore.upsert({
        id: 'redis-main',
        name: 'Redis Main',
        driver: 'redis',
        host: '127.0.0.1',
        port: 6379,
        database: '0',
        allowWrites: true,
        blockedKeyPrefixes: ['secret:', 'session:'],
      });
      const conn = connStore.getFull('redis-main');
      assert.ok(conn);

      // Classification
      assert.equal(classifyRedisCommand('GET').kind, 'read');
      assert.equal(classifyRedisCommand('SET').kind, 'write');
      assert.equal(classifyRedisCommand('FLUSHALL').kind, 'blocked');
      assert.equal(classifyRedisCommand('KEYS').kind, 'blocked');
      assert.equal(classifyRedisCommand('EVAL').kind, 'blocked');
      assert.equal(classifyRedisCommand('BOGUSCMD').kind, 'unsupported');

      // Connection test
      const tRes = await testRedisConnection(conn);
      assert.equal(tRes.ok, true);
      assert.equal(tRes.version, 'Redis 7.2.5');

      // Safe INFO allowed, unsafe INFO rejected
      const infoOk = await executeRedisCommand(conn, 'INFO', ['memory']);
      assert.equal(infoOk.kind, 'read');
      assert.match(String(infoOk.result), /# memory/);
      await assert.rejects(() => executeRedisCommand(conn, 'INFO', ['all']), /not permitted/);

      // Bounded SCAN filters blockedKeyPrefixes
      const scanRes = await scanRedisKeys(conn, { count: 50, maxKeys: 10 });
      assert.deepEqual(scanRes.keys, ['app:user:1', 'app:user:2']);
      assert.equal(scanRes.filteredCount, 2);

      // Multi-key commands enforce blockedKeyPrefixes across ALL key args
      const mgetOk = await executeRedisCommand(conn, 'MGET', ['app:user:1', 'app:user:2']);
      assert.deepEqual(mgetOk.result, ['alice', 'bob']);
      await assert.rejects(
        () => executeRedisCommand(conn, 'MGET', ['app:user:1', 'secret:token']),
        /blockedKeyPrefixes/
      );
      await assert.rejects(() => executeRedisCommand(conn, 'DEL', ['app:user:1', 'session:abc']), /blockedKeyPrefixes/);
      await assert.rejects(() => executeRedisCommand(conn, 'EXISTS', ['secret:token']), /blockedKeyPrefixes/);

      // MCP service tools integration
      const approvalQueue = new ApprovalQueue();
      const svc = new LocalDbService({
        enabled: true,
        readOnly: false,
        settingsStore,
        connectionStore: connStore,
        approvalQueue,
      });

      // Read-only scan & GET work
      const scanToolRes = await svc.callTool(
        'db_redis_scan',
        { connection_id: 'redis-main' },
        { scopes: ['db:read', 'db:write'] }
      );
      assert.ok(scanToolRes && typeof scanToolRes === 'object');
      const getToolRes = await svc.callTool(
        'db_redis_command',
        { connection_id: 'redis-main', command: 'GET', args: ['app:user:1'] },
        { scopes: ['db:read', 'db:write'] }
      );
      assert.ok(getToolRes && typeof getToolRes === 'object');

      // Write requires ApprovalQueue
      approvalQueue.once('requested', (req) => {
        approvalQueue.decide(req.id, true);
      });
      const setRes = await svc.callTool(
        'db_redis_command',
        { connection_id: 'redis-main', command: 'SET', args: ['app:user:3', 'carol'] },
        { scopes: ['db:read', 'db:write'] }
      );
      assert.ok(setRes && typeof setRes === 'object');

      // Read-Only mode blocks write commands while allowing read commands
      svc.readOnly = true;
      await assert.rejects(
        () =>
          svc.callTool(
            'db_redis_command',
            { connection_id: 'redis-main', command: 'SET', args: ['app:user:4', 'dave'] },
            { scopes: ['db:read', 'db:write'] }
          ),
        /Read-Only/
      );
      const readStillOk = await svc.callTool(
        'db_redis_command',
        { connection_id: 'redis-main', command: 'GET', args: ['app:user:3'] },
        { scopes: ['db:read', 'db:write'] }
      );
      assert.ok(readStillOk && typeof readStillOk === 'object');

      // Dashboard view renders DuckDB and Redis connections cleanly
      const html = renderDbDashboardView({
        status: svc.getStatus(),
        settings: settingsStore.get().services.db,
        tools: svc.listActiveTools(),
        globalReadOnly: false,
      });
      assert.ok(html.includes('value="duckdb"'));
      assert.ok(html.includes('value="redis"'));
      assert.ok(html.includes('db-allow-mounted-files'));
      assert.ok(html.includes('db-blocked-key-prefixes'));

      await closeRedisPools();
      assert.equal(mockClient.quitCalled, true);
    } finally {
      await closeRedisPools();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

it('DuckDB validateDuckDbSqlPolicy blocks read_text/read_blob/sqlite_scan even when allowMountedFiles is true', () => {
  assert.throws(
    () =>
      validateDuckDbSqlPolicy(
        "SELECT * FROM read_csv_auto('/mounted/ok.csv') UNION ALL SELECT * FROM read_text('/etc/passwd')",
        { allowMountedFiles: true, mountedRoots: ['/mounted'] }
      ),
    /permanently blocked/i
  );
  assert.throws(
    () =>
      validateDuckDbSqlPolicy("SELECT * FROM read_blob('/etc/passwd')", {
        allowMountedFiles: true,
        mountedRoots: ['/mounted'],
      }),
    /permanently blocked/i
  );
  assert.throws(
    () =>
      validateDuckDbSqlPolicy("SELECT * FROM parquet_scan('/etc/passwd')", {
        allowMountedFiles: true,
        mountedRoots: ['/mounted'],
      }),
    /outside configured Local Folder mounts|blocked/i
  );
});

it('Redis driver attaches error listener and invalidates pool cache on password change', async () => {
  let factoryCalls = 0;
  let errorListeners = 0;
  setRedisClientFactory(() => {
    factoryCalls += 1;
    const base = createMockRedisClient();
    return {
      ...base,
      on: (/** @type {string} */ ev, /** @type {Function} */ fn) => {
        if (ev === 'error' && typeof fn === 'function') errorListeners += 1;
      },
    };
  });
  try {
    const baseConn = /** @type {any} */ ({
      id: 'redis-rot',
      name: 'Redis Rot',
      driver: 'redis',
      host: '127.0.0.1',
      port: 6379,
      database: '0',
      username: 'default',
      ssl: true,
      secrets: { password: 'pw1' },
    });
    await testRedisConnection(baseConn);
    await testRedisConnection({ ...baseConn, secrets: { password: 'pw1' } });
    assert.equal(factoryCalls, 1);
    assert.equal(errorListeners, 1);

    await testRedisConnection({ ...baseConn, secrets: { password: 'pw2' } });
    assert.equal(factoryCalls, 2);
    assert.equal(errorListeners, 2);
  } finally {
    await closeRedisPools();
  }
});

it('validateRedisCommandArgs enforces NUL-byte, INFO section, raw SCAN, and multi-key prefix guards', () => {
  assert.throws(() => validateRedisCommandArgs('GET', ['bad\0key'], []), /NUL bytes/);
  assert.deepEqual(validateRedisCommandArgs('INFO', [], []), ['server']);
  assert.deepEqual(validateRedisCommandArgs('INFO', ['MEMORY'], []), ['memory']);
  assert.throws(() => validateRedisCommandArgs('INFO', ['server', 'memory'], []), /at most one/);
  assert.throws(() => validateRedisCommandArgs('INFO', ['clients'], []), /not permitted/);
  assert.throws(() => validateRedisCommandArgs('SCAN', ['0'], []), /db_redis_scan/);
  assert.throws(() => validateRedisCommandArgs('MGET', ['ok:1', 'secret:2'], ['secret:']), /blockedKeyPrefixes/);
  assert.throws(() => validateRedisCommandArgs('DEL', ['session:abc'], ['session:']), /blockedKeyPrefixes/);
  assert.deepEqual(validateRedisCommandArgs('GET', ['public:1'], ['secret:']), ['public:1']);
});

it('db_redis_command fails closed when ctx.scopes is omitted on writes and enforces auth cooldown on reads & writes', async () => {
  const tmp = await makeTmpDir('lmcp-redis-w5-');
  let callAttempts = 0;
  let shouldFailAuth = false;
  setRedisClientFactory(() => ({
    status: 'ready',
    async connect() {
      this.status = 'ready';
    },
    async quit() {
      this.status = 'end';
      return 'OK';
    },
    disconnect() {
      this.status = 'end';
    },
    async call(/** @type {string} */ cmd) {
      callAttempts += 1;
      if (shouldFailAuth) {
        throw new Error('WRONGPASS invalid username-password pair');
      }
      if (cmd.toUpperCase() === 'SET') return 'OK';
      return 'val';
    },
  }));

  try {
    const settingsStore = new SettingsStore(path.join(tmp, 'config.json'));
    await settingsStore.load();
    const connStore = new DbConnectionStore({ settingsStore });
    await connStore.upsert({
      id: 'redis-sec',
      name: 'Redis Sec',
      driver: 'redis',
      host: '127.0.0.1',
      port: 6379,
      database: '0',
      allowWrites: true,
      secrets: { password: 'pw-1' },
    });
    const approvalQueue = new ApprovalQueue();
    const tracker = new AuthCooldownTracker({ cooldownMs: 60_000 });
    const svc = new LocalDbService({
      enabled: true,
      settingsStore,
      connectionStore: connStore,
      approvalQueue,
      authCooldown: tracker,
    });
    const redisTool = /** @type {any} */ (svc._tools.get('db_redis_command'));
    const approveCtx = { isLocalhost: true, requestApproval: async () => ({ approved: true }) };

    // Missing ctx.scopes must fail closed on write
    await assert.rejects(
      () => redisTool.handler({ connection_id: 'redis-sec', command: 'SET', args: ['k', 'v'] }, approveCtx),
      /Insufficient scope/i
    );
    // Read-only scope must fail closed on write
    await assert.rejects(
      () =>
        redisTool.handler(
          { connection_id: 'redis-sec', command: 'SET', args: ['k', 'v'] },
          { ...approveCtx, scopes: ['db:read'] }
        ),
      /Insufficient scope/i
    );
    // Wildcard scope allows write
    const okSet = await redisTool.handler(
      { connection_id: 'redis-sec', command: 'SET', args: ['k', 'v'] },
      { ...approveCtx, scopes: ['*'] }
    );
    assert.equal(okSet.result, 'OK');

    // Auth failure on read triggers cooldown and blocks subsequent read and write
    shouldFailAuth = true;
    const beforeReadFail = callAttempts;
    await assert.rejects(
      () =>
        redisTool.handler(
          { connection_id: 'redis-sec', command: 'GET', args: ['k'] },
          { isLocalhost: true, scopes: ['db:read'] }
        ),
      /WRONGPASS/
    );
    assert.equal(callAttempts, beforeReadFail + 1);

    await assert.rejects(
      () =>
        redisTool.handler(
          { connection_id: 'redis-sec', command: 'GET', args: ['k'] },
          { isLocalhost: true, scopes: ['db:read'] }
        ),
      /paused for .* after a rejected credential/i
    );
    await assert.rejects(
      () =>
        redisTool.handler(
          { connection_id: 'redis-sec', command: 'SET', args: ['k', 'v2'] },
          { ...approveCtx, scopes: ['db:write'] }
        ),
      /paused for .* after a rejected credential/i
    );
    assert.equal(callAttempts, beforeReadFail + 1);

    // Updating password clears cooldown immediately; auth failure on write also triggers cooldown
    await connStore.setSecrets('redis-sec', { password: 'pw-2' });
    await assert.rejects(
      () =>
        redisTool.handler(
          { connection_id: 'redis-sec', command: 'SET', args: ['k', 'v3'] },
          { ...approveCtx, scopes: ['db:write'] }
        ),
      /WRONGPASS/
    );
    assert.equal(callAttempts, beforeReadFail + 2);
    await assert.rejects(
      () =>
        redisTool.handler(
          { connection_id: 'redis-sec', command: 'SET', args: ['k', 'v4'] },
          { ...approveCtx, scopes: ['db:write'] }
        ),
      /paused for .* after a rejected credential/i
    );
    assert.equal(callAttempts, beforeReadFail + 2);
  } finally {
    setRedisClientFactory(null);
    await closeRedisPools();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

it('DuckDB canonicalizes symlink lock keys, ref-counts sibling connIds, and serializes concurrent writes & reads', async (t) => {
  if (!isOptionalPackageInstalled('@duckdb/node-api')) {
    t.skip('@duckdb/node-api optional runtime is not installed');
    return;
  }
  const tmp = await makeTmpDir('lmcp-duck-ref-');
  const realDb = path.join(tmp, 'shared.duckdb');
  const symDb = path.join(tmp, 'shared-link.duckdb');
  const mountDir = path.join(tmp, 'mnt');
  await fs.mkdir(mountDir, { recursive: true });
  const csvPath = path.join(mountDir, 'rows.csv');
  await fs.writeFile(csvPath, 'x\n1\n2\n', 'utf8');

  const connA = validateDbConnectionInput(
    { id: 'duck-a', name: 'Duck A', driver: 'duckdb', filePath: realDb, allowWrites: true },
    undefined,
    DEFAULT_DB_SETTINGS
  );
  // Seed file so symlink target exists before validateDbConnectionInput
  await testDbConnection(connA);
  await fs.symlink(realDb, symDb);
  const connB = /** @type {import('../../src/shared/settings-store.js').DbConnection} */ ({
    ...connA,
    id: 'duck-b',
    name: 'Duck B',
    filePath: symDb,
    allowMountedFiles: true,
  });

  try {
    // Create a persistent table + a connection-local TEMP table on connA
    await executeDbWrite(connA, 'CREATE TABLE log (id INTEGER)');
    await executeDbWrite(connA, 'CREATE TEMP TABLE _ref_probe (v INTEGER)');
    await executeDbWrite(connA, 'INSERT INTO _ref_probe VALUES (42)');

    // connB opens via symlink and must share the same canonical pooled handle (sees TEMP table)
    const probeBefore = await queryDb(connB, 'SELECT v FROM _ref_probe');
    assert.equal(probeBefore.rows[0].v, 42);

    // Closing connA must NOT close the shared handle while connB still references it
    await closeDuckDbPool('duck-a');
    const probeAfterCloseA = await queryDb(connB, 'SELECT v FROM _ref_probe');
    assert.equal(probeAfterCloseA.rows[0].v, 42);

    // Concurrent write + mounted-file read across real path and symlink must serialize cleanly without error
    const escapedCsv = csvPath.replace(/'/g, "''");
    const [w1, w2, r1] = await Promise.all([
      executeDbWrite(connA, 'INSERT INTO log VALUES (1)'),
      executeDbWrite(connB, 'INSERT INTO log VALUES (2)'),
      queryDb(connB, `SELECT x FROM read_csv_auto('${escapedCsv}') ORDER BY x`, { mountedRoots: [mountDir] }),
    ]);
    assert.ok(w1 && w2);
    assert.equal(r1.rows.length, 2);

    const logRows = await queryDb(connA, 'SELECT id FROM log ORDER BY id');
    assert.deepEqual(
      logRows.rows.map((r) => r.id),
      [1, 2]
    );

    // Closing both referencing connection IDs releases the pooled handle (TEMP table disappears on reopen)
    await closeDuckDbPool('duck-a');
    await closeDuckDbPool('duck-b');
    await assert.rejects(() => queryDb(connB, 'SELECT v FROM _ref_probe'), /_ref_probe/);
  } finally {
    await closeDuckDbPools();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
