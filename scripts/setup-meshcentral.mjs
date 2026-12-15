// @ts-check
/**
 * Idempotent MeshCentral bootstrap module and standalone CLI (`npm run setup:meshcentral`).
 *
 * Manages `<config.dataDir>/meshcentral/` (`meshcentral-data/`, `meshcentral-files/`, `meshcentral-backups/`),
 * generates or merges hardened `config.json` (preserving `SessionKey`), bootstraps the
 * offline local admin account, writes owner-only `mcp-loginkey.txt` (`0600`), and ensures
 * the default `"Local MCP"` device group once MeshCentral is running.
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_MESHCENTRAL_SETTINGS, mergeMeshCentralSettings } from '../src/shared/settings-store.js';

const execFileAsync = promisify(execFile);

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const DEFAULT_DEVICE_GROUP_NAME = 'Local MCP';
export const DEFAULT_DEVICE_GROUP_DESC = 'Local MCP Remote Desktop';
/** Desktop notify (1) + Files notify (4) + Desktop Toolbar (64) = 69 */
export const DEFAULT_DEVICE_GROUP_CONSENT = 69;

/**
 * @typedef {Object} MeshCentralPaths
 * @property {string} baseDir
 * @property {string} dataDir
 * @property {string} filesDir
 * @property {string} backupsDir
 * @property {string} installersDir
 * @property {string} configFile
 * @property {string} loginKeyFile
 * @property {string} dbFile
 */

/**
 * @typedef {Object} MeshCentralBootstrapResult
 * @property {string} baseDir
 * @property {string} dataDir
 * @property {string} filesDir
 * @property {string} configFile
 * @property {string} loginKeyFile
 * @property {boolean} createdConfig
 * @property {boolean} updatedConfig
 * @property {boolean} createdAccount
 * @property {boolean} createdLoginKey
 * @property {boolean} skipped
 */

/**
 * @typedef {(
 *   file: string,
 *   args: string[],
 *   options: { cwd?: string, timeout?: number, windowsHide?: boolean, maxBuffer?: number, signal?: AbortSignal }
 * ) => Promise<{ stdout: string, stderr: string }>} ExecFileRunner
 */

/**
 * Resolves the default MeshCentral runtime base directory (`<dataDir>/meshcentral`).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveDefaultMeshCentralBaseDir(env = process.env) {
  if (env.LOCAL_MCP_MESHCENTRAL_DIR) {
    return path.resolve(env.LOCAL_MCP_MESHCENTRAL_DIR);
  }
  const dataDir = env.LOCAL_MCP_DATA_DIR || env.LBM_DATA_DIR || path.join(os.homedir(), '.local-mcp');
  return path.join(path.resolve(dataDir), 'meshcentral');
}

/**
 * Resolves standard runtime paths for the MeshCentral sidecar under `baseDir`.
 *
 * @param {string} baseDir
 * @returns {MeshCentralPaths}
 */
export function resolveMeshCentralPaths(baseDir) {
  const resolved = path.resolve(baseDir);
  const dataDir = path.join(resolved, 'meshcentral-data');
  const filesDir = path.join(resolved, 'meshcentral-files');
  const backupsDir = path.join(resolved, 'meshcentral-backups');
  const installersDir = path.join(resolved, 'installers');
  return {
    baseDir: resolved,
    dataDir,
    filesDir,
    backupsDir,
    installersDir,
    configFile: path.join(dataDir, 'config.json'),
    loginKeyFile: path.join(dataDir, 'mcp-loginkey.txt'),
    dbFile: path.join(dataDir, 'meshcentral.db'),
  };
}

/**
 * Resolves the installed MeshCentral server entrypoint (`node_modules/meshcentral/meshcentral.js`).
 *
 * @param {string} [projectRoot]
 * @returns {string}
 */
export function resolveMeshCentralEntry(projectRoot = PROJECT_ROOT) {
  return path.join(path.resolve(projectRoot), 'node_modules', 'meshcentral', 'meshcentral.js');
}

/**
 * Resolves the installed `meshctrl.js` CLI entrypoint (`node_modules/meshcentral/meshctrl.js`).
 *
 * @param {string} [projectRoot]
 * @returns {string}
 */
export function resolveMeshCtrlEntry(projectRoot = PROJECT_ROOT) {
  return path.join(path.resolve(projectRoot), 'node_modules', 'meshcentral', 'meshctrl.js');
}

/**
 * Builds or merges a hardened MeshCentral `config.json` document from Local MCP settings,
 * preserving an existing `SessionKey` and all unmanaged keys.
 *
 * @param {Partial<import('../src/shared/settings-store.js').MeshCentralSettings> | undefined} rawSettings
 * @param {{ filesDir: string, backupsDir?: string, existingConfig?: Record<string, unknown> | null }} options
 * @returns {Record<string, unknown>}
 */
export function buildMeshCentralConfig(rawSettings, options) {
  const settings = mergeMeshCentralSettings(rawSettings, DEFAULT_MESHCENTRAL_SETTINGS);
  const existing = options.existingConfig && typeof options.existingConfig === 'object' ? options.existingConfig : null;
  const existingSettings =
    existing && existing.settings && typeof existing.settings === 'object'
      ? /** @type {Record<string, unknown>} */ (existing.settings)
      : {};
  const existingDomains =
    existing && existing.domains && typeof existing.domains === 'object'
      ? /** @type {Record<string, Record<string, unknown>>} */ (existing.domains)
      : {};
  const existingDefaultDomain =
    existingDomains[''] && typeof existingDomains[''] === 'object' ? existingDomains[''] : {};

  const existingSessionKey =
    typeof existingSettings.SessionKey === 'string' && existingSettings.SessionKey.trim().length >= 32
      ? existingSettings.SessionKey.trim()
      : '';
  const sessionKey = existingSessionKey || crypto.randomBytes(64).toString('hex');
  const backupsDir = options.backupsDir || path.join(path.dirname(options.filesDir), 'meshcentral-backups');

  const rawAutoBackup = existingSettings.autoBackup ?? existingSettings.autobackup;
  const autoBackupDisabled = rawAutoBackup === false || rawAutoBackup === 'false';
  /** @type {Record<string, unknown>} */
  const mergedAutoBackup =
    rawAutoBackup && typeof rawAutoBackup === 'object' && !Array.isArray(rawAutoBackup)
      ? { .../** @type {Record<string, unknown>} */ (rawAutoBackup) }
      : {};
  delete mergedAutoBackup.backuppath;
  mergedAutoBackup.backupPath = backupsDir;
  if (mergedAutoBackup.keepLastDaysBackup === undefined && mergedAutoBackup.keeplastdaysbackup === undefined) {
    mergedAutoBackup.keepLastDaysBackup = 3;
  }

  /** @type {Record<string, unknown>} */
  const nextSettings = {
    ...existingSettings,
    Port: settings.port,
    RedirPort: 0,
    MpsPort: 0,
    ExactPorts: true,
    AllowLoginToken: true,
    LanOnly: settings.lanOnly,
    SelfUpdate: false,
    SessionKey: sessionKey,
    filespath: options.filesDir,
    autoBackup: autoBackupDisabled ? false : mergedAutoBackup,
  };
  delete nextSettings.autobackup;

  if (settings.externalHost) {
    nextSettings.Cert = settings.externalHost;
  } else {
    delete nextSettings.Cert;
  }

  return {
    ...(existing ?? {}),
    settings: nextSettings,
    domains: {
      ...existingDomains,
      '': {
        ...existingDefaultDomain,
        title:
          typeof existingDefaultDomain.title === 'string' ? existingDefaultDomain.title : 'Local MCP Remote Desktop',
        newAccounts: false,
        allowFraming: false,
      },
    },
  };
}

/**
 * Extracts the hexadecimal login token key from `meshcentral --logintokenkey` stdout.
 *
 * @param {string} stdout
 * @returns {string}
 */
export function extractLoginTokenKey(stdout) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^[0-9a-f]{160,}$/i.test(lines[i])) {
      return lines[i];
    }
  }
  throw new Error('MeshCentral --logintokenkey did not return a valid hexadecimal login token key.');
}

/**
 * Atomically writes a UTF-8 file and restricts permissions to owner read/write (`0o600`).
 *
 * @param {string} filePath
 * @param {string} content
 * @returns {Promise<void>}
 */
async function writeSecretFileAtomic(filePath, content) {
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  try {
    await chmod(tmpPath, 0o600).catch(() => {});
    await rename(tmpPath, filePath);
    await chmod(filePath, 0o600).catch(() => {});
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/**
 * Default safe subprocess runner (`shell: false`).
 *
 * @type {ExecFileRunner}
 */
async function defaultExecFile(file, args, options) {
  const { stdout, stderr } = await execFileAsync(file, args, {
    ...options,
    shell: false,
    encoding: 'utf8',
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
}

/**
 * Creates or merges `meshcentral-data/config.json` from Local MCP settings while preserving
 * `SessionKey` and all unmanaged fields.
 *
 * @param {MeshCentralPaths} paths
 * @param {Partial<import('../src/shared/settings-store.js').MeshCentralSettings>} [rawSettings]
 * @returns {Promise<{ created: boolean, updated: boolean, config: Record<string, unknown> }>}
 */
export async function syncMeshCentralConfigFile(paths, rawSettings) {
  await mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
  await mkdir(paths.filesDir, { recursive: true, mode: 0o700 });
  await mkdir(paths.backupsDir, { recursive: true, mode: 0o700 });

  /** @type {Record<string, unknown> | null} */
  let existingConfig = null;
  let existingRaw = '';
  const existed = existsSync(paths.configFile);
  if (existed) {
    try {
      existingRaw = await readFile(paths.configFile, 'utf8');
      const parsed = JSON.parse(existingRaw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existingConfig = /** @type {Record<string, unknown>} */ (parsed);
      }
    } catch {
      existingConfig = null;
    }
  }

  const nextConfig = buildMeshCentralConfig(rawSettings, {
    filesDir: paths.filesDir,
    backupsDir: paths.backupsDir,
    existingConfig,
  });
  const nextRaw = `${JSON.stringify(nextConfig, null, 2)}\n`;

  if (!existed) {
    await writeSecretFileAtomic(paths.configFile, nextRaw);
    return { created: true, updated: false, config: nextConfig };
  }
  if (nextRaw !== existingRaw) {
    await writeSecretFileAtomic(paths.configFile, nextRaw);
    return { created: false, updated: true, config: nextConfig };
  }
  await chmod(paths.configFile, 0o600).catch(() => {});
  return { created: false, updated: false, config: nextConfig };
}

/**
 * Idempotently bootstraps MeshCentral runtime directories under `<config.dataDir>/meshcentral/`,
 * generates or merges hardened `config.json`, creates the offline local administrator account,
 * and writes owner-only `mcp-loginkey.txt` (`0600`).
 *
 * @param {{
 *   baseDir?: string,
 *   dataDir?: string,
 *   settings?: Partial<import('../src/shared/settings-store.js').MeshCentralSettings>,
 *   meshcentralEntry?: string,
 *   nodeExecPath?: string,
 *   projectRoot?: string,
 *   execFileFn?: ExecFileRunner,
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 * }} [options]
 * @returns {Promise<MeshCentralBootstrapResult>}
 */
export async function ensureMeshCentralBootstrapped(options = {}) {
  const settings = mergeMeshCentralSettings(options.settings, DEFAULT_MESHCENTRAL_SETTINGS);
  const baseDir = options.baseDir
    ? path.resolve(options.baseDir)
    : options.dataDir
      ? path.join(path.resolve(options.dataDir), 'meshcentral')
      : resolveDefaultMeshCentralBaseDir();
  const paths = resolveMeshCentralPaths(baseDir);
  const projectRoot = options.projectRoot ? path.resolve(options.projectRoot) : PROJECT_ROOT;
  const entry = options.meshcentralEntry
    ? path.resolve(options.meshcentralEntry)
    : resolveMeshCentralEntry(projectRoot);
  const nodeExec = options.nodeExecPath || process.execPath;
  const runExec = options.execFileFn ?? defaultExecFile;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const signal = options.signal;

  const assertNotAborted = () => {
    if (signal?.aborted) {
      throw new Error('MeshCentral bootstrap aborted.');
    }
  };
  assertNotAborted();

  await mkdir(paths.baseDir, { recursive: true, mode: 0o700 });
  const cfgSync = await syncMeshCentralConfigFile(paths, settings);
  assertNotAborted();

  if (!options.execFileFn && !existsSync(entry)) {
    return {
      baseDir: paths.baseDir,
      dataDir: paths.dataDir,
      filesDir: paths.filesDir,
      configFile: paths.configFile,
      loginKeyFile: paths.loginKeyFile,
      createdConfig: cfgSync.created,
      updatedConfig: cfgSync.updated,
      createdAccount: false,
      createdLoginKey: false,
      skipped: true,
    };
  }

  const execOpts = {
    cwd: paths.baseDir,
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
    ...(signal ? { signal } : {}),
  };

  let createdAccount = false;
  if (!existsSync(paths.dbFile)) {
    assertNotAborted();
    const randomPass = crypto.randomBytes(32).toString('hex');
    await runExec(
      nodeExec,
      [
        entry,
        '--datapath',
        paths.dataDir,
        '--filespath',
        paths.filesDir,
        '--createaccount',
        settings.loginUser,
        '--pass',
        randomPass,
      ],
      execOpts
    );
    assertNotAborted();
    await runExec(
      nodeExec,
      [entry, '--datapath', paths.dataDir, '--filespath', paths.filesDir, '--adminaccount', settings.loginUser],
      execOpts
    );
    createdAccount = true;
  }

  let hasValidLoginKey = false;
  if (existsSync(paths.loginKeyFile)) {
    try {
      const existingKey = (await readFile(paths.loginKeyFile, 'utf8')).trim();
      if (/^[0-9a-f]{160,}$/i.test(existingKey)) {
        hasValidLoginKey = true;
        await chmod(paths.loginKeyFile, 0o600).catch(() => {});
      }
    } catch {
      hasValidLoginKey = false;
    }
  }

  let createdLoginKey = false;
  if (!hasValidLoginKey) {
    assertNotAborted();
    const { stdout } = await runExec(
      nodeExec,
      [entry, '--datapath', paths.dataDir, '--filespath', paths.filesDir, '--logintokenkey'],
      execOpts
    );
    assertNotAborted();
    const key = extractLoginTokenKey(stdout);
    await writeSecretFileAtomic(paths.loginKeyFile, `${key}\n`);
    createdLoginKey = true;
  }

  return {
    baseDir: paths.baseDir,
    dataDir: paths.dataDir,
    filesDir: paths.filesDir,
    configFile: paths.configFile,
    loginKeyFile: paths.loginKeyFile,
    createdConfig: cfgSync.created,
    updatedConfig: cfgSync.updated,
    createdAccount,
    createdLoginKey,
    skipped: false,
  };
}

/**
 * Ensures the default `"Local MCP"` device group exists on a running MeshCentral instance
 * using `meshctrl.js ListDeviceGroups --json` and `AddDeviceGroup` (`--consent 69`).
 *
 * @param {{
 *   baseDir?: string,
 *   settings?: Partial<import('../src/shared/settings-store.js').MeshCentralSettings>,
 *   groupName?: string,
 *   groupDesc?: string,
 *   consent?: number,
 *   meshctrlEntry?: string,
 *   nodeExecPath?: string,
 *   projectRoot?: string,
 *   execFileFn?: ExecFileRunner,
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 * }} [options]
 * @returns {Promise<{ created: boolean, groupName: string, meshId: string | null }>}
 */
export async function ensureDefaultDeviceGroup(options = {}) {
  const settings = mergeMeshCentralSettings(options.settings, DEFAULT_MESHCENTRAL_SETTINGS);
  const baseDir = options.baseDir ? path.resolve(options.baseDir) : resolveDefaultMeshCentralBaseDir();
  const paths = resolveMeshCentralPaths(baseDir);
  const projectRoot = options.projectRoot ? path.resolve(options.projectRoot) : PROJECT_ROOT;
  const meshctrl = options.meshctrlEntry ? path.resolve(options.meshctrlEntry) : resolveMeshCtrlEntry(projectRoot);
  const nodeExec = options.nodeExecPath || process.execPath;
  const runExec = options.execFileFn ?? defaultExecFile;
  const groupName = options.groupName ?? DEFAULT_DEVICE_GROUP_NAME;
  const groupDesc = options.groupDesc ?? DEFAULT_DEVICE_GROUP_DESC;
  const consent = options.consent ?? DEFAULT_DEVICE_GROUP_CONSENT;
  const url = `wss://127.0.0.1:${settings.port}`;
  const authArgs = ['--url', url, '--loginuser', settings.loginUser, '--loginkeyfile', paths.loginKeyFile];
  const execOpts = {
    cwd: paths.baseDir,
    timeout: options.timeoutMs ?? 15_000,
    windowsHide: true,
    maxBuffer: 2 * 1024 * 1024,
    ...(options.signal ? { signal: options.signal } : {}),
  };

  /**
   * Parses `ListDeviceGroups --json` stdout and finds the matching group ID.
   *
   * @param {string} raw
   * @returns {string | null}
   */
  const findGroupId = (raw) => {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        const hit = parsed.find(
          (g) => g && typeof g === 'object' && String(g.name ?? '').toLowerCase() === groupName.toLowerCase()
        );
        return hit && typeof hit._id === 'string' ? hit._id : null;
      }
    } catch {
      return null;
    }
    return null;
  };

  const listRes = await runExec(nodeExec, [meshctrl, 'ListDeviceGroups', '--json', ...authArgs], execOpts);
  const existingId = findGroupId(listRes.stdout);
  if (existingId) {
    return { created: false, groupName, meshId: existingId };
  }

  await runExec(
    nodeExec,
    [meshctrl, 'AddDeviceGroup', '--name', groupName, '--desc', groupDesc, '--consent', String(consent), ...authArgs],
    execOpts
  );

  const afterRes = await runExec(nodeExec, [meshctrl, 'ListDeviceGroups', '--json', ...authArgs], execOpts);
  return { created: true, groupName, meshId: findGroupId(afterRes.stdout) };
}

/**
 * Standalone CLI entrypoint for `npm run setup:meshcentral`.
 *
 * @returns {Promise<void>}
 */
async function main() {
  try {
    const dataDirIdx = process.argv.indexOf('--data-dir');
    const dataDir =
      dataDirIdx !== -1 && process.argv[dataDirIdx + 1] && !process.argv[dataDirIdx + 1].startsWith('-')
        ? process.argv[dataDirIdx + 1]
        : undefined;
    const result = await ensureMeshCentralBootstrapped(dataDir ? { dataDir } : {});
    if (result.skipped) {
      console.log('[meshcentral-setup] MeshCentral package not found; skipping bootstrap.');
      return;
    }
    const actions = [];
    if (result.createdConfig) actions.push('config.json');
    else if (result.updatedConfig) actions.push('updated config.json');
    if (result.createdAccount) actions.push('admin account');
    if (result.createdLoginKey) actions.push('mcp-loginkey.txt');
    const summary = actions.length > 0 ? actions.join(', ') : 'already initialized';
    console.log(`[meshcentral-setup] Ready at ${result.dataDir} (${summary}).`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[meshcentral-setup] Failed: ${message}`);
    process.exitCode = 1;
  }
}

const isDirectExecution =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectExecution) {
  await main();
}
