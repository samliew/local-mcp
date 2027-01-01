// @ts-check
/**
 * Isolated local QA state helper for `local-mcp`.
 *
 * Subcommands:
 *   seed     Copies an explicit whitelist of config/DB files from `~/.local-mcp/`
 *            (or `--from <dir>`) into `.local-mcp-dev/` (or `--to <dir>`), handles
 *            SQLite WAL sidecars safely without mutating source DBs, and scrubs all
 *            live secrets/tokens.
 *   reset    Safely wipes `.local-mcp-dev/` (or `--to <dir>`) and re-seeds when
 *            `--reseed` is passed.
 *   isolated Launches `bin/local-mcp.js start` with `LOCAL_MCP_DATA_DIR` pointing
 *            at `.local-mcp-dev/` (or `--to <dir>`), forwarding extra arguments.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { computeKeyFingerprint } from '../src/shared/keyring-store.js';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
export const DEFAULT_DEV_STATE_DIR = path.join(REPO_ROOT, '.local-mcp-dev');
export const DEFAULT_SOURCE_DATA_DIR = path.join(os.homedir(), '.local-mcp');

/**
 * Explicit whitelist of individual files copied by `seed`.
 * Heavy or sensitive directories (`chrome-profile/`, `bin/mdm/`, `meshcentral/`,
 * `cache/folder-index/`) are intentionally never copied.
 */
export const WHITELISTED_FILES = Object.freeze([
  'config.json',
  'keys.json',
  'oauth.json',
  'recipes.json',
  'audit.db',
  'folder-snapshots.db',
]);

/** Explicit whitelist of subdirectories copied recursively by `seed`. */
export const WHITELISTED_DIRS = Object.freeze(['automation/workflows']);

/**
 * Generates a deterministic 43-char base64url dev secret for a keyring entry.
 *
 * @param {string} id
 * @param {number} index
 * @returns {string}
 */
export function buildDeterministicDevSecret(id, index) {
  const digest = crypto.createHash('sha256').update(`local-mcp-dev-key:${index}:${id}`, 'utf8').digest();
  // 32 bytes -> 43 base64url chars (matches generateToken() format).
  return digest.toString('base64url');
}

/**
 * Scrubs all reversible secret families enumerated in `src/shared/backup-manager.js`
 * from a parsed `config.json` object, returning a deep-cloned sanitized object.
 *
 * @param {unknown} rawConfig
 * @returns {Record<string, unknown>}
 */
export function scrubConfigSecrets(rawConfig) {
  /** @type {Record<string, any>} */
  const cfg =
    rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig)
      ? structuredClone(/** @type {Record<string, any>} */ (rawConfig))
      : {};

  // 1. Top-level LLM / Agent secrets
  if (cfg.agentSecrets && typeof cfg.agentSecrets === 'object') {
    cfg.agentSecrets = {};
  }

  // 2. Cloudflare / Tunnel tokens
  if (cfg.tunnelSecrets && typeof cfg.tunnelSecrets === 'object') {
    cfg.tunnelSecrets.cloudflareToken = '';
  }
  if (Object.hasOwn(cfg, 'cloudflareToken')) {
    cfg.cloudflareToken = '';
  }

  // 3. Browser extension token
  if (Object.hasOwn(cfg, 'playwrightExtensionToken')) {
    cfg.playwrightExtensionToken = '';
  }
  if (cfg.services?.browser && typeof cfg.services.browser === 'object') {
    if (Object.hasOwn(cfg.services.browser, 'extensionToken')) {
      cfg.services.browser.extensionToken = '';
    }
  }

  // 4. Local DB connection secrets
  if (Array.isArray(cfg.services?.db?.connections)) {
    for (const conn of cfg.services.db.connections) {
      if (conn && typeof conn === 'object' && conn.secrets) {
        conn.secrets = {};
      }
    }
  }

  // 5. Local Connector secrets
  if (Array.isArray(cfg.services?.connector?.connections)) {
    for (const conn of cfg.services.connector.connections) {
      if (conn && typeof conn === 'object' && conn.secrets) {
        conn.secrets = {};
      }
    }
  }

  // 6. Local SSH host secrets (legacy per-host + top-level sshSecrets)
  if (Array.isArray(cfg.services?.ssh?.hosts)) {
    for (const host of cfg.services.ssh.hosts) {
      if (host && typeof host === 'object' && host.secrets) {
        host.secrets = {};
      }
    }
  }
  if (cfg.sshSecrets && typeof cfg.sshSecrets === 'object') {
    cfg.sshSecrets = {};
  }

  // 7. Outbound webhook target secrets
  if (Array.isArray(cfg.webhooks?.targets)) {
    for (const target of cfg.webhooks.targets) {
      if (target && typeof target === 'object' && Object.hasOwn(target, 'secret')) {
        target.secret = '';
      }
    }
  }

  return cfg;
}

/**
 * Replaces live `keys.json` secrets with deterministic dev secrets and recomputes fingerprints.
 *
 * @param {unknown} rawKeys
 * @returns {{ version: number, keys: Array<Record<string, unknown>> }}
 */
export function scrubKeysData(rawKeys) {
  const parsed =
    rawKeys && typeof rawKeys === 'object' && !Array.isArray(rawKeys)
      ? /** @type {Record<string, any>} */ (rawKeys)
      : null;
  const version = typeof parsed?.version === 'number' ? parsed.version : 1;
  const rawList = Array.isArray(parsed?.keys) ? parsed.keys : [];

  if (rawList.length === 0) {
    const devSecret = buildDeterministicDevSecret('dev-primary', 0);
    return {
      version,
      keys: [
        {
          id: 'dev-primary',
          label: 'Dev Key',
          secret: devSecret,
          fingerprint: computeKeyFingerprint(devSecret),
          scope: 'full',
          toolProfile: 'full',
          createdAt: '2025-01-01T00:00:00.000Z',
        },
      ],
    };
  }

  const keys = rawList.map((entry, idx) => {
    const copy = entry && typeof entry === 'object' ? structuredClone(entry) : {};
    const id = typeof copy.id === 'string' && copy.id.trim() ? copy.id : `dev-key-${idx}`;
    const devSecret = buildDeterministicDevSecret(id, idx);
    copy.id = id;
    copy.secret = devSecret;
    copy.fingerprint = computeKeyFingerprint(devSecret);
    return copy;
  });

  return { version, keys };
}

/**
 * Strips all live OAuth clients, tokens, pending registrations, and auth codes.
 *
 * @param {unknown} rawOauth
 * @returns {{ version: number, clients: [], accessTokens: [], refreshTokens: [] }}
 */
export function scrubOauthData(rawOauth) {
  const parsed =
    rawOauth && typeof rawOauth === 'object' && !Array.isArray(rawOauth)
      ? /** @type {Record<string, any>} */ (rawOauth)
      : null;
  return {
    version: typeof parsed?.version === 'number' ? parsed.version : 1,
    clients: [],
    accessTokens: [],
    refreshTokens: [],
  };
}

/**
 * Writes a JSON file atomically with restrictive permissions (`0o600` best-effort).
 *
 * @param {string} filePath
 * @param {unknown} data
 */
function writeJsonPrivate(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

/**
 * Safely reads and parses a JSON file, returning `null` when missing or unreadable.
 *
 * @param {string} filePath
 * @returns {unknown | null}
 */
function readJsonOrNull(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Copies a SQLite database (plus optional `-wal`/`-shm` sidecars) to `destPath`,
 * checkpoints the **destination** copy so the source DB is never mutated, and
 * removes lingering `-wal`/`-shm` sidecars from the destination.
 *
 * @param {string} srcPath
 * @param {string} destPath
 */
function copySqliteCleanly(srcPath, destPath) {
  fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
  for (const suffix of ['-wal', '-shm']) {
    const stale = `${destPath}${suffix}`;
    if (fs.existsSync(stale)) {
      fs.rmSync(stale, { force: true });
    }
  }
  fs.copyFileSync(srcPath, destPath);
  for (const suffix of ['-wal', '-shm']) {
    const sidecar = `${srcPath}${suffix}`;
    if (fs.existsSync(sidecar)) {
      fs.copyFileSync(sidecar, `${destPath}${suffix}`);
    }
  }

  let db = null;
  try {
    db = new DatabaseSync(destPath);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    try {
      db?.close();
    } catch {
      // Ignore close errors.
    }
  }

  for (const suffix of ['-wal', '-shm']) {
    const stale = `${destPath}${suffix}`;
    if (fs.existsSync(stale)) {
      fs.rmSync(stale, { force: true });
    }
  }
}

/**
 * Copies a directory recursively while skipping symlinks.
 *
 * @param {string} srcDir
 * @param {string} destDir
 */
function copyDirContents(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const srcItem = path.join(srcDir, entry.name);
    const destItem = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirContents(srcItem, destItem);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcItem, destItem);
    }
  }
}

/**
 * Validates that a target directory is safe to wipe during `reset`.
 *
 * @param {string} targetDir
 */
function assertSafeResetTarget(targetDir) {
  const resolved = path.resolve(targetDir);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root) {
    throw new Error(`Refusing to wipe filesystem root: ${resolved}`);
  }
  const homeDir = path.resolve(os.homedir());
  const prodDataDir = path.resolve(DEFAULT_SOURCE_DATA_DIR);
  const norm = (/** @type {string} */ p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (norm(resolved) === norm(homeDir)) {
    throw new Error(`Refusing to wipe home directory: ${resolved}`);
  }
  if (norm(resolved) === norm(prodDataDir)) {
    throw new Error(`Refusing to wipe live data directory: ${resolved}`);
  }
}

/**
 * Seeds `toDir` from `fromDir` using the explicit whitelist, scrubbing all live secrets
 * and handling SQLite WAL sidecars safely.
 *
 * @param {{ from?: string, to?: string }} [options]
 * @returns {{ from: string, to: string, copied: string[], createdDefaults: string[] }}
 */
export function seedDevState(options = {}) {
  const fromDir = path.resolve(options.from ?? DEFAULT_SOURCE_DATA_DIR);
  const toDir = path.resolve(options.to ?? DEFAULT_DEV_STATE_DIR);

  const norm = (/** @type {string} */ p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  if (norm(fromDir) === norm(toDir)) {
    throw new Error('Source and target dev-state directories must be different.');
  }

  fs.mkdirSync(toDir, { recursive: true, mode: 0o700 });

  /** @type {string[]} */
  const copied = [];
  /** @type {string[]} */
  const createdDefaults = [];

  for (const relFile of WHITELISTED_FILES) {
    const srcPath = path.join(fromDir, relFile);
    const destPath = path.join(toDir, relFile);

    if (relFile === 'config.json') {
      const raw = readJsonOrNull(srcPath);
      const scrubbed = scrubConfigSecrets(raw ?? {});
      writeJsonPrivate(destPath, scrubbed);
      if (raw !== null) {
        copied.push(relFile);
      } else {
        createdDefaults.push(relFile);
      }
      continue;
    }

    if (relFile === 'keys.json') {
      const raw = readJsonOrNull(srcPath);
      const scrubbed = scrubKeysData(raw);
      writeJsonPrivate(destPath, scrubbed);
      if (raw !== null) {
        copied.push(relFile);
      } else {
        createdDefaults.push(relFile);
      }
      continue;
    }

    if (relFile === 'oauth.json') {
      const raw = readJsonOrNull(srcPath);
      const scrubbed = scrubOauthData(raw);
      writeJsonPrivate(destPath, scrubbed);
      if (raw !== null) {
        copied.push(relFile);
      } else {
        createdDefaults.push(relFile);
      }
      continue;
    }

    if (!fs.existsSync(srcPath) || !fs.statSync(srcPath).isFile()) {
      continue;
    }

    if (relFile.endsWith('.db')) {
      copySqliteCleanly(srcPath, destPath);
      if (relFile === 'audit.db') {
        try {
          const db = new DatabaseSync(destPath);
          try {
            db.exec('DELETE FROM agent_runs;');
          } catch {
            // Table may not exist in older audit.db files.
          } finally {
            db.close();
          }
        } catch {
          // Non-fatal if SQLite cleanup is unavailable.
        }
      }
    } else {
      fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
      fs.copyFileSync(srcPath, destPath);
    }
    copied.push(relFile);
  }

  for (const relDir of WHITELISTED_DIRS) {
    const srcDir = path.join(fromDir, relDir);
    const destDir = path.join(toDir, relDir);
    if (fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
      copyDirContents(srcDir, destDir);
      copied.push(`${relDir}/`);
    }
  }

  return { from: fromDir, to: toDir, copied, createdDefaults };
}

/**
 * Safely wipes `toDir` and optionally re-seeds it from `fromDir`.
 *
 * @param {{ to?: string, from?: string, reseed?: boolean }} [options]
 * @returns {{ to: string, reseeded: boolean, seedResult?: ReturnType<typeof seedDevState> }}
 */
export function resetDevState(options = {}) {
  const toDir = path.resolve(options.to ?? DEFAULT_DEV_STATE_DIR);
  assertSafeResetTarget(toDir);
  if (fs.existsSync(toDir)) {
    fs.rmSync(toDir, { recursive: true, force: true });
  }
  if (options.reseed) {
    const seedResult = seedDevState({ from: options.from, to: toDir });
    return { to: toDir, reseeded: true, seedResult };
  }
  return { to: toDir, reseeded: false };
}

/**
 * Parses CLI flags for `scripts/dev-state.mjs`.
 *
 * @param {string[]} argv
 */
function parseCliArgs(argv) {
  const subcommand = argv[0] ?? 'help';
  /** @type {string | undefined} */
  let from;
  /** @type {string | undefined} */
  let to;
  let reseed = false;
  /** @type {string[]} */
  const extraArgs = [];

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--from' && argv[i + 1]) {
      from = argv[++i];
    } else if (arg.startsWith('--from=')) {
      from = arg.slice('--from='.length);
    } else if (arg === '--to' && argv[i + 1]) {
      to = argv[++i];
    } else if (arg.startsWith('--to=')) {
      to = arg.slice('--to='.length);
    } else if (arg === '--reseed') {
      reseed = true;
    } else if (arg === '--') {
      extraArgs.push(...argv.slice(i + 1));
      break;
    } else {
      extraArgs.push(arg);
    }
  }

  return { subcommand, from, to, reseed, extraArgs };
}

/**
 * Launches `bin/local-mcp.js start` isolated under `LOCAL_MCP_DATA_DIR=<toDir>`.
 *
 * @param {string} toDir
 * @param {string[]} extraArgs
 * @returns {Promise<number>}
 */
function runIsolated(toDir, extraArgs) {
  const resolvedTo = path.resolve(toDir);
  fs.mkdirSync(resolvedTo, { recursive: true, mode: 0o700 });
  const cliEntry = path.join(REPO_ROOT, 'bin', 'local-mcp.js');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cliEntry, 'start', ...extraArgs], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      env: {
        ...process.env,
        LOCAL_MCP_DATA_DIR: resolvedTo,
      },
    });
    child.on('exit', (code) => resolve(code ?? 0));
    child.on('error', (err) => {
      process.stderr.write(`Failed to launch isolated local-mcp: ${err.message}\n`);
      resolve(1);
    });
  });
}

async function main() {
  const { subcommand, from, to, reseed, extraArgs } = parseCliArgs(process.argv.slice(2));

  if (subcommand === 'seed') {
    const res = seedDevState({ from, to });
    process.stdout.write(
      `Seeded dev state: ${res.to} (from ${res.from})\n` +
        `  Copied: ${res.copied.length > 0 ? res.copied.join(', ') : '(none)'}\n` +
        `  Defaults: ${res.createdDefaults.length > 0 ? res.createdDefaults.join(', ') : '(none)'}\n`
    );
    return;
  }

  if (subcommand === 'reset') {
    const res = resetDevState({ to, from, reseed });
    process.stdout.write(`Reset dev state: ${res.to}${res.reseeded ? ' (reseeded)' : ' (removed)'}\n`);
    return;
  }

  if (subcommand === 'isolated') {
    const code = await runIsolated(to ?? DEFAULT_DEV_STATE_DIR, extraArgs);
    process.exitCode = code;
    return;
  }

  process.stdout.write(
    [
      'Usage: node scripts/dev-state.mjs <seed|reset|isolated> [options]',
      '',
      '  seed [--from <dir>] [--to <dir>]       Copy whitelisted config/DBs and scrub secrets',
      '  reset [--to <dir>] [--reseed]          Wipe dev state directory (optionally re-seed)',
      '  isolated [--to <dir>] [-- ...args]     Launch local-mcp start with LOCAL_MCP_DATA_DIR=<to>',
      '',
    ].join('\n')
  );
  if (subcommand !== 'help' && subcommand !== '--help' && subcommand !== '-h') {
    process.exitCode = 1;
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
