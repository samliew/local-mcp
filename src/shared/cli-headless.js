// @ts-check
/**
 * Headless CLI subcommands (`keys`, `config`, `audit`, `logs`, `doctor --json/--fix`).
 * Never leaks raw key secrets unless `keys create` is explicitly invoked.
 */

import { existsSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { AuditLog } from './audit-log.js';
import { formatDoctorReport, runDoctor } from './doctor.js';
import { KeyringStore, redactToken } from './keyring-store.js';
import { clearLastBuildError } from './self-repair.js';
import { DEFAULT_USER_SETTINGS, SettingsStore } from './settings-store.js';

const SECRET_KEY_RE = /(?:secret|token|password|passwd|apikey|api_key|privatekey|passphrase|credential)/i;

/**
 * Reads a CLI flag value (`--flag val` or `--flag=val`).
 *
 * @param {string[]} argv
 * @param {string} flag
 * @returns {string | null}
 */
export function readCliFlag(argv, flag) {
  const prefix = `${flag}=`;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === flag && argv[i + 1] !== undefined && !argv[i + 1].startsWith('--')) {
      return argv[i + 1];
    }
    if (argv[i].startsWith(prefix)) {
      return argv[i].slice(prefix.length);
    }
  }
  return null;
}

/**
 * Parses an expiry string (`30d`, `24h`, or ISO-8601 date) into an ISO timestamp.
 *
 * @param {string} raw
 * @returns {string}
 */
export function parseKeyExpiry(raw) {
  const trimmed = String(raw || '').trim();
  const relMatch = /^(\d+)([dh])$/i.exec(trimmed);
  if (relMatch) {
    const n = Number(relMatch[1]);
    const unit = relMatch[2].toLowerCase();
    const ms = unit === 'd' ? n * 86_400_000 : n * 3_600_000;
    return new Date(Date.now() + ms).toISOString();
  }
  const ts = Date.parse(trimmed);
  if (Number.isNaN(ts)) {
    throw new Error(`Invalid --expires value "${raw}". Use e.g. 30d, 24h, or an ISO-8601 timestamp.`);
  }
  return new Date(ts).toISOString();
}

/**
 * Recursively redacts secret-looking keys in a plain object for safe CLI display.
 *
 * @param {unknown} obj
 * @returns {unknown}
 */
export function redactSecretsInObject(obj) {
  if (Array.isArray(obj)) return obj.map((v) => redactSecretsInObject(v));
  if (!obj || typeof obj !== 'object') return obj;
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (obj))) {
    if (SECRET_KEY_RE.test(k) && v !== null && v !== undefined && v !== '') {
      out[k] = typeof v === 'object' ? '[REDACTED_OBJECT]' : '[REDACTED]';
    } else {
      out[k] = redactSecretsInObject(v);
    }
  }
  return out;
}

/**
 * Computes flat dot-path diffs between current settings and defaults.
 *
 * @param {Record<string, unknown>} current
 * @param {Record<string, unknown>} defaults
 * @param {string} [prefix]
 * @returns {Array<{ key: string, value: unknown, defaultValue: unknown }>}
 */
export function computeConfigDiff(current, defaults, prefix = '') {
  /** @type {Array<{ key: string, value: unknown, defaultValue: unknown }>} */
  const diffs = [];
  const keys = new Set([...Object.keys(current || {}), ...Object.keys(defaults || {})]);
  for (const k of keys) {
    const fullKey = prefix ? `${prefix}.${k}` : k;
    const curVal = current?.[k];
    const defVal = defaults?.[k];
    if (SECRET_KEY_RE.test(k)) {
      if (JSON.stringify(curVal) !== JSON.stringify(defVal)) {
        diffs.push({ key: fullKey, value: '[REDACTED]', defaultValue: defVal ? '[REDACTED]' : defVal });
      }
      continue;
    }
    if (
      curVal &&
      defVal &&
      typeof curVal === 'object' &&
      typeof defVal === 'object' &&
      !Array.isArray(curVal) &&
      !Array.isArray(defVal)
    ) {
      diffs.push(
        ...computeConfigDiff(
          /** @type {Record<string, unknown>} */ (curVal),
          /** @type {Record<string, unknown>} */ (defVal),
          fullKey
        )
      );
    } else if (JSON.stringify(curVal) !== JSON.stringify(defVal)) {
      diffs.push({ key: fullKey, value: curVal, defaultValue: defVal });
    }
  }
  return diffs;
}

/**
 * Executes `local-mcp keys <list|create|revoke>`.
 *
 * @param {string[]} argv
 * @param {{ keysFile: string }} options
 * @returns {Promise<{ ok: boolean, output: string }>}
 */
export async function runKeysCommand(argv, options) {
  const sub = argv[1] || 'list';
  const asJson = argv.includes('--json');
  const store = new KeyringStore(options.keysFile);
  await store.ensure();

  if (sub === 'list') {
    const keys = store.listPublicKeys();
    if (asJson) {
      return { ok: true, output: JSON.stringify({ keys }, null, 2) };
    }
    const lines = keys.map(
      (k) =>
        `${k.id}  ${k.name}  [${k.maskedKey}]  active=${k.active}  profile=${k.toolProfile || 'all'}${k.expiresAt ? `  expires=${k.expiresAt}` : ''}${k.rateLimitPerMin ? `  rate=${k.rateLimitPerMin}/min` : ''}`
    );
    return { ok: true, output: lines.join('\n') || 'No keys configured.' };
  }

  if (sub === 'create') {
    const name = readCliFlag(argv, '--name') || 'CLI Key';
    const expiresRaw = readCliFlag(argv, '--expires');
    const expiresAt = expiresRaw ? parseKeyExpiry(expiresRaw) : null;
    const profileRaw = readCliFlag(argv, '--profile');
    const servicesRaw = readCliFlag(argv, '--services');
    const rateLimitRaw = readCliFlag(argv, '--rate-limit');
    const allowedServices = servicesRaw
      ? servicesRaw
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : null;
    const rateLimitPerMin = rateLimitRaw ? Number(rateLimitRaw) : null;
    const created = await store.createKey({
      name,
      allowedServices,
      ...(profileRaw ? { toolProfile: /** @type {'all'|'code'|'web'|'ops'|'minimal'|'custom'} */ (profileRaw) } : {}),
      expiresAt,
      rateLimitPerMin: rateLimitPerMin && Number.isFinite(rateLimitPerMin) ? rateLimitPerMin : null,
    });
    const pub = store.listPublicKeys().find((k) => k.id === created.id);
    if (asJson) {
      return {
        ok: true,
        output: JSON.stringify(
          { key: pub, secret: created.secret, warning: 'Save this secret now; it is shown once.' },
          null,
          2
        ),
      };
    }
    return {
      ok: true,
      output: [`Created key ${created.id} (${created.name})`, `Secret (shown once): ${created.secret}`].join('\n'),
    };
  }

  if (sub === 'revoke') {
    const id = argv[2];
    if (!id || id.startsWith('-')) {
      throw new Error('Usage: local-mcp keys revoke <key-id> [--json]');
    }
    await store.deleteKey(id);
    return {
      ok: true,
      output: asJson ? JSON.stringify({ ok: true, revokedId: id }, null, 2) : `Revoked key ${id}.`,
    };
  }

  throw new Error(`Unknown keys subcommand "${sub}". Supported: list, create, revoke`);
}

/**
 * Executes `local-mcp config <get|set|diff|profile>`.
 *
 * @param {string[]} argv
 * @param {{ configFile: string }} options
 * @returns {Promise<{ ok: boolean, output: string }>}
 */
export async function runConfigCommand(argv, options) {
  const sub = argv[1] || 'diff';
  const asJson = argv.includes('--json');
  const store = new SettingsStore(options.configFile);
  await store.load();
  const current = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (store.get()));

  if (sub === 'get') {
    const keyPath = argv[2];
    if (!keyPath || keyPath.startsWith('-')) {
      throw new Error('Usage: local-mcp config get <dot.path> [--json]');
    }
    const parts = keyPath.split('.');
    /** @type {unknown} */
    let cur = current;
    for (const part of parts) {
      if (SECRET_KEY_RE.test(part)) {
        cur = '[REDACTED]';
        break;
      }
      if (cur && typeof cur === 'object' && part in /** @type {Record<string, unknown>} */ (cur)) {
        cur = /** @type {Record<string, unknown>} */ (cur)[part];
      } else {
        cur = undefined;
        break;
      }
    }
    const safeVal = redactSecretsInObject(cur);
    return {
      ok: true,
      output: asJson
        ? JSON.stringify({ key: keyPath, value: safeVal }, null, 2)
        : typeof safeVal === 'object'
          ? JSON.stringify(safeVal, null, 2)
          : String(safeVal ?? 'undefined'),
    };
  }

  if (sub === 'set') {
    const keyPath = argv[2];
    const rawVal = argv[3];
    if (!keyPath || rawVal === undefined) {
      throw new Error('Usage: local-mcp config set <key> <value> [--json]');
    }
    /** @type {unknown} */
    let parsed = rawVal;
    if (rawVal === 'true') parsed = true;
    else if (rawVal === 'false') parsed = false;
    else if (/^-?\d+(?:\.\d+)?$/.test(rawVal)) parsed = Number(rawVal);
    else if ((rawVal.startsWith('{') && rawVal.endsWith('}')) || (rawVal.startsWith('[') && rawVal.endsWith(']'))) {
      try {
        parsed = JSON.parse(rawVal);
      } catch {
        parsed = rawVal;
      }
    }
    const parts = keyPath.split('.');
    /** @type {Record<string, unknown>} */
    const patch = {};
    /** @type {Record<string, unknown>} */
    let cursor = patch;
    for (let i = 0; i < parts.length - 1; i += 1) {
      cursor[parts[i]] = {};
      cursor = /** @type {Record<string, unknown>} */ (cursor[parts[i]]);
    }
    cursor[parts[parts.length - 1]] = parsed;
    await store.update(/** @type {any} */ (patch));
    const displayVal = SECRET_KEY_RE.test(keyPath) ? '[REDACTED]' : parsed;
    return {
      ok: true,
      output: asJson
        ? JSON.stringify({ ok: true, key: keyPath, value: displayVal }, null, 2)
        : `Updated ${keyPath} = ${JSON.stringify(displayVal)}`,
    };
  }

  if (sub === 'diff') {
    const diffs = computeConfigDiff(
      current,
      /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (DEFAULT_USER_SETTINGS))
    );
    if (asJson) {
      return { ok: true, output: JSON.stringify({ diffs }, null, 2) };
    }
    if (diffs.length === 0) return { ok: true, output: 'No non-default configuration overrides.' };
    return {
      ok: true,
      output: diffs
        .map((d) => `${d.key}: ${JSON.stringify(d.value)} (default: ${JSON.stringify(d.defaultValue)})`)
        .join('\n'),
    };
  }

  if (sub === 'profile') {
    const action = argv[2] || 'list';
    const profiles = ['full', 'compact'];
    if (action === 'list') {
      return {
        ok: true,
        output: asJson ? JSON.stringify({ profiles }, null, 2) : `Available toolset profiles: ${profiles.join(', ')}`,
      };
    }
    if (action === 'apply') {
      const target = argv[3];
      if (target !== 'full' && target !== 'compact') {
        throw new Error('Usage: local-mcp config profile apply <full|compact> [--json]');
      }
      const services = /** @type {Record<string, Record<string, unknown>>} */ (current.services || {});
      /** @type {Record<string, Record<string, unknown>>} */
      const servicesPatch = {};
      for (const svcId of Object.keys(services)) {
        servicesPatch[svcId] = { toolsetProfile: target };
      }
      await store.update(/** @type {any} */ ({ services: servicesPatch }));
      return {
        ok: true,
        output: asJson
          ? JSON.stringify({ ok: true, toolsetProfile: target }, null, 2)
          : `Applied toolsetProfile="${target}" to all services.`,
      };
    }
    throw new Error(`Unknown config profile action "${action}". Supported: list, apply`);
  }

  throw new Error(`Unknown config subcommand "${sub}". Supported: get, set, diff, profile`);
}

/**
 * Executes `local-mcp audit [--since] [--until] [--service] [--outcome] [--tool] [--format table|jsonl|csv] [--limit]`.
 *
 * @param {string[]} argv
 * @param {{ logsDir: string }} options
 * @returns {Promise<{ ok: boolean, output: string }>}
 */
export async function runAuditCommand(argv, options) {
  const format = argv.includes('--json') ? 'jsonl' : (readCliFlag(argv, '--format') || 'table').toLowerCase();
  const limitRaw = readCliFlag(argv, '--limit');
  const limit = limitRaw ? Math.max(1, Math.min(10_000, Number(limitRaw) || 100)) : 100;
  const logger = new AuditLog({ logDir: options.logsDir });
  await logger.init();
  const filter = {
    since: readCliFlag(argv, '--since') || undefined,
    until: readCliFlag(argv, '--until') || undefined,
    service: readCliFlag(argv, '--service') || undefined,
    outcome: readCliFlag(argv, '--outcome') || undefined,
    tool: readCliFlag(argv, '--tool') || undefined,
    limit,
  };
  if (format === 'jsonl' || format === 'csv') {
    const out = logger.exportEntries(format, filter);
    return { ok: true, output: out };
  }
  const rawJsonl = logger.exportEntries('jsonl', filter);
  const rows = rawJsonl
    .split('\n')
    .filter(Boolean)
    .map((/** @type {string} */ line) => JSON.parse(line));
  if (rows.length === 0) return { ok: true, output: 'No matching audit entries.' };
  const lines = rows.map(
    (/** @type {any} */ r) =>
      `${r.timestamp}  [${r.outcome}]  ${r.toolName || r.rpcMethod || r.path}  ${r.statusCode}  ${r.durationMs}ms`
  );
  return { ok: true, output: lines.join('\n') };
}

/**
 * Executes `local-mcp logs [--service <name>] [--lines <n>] [--json]`.
 *
 * @param {string[]} argv
 * @param {{ logsDir: string }} options
 * @returns {Promise<{ ok: boolean, output: string }>}
 */
export async function runLogsCommand(argv, options) {
  const asJson = argv.includes('--json');
  const service = readCliFlag(argv, '--service');
  const linesCount = Math.max(1, Math.min(5000, Number(readCliFlag(argv, '--lines')) || 50));
  const safeName = service ? `${service.replace(/[^a-zA-Z0-9_-]/g, '')}.log` : 'daemon.log';
  const filePath = path.join(options.logsDir, safeName);
  if (!existsSync(filePath)) {
    const msg = `Log file not found: ${filePath}`;
    return { ok: true, output: asJson ? JSON.stringify({ filePath, lines: [], missing: true }, null, 2) : msg };
  }
  const content = await readFile(filePath, 'utf8');
  const tail = content
    .split(/\r?\n/)
    .filter((l, i, arr) => i < arr.length - 1 || l.length > 0)
    .slice(-linesCount)
    .map((line) => redactToken(line));
  return {
    ok: true,
    output: asJson ? JSON.stringify({ filePath, lines: tail }, null, 2) : tail.join('\n'),
  };
}

/**
 * Executes `local-mcp doctor [--json] [--fix]`.
 *
 * @param {string[]} argv
 * @param {import('./config.js').AppConfig} config
 * @returns {Promise<{ ok: boolean, output: string }>}
 */
export async function runDoctorCommand(argv, config) {
  const asJson = argv.includes('--json');
  const doFix = argv.includes('--fix');
  /** @type {string[]} */
  const fixesApplied = [];
  if (doFix) {
    await mkdir(config.dataDir, { recursive: true, mode: 0o700 }).catch(() => {});
    await mkdir(config.logsDir, { recursive: true, mode: 0o700 }).catch(() => {});
    clearLastBuildError(config.dataDir);
    fixesApplied.push('Ensured runtime data/logs directories and cleared stale build-error markers.');
  }
  const report = await runDoctor(config);
  if (asJson) {
    return {
      ok: report.ok,
      output: JSON.stringify({ ...report, ...(doFix ? { fixesApplied } : {}) }, null, 2),
    };
  }
  const formatted = formatDoctorReport(report);
  const fixNote = fixesApplied.length > 0 ? `\nFixes applied:\n- ${fixesApplied.join('\n- ')}` : '';
  return { ok: report.ok, output: `${formatted}${fixNote}` };
}
