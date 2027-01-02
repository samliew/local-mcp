// @ts-check
/**
 * Lazy-loaded Redis driver (`ioredis`) for `Local DB`.
 *
 * Security & lifecycle invariants:
 * - Zero raw arbitrary command execution: enforces strict Read-Only allowlist, Write allowlist
 *   (gated by Read-Only Mode + `ApprovalQueue`), and a hard-blocked command list.
 * - `INFO` is restricted strictly to safe sections (`server`, `memory`, `keyspace`, `stats`).
 * - `SCAN` is bounded to `COUNT <= 200`, max 20 iterations, and max 1,000 returned keys.
 * - Enforces `blockedKeyPrefixes` on ALL key arguments (including multi-key commands such as
 *   `MGET`, `DEL`, `EXISTS`) before dispatching and filters `SCAN` results.
 * - Caps serialised responses at `MAX_QUERY_OUTPUT_BYTES` (64 KiB).
 * - Injectable client factory (`setRedisClientFactory`) enables Docker-free CI testing.
 */

import crypto from 'node:crypto';

export const REDIS_READ_COMMANDS = new Set([
  'PING',
  'DBSIZE',
  'INFO',
  'TYPE',
  'TTL',
  'PTTL',
  'EXISTS',
  'GET',
  'MGET',
  'STRLEN',
  'HGET',
  'HMGET',
  'HGETALL',
  'HKEYS',
  'HLEN',
  'LRANGE',
  'LLEN',
  'SMEMBERS',
  'SCARD',
  'SISMEMBER',
  'ZRANGE',
  'ZCARD',
  'ZSCORE',
  'SCAN',
]);

export const REDIS_WRITE_COMMANDS = new Set([
  'SET',
  'EXPIRE',
  'PERSIST',
  'DEL',
  'HSET',
  'HDEL',
  'LPUSH',
  'RPUSH',
  'SADD',
  'SREM',
  'ZADD',
  'ZREM',
]);

export const REDIS_HARD_BLOCKED_COMMANDS = new Set([
  'KEYS',
  'FLUSHALL',
  'FLUSHDB',
  'CONFIG',
  'EVAL',
  'EVALSHA',
  'FUNCTION',
  'DEBUG',
  'SHUTDOWN',
  'MODULE',
  'MIGRATE',
  'ACL',
  'CLIENT',
  'SLAVEOF',
  'REPLICAOF',
  'SAVE',
  'BGSAVE',
]);

const SAFE_INFO_SECTIONS = new Set(['server', 'memory', 'keyspace', 'stats']);
const MULTI_KEY_COMMANDS = new Set(['MGET', 'DEL', 'EXISTS']);
const SINGLE_KEY_FIRST_ARG_COMMANDS = new Set([
  'TYPE',
  'TTL',
  'PTTL',
  'GET',
  'STRLEN',
  'HGET',
  'HMGET',
  'HGETALL',
  'HKEYS',
  'HLEN',
  'LRANGE',
  'LLEN',
  'SMEMBERS',
  'SCARD',
  'SISMEMBER',
  'ZRANGE',
  'ZCARD',
  'ZSCORE',
  'SET',
  'EXPIRE',
  'PERSIST',
  'HSET',
  'HDEL',
  'LPUSH',
  'RPUSH',
  'SADD',
  'SREM',
  'ZADD',
  'ZREM',
]);

export const REDIS_MAX_SCAN_COUNT = 200;
export const REDIS_MAX_SCAN_ITERATIONS = 20;
export const REDIS_MAX_SCAN_KEYS = 1000;
const MAX_REDIS_OUTPUT_BYTES = 64 * 1024;

/** @type {Map<string, { client: any, signature: string }>} */
const redisPools = new Map();
/** @type {Map<string, { signature: string, gen: number, promise: Promise<any> }>} */
const inflightRedisConnects = new Map();
/** @type {Map<string, number>} */
const redisPoolGeneration = new Map();

/**
 * Increments and returns the monotonic pool generation counter for a Redis connection ID.
 *
 * @param {string} id
 * @returns {number}
 */
function nextRedisGeneration(id) {
  const next = (redisPoolGeneration.get(id) ?? 0) + 1;
  redisPoolGeneration.set(id, next);
  return next;
}

/** @type {((options: Record<string, unknown>) => any) | null} */
let customRedisClientFactory = null;

/**
 * Sets (or clears) a custom Redis client factory for unit testing without Docker.
 *
 * @param {((options: Record<string, unknown>) => any) | null} factory
 */
export function setRedisClientFactory(factory) {
  customRedisClientFactory = factory;
}

/**
 * Classifies a Redis command against the strict read/write/blocked policy.
 *
 * @param {string} rawCommand
 * @returns {{ command: string, kind: 'read' | 'write' | 'blocked' | 'unsupported' }}
 */
export function classifyRedisCommand(rawCommand) {
  const command = String(rawCommand ?? '')
    .trim()
    .toUpperCase();
  if (!command || !/^[A-Z0-9_-]+$/.test(command)) {
    return { command, kind: 'unsupported' };
  }
  if (REDIS_HARD_BLOCKED_COMMANDS.has(command)) {
    return { command, kind: 'blocked' };
  }
  if (REDIS_READ_COMMANDS.has(command)) {
    return { command, kind: 'read' };
  }
  if (REDIS_WRITE_COMMANDS.has(command)) {
    return { command, kind: 'write' };
  }
  return { command, kind: 'unsupported' };
}

/**
 * Checks whether a Redis key matches any configured `blockedKeyPrefixes`.
 *
 * @param {string} key
 * @param {string[]} blockedKeyPrefixes
 * @returns {boolean}
 */
export function isRedisKeyBlocked(key, blockedKeyPrefixes) {
  if (!Array.isArray(blockedKeyPrefixes) || blockedKeyPrefixes.length === 0) return false;
  const k = String(key ?? '');
  for (const prefix of blockedKeyPrefixes) {
    const p = String(prefix ?? '').trim();
    if (p && k.startsWith(p)) return true;
  }
  return false;
}

/**
 * Extracts all key arguments for a validated Redis command and asserts none match `blockedKeyPrefixes`.
 *
 * @param {string} command
 * @param {unknown[]} args
 * @param {string[]} blockedKeyPrefixes
 */
export function assertNoBlockedRedisKeys(command, args, blockedKeyPrefixes) {
  if (!Array.isArray(blockedKeyPrefixes) || blockedKeyPrefixes.length === 0) return;
  /** @type {string[]} */
  let keys = [];
  if (MULTI_KEY_COMMANDS.has(command)) {
    keys = args.map((a) => String(a ?? ''));
  } else if (SINGLE_KEY_FIRST_ARG_COMMANDS.has(command) && args.length > 0) {
    keys = [String(args[0] ?? '')];
  }
  for (const key of keys) {
    if (isRedisKeyBlocked(key, blockedKeyPrefixes)) {
      throw new Error(`Access denied: Redis key "${key}" matches a configured blockedKeyPrefixes rule.`);
    }
  }
}

/**
 * Validates command arguments (safe `INFO` sections, `SCAN` bounds, and `blockedKeyPrefixes`).
 *
 * @param {string} command
 * @param {unknown[]} args
 * @param {string[]} blockedKeyPrefixes
 * @returns {string[]}
 */
export function validateRedisCommandArgs(command, args, blockedKeyPrefixes) {
  const strArgs = (Array.isArray(args) ? args : []).map((a) => String(a ?? ''));
  for (const a of strArgs) {
    if (/\0/.test(a)) {
      throw new Error('Redis command arguments must not contain NUL bytes.');
    }
  }

  if (command === 'INFO') {
    if (strArgs.length === 0) {
      return ['server'];
    }
    if (strArgs.length > 1) {
      throw new Error('Redis INFO accepts at most one safe section (server, memory, keyspace, or stats).');
    }
    const section = strArgs[0].trim().toLowerCase();
    if (!SAFE_INFO_SECTIONS.has(section)) {
      throw new Error(
        `Redis INFO section "${strArgs[0]}" is not permitted. Allowed sections: ${[...SAFE_INFO_SECTIONS].join(', ')}.`
      );
    }
    return [section];
  }

  if (command === 'SCAN') {
    throw new Error('Use db_redis_scan for bounded Redis key scanning instead of raw SCAN.');
  }

  assertNoBlockedRedisKeys(command, strArgs, blockedKeyPrefixes);
  return strArgs;
}

/**
 * Builds the `ioredis` connection options for a `DbConnection`.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @returns {Record<string, unknown>}
 */
export function buildRedisOptions(conn) {
  const dbIndex = Number.isInteger(Number(conn.database)) ? Math.max(0, Math.min(15, Number(conn.database))) : 0;
  const timeoutMs = Math.max(1000, Math.min(30_000, Math.round(conn.timeoutMs || 10_000)));
  /** @type {Record<string, unknown>} */
  const base = {
    connectTimeout: timeoutMs,
    commandTimeout: timeoutMs,
    maxRetriesPerRequest: 1,
    lazyConnect: true,
  };
  if (conn.secrets?.connectionString) {
    const rawDsn = String(conn.secrets.connectionString).trim();
    let parsed;
    try {
      parsed = new URL(rawDsn);
    } catch {
      throw new Error('Redis connectionString is not a valid URL.');
    }
    if (parsed.protocol !== 'redis:' && parsed.protocol !== 'rediss:') {
      throw new Error(`Unsupported Redis connectionString scheme "${parsed.protocol}".`);
    }
    if (conn.ssl && parsed.protocol === 'redis:') {
      throw new Error('Redis connectionString uses plaintext redis:// while TLS is enabled; use rediss://.');
    }
    base.connectionString = rawDsn;
    if (conn.ssl || parsed.protocol === 'rediss:') base.tls = {};
    return base;
  }
  base.host = conn.host || '127.0.0.1';
  base.port = conn.port || 6379;
  base.db = dbIndex;
  if (conn.username) base.username = conn.username;
  if (conn.secrets?.password) base.password = conn.secrets.password;
  if (conn.ssl) base.tls = {};
  return base;
}

/**
 * Acquires (or reuses) a pooled `ioredis` client for a connection ID.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @returns {Promise<any>}
 */
async function acquireRedisClient(conn) {
  const opts = buildRedisOptions(conn);
  const secretHash = crypto
    .createHash('sha256')
    .update(String(opts.connectionString || ''))
    .update('\0')
    .update(String(opts.password || ''))
    .digest('hex')
    .slice(0, 16);
  const sig = JSON.stringify({
    host: opts.host,
    port: opts.port,
    db: opts.db,
    username: opts.username ?? '',
    secretHash,
    tls: Boolean(opts.tls),
    timeout: opts.commandTimeout,
  });

  const cached = redisPools.get(conn.id);
  if (cached && cached.signature === sig) {
    return cached.client;
  }
  const inflight = inflightRedisConnects.get(conn.id);
  if (inflight && inflight.signature === sig) {
    return inflight.promise;
  }
  if (cached) {
    await closeRedisPool(conn.id);
  }

  const gen = nextRedisGeneration(conn.id);
  /** @type {Promise<any>} */
  const connectPromise = (async () => {
    let client;
    if (customRedisClientFactory) {
      client = customRedisClientFactory(opts);
    } else {
      const mod = await import('ioredis');
      const RedisCtor = /** @type {any} */ (mod.default || mod.Redis || mod);
      if (opts.connectionString) {
        const { connectionString, ...rest } = opts;
        client = new RedisCtor(String(connectionString), rest);
      } else {
        client = new RedisCtor(opts);
      }
    }

    if (typeof client.on === 'function') {
      client.on('error', () => {
        // Prevent unhandled 'error' events from terminating the daemon on transient disconnects
      });
    }
    if (typeof client.connect === 'function' && client.status === 'wait') {
      await client.connect();
    }
    if (redisPoolGeneration.get(conn.id) !== gen) {
      if (typeof client.quit === 'function') {
        void client.quit().catch(() => client.disconnect?.());
      } else if (typeof client.disconnect === 'function') {
        client.disconnect();
      }
      throw new Error('Redis connection configuration changed or was closed during connect.');
    }
    const prev = redisPools.get(conn.id);
    if (prev && prev.client !== client) {
      if (typeof prev.client.quit === 'function') {
        void prev.client.quit().catch(() => prev.client.disconnect?.());
      } else if (typeof prev.client.disconnect === 'function') {
        prev.client.disconnect();
      }
    }
    redisPools.set(conn.id, { client, signature: sig });
    return client;
  })();

  inflightRedisConnects.set(conn.id, { signature: sig, gen, promise: connectPromise });
  try {
    return await connectPromise;
  } finally {
    if (inflightRedisConnects.get(conn.id)?.promise === connectPromise) {
      inflightRedisConnects.delete(conn.id);
    }
  }
}

/**
 * Closes a pooled Redis client for a single connection ID and invalidates any in-flight connect.
 *
 * @param {string} id
 */
export async function closeRedisPool(id) {
  nextRedisGeneration(id);
  const inflight = inflightRedisConnects.get(id);
  if (inflight) inflightRedisConnects.delete(id);
  const entry = redisPools.get(id);
  if (entry) redisPools.delete(id);
  await Promise.all([
    (async () => {
      if (!entry) return;
      try {
        if (typeof entry.client?.quit === 'function') {
          await entry.client.quit();
        } else if (typeof entry.client?.disconnect === 'function') {
          entry.client.disconnect();
        }
      } catch {
        try {
          if (typeof entry.client?.disconnect === 'function') entry.client.disconnect();
        } catch {
          // ignore
        }
      }
    })(),
    inflight ? inflight.promise.catch(() => {}) : Promise.resolve(),
  ]);
}

/**
 * Closes all pooled and in-flight Redis clients.
 */
export async function closeRedisPools() {
  const ids = new Set([...redisPools.keys(), ...inflightRedisConnects.keys()]);
  await Promise.all([...ids].map((id) => closeRedisPool(id)));
}

const REDIS_TRUNCATION_SUFFIX = '... [truncated]';

/**
 * Truncates a string to at most `maxBytes` UTF-8 bytes without splitting multi-byte code points.
 *
 * @param {string} str
 * @param {number} maxBytes
 * @returns {string}
 */
function truncateUtf8Bytes(str, maxBytes) {
  if (maxBytes <= 0) return '';
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return str;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return buf.subarray(0, end).toString('utf8');
}

/**
 * Caps a string with `REDIS_TRUNCATION_SUFFIX` so its JSON-encoded UTF-8 byte length never exceeds `MAX_REDIS_OUTPUT_BYTES`.
 *
 * @param {string} raw
 * @param {number} startBudget
 * @returns {string}
 */
function capTruncatedString(raw, startBudget) {
  let budget = Math.max(0, startBudget);
  while (budget >= 0) {
    const candidate = `${truncateUtf8Bytes(raw, budget)}${REDIS_TRUNCATION_SUFFIX}`;
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= MAX_REDIS_OUTPUT_BYTES) {
      return candidate;
    }
    if (budget === 0) break;
    budget = Math.floor(budget / 2);
  }
  return REDIS_TRUNCATION_SUFFIX;
}

/**
 * Caps a serialised Redis result at `MAX_REDIS_OUTPUT_BYTES` (64 KiB) using UTF-8 byte-safe truncation.
 *
 * @param {unknown} value
 * @returns {{ value: unknown, truncated: boolean }}
 */
function capRedisOutput(value) {
  const serialised = JSON.stringify(value);
  if (serialised === undefined || Buffer.byteLength(serialised, 'utf8') <= MAX_REDIS_OUTPUT_BYTES) {
    return { value, truncated: false };
  }
  const suffixBytes = Buffer.byteLength(REDIS_TRUNCATION_SUFFIX, 'utf8');
  const budget = Math.max(0, MAX_REDIS_OUTPUT_BYTES - 256 - suffixBytes);
  if (typeof value === 'string') {
    return {
      value: capTruncatedString(value, budget),
      truncated: true,
    };
  }
  if (Array.isArray(value)) {
    const out = [];
    let bytes = 2;
    for (const item of value) {
      const itemJson = JSON.stringify(item);
      const itemBytes = Buffer.byteLength(itemJson ?? 'null', 'utf8') + 1;
      if (bytes + itemBytes > MAX_REDIS_OUTPUT_BYTES) {
        if (out.length === 0) {
          out.push(capTruncatedString(String(itemJson ?? ''), budget));
        }
        break;
      }
      bytes += itemBytes;
      out.push(item);
    }
    return { value: out, truncated: true };
  }
  return {
    value: capTruncatedString(serialised, budget),
    truncated: true,
  };
}

/**
 * Tests connectivity to a Redis server (`PING` + safe `INFO server`).
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @returns {Promise<{ ok: boolean, version: string, latencyMs: number }>}
 */
export async function testRedisConnection(conn) {
  const t0 = Date.now();
  const client = await acquireRedisClient(conn);
  const pong = await client.call('PING');
  if (String(pong).toUpperCase() !== 'PONG') {
    throw new Error(`Unexpected Redis PING response: ${String(pong)}`);
  }
  let version = 'Redis';
  try {
    const info = String((await client.call('INFO', 'server')) ?? '');
    const m = /^redis_version:([^\r\n]+)/m.exec(info);
    if (m) version = `Redis ${m[1].trim()}`;
  } catch {
    // INFO may be restricted by ACL; PING already succeeded
  }
  return {
    ok: true,
    version,
    latencyMs: Date.now() - t0,
  };
}

/**
 * Runs a bounded `SCAN` over a Redis database, enforcing `COUNT <= 200`, max 20 iterations,
 * max 1,000 returned keys, and `blockedKeyPrefixes` filtering.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {{ match?: string, count?: number, maxKeys?: number, cursor?: string }} [opts]
 * @returns {Promise<{ keys: string[], nextCursor: string, iterations: number, truncated: boolean, filteredCount: number }>}
 */
export async function scanRedisKeys(conn, opts = {}) {
  const client = await acquireRedisClient(conn);
  const match = typeof opts.match === 'string' && opts.match.trim() ? opts.match.trim() : '*';
  if (/[\r\n\0]/.test(match)) {
    throw new Error('Redis SCAN match pattern contains forbidden control characters.');
  }
  const count = Math.max(1, Math.min(REDIS_MAX_SCAN_COUNT, Math.round(Number(opts.count ?? 100))));
  const maxKeys = Math.max(1, Math.min(REDIS_MAX_SCAN_KEYS, Math.round(Number(opts.maxKeys ?? 200))));
  const blockedPrefixes = Array.isArray(conn.blockedKeyPrefixes) ? conn.blockedKeyPrefixes : [];

  let cursor = typeof opts.cursor === 'string' && opts.cursor.trim() ? opts.cursor.trim() : '0';
  if (!/^\d+$/.test(cursor)) {
    throw new Error(`Invalid Redis SCAN cursor "${cursor}". Expected a non-negative integer string.`);
  }
  /** @type {string[]} */
  const keys = [];
  const seen = new Set();
  let iterations = 0;
  let filteredCount = 0;
  let truncated = false;

  while (iterations < REDIS_MAX_SCAN_ITERATIONS && keys.length < maxKeys) {
    iterations += 1;
    const reply = await client.call('SCAN', cursor, 'MATCH', match, 'COUNT', String(count));
    if (!Array.isArray(reply) || reply.length < 2) {
      throw new Error('Unexpected Redis SCAN reply format.');
    }
    cursor = String(reply[0] ?? '0');
    const batch = Array.isArray(reply[1]) ? reply[1] : [];
    for (const rawKey of batch) {
      const key = String(rawKey ?? '');
      if (isRedisKeyBlocked(key, blockedPrefixes)) {
        filteredCount += 1;
        continue;
      }
      if (seen.has(key)) continue;
      seen.add(key);
      keys.push(key);
      if (keys.length >= maxKeys) {
        truncated = true;
        break;
      }
    }
    if (cursor === '0') break;
  }

  if (cursor !== '0') truncated = true;
  const capped = capRedisOutput(keys);
  return {
    keys: /** @type {string[]} */ (capped.value),
    nextCursor: cursor,
    iterations,
    truncated: truncated || capped.truncated,
    filteredCount,
  };
}

/**
 * Executes a policy-validated Redis command via `client.call(command, ...args)`.
 *
 * @param {import('../../shared/settings-store.js').DbConnection} conn
 * @param {string} rawCommand
 * @param {unknown[]} [rawArgs]
 * @returns {Promise<{ command: string, kind: 'read' | 'write', result: unknown, truncated: boolean }>}
 */
export async function executeRedisCommand(conn, rawCommand, rawArgs = []) {
  const { command, kind } = classifyRedisCommand(rawCommand);
  if (kind === 'blocked') {
    throw new Error(`Redis command "${command}" is permanently blocked for security.`);
  }
  if (kind === 'unsupported') {
    throw new Error(`Redis command "${rawCommand}" is not in the Local DB allowlist.`);
  }
  const blockedPrefixes = Array.isArray(conn.blockedKeyPrefixes) ? conn.blockedKeyPrefixes : [];
  const validatedArgs = validateRedisCommandArgs(command, rawArgs, blockedPrefixes);

  const client = await acquireRedisClient(conn);
  const rawResult = await client.call(command, ...validatedArgs);
  const capped = capRedisOutput(rawResult);
  return {
    command,
    kind,
    result: capped.value,
    truncated: capped.truncated,
  };
}
