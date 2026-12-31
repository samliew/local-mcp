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
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  installOptionalPackage,
  isOptionalPackageInstalled,
  resolveOptionalPackagePath,
} from '../src/shared/optional-runtime.js';
import { DEFAULT_MESHCENTRAL_SETTINGS, mergeMeshCentralSettings } from '../src/shared/settings-store.js';
import { patchMeshCentral } from './patch-meshcentral.mjs';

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
 * @property {string} [viewsDir]
 * @property {string} configFile
 * @property {string} loginKeyFile
 * @property {string} dbFile
 * @property {string} webCertFile
 * @property {string} webKeyFile
 */

/**
 * @typedef {Object} MeshCentralWebCertInfo
 * @property {boolean} exists
 * @property {boolean} trusted
 * @property {boolean} isTailscale
 * @property {string | null} commonName
 * @property {string | null} issuer
 * @property {string | null} validTo
 * @property {number | null} daysRemaining
 * @property {string[]} [altNames]
 */

/**
 * @typedef {Object} TailscaleCertProvisionResult
 * @property {boolean} provisioned
 * @property {boolean} updated
 * @property {boolean} skipped
 * @property {string | null} dnsName
 * @property {string} reason
 * @property {string} [permissionWarning]
 * @property {string} [manualCommand]
 * @property {string[]} [steps]
 * @property {MeshCentralWebCertInfo | null} [certInfo]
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
 * @property {TailscaleCertProvisionResult | null} [tailscaleCert]
 */

/**
 * @typedef {(
 *   file: string,
 *   args: string[],
 *   options: { cwd?: string, env?: NodeJS.ProcessEnv, timeout?: number, windowsHide?: boolean, maxBuffer?: number, signal?: AbortSignal }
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
  const viewsDir = path.join(resolved, 'meshcentral-web', 'views');
  return {
    baseDir: resolved,
    dataDir,
    filesDir,
    backupsDir,
    installersDir,
    viewsDir,
    configFile: path.join(dataDir, 'config.json'),
    loginKeyFile: path.join(dataDir, 'mcp-loginkey.txt'),
    dbFile: path.join(dataDir, 'meshcentral.db'),
    webCertFile: path.join(dataDir, 'webserver-cert-public.crt'),
    webKeyFile: path.join(dataDir, 'webserver-cert-private.key'),
  };
}

const INTERNAL_RSA_CERT_FILES = Object.freeze([
  'root-cert-public.crt',
  'root-cert-private.key',
  'mpsserver-cert-public.crt',
  'mpsserver-cert-private.key',
  'agentserver-cert-public.crt',
  'agentserver-cert-private.key',
  'codesign-cert-public.crt',
  'codesign-cert-private.key',
]);

const VALID_TAILSCALE_DNS_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.ts\.net$/i;

/**
 * Checks whether MeshCentral's four internal RSA certificate pairs (`root`, `mpsserver`,
 * `agentserver`, `codesign`) already exist on disk.
 *
 * MeshCentral v1.3.1 only supports ECDSA web certificates (like Tailscale's Let's Encrypt certs)
 * via Node's native `crypto.X509Certificate` fast-path once all internal certificates exist and
 * `KeepCerts: true` is set; writing an ECDSA web cert before internal certs exist would trigger
 * `node-forge` RSA parsing and crash.
 *
 * @param {MeshCentralPaths} paths
 * @returns {boolean}
 */
export function hasInternalMeshCentralCerts(paths) {
  return INTERNAL_RSA_CERT_FILES.every((name) => existsSync(path.join(paths.dataDir, name)));
}

/**
 * Extracts a named field (`CN=`, `O=`, etc.) from a Node `X509Certificate` subject/issuer string.
 *
 * @param {string} dn
 * @param {string} field
 * @returns {string | null}
 */
function extractDnField(dn, field) {
  const prefix = `${field}=`;
  for (const line of String(dn || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith(prefix)) {
      return trimmed.slice(prefix.length).trim() || null;
    }
  }
  return null;
}

/**
 * Inspects MeshCentral's active `webserver-cert-public.crt` (read-only) to determine whether
 * it is a trusted Tailscale TLS certificate or a self-signed MeshCentralRoot certificate.
 *
 * @param {MeshCentralPaths} paths
 * @returns {MeshCentralWebCertInfo}
 */
export function inspectMeshCentralWebCert(paths) {
  /** @type {MeshCentralWebCertInfo} */
  const empty = {
    exists: false,
    trusted: false,
    isTailscale: false,
    commonName: null,
    issuer: null,
    validTo: null,
    daysRemaining: null,
  };
  if (!existsSync(paths.webCertFile)) {
    return empty;
  }
  try {
    const pem = readFileSync(paths.webCertFile, 'utf8');
    const firstBlockMatch = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/.exec(pem);
    if (!firstBlockMatch) {
      return { ...empty, exists: true };
    }
    const x509 = new crypto.X509Certificate(firstBlockMatch[0]);
    const commonName = extractDnField(x509.subject, 'CN');
    const issuerOrg = extractDnField(x509.issuer, 'O');
    const issuerCn = extractDnField(x509.issuer, 'CN');
    const issuer = issuerOrg && issuerCn ? `${issuerOrg} (${issuerCn})` : (issuerCn ?? issuerOrg ?? null);
    const validToMs = Date.parse(x509.validTo);
    const validTo = Number.isFinite(validToMs) ? new Date(validToMs).toISOString() : null;
    const daysRemaining = Number.isFinite(validToMs) ? Math.floor((validToMs - Date.now()) / 86_400_000) : null;
    const isSelfSignedMesh = Boolean(issuerCn && /^MeshCentralRoot-/i.test(issuerCn)) || x509.subject === x509.issuer;
    const notExpired = Number.isFinite(validToMs) && validToMs > Date.now();
    const trusted = !isSelfSignedMesh && notExpired;

    const altNames = String(x509.subjectAltName || '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => /^DNS:/i.test(s))
      .map((s) => s.slice(4).trim().toLowerCase());
    const cnLower = (commonName || '').toLowerCase();
    const isTailscale = trusted && (cnLower.endsWith('.ts.net') || altNames.some((n) => n.endsWith('.ts.net')));

    return {
      exists: true,
      trusted,
      isTailscale,
      commonName,
      issuer,
      validTo,
      daysRemaining,
      altNames,
    };
  } catch {
    return { ...empty, exists: true };
  }
}

/**
 * Resolves the installed MeshCentral server entrypoint (`meshcentral/meshcentral.js`)
 * from local `node_modules/` first, or `~/.local-mcp/optional-deps/node_modules/` when
 * using the default project root.
 *
 * @param {string} [projectRoot]
 * @returns {string}
 */
export function resolveMeshCentralEntry(projectRoot = PROJECT_ROOT) {
  const resolvedRoot = path.resolve(projectRoot);
  if (resolvedRoot === PROJECT_ROOT) {
    const resolved = resolveOptionalPackagePath('meshcentral', 'meshcentral.js', { projectRoot: resolvedRoot });
    if (resolved) return resolved;
  }
  return path.join(resolvedRoot, 'node_modules', 'meshcentral', 'meshcentral.js');
}

/**
 * Resolves the installed `meshctrl.js` CLI entrypoint (`meshcentral/meshctrl.js`)
 * from local `node_modules/` first, or `~/.local-mcp/optional-deps/node_modules/` when
 * using the default project root.
 *
 * @param {string} [projectRoot]
 * @returns {string}
 */
export function resolveMeshCtrlEntry(projectRoot = PROJECT_ROOT) {
  const resolvedRoot = path.resolve(projectRoot);
  if (resolvedRoot === PROJECT_ROOT) {
    const resolved = resolveOptionalPackagePath('meshcentral', 'meshctrl.js', { projectRoot: resolvedRoot });
    if (resolved) return resolved;
  }
  return path.join(resolvedRoot, 'node_modules', 'meshcentral', 'meshctrl.js');
}

/**
 * Builds or merges a hardened MeshCentral `config.json` document from Local MCP settings,
 * preserving an existing `SessionKey` and all unmanaged keys.
 *
 * @param {Partial<import('../src/shared/settings-store.js').MeshCentralSettings> | undefined} rawSettings
 * @param {{ filesDir: string, backupsDir?: string, viewsDir?: string, keepCerts?: boolean, existingConfig?: Record<string, unknown> | null }} options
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
    compression: true,
    webrtc: true,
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

  if (options.keepCerts === true) {
    nextSettings.KeepCerts = true;
  } else if (options.keepCerts === false) {
    delete nextSettings.KeepCerts;
    delete nextSettings.keepcerts;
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
        sitestyle: 3,
        nightmode: 1,
        ...(options.viewsDir ? { webviewspath: options.viewsDir } : {}),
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
 * Patches MeshCentral's `sharing-mobile.handlebars` template to:
 * 1. Remove the blue `#masthead` ("Local MCP Remote") header and reclaim its 50px height.
 * 2. Check `features2 & 1` instead of `features & 512` in the Quality dropdown so values above 50% are selectable.
 * 3. Use flex-contained responsive sizing on `#DeskParent` / `#Desk` so the remote desktop canvas is never clipped on mobile.
 *
 * @param {string} source
 * @returns {string}
 */
export function patchSharingMobileTemplate(source) {
  let out = String(source ?? '');

  // 1. Hide masthead header and move page_content to top: 0
  out = out.replace(
    '<div id=masthead style="background:url(logo.png) 0px 0px;background-size:341px 50px;background-color:#036;background-repeat:no-repeat;height:50px;width:100%;overflow:hidden">',
    '<div id=masthead style="display:none;height:0;overflow:hidden">'
  );
  out = out.replace(
    '<div id=page_content style="position:absolute;bottom:32px;top:50px;width:100%">',
    '<div id=page_content style="position:absolute;bottom:32px;top:0px;width:100%">'
  );
  out = out.replace("QV('mastheadx', !fullscreen);", "QV('mastheadx', false);");
  out = out.replace("QV('masthead', !fullscreen);", "QV('masthead', false);");
  out = out.replace("QS('page_content').top = '50px';", "QS('page_content').top = '0px';");

  // 2. Fix quality selector bitmask check (matches desktop sharing.handlebars) and default to 80%
  out = out.replace(
    "var r = '', ops = (features & 512) ? [100, 90, 70, 50, 40, 30, 20, 10, 5, 1] : [50, 40, 30, 20, 10, 5, 1];",
    "var r = '', ops = (features2 & 1) ? [100, 90, 80, 70, 60, 50, 40, 30, 20, 10, 5, 1] : [60, 50, 40, 30, 20, 10, 5, 1];"
  );
  out = out.replace(
    'var desktopsettings = { encoding: 2, showfocus: false, showmouse: true, showcad: true, quality: 40, scaling: 1024, framerate: 50, autolock: false };',
    'var desktopsettings = { encoding: 2, showfocus: false, showmouse: true, showcad: true, quality: 80, scaling: 1024, framerate: 20, autolock: false };'
  );
  // Hide the redundant mobile device-name header bar to reclaim ~55px vertically
  out = out.replace(
    '<table id=p10deskTopTable cellspacing=0 style="margin:0;padding:0;border-spacing:0;border:0;position:absolute;top:0">',
    '<table id=p10deskTopTable cellspacing=0 style="display:none;margin:0;padding:0;border-spacing:0;border:0;position:absolute;top:0">'
  );
  out = out.replaceAll("QV('p10deskTopTable', !fullscreen);", "QV('p10deskTopTable', false);");
  out = out.replace(
    '<div id=p10desktop style="overflow:hidden;position:absolute;top:55px;bottom:0px;width:100%;display:none">',
    '<div id=p10desktop style="overflow:hidden;position:absolute;top:0px;bottom:0px;width:100%;display:none">'
  );
  out = out.replace(
    '<div id=p10terminal style="overflow:hidden;position:absolute;top:55px;bottom:0px;width:100%;display:none;background-color:#333">',
    '<div id=p10terminal style="overflow:hidden;position:absolute;top:0px;bottom:0px;width:100%;display:none;background-color:#333">'
  );
  out = out.replace(
    '<div id=p10files style="position:absolute;top:55px;bottom:0px;width:100%;display:none">',
    '<div id=p10files style="position:absolute;top:0px;bottom:0px;width:100%;display:none">'
  );
  out = out.replaceAll("QS('p10desktop').top = '55px';", "QS('p10desktop').top = '0px';");
  out = out.replaceAll("QS('p10terminal').top = '55px';", "QS('p10terminal').top = '0px';");
  out = out.replace(
    'd7bitmapquality.value = 40; // Default value',
    'd7bitmapquality.value = (ops.indexOf(80) >= 0) ? 80 : 60; // Default value'
  );

  // 3. Flex-center and contain canvas so mobile desktop render is never cut off
  out = out.replace(
    '<div id=DeskParent style="height:100%">',
    '<div id=DeskParent style="height:100%;width:100%;display:flex;align-items:center;justify-content:center;overflow:hidden">'
  );
  out = out.replace(
    '                                <canvas id=Desk width=640 height=200 style="width:100%;-ms-touch-action:none;margin-left:0px"',
    '                                <canvas id=Desk width=640 height=200 style="max-width:100%;max-height:100%;width:auto;height:auto;object-fit:contain;display:block;-ms-touch-action:none;margin:0"'
  );
  out = out.replace(
    /var parentH = Q\('DeskParent'\)\.clientHeight,[\s\S]*?QS\('Desk'\)\['margin-bottom'\] = x \+ 'px';/,
    [
      "QS('Desk').width = 'auto';",
      "QS('Desk').height = 'auto';",
      "QS('Desk').maxWidth = '100%';",
      "QS('Desk').maxHeight = '100%';",
      "QS('Desk')['margin-top'] = '0px';",
      "QS('Desk')['margin-bottom'] = '0px';",
      "QS('DeskParent').overflow = 'hidden';",
    ].join('\n                ')
  );

  return out;
}

/**
 * Materialises patched `sharing-mobile.handlebars` and `sharing-mobile-min.handlebars`
 * overrides under `paths.viewsDir` from the installed MeshCentral package.
 *
 * @param {MeshCentralPaths} paths
 * @param {{ projectRoot?: string }} [options]
 * @returns {Promise<boolean>}
 */
export async function syncMeshCentralSharingMobileView(paths, options = {}) {
  const viewsDir = paths.viewsDir || path.join(paths.baseDir, 'meshcentral-web', 'views');
  const projectRoot = options.projectRoot ? path.resolve(options.projectRoot) : PROJECT_ROOT;
  const sourcePath =
    (projectRoot === PROJECT_ROOT
      ? resolveOptionalPackagePath('meshcentral', path.join('views', 'sharing-mobile.handlebars'), { projectRoot })
      : null) ?? path.join(projectRoot, 'node_modules', 'meshcentral', 'views', 'sharing-mobile.handlebars');
  if (!existsSync(sourcePath)) {
    return false;
  }
  const source = await readFile(sourcePath, 'utf8');
  const patched = patchSharingMobileTemplate(source);
  await mkdir(viewsDir, { recursive: true, mode: 0o700 });
  for (const filename of ['sharing-mobile.handlebars', 'sharing-mobile-min.handlebars']) {
    const dest = path.join(viewsDir, filename);
    const current = existsSync(dest) ? await readFile(dest, 'utf8').catch(() => '') : '';
    if (current !== patched) {
      await writeFile(dest, patched, { encoding: 'utf8', mode: 0o644 });
    }
  }
  return true;
}

/**
 * Creates or merges `meshcentral-data/config.json` from Local MCP settings while preserving
 * `SessionKey` and all unmanaged fields.
 *
 * @param {MeshCentralPaths} paths
 * @param {Partial<import('../src/shared/settings-store.js').MeshCentralSettings>} [rawSettings]
 * @param {{ keepCerts?: boolean }} [options]
 * @returns {Promise<{ created: boolean, updated: boolean, config: Record<string, unknown> }>}
 */
export async function syncMeshCentralConfigFile(paths, rawSettings, options = {}) {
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
      console.warn(`[meshcentral-setup] Existing ${paths.configFile} is invalid JSON; regenerating config.`);
      existingConfig = null;
    }
  }

  const hasPatchedViews = await syncMeshCentralSharingMobileView(paths).catch(() => false);
  const viewsDir = hasPatchedViews ? paths.viewsDir || path.join(paths.baseDir, 'meshcentral-web', 'views') : undefined;
  const nextConfig = buildMeshCentralConfig(rawSettings, {
    filesDir: paths.filesDir,
    backupsDir: paths.backupsDir,
    ...(viewsDir ? { viewsDir } : {}),
    ...(options.keepCerts !== undefined ? { keepCerts: options.keepCerts } : {}),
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
 * Resolves the local host's Tailscale MagicDNS hostname (`*.ts.net`) via `tailscale status --json`.
 *
 * @param {{
 *   tailscaleBin?: string,
 *   execFileFn?: ExecFileRunner,
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 * }} [options]
 * @returns {Promise<string | null>}
 */
export async function resolveTailscaleDnsName(options = {}) {
  const bin = options.tailscaleBin || 'tailscale';
  const runExec = options.execFileFn ?? defaultExecFile;
  try {
    const { stdout } = await runExec(bin, ['status', '--json'], {
      timeout: options.timeoutMs ?? 5_000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const parsed = JSON.parse(String(stdout || '{}'));
    const rawDns = typeof parsed?.Self?.DNSName === 'string' ? parsed.Self.DNSName.trim().replace(/\.$/, '') : '';
    if (rawDns && VALID_TAILSCALE_DNS_RE.test(rawDns)) {
      return rawDns.toLowerCase();
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Redacts CLI secrets (`--pass`, `--loginkey`, `--loginpass`, `--loginkeyfile`, Bearer tokens,
 * long hex keys, and explicit extra secrets) from setup error messages.
 *
 * @param {string} rawText
 * @param {string[]} [extraSecrets]
 * @returns {string}
 */
export function redactSetupMessage(rawText, extraSecrets = []) {
  let out = String(rawText ?? '');
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(/(--(?:pass|loginkey|loginpass|loginkeyfile)(?:=|\s+))(?:"[^"]*"|'[^']*'|\S+)/gi, '$1[REDACTED]');
  out = out.replace(/(Authorization:\s*Bearer\s+)\S+/gi, '$1[REDACTED]');
  out = out.replace(/\b[0-9a-f]{64,}\b/gi, '[REDACTED_HEX]');
  return out;
}

/**
 * Provisions a trusted Tailscale Let's Encrypt TLS certificate (`tailscale cert`) into
 * MeshCentral's `webserver-cert-public.crt` and `webserver-cert-private.key` (mode `0600`)
 * and sets `KeepCerts: true` in `meshcentral-data/config.json`.
 *
 * Safely defers on a brand-new install until MeshCentral's four internal RSA certificate pairs
 * exist, and skips cleanly if Tailscale is unavailable or HTTPS certs are not enabled on the tailnet.
 *
 * @param {{
 *   baseDir?: string,
 *   dataDir?: string,
 *   paths?: MeshCentralPaths,
 *   settings?: Partial<import('../src/shared/settings-store.js').MeshCentralSettings>,
 *   tailscaleBin?: string,
 *   dnsName?: string | null,
 *   minValidity?: string,
 *   force?: boolean,
 *   execFileFn?: ExecFileRunner,
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 * }} [options]
 * @returns {Promise<TailscaleCertProvisionResult>}
 */
export async function provisionTailscaleMeshCentralCert(options = {}) {
  const settings = mergeMeshCentralSettings(options.settings, DEFAULT_MESHCENTRAL_SETTINGS);
  const paths =
    options.paths ??
    resolveMeshCentralPaths(
      options.baseDir
        ? path.resolve(options.baseDir)
        : options.dataDir
          ? path.join(path.resolve(options.dataDir), 'meshcentral')
          : resolveDefaultMeshCentralBaseDir()
    );

  if (!hasInternalMeshCentralCerts(paths)) {
    return {
      provisioned: false,
      updated: false,
      skipped: true,
      dnsName: null,
      reason: 'internal_certs_missing',
      certInfo: inspectMeshCentralWebCert(paths),
    };
  }

  const bin = options.tailscaleBin || 'tailscale';
  const runExec = options.execFileFn ?? defaultExecFile;
  const minValidity = options.minValidity || '720h';

  let dnsName = typeof options.dnsName === 'string' ? options.dnsName.trim().replace(/\.$/, '').toLowerCase() : '';
  if (dnsName && !VALID_TAILSCALE_DNS_RE.test(dnsName)) {
    dnsName = '';
  }
  if (!dnsName) {
    dnsName =
      (await resolveTailscaleDnsName({
        tailscaleBin: bin,
        execFileFn: runExec,
        timeoutMs: 5_000,
        signal: options.signal,
      })) ?? '';
  }
  if (!dnsName) {
    return {
      provisioned: false,
      updated: false,
      skipped: true,
      dnsName: null,
      reason: 'tailscale_unavailable',
      certInfo: inspectMeshCentralWebCert(paths),
    };
  }

  const existingInfo = inspectMeshCentralWebCert(paths);
  const existingMatchesDns =
    existingInfo.commonName?.toLowerCase() === dnsName || Boolean(existingInfo.altNames?.includes(dnsName));
  if (
    !options.force &&
    existingInfo.isTailscale &&
    existingMatchesDns &&
    typeof existingInfo.daysRemaining === 'number' &&
    existingInfo.daysRemaining > 30
  ) {
    const cfgSync = await syncMeshCentralConfigFile(paths, settings, { keepCerts: true });
    return {
      provisioned: true,
      updated: cfgSync.updated,
      skipped: false,
      dnsName,
      reason: 'already_valid',
      certInfo: existingInfo,
    };
  }

  await mkdir(paths.dataDir, { recursive: true, mode: 0o700 });
  const suffix = `${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const tmpCert = `${paths.webCertFile}.${suffix}`;
  const tmpKey = `${paths.webKeyFile}.${suffix}`;

  try {
    await runExec(bin, ['cert', '--min-validity', minValidity, '--cert-file', tmpCert, '--key-file', tmpKey, dnsName], {
      cwd: paths.dataDir,
      timeout: options.timeoutMs ?? 25_000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
      ...(options.signal ? { signal: options.signal } : {}),
    });

    if (!existsSync(tmpCert) || !existsSync(tmpKey)) {
      throw new Error('tailscale cert did not produce certificate and private key files.');
    }

    const nextCertPem = await readFile(tmpCert, 'utf8');
    const nextKeyPem = await readFile(tmpKey, 'utf8');
    const firstCertMatch = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/.exec(nextCertPem);
    if (!firstCertMatch) {
      throw new Error('Provisioned Tailscale certificate file is missing a PEM certificate block.');
    }
    if (!/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/.test(nextKeyPem)) {
      throw new Error('Provisioned Tailscale key file is missing a PEM private key block.');
    }
    // Validate X.509 certificate structure using Node's native parser
    new crypto.X509Certificate(firstCertMatch[0]);

    const prevCertPem = existsSync(paths.webCertFile) ? await readFile(paths.webCertFile, 'utf8').catch(() => '') : '';
    const prevKeyPem = existsSync(paths.webKeyFile) ? await readFile(paths.webKeyFile, 'utf8').catch(() => '') : '';
    const certChanged = prevCertPem !== nextCertPem || prevKeyPem !== nextKeyPem;

    /** @type {string[]} */
    const chmodWarnings = [];
    const safeChmod600 = async (/** @type {string} */ filePath) => {
      try {
        await chmod(filePath, 0o600);
      } catch (chmodErr) {
        const code = /** @type {NodeJS.ErrnoException} */ (chmodErr)?.code;
        if (code === 'EPERM' || code === 'EACCES') {
          chmodWarnings.push(`Could not chmod 0600 ${path.basename(filePath)} (${code})`);
        }
      }
    };

    await safeChmod600(tmpCert);
    await safeChmod600(tmpKey);
    const backupCert = `${paths.webCertFile}.bak-${suffix}`;
    const backupKey = `${paths.webKeyFile}.bak-${suffix}`;
    const hadPrevCert = existsSync(paths.webCertFile);
    const hadPrevKey = existsSync(paths.webKeyFile);
    if (hadPrevCert) await rename(paths.webCertFile, backupCert);
    if (hadPrevKey) await rename(paths.webKeyFile, backupKey);
    try {
      await rename(tmpCert, paths.webCertFile);
      await rename(tmpKey, paths.webKeyFile);
    } catch (renameErr) {
      if (hadPrevCert && existsSync(backupCert)) await rename(backupCert, paths.webCertFile).catch(() => {});
      if (hadPrevKey && existsSync(backupKey)) await rename(backupKey, paths.webKeyFile).catch(() => {});
      throw renameErr;
    } finally {
      await unlink(backupCert).catch(() => {});
      await unlink(backupKey).catch(() => {});
    }
    await safeChmod600(paths.webCertFile);
    await safeChmod600(paths.webKeyFile);

    const cfgSync = await syncMeshCentralConfigFile(paths, settings, { keepCerts: true });
    const certInfo = inspectMeshCentralWebCert(paths);
    const permissionWarning =
      chmodWarnings.length > 0
        ? `${chmodWarnings.join('; ')}. File may be root-owned; fix ownership in your terminal.`
        : undefined;
    return {
      provisioned: true,
      updated: certChanged || cfgSync.updated,
      skipped: false,
      dnsName,
      reason: certChanged ? 'provisioned' : 'already_current',
      ...(permissionWarning
        ? {
            permissionWarning,
            manualCommand:
              process.platform === 'win32'
                ? undefined
                : `sudo chown -R "$(id -un):$(id -gn)" '${paths.dataDir.replace(/'/g, "'\\''")}'`,
            steps: [
              'Restore ownership of the MeshCentral data directory to the current user (do not run Local MCP as root).',
              'Re-run Local Desktop Self-Repair to verify 0600 permissions on TLS files.',
            ],
          }
        : {}),
      certInfo,
    };
  } catch (err) {
    await unlink(tmpCert).catch(() => {});
    await unlink(tmpKey).catch(() => {});
    const rawMsg = err instanceof Error ? err.message : String(err);
    const isOperatorDenied = /access denied|not permitted|permission denied|operator/i.test(rawMsg);
    return {
      provisioned: false,
      updated: false,
      skipped: true,
      dnsName,
      reason: `tailscale_cert_failed: ${redactSetupMessage(rawMsg, [paths.loginKeyFile])}`,
      ...(isOperatorDenied
        ? {
            manualCommand:
              process.platform === 'win32'
                ? 'tailscale cert (run in an elevated terminal or allow local user operator access)'
                : 'sudo tailscale set --operator="$USER"',
            steps: [
              'Grant your user Tailscale operator privileges so Local MCP can renew TLS certs without root.',
              'Re-run Local Desktop Self-Repair after setting the operator.',
            ],
          }
        : {}),
      certInfo: inspectMeshCentralWebCert(paths),
    };
  }
}

/**
 * Idempotently bootstraps MeshCentral runtime directories under `<config.dataDir>/meshcentral/`,
 * generates or merges hardened `config.json`, creates the offline local administrator account,
 * writes owner-only `mcp-loginkey.txt` (`0600`), and provisions a trusted Tailscale TLS
 * certificate when Tailscale and MeshCentral's internal certificates are present.
 *
 * @param {{
 *   baseDir?: string,
 *   dataDir?: string,
 *   settings?: Partial<import('../src/shared/settings-store.js').MeshCentralSettings>,
 *   meshcentralEntry?: string,
 *   nodeExecPath?: string,
 *   projectRoot?: string,
 *   execFileFn?: ExecFileRunner,
 *   tailscaleBin?: string,
 *   tailscaleExecFileFn?: ExecFileRunner,
 *   provisionTailscaleCert?: boolean,
 *   forceTailscaleCert?: boolean,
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
    try {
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
    } catch (err) {
      throw new Error(
        redactSetupMessage(err instanceof Error ? err.message : String(err), [randomPass, paths.loginKeyFile])
      );
    }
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
    /** @type {string} */
    let stdout;
    try {
      const res = await runExec(
        nodeExec,
        [entry, '--datapath', paths.dataDir, '--filespath', paths.filesDir, '--logintokenkey'],
        execOpts
      );
      stdout = res.stdout;
    } catch (err) {
      throw new Error(redactSetupMessage(err instanceof Error ? err.message : String(err), [paths.loginKeyFile]));
    }
    assertNotAborted();
    const key = extractLoginTokenKey(stdout);
    await writeSecretFileAtomic(paths.loginKeyFile, `${key}\n`);
    createdLoginKey = true;
  }

  let tailscaleCert = /** @type {TailscaleCertProvisionResult | null} */ (null);
  const shouldProvisionTsCert =
    options.provisionTailscaleCert !== false &&
    (Boolean(options.tailscaleExecFileFn) || !options.execFileFn || options.provisionTailscaleCert === true);
  if (shouldProvisionTsCert && hasInternalMeshCentralCerts(paths)) {
    assertNotAborted();
    tailscaleCert = await provisionTailscaleMeshCentralCert({
      paths,
      settings,
      tailscaleBin: options.tailscaleBin,
      force: Boolean(options.forceTailscaleCert),
      execFileFn: options.tailscaleExecFileFn ?? defaultExecFile,
      signal,
    });
  }

  return {
    baseDir: paths.baseDir,
    dataDir: paths.dataDir,
    filesDir: paths.filesDir,
    configFile: paths.configFile,
    loginKeyFile: paths.loginKeyFile,
    createdConfig: cfgSync.created,
    updatedConfig: cfgSync.updated || Boolean(tailscaleCert?.updated),
    createdAccount,
    createdLoginKey,
    skipped: false,
    tailscaleCert,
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

  try {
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
    const createdId = findGroupId(afterRes.stdout);
    if (!createdId) {
      throw new Error(`Device group "${groupName}" was not found after AddDeviceGroup.`);
    }
    return { created: true, groupName, meshId: createdId };
  } catch (err) {
    throw new Error(redactSetupMessage(err instanceof Error ? err.message : String(err), [paths.loginKeyFile]));
  }
}

/**
 * Standalone CLI entrypoint for `npm run setup:meshcentral`.
 *
 * @returns {Promise<void>}
 */
async function main() {
  try {
    const dataDirIdx = process.argv.indexOf('--data-dir');
    if (dataDirIdx !== -1 && (!process.argv[dataDirIdx + 1] || process.argv[dataDirIdx + 1].startsWith('-'))) {
      throw new Error('Missing value for --data-dir.');
    }
    const dataDir = dataDirIdx !== -1 ? process.argv[dataDirIdx + 1] : undefined;
    if (!isOptionalPackageInstalled('meshcentral', { projectRoot: PROJECT_ROOT })) {
      console.log('[meshcentral-setup] Installing optional runtime meshcentral into ~/.local-mcp/optional-deps/...');
      await installOptionalPackage('meshcentral', {
        onProgress: (ev) => {
          console.log(`[meshcentral-setup] ${ev.message}`);
        },
      });
    }
    const resolvedMeshEntry = resolveMeshCentralEntry(PROJECT_ROOT);
    if (existsSync(resolvedMeshEntry)) {
      const patchResult = patchMeshCentral(resolvedMeshEntry);
      if (patchResult.patched) {
        console.log(`[meshcentral-setup] Patched meshcentral.js (${patchResult.changes.join(', ')}).`);
      }
    }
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
    if (result.tailscaleCert?.provisioned && result.tailscaleCert.dnsName) {
      actions.push(`Tailscale TLS cert (${result.tailscaleCert.dnsName})`);
    }
    const summary = actions.length > 0 ? actions.join(', ') : 'already initialized';
    console.log(`[meshcentral-setup] Ready at ${result.dataDir} (${summary}).`);
  } catch (err) {
    const message = redactSetupMessage(err instanceof Error ? err.message : String(err));
    console.error(`[meshcentral-setup] Failed: ${message}`);
    process.exitCode = 1;
  }
}

const isDirectExecution =
  Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectExecution) {
  await main();
}
