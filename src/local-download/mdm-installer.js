// @ts-check
/**
 * Checksum-verified portable sidecar installer and preflight verifier for
 * Mister Download Manager (`anefzaoui/misterdownloadmanager`, GPL-3.0).
 *
 * Downloads official release archives on demand into `<config.binDir>/mdm/`,
 * verifies SHA-256 digests against the release's `SHA256SUMS.txt`, unpacks safely
 * via `archive.js`, isolates runtime state outside the binary folder, and runs
 * `misterdownloadmanager --self-check`.
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { extractArchiveSafely } from './archive.js';

const execFileAsync = promisify(execFile);

export const MDM_REPO = 'anefzaoui/misterdownloadmanager';
export const DEFAULT_MDM_VERSION = '0.6.0';
const SELF_CHECK_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 180_000;
const METADATA_TIMEOUT_MS = 30_000;
const MAX_ARCHIVE_DOWNLOAD_BYTES = 250 * 1024 * 1024; // 250 MiB safety ceiling

/**
 * @typedef {Object} MdmVersionInfo
 * @property {string} version
 * @property {string} asset
 * @property {string} sha256
 * @property {string} installedAt
 */

/**
 * @typedef {Object} ResolvedMdmBinaries
 * @property {boolean} installed
 * @property {string | null} appBin
 * @property {string | null} cliBin
 * @property {'override' | 'managed' | null} source
 * @property {MdmVersionInfo | null} versionInfo
 */

/**
 * @typedef {Object} MdmSelfCheckResult
 * @property {boolean} ok
 * @property {boolean} headlessReady
 * @property {number} code
 * @property {string[]} missing
 * @property {Record<string, string>} checks
 * @property {string | null} warning
 * @property {string | null} error
 * @property {string} rawOutput
 */

/**
 * @typedef {Object} MdmInstallResult
 * @property {boolean} ok
 * @property {string} version
 * @property {string} asset
 * @property {string} appBin
 * @property {string | null} cliBin
 * @property {string} sha256
 * @property {MdmSelfCheckResult | null} selfCheck
 */

/**
 * @typedef {(
 *   file: string,
 *   args: string[],
 *   options: { timeout?: number, windowsHide?: boolean, maxBuffer?: number, signal?: AbortSignal }
 * ) => Promise<{ stdout: string, stderr: string }>} MdmExecFileFn
 */

/** @type {MdmExecFileFn} */
const defaultExecFile = (file, args, options) =>
  execFileAsync(file, args, { ...options, encoding: 'utf8' }).then((res) => ({
    stdout: String(res.stdout ?? ''),
    stderr: String(res.stderr ?? ''),
  }));

/**
 * Resolves the default managed MDM binary directory (`<dataDir>/bin/mdm`).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function resolveDefaultMdmBinDir(env = process.env) {
  if (env.LOCAL_MCP_MDM_BIN_DIR) {
    return path.resolve(env.LOCAL_MCP_MDM_BIN_DIR);
  }
  const dataDir = env.LOCAL_MCP_DATA_DIR || env.LBM_DATA_DIR || path.join(os.homedir(), '.local-mcp');
  return path.join(path.resolve(dataDir), 'bin', 'mdm');
}

/**
 * Resolves the official portable release asset filename for the given platform and CPU architecture.
 * Throws a clear manual-install error on unsupported platforms (including macOS `.dmg`).
 *
 * @param {string} version - Semantic version without leading `v` (e.g. `0.6.0`).
 * @param {NodeJS.Platform} [platform]
 * @param {string} [arch]
 * @returns {string}
 */
export function resolveMdmAssetName(version, platform = process.platform, arch = process.arch) {
  const cleanVer = String(version ?? '')
    .trim()
    .replace(/^v/i, '');
  if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(cleanVer)) {
    throw new Error(`Invalid Mister Download Manager version "${version}".`);
  }

  if (platform === 'darwin') {
    throw new Error(
      'Automatic portable installation is not supported on macOS (upstream ships experimental un-notarised .dmg builds only). ' +
        'Install Mister Download Manager manually from https://github.com/anefzaoui/misterdownloadmanager/releases and set ' +
        'services.download.binaryPath to "/Applications/Mister Download Manager.app/Contents/MacOS/misterdownloadmanager".'
    );
  }

  /** @type {Record<string, string>} */
  const assetMap = {
    'win32:x64': `MisterDownloadManager-${cleanVer}-portable.zip`,
    'win32:arm64': `MisterDownloadManager-${cleanVer}-portable-arm64.zip`,
    'win32:ia32': `MisterDownloadManager-${cleanVer}-portable-x86.zip`,
    'linux:x64': `MisterDownloadManager-${cleanVer}-linux-x86_64.tar.gz`,
    'linux:arm64': `MisterDownloadManager-${cleanVer}-linux-arm64.tar.gz`,
  };

  const asset = assetMap[`${platform}:${arch}`];
  if (!asset) {
    throw new Error(
      `No official portable Mister Download Manager archive for ${platform}/${arch}. ` +
        'Install MDM manually and configure services.download.binaryPath.'
    );
  }
  return asset;
}

/**
 * Parses a release `SHA256SUMS.txt` file and returns the expected 64-char hex SHA-256 digest
 * for `assetName`, or `null` if not found.
 *
 * @param {string} sumsText
 * @param {string} assetName
 * @returns {string | null}
 */
export function parseSha256Sums(sumsText, assetName) {
  const target = String(assetName ?? '').trim();
  if (!target) return null;
  for (const rawLine of String(sumsText ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line);
    if (!match) continue;
    const file = match[2].trim();
    if (file === target || path.posix.basename(file) === target) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

/**
 * Resolves installed Mister Download Manager app & CLI binaries and reads `version.json` if present.
 *
 * @param {{
 *   binDir: string,
 *   binaryPath?: string,
 *   platform?: NodeJS.Platform,
 * }} options
 * @returns {ResolvedMdmBinaries}
 */
export function resolveMdmBinaries(options) {
  const platform = options.platform ?? process.platform;
  const appName = platform === 'win32' ? 'misterdownloadmanager.exe' : 'misterdownloadmanager';
  const cliName = platform === 'win32' ? 'misterdownloadmanager-cli.exe' : 'misterdownloadmanager-cli';

  const overridePath = typeof options.binaryPath === 'string' ? options.binaryPath.trim() : '';
  if (overridePath) {
    const resolvedOverride = path.resolve(overridePath);
    if (existsSync(resolvedOverride)) {
      const siblingCli = path.join(path.dirname(resolvedOverride), cliName);
      return {
        installed: true,
        appBin: resolvedOverride,
        cliBin: existsSync(siblingCli) ? siblingCli : null,
        source: 'override',
        versionInfo: null,
      };
    }
    return {
      installed: false,
      appBin: null,
      cliBin: null,
      source: 'override',
      versionInfo: null,
    };
  }

  const resolvedBinDir = path.resolve(options.binDir);
  const managedApp = path.join(resolvedBinDir, appName);
  const managedCli = path.join(resolvedBinDir, cliName);
  const versionFile = path.join(resolvedBinDir, 'version.json');

  /** @type {MdmVersionInfo | null} */
  let versionInfo = null;
  if (existsSync(versionFile)) {
    try {
      const parsed = JSON.parse(readFileSync(versionFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && typeof parsed.version === 'string') {
        versionInfo = {
          version: parsed.version,
          asset: typeof parsed.asset === 'string' ? parsed.asset : '',
          sha256: typeof parsed.sha256 === 'string' ? parsed.sha256 : '',
          installedAt: typeof parsed.installedAt === 'string' ? parsed.installedAt : '',
        };
      }
    } catch {
      versionInfo = null;
    }
  }

  if (existsSync(managedApp)) {
    return {
      installed: true,
      appBin: managedApp,
      cliBin: existsSync(managedCli) ? managedCli : null,
      source: 'managed',
      versionInfo,
    };
  }

  return {
    installed: false,
    appBin: null,
    cliBin: null,
    source: null,
    versionInfo,
  };
}

/**
 * Parses `misterdownloadmanager --self-check` stdout and exit code into a structured diagnostic object.
 *
 * Exit codes documented by MDM:
 * - `0`: Everything MDM needs is present.
 * - `10`: Missing Microsoft Visual C++ Redistributable (Windows).
 * - `11`: Missing required shared library (Linux).
 * - `12`: Renderer unavailable (non-fatal warning for `--headless` mode).
 * - `20`: Self-check timed out.
 *
 * @param {string} rawOutput
 * @param {number} exitCode
 * @returns {MdmSelfCheckResult}
 */
export function parseMdmSelfCheckOutput(rawOutput, exitCode) {
  const output = String(rawOutput ?? '').trim();
  const firstLine =
    output
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.startsWith('mdm-self-check/')) ?? '';

  /** @type {Record<string, string>} */
  const checks = {};
  /** @type {string[]} */
  let missing = [];
  let parsedCode = Number.isInteger(exitCode) ? exitCode : -1;

  if (firstLine) {
    const tokens = firstLine.split(/\s+/).slice(1);
    for (const tok of tokens) {
      const eqIdx = tok.indexOf('=');
      if (eqIdx === -1) continue;
      const key = tok.slice(0, eqIdx).trim();
      const val = tok.slice(eqIdx + 1).trim();
      if (key === 'code' && /^\d+$/.test(val)) {
        parsedCode = Number(val);
      } else if (key === 'missing') {
        missing = val
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      } else if (key) {
        checks[key] = val;
      }
    }
  }

  if (parsedCode === 0) {
    return {
      ok: true,
      headlessReady: true,
      code: 0,
      missing,
      checks,
      warning: null,
      error: null,
      rawOutput: output,
    };
  }

  if (parsedCode === 12) {
    return {
      ok: true,
      headlessReady: true,
      code: 12,
      missing: missing.length > 0 ? missing : ['renderer'],
      checks,
      warning: 'Graphics renderer unavailable (code 12), but --headless sidecar mode does not require a window.',
      error: null,
      rawOutput: output,
    };
  }

  /** @type {Record<number, string>} */
  const codeMessages = {
    10: 'Missing Microsoft Visual C++ Redistributable runtime (code 10). Install the VC++ x64/ARM64 redistributable and retry.',
    11: 'Missing required Linux shared library (code 11). Inspect stderr/output for the missing library name.',
    20: 'MDM --self-check timed out (code 20).',
  };

  const error =
    codeMessages[parsedCode] ??
    `MDM --self-check failed with exit code ${parsedCode}${missing.length > 0 ? ` (missing: ${missing.join(', ')})` : ''}.`;

  return {
    ok: false,
    headlessReady: false,
    code: parsedCode,
    missing,
    checks,
    warning: null,
    error,
    rawOutput: output,
  };
}

/**
 * Runs `misterdownloadmanager --self-check` without opening a window or touching `data/`.
 *
 * @param {string} appBin
 * @param {{
 *   execFileFn?: MdmExecFileFn,
 *   timeoutMs?: number,
 *   signal?: AbortSignal,
 * }} [options]
 * @returns {Promise<MdmSelfCheckResult>}
 */
export async function runMdmSelfCheck(appBin, options = {}) {
  const execFn = options.execFileFn ?? defaultExecFile;
  const timeoutMs = options.timeoutMs ?? SELF_CHECK_TIMEOUT_MS;
  try {
    const { stdout, stderr } = await execFn(appBin, ['--self-check'], {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 256 * 1024,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const combined = [stdout, stderr].filter(Boolean).join('\n');
    return parseMdmSelfCheckOutput(combined, 0);
  } catch (err) {
    const e = /** @type {{ code?: unknown, stdout?: unknown, stderr?: unknown, message?: string }} */ (err ?? {});
    const exitCode = typeof e.code === 'number' && Number.isInteger(e.code) ? e.code : -1;
    const combined = [typeof e.stdout === 'string' ? e.stdout : '', typeof e.stderr === 'string' ? e.stderr : '']
      .filter(Boolean)
      .join('\n');
    if (combined) {
      return parseMdmSelfCheckOutput(combined, exitCode);
    }
    return {
      ok: false,
      headlessReady: false,
      code: exitCode,
      missing: [],
      checks: {},
      warning: null,
      error: `Failed to run MDM --self-check: ${e.message ?? String(err)}`,
      rawOutput: '',
    };
  }
}

/**
 * Resolves `'latest'` to a concrete release version string by following GitHub's `/releases/latest` redirect.
 *
 * @param {string} requestedVersion
 * @param {typeof fetch} fetchFn
 * @param {AbortSignal} [signal]
 * @returns {Promise<string>}
 */
async function resolveReleaseVersion(requestedVersion, fetchFn, signal) {
  const trimmed = String(requestedVersion ?? DEFAULT_MDM_VERSION).trim();
  if (!trimmed || trimmed.toLowerCase() !== 'latest') {
    return trimmed.replace(/^v/i, '');
  }

  const latestUrl = `https://github.com/${MDM_REPO}/releases/latest`;
  const timeoutSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(METADATA_TIMEOUT_MS)])
    : AbortSignal.timeout(METADATA_TIMEOUT_MS);
  const res = await fetchFn(latestUrl, {
    method: 'GET',
    redirect: 'follow',
    headers: { 'User-Agent': 'local-mcp' },
    signal: timeoutSignal,
  });
  if (!res.ok) {
    throw new Error(`GitHub releases lookup failed with HTTP ${res.status} ${res.statusText}.`);
  }
  const finalUrl = res.url || res.headers.get('location') || '';
  const expectedPrefix = `https://github.com/${MDM_REPO}/releases`;
  if (!finalUrl.startsWith(expectedPrefix)) {
    throw new Error(
      `Refused unexpected redirect origin while resolving latest MDM version: "${finalUrl || latestUrl}".`
    );
  }
  const match = /\/releases\/tag\/v?(\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)/i.exec(finalUrl);
  if (!match) {
    throw new Error(`Unable to determine latest Mister Download Manager version from "${finalUrl || latestUrl}".`);
  }
  return match[1];
}

/**
 * Streams a fetch Response body to disk while computing its SHA-256 digest and enforcing a max byte ceiling.
 *
 * @param {Response} res
 * @param {string} destFile
 * @param {number} maxBytes
 * @returns {Promise<string>} Lowercase hex SHA-256 digest.
 */
async function streamResponseToFileWithSha256(res, destFile, maxBytes) {
  const hash = crypto.createHash('sha256');
  let totalBytes = 0;

  if (res.body && typeof res.body.getReader === 'function') {
    const nodeReadable = Readable.fromWeb(/** @type {import('node:stream/web').ReadableStream} */ (res.body));
    const ws = createWriteStream(destFile, { mode: 0o600 });
    try {
      for await (const rawChunk of nodeReadable) {
        const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          throw new Error(`Downloaded archive exceeded ${maxBytes} byte safety limit.`);
        }
        hash.update(buf);
        if (!ws.write(buf)) {
          await new Promise((resolve, reject) => {
            const onDrain = () => {
              ws.off('error', onError);
              resolve(undefined);
            };
            const onError = (/** @type {unknown} */ err) => {
              ws.off('drain', onDrain);
              reject(err);
            };
            ws.once('drain', onDrain);
            ws.once('error', onError);
          });
        }
      }
      await new Promise((resolve, reject) => {
        ws.once('error', reject);
        ws.end(() => resolve(undefined));
      });
    } catch (err) {
      await new Promise((resolve) => {
        if (ws.closed) {
          resolve(undefined);
          return;
        }
        ws.once('close', () => resolve(undefined));
        if (!ws.destroyed) {
          ws.destroy();
        } else {
          setTimeout(() => resolve(undefined), 500);
        }
      });
      throw err;
    }
  } else {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      throw new Error(`Downloaded archive exceeded ${maxBytes} byte safety limit.`);
    }
    hash.update(buf);
    await writeFile(destFile, buf, { mode: 0o600 });
  }

  return hash.digest('hex').toLowerCase();
}

/**
 * Downloads, SHA-256 verifies, safely extracts, and preflight-checks a portable copy
 * of Mister Download Manager into `binDir`.
 *
 * Callers MUST stop any running `MdmManager` process before upgrading on Windows
 * to prevent `EPERM`/`EBUSY` errors on locked executables.
 *
 * @param {{
 *   binDir: string,
 *   version?: string,
 *   fetchFn?: typeof fetch,
 *   execFileFn?: MdmExecFileFn,
 *   archiveExecFileFn?: import('./archive.js').ArchiveExecFileFn,
 *   signal?: AbortSignal,
 *   platform?: NodeJS.Platform,
 *   arch?: string,
 *   skipSelfCheck?: boolean,
 * }} options
 * @returns {Promise<MdmInstallResult>}
 */
export async function installMdmPortable(options) {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const fetchFn = options.fetchFn ?? fetch;
  const resolvedBinDir = path.resolve(options.binDir);

  const version = await resolveReleaseVersion(options.version ?? DEFAULT_MDM_VERSION, fetchFn, options.signal);
  const asset = resolveMdmAssetName(version, platform, arch);
  const tagBase = `https://github.com/${MDM_REPO}/releases/download/v${version}`;
  const sumsUrl = `${tagBase}/SHA256SUMS.txt`;
  const assetUrl = `${tagBase}/${asset}`;

  // 1. Fetch official SHA256SUMS.txt for the pinned/resolved tag.
  const sumsSignal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(METADATA_TIMEOUT_MS)])
    : AbortSignal.timeout(METADATA_TIMEOUT_MS);
  const sumsRes = await fetchFn(sumsUrl, {
    redirect: 'follow',
    headers: { 'User-Agent': 'local-mcp' },
    signal: sumsSignal,
  });
  if (!sumsRes.ok) {
    throw new Error(`Failed to fetch MDM checksum list (${sumsRes.status} ${sumsRes.statusText}) from ${sumsUrl}`);
  }
  if (sumsRes.url && !sumsRes.url.startsWith('https://')) {
    throw new Error(`Refused insecure redirect while fetching MDM checksum list: ${sumsRes.url}`);
  }
  const MAX_SUMS_BYTES = 512 * 1024;
  const contentLength = Number(sumsRes.headers?.get?.('content-length') ?? 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_SUMS_BYTES) {
    throw new Error(`SHA256SUMS.txt exceeds maximum allowed size (512 KiB) from ${sumsUrl}.`);
  }
  /** @type {string} */
  let sumsText;
  if (sumsRes.body && typeof sumsRes.body.getReader === 'function') {
    const reader = sumsRes.body.getReader();
    /** @type {Uint8Array[]} */
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_SUMS_BYTES) {
          await reader.cancel().catch(() => {});
          throw new Error(`SHA256SUMS.txt exceeds maximum allowed size (512 KiB) from ${sumsUrl}.`);
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock?.();
    }
    sumsText = Buffer.concat(chunks).toString('utf8');
  } else {
    sumsText = await sumsRes.text();
    if (Buffer.byteLength(sumsText, 'utf8') > MAX_SUMS_BYTES) {
      throw new Error(`SHA256SUMS.txt exceeds maximum allowed size (512 KiB) from ${sumsUrl}.`);
    }
  }
  const expectedSha256 = parseSha256Sums(sumsText, asset);
  if (!expectedSha256) {
    throw new Error(`Missing SHA-256 checksum for "${asset}" in ${sumsUrl}.`);
  }

  await mkdir(resolvedBinDir, { recursive: true });
  const rand = crypto.randomBytes(6).toString('hex');
  const tmpArchive = path.join(resolvedBinDir, `.tmp-${process.pid}-${rand}-${asset}`);
  const stagingDir = path.join(resolvedBinDir, `.staging-${process.pid}-${rand}`);

  try {
    // 2. Download archive and verify SHA-256 before extraction.
    const dlSignal = options.signal
      ? AbortSignal.any([options.signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)])
      : AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
    const assetRes = await fetchFn(assetUrl, {
      redirect: 'follow',
      headers: { 'User-Agent': 'local-mcp' },
      signal: dlSignal,
    });
    if (!assetRes.ok) {
      throw new Error(`Failed to download "${asset}" (${assetRes.status} ${assetRes.statusText}) from ${assetUrl}`);
    }
    if (assetRes.url && !assetRes.url.startsWith('https://')) {
      throw new Error(`Refused insecure redirect while downloading "${asset}": ${assetRes.url}`);
    }

    const actualSha256 = await streamResponseToFileWithSha256(assetRes, tmpArchive, MAX_ARCHIVE_DOWNLOAD_BYTES);
    if (actualSha256 !== expectedSha256) {
      throw new Error(`SHA-256 checksum mismatch for "${asset}": expected ${expectedSha256}, got ${actualSha256}.`);
    }

    // 3. Extract safely into staging directory (rejects Zip-Slip/Tar-Slip, symlinks, bombs).
    await mkdir(stagingDir, { recursive: true });
    await extractArchiveSafely(tmpArchive, stagingDir, {
      execFileFn: options.archiveExecFileFn ?? options.execFileFn,
    });

    // Flatten a single top-level wrapper directory if present (common in Linux tar.gz releases).
    let contentRoot = stagingDir;
    const topEntries = await readdir(stagingDir);
    if (topEntries.length === 1) {
      const onlyPath = path.join(stagingDir, topEntries[0]);
      const onlyStat = await stat(onlyPath);
      if (onlyStat.isDirectory()) {
        contentRoot = onlyPath;
      }
    }

    // Remove any bundled `data/` folder so portable state stays strictly in `<config.dataDir>/download/data/`.
    const bundledDataDir = path.join(contentRoot, 'data');
    if (existsSync(bundledDataDir)) {
      await rm(bundledDataDir, { recursive: true, force: true });
    }

    const appName = platform === 'win32' ? 'misterdownloadmanager.exe' : 'misterdownloadmanager';
    const cliName = platform === 'win32' ? 'misterdownloadmanager-cli.exe' : 'misterdownloadmanager-cli';

    const stagedApp = path.join(contentRoot, appName);
    if (!existsSync(stagedApp)) {
      throw new Error(`Extracted archive "${asset}" did not contain expected executable "${appName}".`);
    }

    if (platform !== 'win32') {
      await chmod(stagedApp, 0o755);
      const stagedCli = path.join(contentRoot, cliName);
      if (existsSync(stagedCli)) {
        await chmod(stagedCli, 0o755);
      }
    }

    // 4. Swap staged files into resolvedBinDir cleanly with backup/rollback on failure.
    const backupDir = path.join(resolvedBinDir, `.backup-${process.pid}-${rand}`);
    await mkdir(backupDir, { recursive: true });
    const existingNames = await readdir(resolvedBinDir);
    const backedUp = [];
    try {
      for (const name of existingNames) {
        if (
          name === path.basename(tmpArchive) ||
          name === path.basename(stagingDir) ||
          name === path.basename(backupDir)
        ) {
          continue;
        }
        await rename(path.join(resolvedBinDir, name), path.join(backupDir, name));
        backedUp.push(name);
      }

      const finalEntries = await readdir(contentRoot);
      for (const name of finalEntries) {
        await rename(path.join(contentRoot, name), path.join(resolvedBinDir, name));
      }
      await rm(backupDir, { recursive: true, force: true }).catch(() => {});
    } catch (swapErr) {
      for (const name of backedUp) {
        const dst = path.join(resolvedBinDir, name);
        await rm(dst, { recursive: true, force: true }).catch(() => {});
        await rename(path.join(backupDir, name), dst).catch(() => {});
      }
      await rm(backupDir, { recursive: true, force: true }).catch(() => {});
      throw swapErr;
    }

    /** @type {MdmVersionInfo} */
    const versionInfo = {
      version,
      asset,
      sha256: actualSha256,
      installedAt: new Date().toISOString(),
    };
    const versionTmp = path.join(resolvedBinDir, `version.json.tmp-${process.pid}-${rand}`);
    await writeFile(versionTmp, `${JSON.stringify(versionInfo, null, 2)}\n`, 'utf8');
    await rename(versionTmp, path.join(resolvedBinDir, 'version.json'));

    const appBin = path.join(resolvedBinDir, appName);
    const cliCandidate = path.join(resolvedBinDir, cliName);
    const cliBin = existsSync(cliCandidate) ? cliCandidate : null;

    // 5. Run --self-check preflight verification.
    const selfCheck = options.skipSelfCheck
      ? null
      : await runMdmSelfCheck(appBin, { execFileFn: options.execFileFn, signal: options.signal });

    return {
      ok: selfCheck ? selfCheck.headlessReady : true,
      version,
      asset,
      appBin,
      cliBin,
      sha256: actualSha256,
      selfCheck,
    };
  } finally {
    await rm(tmpArchive, { force: true }).catch(() => {});
    await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}
