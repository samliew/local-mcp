// @ts-check
import crypto from 'node:crypto';
import { execFile as execFileCb } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  appendFile,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { runStreamingSubprocess } from './subprocess-runner.js';

const gunzipAsync = promisify(zlib.gunzip);

export const GITHUB_REPO_SLUG = 'samliew/local-mcp';
export const GITHUB_LATEST_RELEASE_URL = `https://api.github.com/repos/${GITHUB_REPO_SLUG}/releases/latest`;
export const NPM_PACKAGE_NAME = '@samliew/local-mcp';
export const NPM_LATEST_URL = `https://registry.npmjs.org/${NPM_PACKAGE_NAME}/latest`;
export const UPDATE_CACHE_FILENAME = 'update-check-cache.json';
export const LAST_UPDATE_ERROR_FILENAME = 'last-update-error.json';
export const UPDATE_LOCK_FILENAME = 'update.lock';
export const UPDATE_LOG_FILENAME = 'update.log';
export const UPDATE_CACHE_TTL_MS = 60 * 60 * 1000;
export const DIRTY_GIT_FORCE_AGE_DAYS = 7;
export const MAX_TARBALL_BYTES = 80 * 1024 * 1024;
export const MAX_EXTRACTED_BYTES = 150 * 1024 * 1024;
export const MAX_EXTRACTED_FILES = 10_000;
export const MAX_RELEASE_NOTES_BYTES = 32 * 1024;

const PLACEHOLDER_PUBLIC_KEY_BODY = 'MCowBQYDK2VwAyEAu7Q2rS1xX9p8J4kL2mN5vW8zC3fG6hJ9kM0pQ2rS4tU=';

/**
 * Pinned Ed25519 release signing public key for official GitHub Release tarballs.
 */
export const PINNED_RELEASE_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEAOpOZQlMUXPx5DxoW/xP4oGNT1oZzFfRFPr8j4gjbz40=',
  '-----END PUBLIC KEY-----',
].join('\n');

/**
 * Returns `true` when `pem` is empty or matches the built-in placeholder Ed25519
 * release public key (before a real release signing keypair has been pinned).
 *
 * @param {string | null | undefined} pem
 * @returns {boolean}
 */
export function isPlaceholderReleasePublicKey(pem) {
  if (typeof pem !== 'string' || !pem.trim()) return true;
  const body = pem
    .replace(/\r?\n/g, '\n')
    .replace(/-----BEGIN PUBLIC KEY-----/g, '')
    .replace(/-----END PUBLIC KEY-----/g, '')
    .replace(/\s+/g, '');
  return body === PLACEHOLDER_PUBLIC_KEY_BODY;
}

/**
 * Verifies an Ed25519 signature over `SHA256SUMS` and confirms the tarball's
 * SHA-256 digest matches the signed entry. Fails closed when `requireSignedUpdates`
 * is true and signature or checksum verification fails.
 *
 * @param {{
 *   tarballBuffer: Buffer,
 *   checksumsText: string | null | undefined,
 *   signatureBuffer: Buffer | null | undefined,
 *   filename?: string,
 *   publicKeyPem?: string,
 *   requireSignedUpdates?: boolean,
 * }} opts
 * @returns {{ ok: true, verified: boolean, sha256: string }}
 */
export function verifyReleaseSignature(opts) {
  const requireSigned = opts.requireSignedUpdates !== false;
  const actualSha256 = crypto.createHash('sha256').update(opts.tarballBuffer).digest('hex').toLowerCase();

  if (!opts.checksumsText || !opts.signatureBuffer || opts.signatureBuffer.length === 0) {
    if (requireSigned) {
      throw new Error(
        'Signed release verification failed: missing SHA256SUMS or SHA256SUMS.sig asset (requireSignedUpdates is enabled).'
      );
    }
    return { ok: true, verified: false, sha256: actualSha256 };
  }

  const keyPem = opts.publicKeyPem || PINNED_RELEASE_PUBLIC_KEY_PEM;
  if (isPlaceholderReleasePublicKey(keyPem)) {
    throw new Error(
      'Signed release verification failed: PINNED_RELEASE_PUBLIC_KEY_PEM is still a placeholder key. ' +
        'Generate a real Ed25519 keypair with "node scripts/generate-release-key.mjs", configure ' +
        'RELEASE_SIGNING_KEY_PEM in GitHub Actions, and update PINNED_RELEASE_PUBLIC_KEY_PEM in src/shared/update-manager.js.'
    );
  }

  let sigValid;
  try {
    sigValid = crypto.verify(
      null,
      Buffer.from(opts.checksumsText, 'utf8'),
      crypto.createPublicKey(keyPem),
      opts.signatureBuffer
    );
  } catch (err) {
    throw new Error(
      `Signed release verification failed: invalid Ed25519 key or signature (${err instanceof Error ? err.message : String(err)}).`
    );
  }
  if (!sigValid) {
    throw new Error('Signed release verification failed: Ed25519 signature does not match SHA256SUMS.');
  }

  const lines = String(opts.checksumsText)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  /** @type {string | null} */
  let expectedHex = null;
  for (const line of lines) {
    const m = /^([a-fA-F0-9]{64})\s+\*?(.+)$/.exec(line);
    if (!m) continue;
    const entryHex = m[1].toLowerCase();
    const entryName = m[2].trim();
    if (!opts.filename || entryName === opts.filename || path.basename(entryName) === path.basename(opts.filename)) {
      expectedHex = entryHex;
      break;
    }
  }
  if (!expectedHex) {
    throw new Error(`Signed release verification failed: no SHA256SUMS entry found for ${opts.filename || 'tarball'}.`);
  }
  const match = crypto.timingSafeEqual(Buffer.from(actualSha256, 'hex'), Buffer.from(expectedHex, 'hex'));
  if (!match) {
    throw new Error(
      `Signed release verification failed: tarball SHA-256 mismatch (expected ${expectedHex}, got ${actualSha256}).`
    );
  }
  return { ok: true, verified: true, sha256: actualSha256 };
}

export const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'api.github.com',
  'codeload.github.com',
  'github.com',
  'objects.githubusercontent.com',
  'registry.npmjs.org',
]);

/**
 * @typedef {'git' | 'npm' | 'manual'} InstallMethod
 */

/**
 * @typedef {Object} ParsedSemver
 * @property {number} major
 * @property {number} minor
 * @property {number} patch
 * @property {string | null} prerelease
 * @property {string} normalized
 */

/**
 * @typedef {Object} ReleaseInfo
 * @property {string} version
 * @property {string} tagName
 * @property {string} releaseUrl
 * @property {string | null} publishedAt
 * @property {string} releaseNotes
 * @property {boolean} releaseNotesTruncated
 * @property {string | null} tarballUrl
 * @property {string | null} [sha256SumsUrl]
 * @property {string | null} [signatureUrl]
 * @property {string | null} [tarballAssetName]
 * @property {string | null} integrity
 * @property {'github' | 'npm'} source
 */

/**
 * @typedef {Object} UpdateCheckResult
 * @property {string} currentVersion
 * @property {string | null} latestVersion
 * @property {boolean} updateAvailable
 * @property {ReleaseInfo | null} release
 * @property {string} checkedAt
 * @property {boolean} fromCache
 * @property {string | null} error
 */

/**
 * @typedef {Object} UpdatePreflightResult
 * @property {boolean} ok
 * @property {InstallMethod} installMethod
 * @property {string | null} [branch]
 * @property {boolean} [dirty]
 * @property {boolean} [forceCleanGit]
 * @property {boolean} [isGlobalNpm]
 * @property {string} [reason]
 * @property {string} [message]
 */

/**
 * @typedef {Object} LastUpdateError
 * @property {string} timestamp
 * @property {string | null} targetVersion
 * @property {string} message
 */

/**
 * @typedef {(file: string, args: string[], options?: { cwd?: string, env?: NodeJS.ProcessEnv, timeout?: number }) => Promise<{ stdout: string, stderr: string, exitCode: number }>} ExecResultFn
 */

/**
 * Parses a semantic version string (with optional leading `v`).
 *
 * @param {string | null | undefined} raw
 * @returns {ParsedSemver | null}
 */
export function parseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^v/i, '');
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const prerelease = match[4] ?? null;
  return {
    major,
    minor,
    patch,
    prerelease,
    normalized: prerelease ? `${major}.${minor}.${patch}-${prerelease}` : `${major}.${minor}.${patch}`,
  };
}

/**
 * Compares two semver strings. Returns `-1` if `a < b`, `0` if equal, `1` if `a > b`.
 * Prerelease versions sort lower than their corresponding stable release.
 *
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return 0;
  if (pa.major !== pb.major) return pa.major > pb.major ? 1 : -1;
  if (pa.minor !== pb.minor) return pa.minor > pb.minor ? 1 : -1;
  if (pa.patch !== pb.patch) return pa.patch > pb.patch ? 1 : -1;
  if (pa.prerelease === pb.prerelease) return 0;
  if (pa.prerelease === null) return 1;
  if (pb.prerelease === null) return -1;
  return pa.prerelease > pb.prerelease ? 1 : -1;
}

/**
 * Returns true if `candidateVersion` is a valid stable semver strictly newer than `currentVersion`.
 *
 * @param {string} currentVersion
 * @param {string | null | undefined} candidateVersion
 * @returns {boolean}
 */
export function isNewerStableRelease(currentVersion, candidateVersion) {
  const cur = parseSemver(currentVersion);
  const cand = parseSemver(candidateVersion);
  if (!cur || !cand || cand.prerelease !== null) return false;
  return compareSemver(cand.normalized, cur.normalized) > 0;
}

/**
 * Returns true when `publishedAt` is a valid ISO timestamp strictly older than `days` days.
 *
 * @param {string | null | undefined} publishedAt
 * @param {number} [days]
 * @param {number} [nowMs]
 * @returns {boolean}
 */
export function isReleaseOlderThanDays(publishedAt, days = DIRTY_GIT_FORCE_AGE_DAYS, nowMs = Date.now()) {
  if (!publishedAt || typeof publishedAt !== 'string') return false;
  const ts = Date.parse(publishedAt);
  if (!Number.isFinite(ts)) return false;
  return nowMs - ts > days * 24 * 60 * 60 * 1000;
}

/**
 * Truncates release notes to `MAX_RELEASE_NOTES_BYTES` so rendered Markdown stays bounded.
 *
 * @param {string | null | undefined} raw
 * @returns {{ text: string, truncated: boolean }}
 */
export function capReleaseNotes(raw) {
  const str = typeof raw === 'string' ? raw : '';
  if (Buffer.byteLength(str, 'utf8') <= MAX_RELEASE_NOTES_BYTES) {
    return { text: str, truncated: false };
  }
  const buf = Buffer.from(str, 'utf8').subarray(0, MAX_RELEASE_NOTES_BYTES);
  return { text: buf.toString('utf8').replace(/\uFFFD+$/, ''), truncated: true };
}

/**
 * Builds a minimal allowlisted subprocess environment for `git` and `npm` execution
 * without forwarding unrelated user secrets from `process.env`.
 *
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @returns {NodeJS.ProcessEnv}
 */
export function buildMinimalSubprocessEnv(baseEnv = process.env) {
  const ALLOWLIST = [
    'PATH',
    'Path',
    'HOME',
    'USERPROFILE',
    'HOMEDRIVE',
    'HOMEPATH',
    'APPDATA',
    'LOCALAPPDATA',
    'TEMP',
    'TMP',
    'TMPDIR',
    'SystemRoot',
    'SYSTEMROOT',
    'ComSpec',
    'COMSPEC',
    'PATHEXT',
    'LANG',
    'LC_ALL',
    'TERM',
    'NODE_EXTRA_CA_CERTS',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
  ];
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const key of ALLOWLIST) {
    if (typeof baseEnv[key] === 'string' && baseEnv[key].length > 0) {
      env[key] = baseEnv[key];
    }
  }
  for (const [key, val] of Object.entries(baseEnv)) {
    if (key.toLowerCase().startsWith('npm_config_') && typeof val === 'string') {
      env[key] = val;
    }
  }
  return env;
}

/**
 * Resolves a Windows-safe `npm` invocation that prefers running `npm-cli.js` directly
 * via `process.execPath` (`shell: false`, `windowsHide: true`) to avoid `EINVAL` on `.cmd` shims.
 *
 * @param {string[]} args
 * @param {{ platform?: NodeJS.Platform, execPath?: string, existsFn?: (p: string) => boolean }} [opts]
 * @returns {{ bin: string, args: string[] }}
 */
export function resolveNpmInvocation(args, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const execPath = opts.execPath ?? process.execPath;
  const existsFn = opts.existsFn ?? existsSync;
  const nodeDir = path.dirname(execPath);
  const candidates =
    platform === 'win32'
      ? [path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js')]
      : [
          path.resolve(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
          path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        ];
  for (const candidate of candidates) {
    if (existsFn(candidate)) {
      return { bin: execPath, args: [candidate, ...args] };
    }
  }
  if (platform === 'win32') {
    return { bin: process.env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', 'npm.cmd', ...args] };
  }
  return { bin: 'npm', args: [...args] };
}

/**
 * Detects how `local-mcp` was installed (`git`, `npm`, or `manual`).
 *
 * @param {string} packageRoot
 * @param {{ existsFn?: (p: string) => boolean }} [opts]
 * @returns {InstallMethod}
 */
export function detectInstallMethod(packageRoot, opts = {}) {
  const existsFn = opts.existsFn ?? existsSync;
  const resolved = path.resolve(packageRoot);
  if (existsFn(path.join(resolved, '.git'))) {
    return 'git';
  }
  const normalized = resolved.replace(/\\/g, '/');
  if (normalized.includes('/node_modules/')) {
    return 'npm';
  }
  return 'manual';
}

/**
 * Validates that a download URL uses HTTPS and targets an allowlisted host.
 *
 * @param {string | null | undefined} rawUrl
 * @returns {boolean}
 */
export function isAllowedDownloadUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    return ALLOWED_DOWNLOAD_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Verifies a Subresource Integrity string (`sha512-...` or `sha256-...`) against a Buffer.
 *
 * @param {Buffer} data
 * @param {string} integrity
 * @returns {boolean}
 */
export function verifySriIntegrity(data, integrity) {
  if (typeof integrity !== 'string') return false;
  const match = /^(sha512|sha256)-([A-Za-z0-9+/=]+)$/.exec(integrity.trim());
  if (!match) return false;
  const algo = match[1];
  const expected = Buffer.from(match[2], 'base64');
  const actual = crypto.createHash(algo).update(data).digest();
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

/**
 * Default non-shell execFile wrapper capturing stdout, stderr, and exitCode.
 *
 * @type {ExecResultFn}
 */
export function defaultExecFile(file, args, options = {}) {
  return new Promise((resolve) => {
    execFileCb(
      file,
      args,
      {
        cwd: options.cwd,
        env: options.env ?? buildMinimalSubprocessEnv(),
        shell: false,
        windowsHide: true,
        timeout: options.timeout ?? 120_000,
        maxBuffer: 16 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const code =
          err && typeof (/** @type {{ code?: unknown }} */ (err).code) === 'number'
            ? /** @type {{ code: number }} */ (err).code
            : err
              ? 1
              : 0;
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          exitCode: code,
        });
      }
    );
  });
}

/**
 * Runs a command via `runStreamingSubprocess` with UTF-8-safe streaming output forwarded
 * to `logFn`, bounded tail capture, and process-tree termination on timeout.
 *
 * @param {string} bin
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, logFn?: (line: string) => void, spawnFn?: typeof import('node:child_process').spawn, timeoutMs?: number }} [opts]
 * @returns {Promise<{ exitCode: number, outputTail: string }>}
 */
async function runStreamingCommand(bin, args, opts = {}) {
  const logFn = opts.logFn ?? (() => {});
  const timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : 600_000;
  /** @param {string} text */
  const forwardLines = (text) => {
    for (const line of text.split(/\r?\n/)) {
      if (line.trim()) logFn(line);
    }
  };
  const res = await runStreamingSubprocess(bin, args, {
    cwd: opts.cwd,
    env: opts.env ?? buildMinimalSubprocessEnv(),
    timeoutMs,
    maxOutputBytes: 4096,
    onStdout: forwardLines,
    onStderr: forwardLines,
    spawnFn: opts.spawnFn,
  });
  return { exitCode: res.exitCode, outputTail: res.outputTail };
}

/**
 * Fetches the latest release metadata from GitHub Releases (primary) with npm registry fallback.
 *
 * @param {{
 *   currentVersion: string,
 *   dataDir: string,
 *   bypassCache?: boolean,
 *   fetchFn?: typeof fetch,
 *   nowFn?: () => number,
 *   timeoutMs?: number,
 * }} opts
 * @returns {Promise<UpdateCheckResult>}
 */
export async function checkForLatestRelease(opts) {
  const nowFn = opts.nowFn ?? Date.now;
  const fetchFn = opts.fetchFn ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 8000;
  const cachePath = path.join(opts.dataDir, UPDATE_CACHE_FILENAME);

  if (!opts.bypassCache) {
    try {
      const raw = await readFile(cachePath, 'utf8');
      const cached = /** @type {UpdateCheckResult & { cachedAtMs?: number }} */ (JSON.parse(raw));
      if (
        cached &&
        typeof cached.cachedAtMs === 'number' &&
        nowFn() - cached.cachedAtMs < UPDATE_CACHE_TTL_MS &&
        cached.currentVersion === opts.currentVersion
      ) {
        return {
          currentVersion: cached.currentVersion,
          latestVersion: cached.latestVersion ?? null,
          updateAvailable: Boolean(
            cached.latestVersion && isNewerStableRelease(opts.currentVersion, cached.latestVersion)
          ),
          release: cached.release ?? null,
          checkedAt: cached.checkedAt ?? new Date(cached.cachedAtMs).toISOString(),
          fromCache: true,
          error: null,
        };
      }
    } catch {
      // Cache absent or unreadable; continue with live check.
    }
  }

  /** @type {ReleaseInfo | null} */
  let release = null;
  /** @type {string[]} */
  const errors = [];

  // 1. GitHub Releases API (primary)
  try {
    const res = await fetchFn(GITHUB_LATEST_RELEASE_URL, {
      headers: {
        accept: 'application/vnd.github+json',
        'user-agent': `local-mcp/${opts.currentVersion}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      errors.push(`GitHub API HTTP ${res.status}`);
    } else {
      const data = /** @type {Record<string, unknown>} */ (await res.json());
      if (data.draft === true || data.prerelease === true) {
        errors.push('GitHub latest release is a draft or prerelease');
      } else {
        const tagName = typeof data.tag_name === 'string' ? data.tag_name.trim() : '';
        const parsed = parseSemver(tagName);
        if (!parsed || parsed.prerelease !== null) {
          errors.push(`GitHub release tag "${tagName}" is not a stable semver`);
        } else {
          const notes = capReleaseNotes(typeof data.body === 'string' ? data.body : '');
          const htmlUrl =
            typeof data.html_url === 'string' && data.html_url.startsWith('https://')
              ? data.html_url
              : `https://github.com/${GITHUB_REPO_SLUG}/releases/tag/${encodeURIComponent(tagName)}`;
          /** @type {Array<{ name?: unknown, browser_download_url?: unknown }>} */
          const assets = Array.isArray(data.assets) ? data.assets : [];
          /** @type {string | null} */
          let sha256SumsUrl = null;
          /** @type {string | null} */
          let signatureUrl = null;
          /** @type {string | null} */
          let tarballAssetName = null;
          /** @type {string | null} */
          let assetTarballUrl = null;
          for (const asset of assets) {
            if (!asset || typeof asset !== 'object') continue;
            const name = typeof asset.name === 'string' ? asset.name.trim() : '';
            const dlUrl =
              typeof asset.browser_download_url === 'string' && isAllowedDownloadUrl(asset.browser_download_url)
                ? asset.browser_download_url
                : null;
            if (!name || !dlUrl) continue;
            if (name === 'SHA256SUMS') {
              sha256SumsUrl = dlUrl;
            } else if (name === 'SHA256SUMS.sig') {
              signatureUrl = dlUrl;
            } else if (!tarballAssetName && /\.(tar\.gz|tgz)$/i.test(name)) {
              tarballAssetName = name;
              assetTarballUrl = dlUrl;
            }
          }
          const tarballUrl =
            assetTarballUrl ??
            (typeof data.tarball_url === 'string' && isAllowedDownloadUrl(data.tarball_url) ? data.tarball_url : null);
          release = {
            version: parsed.normalized,
            tagName,
            releaseUrl: htmlUrl,
            publishedAt: typeof data.published_at === 'string' ? data.published_at : null,
            releaseNotes: notes.text,
            releaseNotesTruncated: notes.truncated,
            tarballUrl,
            sha256SumsUrl,
            signatureUrl,
            tarballAssetName,
            integrity: null,
            source: 'github',
          };
        }
      }
    }
  } catch (err) {
    errors.push(`GitHub check failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 2. npm Registry fallback
  if (!release) {
    try {
      const res = await fetchFn(NPM_LATEST_URL, {
        headers: {
          accept: 'application/json',
          'user-agent': `local-mcp/${opts.currentVersion}`,
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        errors.push(`npm registry HTTP ${res.status}`);
      } else {
        const data = /** @type {Record<string, unknown>} */ (await res.json());
        const rawVer = typeof data.version === 'string' ? data.version.trim() : '';
        const parsed = parseSemver(rawVer);
        if (!parsed || parsed.prerelease !== null) {
          errors.push(`npm latest version "${rawVer}" is not a stable semver`);
        } else {
          const dist = /** @type {Record<string, unknown> | undefined} */ (data.dist);
          const tarballUrl =
            typeof dist?.tarball === 'string' && isAllowedDownloadUrl(dist.tarball) ? dist.tarball : null;
          const integrity = typeof dist?.integrity === 'string' ? dist.integrity : null;
          const publishedAt = typeof data.date === 'string' ? data.date : null;
          release = {
            version: parsed.normalized,
            tagName: `v${parsed.normalized}`,
            releaseUrl: `https://github.com/${GITHUB_REPO_SLUG}/releases/tag/v${parsed.normalized}`,
            publishedAt,
            releaseNotes: '',
            releaseNotesTruncated: false,
            tarballUrl,
            integrity,
            source: 'npm',
          };
        }
      }
    } catch (err) {
      errors.push(`npm check failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const nowMs = nowFn();
  const checkedAt = new Date(nowMs).toISOString();

  if (!release) {
    return {
      currentVersion: opts.currentVersion,
      latestVersion: null,
      updateAvailable: false,
      release: null,
      checkedAt,
      fromCache: false,
      error: errors.join('; ') || 'Unable to check for updates',
    };
  }

  const result = {
    currentVersion: opts.currentVersion,
    latestVersion: release.version,
    updateAvailable: isNewerStableRelease(opts.currentVersion, release.version),
    release,
    checkedAt,
    fromCache: false,
    error: null,
  };

  try {
    await mkdir(opts.dataDir, { recursive: true, mode: 0o700 });
    const tmpPath = `${cachePath}.tmp-${process.pid}-${nowMs}`;
    await writeFile(tmpPath, `${JSON.stringify({ ...result, cachedAtMs: nowMs }, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    await rename(tmpPath, cachePath);
  } catch {
    // Non-fatal cache write failure.
  }

  return result;
}

/**
 * Runs pre-flight checks before starting an update worker.
 *
 * @param {{
 *   packageRoot: string,
 *   installMethod?: InstallMethod,
 *   release?: ReleaseInfo | null,
 *   forceClean?: boolean,
 *   execFileFn?: ExecResultFn,
 *   nowFn?: () => number,
 * }} opts
 * @returns {Promise<UpdatePreflightResult>}
 */
export async function runUpdatePreflight(opts) {
  const installMethod = opts.installMethod ?? detectInstallMethod(opts.packageRoot);
  const execFileFn = opts.execFileFn ?? defaultExecFile;
  const nowMs = (opts.nowFn ?? Date.now)();

  if (installMethod === 'git') {
    const branchRes = await execFileFn('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: opts.packageRoot });
    if (branchRes.exitCode !== 0) {
      return {
        ok: false,
        installMethod,
        reason: 'git_error',
        message: `Unable to determine git branch: ${branchRes.stderr.trim() || 'git failed'}`,
      };
    }
    const branch = branchRes.stdout.trim();
    if (branch !== 'main' && branch !== 'master') {
      return {
        ok: false,
        installMethod,
        branch,
        reason: 'non_main_branch',
        message: `Refusing auto-update on branch "${branch}". Switch to "main" or update manually.`,
      };
    }

    const statusRes = await execFileFn('git', ['status', '--porcelain'], { cwd: opts.packageRoot });
    if (statusRes.exitCode !== 0) {
      return {
        ok: false,
        installMethod,
        branch,
        reason: 'git_error',
        message: `Unable to inspect git working tree: ${statusRes.stderr.trim() || 'git status failed'}`,
      };
    }
    const dirty = statusRes.stdout.trim().length > 0;
    if (!dirty) {
      return { ok: true, installMethod, branch, dirty: false, forceCleanGit: false };
    }

    const olderThanWeek = isReleaseOlderThanDays(opts.release?.publishedAt, DIRTY_GIT_FORCE_AGE_DAYS, nowMs);
    if (!olderThanWeek && !opts.forceClean) {
      return {
        ok: false,
        installMethod,
        branch,
        dirty: true,
        forceCleanGit: false,
        reason: 'dirty_git',
        message:
          'Git working tree has uncommitted changes. Commit or stash your changes before updating (or wait until the release is over 7 days old for automatic backup & clean reset).',
      };
    }

    // Refuse force-reset if local unpushed commits exist or upstream cannot be verified.
    const aheadRes = await execFileFn('git', ['rev-list', '--count', '@{u}..HEAD'], { cwd: opts.packageRoot });
    if (aheadRes.exitCode !== 0) {
      return {
        ok: false,
        installMethod,
        branch,
        dirty: true,
        forceCleanGit: false,
        reason: 'unverified_upstream',
        message: `Unable to verify unpushed commits against upstream branch (${aheadRes.stderr.trim() || 'no upstream tracking branch'}). Push or stash local changes before updating.`,
      };
    }
    const aheadCount = Number.parseInt(aheadRes.stdout.trim(), 10);
    if (!Number.isFinite(aheadCount) || aheadCount < 0) {
      return {
        ok: false,
        installMethod,
        branch,
        dirty: true,
        forceCleanGit: false,
        reason: 'unverified_upstream',
        message:
          'Unable to parse unpushed commit count against upstream branch. Push or stash local changes before updating.',
      };
    }
    if (aheadCount > 0) {
      return {
        ok: false,
        installMethod,
        branch,
        dirty: true,
        forceCleanGit: false,
        reason: 'unpushed_commits',
        message: `Local branch "${branch}" has ${aheadCount} unpushed commit(s). Push or back them up before updating.`,
      };
    }

    return { ok: true, installMethod, branch, dirty: true, forceCleanGit: true };
  }

  if (installMethod === 'npm') {
    const normalized = path.resolve(opts.packageRoot).replace(/\\/g, '/');
    const isGlobalNpm =
      normalized.includes('/lib/node_modules/') ||
      normalized.toLowerCase().includes('/appdata/roaming/npm/node_modules/') ||
      normalized.includes('/npm/node_modules/');
    return { ok: true, installMethod, isGlobalNpm };
  }

  // manual build
  if (!opts.release?.tarballUrl || !isAllowedDownloadUrl(opts.release.tarballUrl)) {
    return {
      ok: false,
      installMethod,
      reason: 'missing_tarball',
      message: 'No validated HTTPS release tarball URL is available for manual update.',
    };
  }
  return { ok: true, installMethod };
}

/**
 * Parses a PAX extended header block (`<length> <key>=<value>\n`) into a key/value map.
 *
 * @param {Buffer} buf
 * @returns {Record<string, string>}
 */
function parsePaxHeaders(buf) {
  /** @type {Record<string, string>} */
  const headers = {};
  let offset = 0;
  while (offset < buf.length) {
    const spaceIdx = buf.indexOf(0x20, offset);
    if (spaceIdx === -1) break;
    const lenStr = buf.subarray(offset, spaceIdx).toString('ascii');
    if (!/^\d+$/.test(lenStr)) break;
    const recLen = Number.parseInt(lenStr, 10);
    if (!Number.isFinite(recLen) || recLen <= spaceIdx - offset + 1 || offset + recLen > buf.length) break;
    const recordBuf = buf.subarray(spaceIdx + 1, offset + recLen);
    const eqIdx = recordBuf.indexOf(0x3d);
    if (eqIdx > 0) {
      const key = recordBuf.subarray(0, eqIdx).toString('utf8');
      let valueBuf = recordBuf.subarray(eqIdx + 1);
      if (valueBuf.length > 0 && valueBuf[valueBuf.length - 1] === 0x0a) {
        valueBuf = valueBuf.subarray(0, valueBuf.length - 1);
      }
      headers[key] = valueBuf.toString('utf8');
    }
    offset += recLen;
  }
  return headers;
}

/**
 * Reads an octal (or base-256) numeric field from a 512-byte TAR header.
 *
 * @param {Buffer} buf
 * @param {number} start
 * @param {number} len
 * @returns {number}
 */
function readTarOctal(buf, start, len) {
  const slice = buf.subarray(start, start + len);
  const str = slice.toString('ascii').replace(/\0.*$/, '').trim();
  if (!str) return 0;
  const val = Number.parseInt(str, 8);
  return Number.isFinite(val) && val >= 0 ? val : 0;
}

/**
 * Reads a NUL-terminated ASCII/UTF-8 string from a TAR header field.
 *
 * @param {Buffer} buf
 * @param {number} start
 * @param {number} len
 * @returns {string}
 */
function readTarString(buf, start, len) {
  const slice = buf.subarray(start, start + len);
  const nul = slice.indexOf(0);
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8');
}

/**
 * Safely extracts a `.tar.gz` archive buffer into `destDir` using pure Node.js
 * (`node:zlib` + USTAR/PAX/GNU-LongName parser).
 * Rejects path traversal, symlinks/hardlinks/device entries, excessive file counts, and gzip bombs.
 *
 * @param {Buffer} gzBuffer
 * @param {string} destDir
 * @param {{ stripComponents?: number, maxBytes?: number, maxFiles?: number }} [opts]
 * @returns {Promise<{ extractedFiles: number, extractedBytes: number }>}
 */
export async function extractTarGzSafely(gzBuffer, destDir, opts = {}) {
  const stripComponents = opts.stripComponents ?? 1;
  const maxBytes = opts.maxBytes ?? MAX_EXTRACTED_BYTES;
  const maxFiles = opts.maxFiles ?? MAX_EXTRACTED_FILES;

  const tarBuf = await gunzipAsync(gzBuffer, { maxOutputLength: maxBytes });
  const resolvedDest = path.resolve(destDir);
  await mkdir(resolvedDest, { recursive: true });

  let offset = 0;
  let extractedFiles = 0;
  let extractedBytes = 0;
  /** @type {Record<string, string>} */
  let nextPax = {};
  /** @type {string | null} */
  let nextLongName = null;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    offset += 512;

    // Two consecutive zero blocks mark end of archive.
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = readTarString(header, 0, 100);
    const rawPrefix = readTarString(header, 345, 155);
    const typeflag = header[156] === 0 ? '0' : String.fromCharCode(header[156]);
    let size = readTarOctal(header, 124, 12);
    if (nextPax.size) {
      const paxSize = Number.parseInt(nextPax.size, 10);
      if (Number.isFinite(paxSize) && paxSize >= 0) size = paxSize;
    }

    const paddedSize = Math.ceil(size / 512) * 512;
    if (offset + size > tarBuf.length) {
      throw new Error('Truncated TAR archive entry');
    }
    const content = tarBuf.subarray(offset, offset + size);
    offset += paddedSize;

    if (typeflag === 'x' || typeflag === 'g') {
      const parsed = parsePaxHeaders(content);
      if (typeflag === 'x') nextPax = { ...nextPax, ...parsed };
      continue;
    }
    if (typeflag === 'L') {
      nextLongName = content.toString('utf8').replace(/\0.*$/, '');
      continue;
    }

    const entryName = nextLongName ?? nextPax.path ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    nextPax = {};
    nextLongName = null;

    if (typeflag !== '0' && typeflag !== '5') {
      throw new Error(`Disallowed TAR entry type "${typeflag}" for "${entryName}"`);
    }

    if (
      entryName.includes('\0') ||
      entryName.startsWith('/') ||
      entryName.startsWith('\\') ||
      /^[A-Za-z]:/.test(entryName)
    ) {
      throw new Error(`Unsafe TAR entry path: "${entryName}"`);
    }

    const rawParts = entryName
      .replace(/\\/g, '/')
      .split('/')
      .filter((p) => p.length > 0 && p !== '.');
    if (rawParts.some((p) => p === '..')) {
      throw new Error(`Path traversal detected in TAR entry: "${entryName}"`);
    }
    const strippedParts = rawParts.slice(stripComponents);
    if (strippedParts.length === 0) continue;

    const targetPath = path.resolve(resolvedDest, ...strippedParts);
    if (targetPath !== resolvedDest && !targetPath.startsWith(`${resolvedDest}${path.sep}`)) {
      throw new Error(`TAR entry escapes destination directory: "${entryName}"`);
    }

    if (typeflag === '5') {
      await mkdir(targetPath, { recursive: true });
      continue;
    }

    extractedFiles += 1;
    extractedBytes += size;
    if (extractedFiles > maxFiles) {
      throw new Error(`TAR archive exceeds maximum allowed file count (${maxFiles})`);
    }
    if (extractedBytes > maxBytes) {
      throw new Error(`TAR archive exceeds maximum allowed uncompressed size (${maxBytes} bytes)`);
    }

    await mkdir(path.dirname(targetPath), { recursive: true });
    await writeFile(targetPath, content);
  }

  return { extractedFiles, extractedBytes };
}

/**
 * Downloads a release tarball while validating HTTPS and host allowlist on every redirect.
 *
 * @param {string} url
 * @param {{ fetchFn?: typeof fetch, currentVersion?: string, maxBytes?: number, maxRedirects?: number }} [opts]
 * @returns {Promise<Buffer>}
 */
export async function downloadValidatedTarball(url, opts = {}) {
  const fetchFn = opts.fetchFn ?? fetch;
  const maxBytes = opts.maxBytes ?? MAX_TARBALL_BYTES;
  const maxRedirects = opts.maxRedirects ?? 5;
  let currentUrl = url;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    if (!isAllowedDownloadUrl(currentUrl)) {
      throw new Error(`Download URL host is not allowlisted: ${currentUrl}`);
    }
    const res = await fetchFn(currentUrl, {
      redirect: 'manual',
      headers: {
        'user-agent': `local-mcp/${opts.currentVersion ?? '0.0.0'}`,
      },
      signal: AbortSignal.timeout(60_000),
    });

    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (res.body && typeof res.body.cancel === 'function') {
        await res.body.cancel().catch(() => {});
      }
      if (!location) throw new Error(`Redirect response (${res.status}) missing Location header`);
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }
    if (!res.ok) {
      throw new Error(`Failed to download release tarball: HTTP ${res.status}`);
    }

    const contentLength = Number.parseInt(res.headers.get('content-length') ?? '', 10);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new Error(`Release tarball exceeds maximum allowed size (${maxBytes} bytes)`);
    }

    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      /** @type {Buffer[]} */
      const chunks = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`Release tarball exceeds maximum allowed size (${maxBytes} bytes)`);
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        }
      } finally {
        reader.releaseLock();
      }
      return Buffer.concat(chunks, totalBytes);
    }

    const arrBuf = await res.arrayBuffer();
    const buf = Buffer.from(arrBuf);
    if (buf.byteLength > maxBytes) {
      throw new Error(`Release tarball exceeds maximum allowed size (${maxBytes} bytes)`);
    }
    return buf;
  }
  throw new Error('Too many redirects while downloading release tarball');
}

/**
 * Recursively copies extracted staging files into `destDir` while preserving `.env*`,
 * `.local-mcp`, `.git`, and `node_modules`.
 *
 * @param {string} srcDir
 * @param {string} destDir
 * @param {boolean} [isRoot]
 * @returns {Promise<void>}
 */
async function syncStagedDir(srcDir, destDir, isRoot = true) {
  await mkdir(destDir, { recursive: true });
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (
      isRoot &&
      (entry.name === '.git' ||
        entry.name === 'node_modules' ||
        entry.name === '.local-mcp' ||
        entry.name === '.env' ||
        entry.name.startsWith('.env.'))
    ) {
      continue;
    }
    const from = path.join(srcDir, entry.name);
    const to = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      try {
        const destStat = await lstat(to);
        if (destStat.isSymbolicLink()) {
          throw new Error(`Refusing to sync staged directory through destination symlink "${entry.name}".`);
        }
      } catch (err) {
        if (err instanceof Error && err.message.startsWith('Refusing ')) throw err;
      }
      await syncStagedDir(from, to, false);
    } else if (entry.isFile()) {
      try {
        const destStat = await lstat(to);
        if (destStat.isSymbolicLink()) {
          await unlink(to);
        }
      } catch {
        // Destination does not exist yet.
      }
      await copyFile(from, to);
    }
  }
}

/**
 * Evaluates whether a lockfile's JSON payload represents a live, non-stale owner.
 *
 * @param {string} raw
 * @param {number} nowMs
 * @param {number} staleMs
 * @returns {{ stale: boolean, existingPid?: number }}
 */
function inspectUpdateLockContent(raw, nowMs, staleMs) {
  try {
    const parsed = /** @type {{ pid?: number, createdAt?: number }} */ (JSON.parse(raw));
    const existingPid = typeof parsed.pid === 'number' ? parsed.pid : null;
    const age = typeof parsed.createdAt === 'number' ? nowMs - parsed.createdAt : Infinity;
    let alive = false;
    if (existingPid && existingPid > 0) {
      try {
        process.kill(existingPid, 0);
        alive = true;
      } catch (e) {
        alive = /** @type {NodeJS.ErrnoException} */ (e)?.code === 'EPERM';
      }
    }
    if (alive && age < staleMs) {
      return { stale: false, existingPid: existingPid ?? undefined };
    }
    return { stale: true, existingPid: existingPid ?? undefined };
  } catch {
    return { stale: true };
  }
}

/**
 * Acquires a PID-based update lockfile (`~/.local-mcp/update.lock`) with atomic
 * stale-lock takeover (`O_EXCL` takeover guard + identity re-check before unlink).
 *
 * @param {string} dataDir
 * @param {{ pid?: number, nowFn?: () => number, staleMs?: number }} [opts]
 * @returns {Promise<{ acquired: boolean, existingPid?: number }>}
 */
export async function acquireUpdateLock(dataDir, opts = {}) {
  const pid = opts.pid ?? process.pid;
  const nowFn = opts.nowFn ?? Date.now;
  const staleMs = opts.staleMs ?? 30 * 60 * 1000;
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const lockPath = path.join(dataDir, UPDATE_LOCK_FILENAME);
  const takeoverPath = `${lockPath}.takeover`;

  const tryCreate = async () => {
    const payload = `${JSON.stringify({ pid, createdAt: nowFn(), nonce: crypto.randomBytes(8).toString('hex') })}\n`;
    await writeFile(lockPath, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  };

  try {
    await tryCreate();
    return { acquired: true };
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'EEXIST') throw err;
  }

  /** @type {string | null} */
  let rawBefore = null;
  let inoBefore = 0;
  try {
    const st = await lstat(lockPath);
    inoBefore = st.ino;
    rawBefore = await readFile(lockPath, 'utf8');
    const initial = inspectUpdateLockContent(rawBefore, nowFn(), staleMs);
    if (!initial.stale) {
      return { acquired: false, existingPid: initial.existingPid };
    }
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code === 'ENOENT') {
      try {
        await tryCreate();
        return { acquired: true };
      } catch {
        return { acquired: false };
      }
    }
    // Corrupt/unreadable lockfile; proceed to guarded takeover.
  }

  // Acquire exclusive takeover guard so two contenders cannot both unlink each other's fresh lock.
  const guardPayload = `${JSON.stringify({ pid, createdAt: nowFn() })}\n`;
  try {
    await writeFile(takeoverPath, guardPayload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'EEXIST') {
      return { acquired: false };
    }
    // Recover from a stale/dead-PID takeover guard left behind by a crashed contender.
    const takeoverStaleMs = Math.min(staleMs, 30_000);
    /** @type {boolean} */
    let takeoverStale;
    try {
      const rawTakeover = await readFile(takeoverPath, 'utf8');
      takeoverStale = inspectUpdateLockContent(rawTakeover, nowFn(), takeoverStaleMs).stale;
    } catch {
      takeoverStale = true;
    }
    if (!takeoverStale) {
      return { acquired: false };
    }
    await unlink(takeoverPath).catch(() => {});
    try {
      await writeFile(takeoverPath, guardPayload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    } catch {
      return { acquired: false };
    }
  }

  try {
    try {
      const stAfter = await lstat(lockPath);
      const rawAfter = await readFile(lockPath, 'utf8');
      const recheck = inspectUpdateLockContent(rawAfter, nowFn(), staleMs);
      if (!recheck.stale) {
        return { acquired: false, existingPid: recheck.existingPid };
      }
      if (rawBefore !== null && (rawAfter !== rawBefore || (inoBefore !== 0 && stAfter.ino !== inoBefore))) {
        return { acquired: false, existingPid: recheck.existingPid };
      }
      await unlink(lockPath).catch(() => {});
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err)?.code !== 'ENOENT') {
        return { acquired: false };
      }
    }

    try {
      await tryCreate();
      return { acquired: true };
    } catch {
      return { acquired: false };
    }
  } finally {
    await unlink(takeoverPath).catch(() => {});
  }
}

/**
 * Releases the update lockfile if owned by `pid` (or unconditionally if unreadable).
 *
 * @param {string} dataDir
 * @param {number} [pid]
 * @returns {Promise<void>}
 */
export async function releaseUpdateLock(dataDir, pid = process.pid) {
  const lockPath = path.join(dataDir, UPDATE_LOCK_FILENAME);
  try {
    const raw = await readFile(lockPath, 'utf8');
    const parsed = /** @type {{ pid?: number }} */ (JSON.parse(raw));
    if (parsed.pid && parsed.pid !== pid) return;
  } catch {
    // Proceed to unlink if missing or unreadable.
  }
  await unlink(lockPath).catch(() => {});
}

/**
 * Persists `last-update-error.json` when an update attempt fails.
 *
 * @param {string} dataDir
 * @param {{ targetVersion?: string | null, message: string, timestamp?: string }} info
 * @returns {Promise<void>}
 */
export async function writeLastUpdateError(dataDir, info) {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const filePath = path.join(dataDir, LAST_UPDATE_ERROR_FILENAME);
  /** @type {LastUpdateError} */
  const payload = {
    timestamp: info.timestamp ?? new Date().toISOString(),
    targetVersion:
      typeof info.targetVersion === 'string' && info.targetVersion.trim() ? info.targetVersion.trim() : null,
    message: String(info.message || 'Update failed').slice(0, 1200),
  };
  await writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
}

/**
 * Reads `last-update-error.json` without deleting it (used by `/api/update/status` & auto-update retry skip).
 *
 * @param {string} dataDir
 * @returns {Promise<LastUpdateError | null>}
 */
export async function readLastUpdateError(dataDir) {
  const filePath = path.join(dataDir, LAST_UPDATE_ERROR_FILENAME);
  try {
    const raw = await readFile(filePath, 'utf8');
    const parsed = /** @type {Partial<LastUpdateError>} */ (JSON.parse(raw));
    if (typeof parsed.message !== 'string' || !parsed.message.trim()) return null;
    return {
      timestamp: typeof parsed.timestamp === 'string' ? parsed.timestamp : new Date().toISOString(),
      targetVersion: typeof parsed.targetVersion === 'string' ? parsed.targetVersion : null,
      message: parsed.message.trim(),
    };
  } catch {
    return null;
  }
}

/**
 * Removes `last-update-error.json` after a successful update.
 *
 * @param {string} dataDir
 * @returns {Promise<void>}
 */
export async function clearLastUpdateError(dataDir) {
  const filePath = path.join(dataDir, LAST_UPDATE_ERROR_FILENAME);
  await unlink(filePath).catch(() => {});
}

/**
 * Reads the last `maxLines` lines of `~/.local-mcp/logs/update.log`.
 *
 * @param {string} logsDir
 * @param {number} [maxLines]
 * @returns {Promise<{ exists: boolean, lines: string[], text: string, logPath: string }>}
 */
export async function readUpdateLogTail(logsDir, maxLines = 150) {
  const logPath = path.join(logsDir, UPDATE_LOG_FILENAME);
  try {
    const raw = await readFile(logPath, 'utf8');
    const allLines = raw.split(/\r?\n/);
    while (allLines.length > 0 && allLines[allLines.length - 1] === '') {
      allLines.pop();
    }
    const capped = Math.max(1, Math.min(500, Math.floor(maxLines)));
    const lines = allLines.slice(-capped);
    return { exists: true, lines, text: lines.join('\n'), logPath };
  } catch {
    return { exists: false, lines: [], text: '', logPath };
  }
}

/**
 * Executes the update according to the detected or supplied install method, logging progress to `update.log`.
 *
 * @param {{
 *   packageRoot: string,
 *   dataDir: string,
 *   logsDir: string,
 *   release: ReleaseInfo,
 *   installMethod?: InstallMethod,
 *   preflight?: UpdatePreflightResult,
 *   execFileFn?: ExecResultFn,
 *   spawnFn?: typeof import('node:child_process').spawn,
 *   fetchFn?: typeof fetch,
 *   currentVersion?: string,
 *   publicKeyPem?: string,
 *   requireSignedUpdates?: boolean,
 * }} opts
 * @returns {Promise<{ ok: boolean, installMethod: InstallMethod, targetVersion: string, backupPatchPath?: string }>}
 */
export async function executeUpdate(opts) {
  const installMethod = opts.installMethod ?? detectInstallMethod(opts.packageRoot);
  const execFileFn = opts.execFileFn ?? defaultExecFile;
  const spawnFn = opts.spawnFn;
  const fetchFn = opts.fetchFn ?? fetch;
  const env = buildMinimalSubprocessEnv();

  await mkdir(opts.logsDir, { recursive: true, mode: 0o700 });
  const logPath = path.join(opts.logsDir, UPDATE_LOG_FILENAME);
  let logChain = Promise.resolve();
  /** @param {string} msg */
  const logLine = (msg) => {
    const entry = `[${new Date().toISOString()}] ${msg}\n`;
    logChain = logChain.then(() => appendFile(logPath, entry, { encoding: 'utf8', mode: 0o600 })).catch(() => {});
  };

  try {
    logLine(`Starting update to v${opts.release.version} (method=${installMethod}, root=${opts.packageRoot})`);

    const preflight =
      opts.preflight ??
      (await runUpdatePreflight({
        packageRoot: opts.packageRoot,
        installMethod,
        release: opts.release,
        execFileFn,
      }));
    if (!preflight.ok) {
      const errMsg = preflight.message || `Update pre-flight failed (${preflight.reason || 'unknown'})`;
      logLine(`Pre-flight failed: ${errMsg}`);
      throw new Error(errMsg);
    }

    /** @type {string | undefined} */
    let backupPatchPath;

    const runNpmInstallAndBuild = async (omitDevIfNoBuildScript = false) => {
      const buildScript = path.join(opts.packageRoot, 'scripts', 'build-assets.mjs');
      const hasBuildScript = existsSync(buildScript);
      const npmArgs = ['install', '--no-audit', '--no-fund'];
      if (omitDevIfNoBuildScript && !hasBuildScript) {
        npmArgs.push('--omit=dev');
      }
      const npmInv = resolveNpmInvocation(npmArgs);
      logLine(`Running: ${npmInv.bin} ${npmInv.args.join(' ')}`);
      const installRes = await runStreamingCommand(npmInv.bin, npmInv.args, {
        cwd: opts.packageRoot,
        env,
        logFn: logLine,
        spawnFn,
      });
      if (installRes.exitCode !== 0) {
        throw new Error(`npm install failed (exit ${installRes.exitCode}): ${installRes.outputTail.slice(-400)}`);
      }

      if (hasBuildScript) {
        logLine(`Running asset build: ${process.execPath} ${buildScript}`);
        const buildRes = await runStreamingCommand(process.execPath, [buildScript], {
          cwd: opts.packageRoot,
          env,
          logFn: logLine,
          spawnFn,
        });
        if (buildRes.exitCode !== 0) {
          throw new Error(`Asset build failed (exit ${buildRes.exitCode}): ${buildRes.outputTail.slice(-400)}`);
        }
      }
    };

    if (installMethod === 'git') {
      const branch = preflight.branch || 'main';
      if (preflight.forceCleanGit) {
        const diffRes = await execFileFn('git', ['diff', 'HEAD'], { cwd: opts.packageRoot, env });
        const untrackedRes = await execFileFn('git', ['ls-files', '--others', '--exclude-standard'], {
          cwd: opts.packageRoot,
          env,
        });
        const untrackedFiles = untrackedRes.stdout
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);

        backupPatchPath = path.join(opts.logsDir, 'pre-update-dirty.patch');
        const patchContent = [
          `# Backup created before force-clean update to v${opts.release.version} at ${new Date().toISOString()}`,
          `# Untracked files (${untrackedFiles.length}):`,
          ...untrackedFiles.map((f) => `#   ${f}`),
          '',
          diffRes.stdout,
        ].join('\n');
        await writeFile(backupPatchPath, patchContent, { encoding: 'utf8', mode: 0o600 });
        logLine(`Saved dirty-git safety backup patch to ${backupPatchPath}`);

        // Copy untracked files (excluding .env*) into a timestamped backup folder so contents are preserved.
        const filesToBackup = untrackedFiles.filter(
          (rel) => rel !== '.env' && !rel.startsWith('.env.') && !rel.startsWith('node_modules/')
        );
        if (filesToBackup.length > 0) {
          const tsSlug = new Date().toISOString().replace(/[:.]/g, '-');
          const backupDir = path.join(opts.logsDir, `pre-update-backup-${tsSlug}`);
          await mkdir(backupDir, { recursive: true, mode: 0o700 });
          for (const rel of filesToBackup) {
            const src = path.resolve(opts.packageRoot, rel);
            if (!src.startsWith(`${path.resolve(opts.packageRoot)}${path.sep}`)) continue;
            try {
              const st = await lstat(src);
              if (st.isSymbolicLink() || !st.isFile() || st.size > 10 * 1024 * 1024) continue;
              const dest = path.join(backupDir, rel);
              await mkdir(path.dirname(dest), { recursive: true });
              await copyFile(src, dest);
            } catch {
              // Skip unreadable untracked files.
            }
          }
          logLine(`Copied ${filesToBackup.length} untracked file(s) to ${backupDir}`);
        }

        const fetchRes = await execFileFn('git', ['fetch', 'origin', branch], { cwd: opts.packageRoot, env });
        if (fetchRes.exitCode !== 0) {
          throw new Error(`git fetch failed: ${fetchRes.stderr.trim() || fetchRes.stdout.trim()}`);
        }
        const resetRes = await execFileFn('git', ['reset', '--hard', `origin/${branch}`], {
          cwd: opts.packageRoot,
          env,
        });
        if (resetRes.exitCode !== 0) {
          throw new Error(`git reset --hard failed: ${resetRes.stderr.trim() || resetRes.stdout.trim()}`);
        }
        const cleanRes = await execFileFn('git', ['clean', '-fd', '-e', '.env', '-e', '.env.*'], {
          cwd: opts.packageRoot,
          env,
        });
        if (cleanRes.exitCode !== 0) {
          throw new Error(`git clean failed: ${cleanRes.stderr.trim() || cleanRes.stdout.trim()}`);
        }
      } else {
        const pullRes = await execFileFn('git', ['pull', '--ff-only', 'origin', branch], {
          cwd: opts.packageRoot,
          env,
        });
        if (pullRes.exitCode !== 0) {
          throw new Error(`git pull --ff-only failed: ${pullRes.stderr.trim() || pullRes.stdout.trim()}`);
        }
      }
      await runNpmInstallAndBuild(false);
    } else if (installMethod === 'npm') {
      const pkgSpec = `${NPM_PACKAGE_NAME}@${opts.release.version}`;
      const npmArgs = preflight.isGlobalNpm ? ['install', '-g', pkgSpec] : ['install', pkgSpec];
      const npmCwd = preflight.isGlobalNpm ? opts.packageRoot : path.resolve(opts.packageRoot, '..', '..', '..');
      const npmInv = resolveNpmInvocation(npmArgs);
      logLine(`Running npm update: ${npmInv.bin} ${npmInv.args.join(' ')}`);
      const res = await runStreamingCommand(npmInv.bin, npmInv.args, {
        cwd: npmCwd,
        env,
        logFn: logLine,
        spawnFn,
      });
      if (res.exitCode !== 0) {
        throw new Error(`npm update failed (exit ${res.exitCode}): ${res.outputTail.slice(-400)}`);
      }
    } else {
      // manual build: download validated tarball, stage extract, verify, sync, install, build
      const tarballUrl = opts.release.tarballUrl;
      if (!tarballUrl || !isAllowedDownloadUrl(tarballUrl)) {
        throw new Error('No validated release tarball URL available');
      }
      const relAny = /** @type {Record<string, any>} */ (opts.release);
      const optsAny = /** @type {Record<string, any>} */ (opts);
      const hasSriIntegrity = typeof opts.release.integrity === 'string' && opts.release.integrity.trim().length > 0;
      const hasSignatureUrls = Boolean(relAny.sha256SumsUrl && relAny.signatureUrl);
      if (
        !hasSignatureUrls &&
        (optsAny.requireSignedUpdates === true || (!hasSriIntegrity && optsAny.requireSignedUpdates !== false))
      ) {
        throw new Error(
          'Refusing unsigned tarball update: release has no verified Ed25519 SHA256SUMS signature or SRI integrity hash.'
        );
      }
      logLine(`Downloading release tarball from ${tarballUrl}`);
      const gzBuffer = await downloadValidatedTarball(tarballUrl, {
        fetchFn,
        currentVersion: opts.currentVersion,
      });
      if (opts.release.integrity && !verifySriIntegrity(gzBuffer, opts.release.integrity)) {
        throw new Error('Downloaded tarball failed SRI integrity verification');
      }
      if (hasSignatureUrls) {
        const [sumsBuf, sigBuf] = await Promise.all([
          downloadValidatedTarball(String(relAny.sha256SumsUrl), {
            fetchFn,
            currentVersion: opts.currentVersion,
            maxBytes: 64 * 1024,
          }),
          downloadValidatedTarball(String(relAny.signatureUrl), {
            fetchFn,
            currentVersion: opts.currentVersion,
            maxBytes: 64 * 1024,
          }),
        ]);
        const sumsText = sumsBuf.toString('utf8');
        const assetName =
          typeof relAny.tarballAssetName === 'string' && relAny.tarballAssetName
            ? relAny.tarballAssetName
            : path.basename(new URL(tarballUrl).pathname);
        verifyReleaseSignature({
          tarballBuffer: gzBuffer,
          filename: assetName,
          checksumsText: sumsText,
          signatureBuffer: sigBuf,
          publicKeyPem: typeof optsAny.publicKeyPem === 'string' ? optsAny.publicKeyPem : undefined,
          requireSignedUpdates: true,
        });
        logLine(`Verified Ed25519 release signature for ${assetName}`);
      }

      const stagingDir = await mkdtemp(path.join(os.tmpdir(), 'local-mcp-update-'));
      try {
        const extracted = await extractTarGzSafely(gzBuffer, stagingDir, { stripComponents: 1 });
        logLine(`Extracted ${extracted.extractedFiles} files (${extracted.extractedBytes} bytes) to staging directory`);
        if (
          !existsSync(path.join(stagingDir, 'package.json')) ||
          !existsSync(path.join(stagingDir, 'bin', 'local-mcp.js'))
        ) {
          throw new Error('Extracted release archive is missing package.json or bin/local-mcp.js');
        }
        await syncStagedDir(stagingDir, opts.packageRoot, true);
      } finally {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => {});
      }
      await runNpmInstallAndBuild(true);
    }

    await clearLastUpdateError(opts.dataDir);
    logLine(`Update to v${opts.release.version} completed successfully.`);
    return {
      ok: true,
      installMethod,
      targetVersion: opts.release.version,
      ...(backupPatchPath ? { backupPatchPath } : {}),
    };
  } finally {
    await logChain;
  }
}

/**
 * Validates that a git checkout is eligible for a nightly pull & rebuild before stopping the daemon.
 *
 * @param {{
 *   packageRoot: string,
 *   installMethod?: InstallMethod,
 *   execFileFn?: typeof defaultExecFile,
 * }} opts
 * @returns {Promise<{ ok: boolean, installMethod: InstallMethod, branch?: string, beforeSha?: string, reason?: string, error?: string }>}
 */
export async function runNightlyUpdatePreflight(opts) {
  const installMethod = opts.installMethod ?? detectInstallMethod(opts.packageRoot);
  if (installMethod !== 'git') {
    return {
      ok: false,
      installMethod,
      reason: 'unsupported_install_method',
      error: 'Nightly commit updates are only supported for git checkout installs.',
    };
  }
  const execFileFn = opts.execFileFn ?? defaultExecFile;
  const env = buildMinimalSubprocessEnv();

  const branchRes = await execFileFn('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: opts.packageRoot, env });
  const branch = (branchRes.stdout || '').trim();
  if (branchRes.exitCode !== 0 || !branch || branch === 'HEAD' || branch.startsWith('-')) {
    return {
      ok: false,
      installMethod,
      reason: 'invalid_branch',
      error:
        'Cannot pull latest commit from a detached HEAD or invalid branch name. Switch to a branch (e.g. main) first.',
    };
  }

  const statusRes = await execFileFn('git', ['status', '--porcelain'], { cwd: opts.packageRoot, env });
  if (statusRes.exitCode !== 0) {
    return {
      ok: false,
      installMethod,
      reason: 'git_status_failed',
      error: `git status failed: ${statusRes.stderr.trim() || statusRes.stdout.trim()}`,
    };
  }
  if ((statusRes.stdout || '').trim()) {
    return {
      ok: false,
      installMethod,
      reason: 'dirty_working_tree',
      error: 'Working tree has uncommitted changes. Commit or stash your changes before pulling latest.',
    };
  }

  const beforeRes = await execFileFn('git', ['rev-parse', '--short', 'HEAD'], { cwd: opts.packageRoot, env });
  const beforeSha = (beforeRes.stdout || '').trim();
  return { ok: true, installMethod, branch, beforeSha };
}

/**
 * Performs a git fast-forward pull of the current branch and rebuilds project assets
 * (for nightly/alpha installs on git checkouts). Does not alter signed stable release logic.
 *
 * @param {{
 *   packageRoot: string,
 *   dataDir: string,
 *   logsDir: string,
 *   installMethod?: InstallMethod,
 *   execFileFn?: typeof defaultExecFile,
 *   spawnFn?: typeof import('node:child_process').spawn,
 * }} opts
 * @returns {Promise<{ ok: boolean, installMethod: InstallMethod, branch: string, commitSha: string, alreadyUpToDate: boolean }>}
 */
export async function executeNightlyGitUpdate(opts) {
  const installMethod = opts.installMethod ?? detectInstallMethod(opts.packageRoot);
  if (installMethod !== 'git') {
    throw new Error('Nightly commit updates are only supported for git checkout installs.');
  }
  const execFileFn = opts.execFileFn ?? defaultExecFile;
  const spawnFn = opts.spawnFn;
  const env = buildMinimalSubprocessEnv();

  await mkdir(opts.logsDir, { recursive: true, mode: 0o700 });
  const logPath = path.join(opts.logsDir, UPDATE_LOG_FILENAME);
  let logChain = Promise.resolve();
  /** @param {string} msg */
  const logLine = (msg) => {
    const entry = `[${new Date().toISOString()}] ${msg}\n`;
    logChain = logChain.then(() => appendFile(logPath, entry, { encoding: 'utf8', mode: 0o600 })).catch(() => {});
  };

  try {
    logLine(`Starting nightly git pull & rebuild (root=${opts.packageRoot})`);

    const branchRes = await execFileFn('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: opts.packageRoot, env });
    const branch = (branchRes.stdout || '').trim();
    if (branchRes.exitCode !== 0 || !branch || branch === 'HEAD' || branch.startsWith('-')) {
      const msg = 'Cannot pull latest commit from a detached HEAD. Switch to a branch (e.g. main) first.';
      logLine(`Nightly update aborted: ${msg}`);
      throw new Error(msg);
    }

    const statusRes = await execFileFn('git', ['status', '--porcelain'], { cwd: opts.packageRoot, env });
    if (statusRes.exitCode !== 0) {
      throw new Error(`git status failed: ${statusRes.stderr.trim() || statusRes.stdout.trim()}`);
    }
    if ((statusRes.stdout || '').trim()) {
      const msg = 'Working tree has uncommitted changes. Commit or stash your changes before pulling latest.';
      logLine(`Nightly update aborted: ${msg}`);
      throw new Error(msg);
    }

    const beforeRes = await execFileFn('git', ['rev-parse', '--short', 'HEAD'], { cwd: opts.packageRoot, env });
    const beforeSha = (beforeRes.stdout || '').trim();

    const fetchRes = await execFileFn('git', ['fetch', 'origin', branch], { cwd: opts.packageRoot, env });
    if (fetchRes.exitCode !== 0) {
      throw new Error(`git fetch failed: ${fetchRes.stderr.trim() || fetchRes.stdout.trim()}`);
    }

    const pullRes = await execFileFn('git', ['pull', '--ff-only', 'origin', branch], { cwd: opts.packageRoot, env });
    if (pullRes.exitCode !== 0) {
      throw new Error(`git pull --ff-only failed: ${pullRes.stderr.trim() || pullRes.stdout.trim()}`);
    }

    const afterRes = await execFileFn('git', ['rev-parse', '--short', 'HEAD'], { cwd: opts.packageRoot, env });
    const commitSha = (afterRes.stdout || '').trim();
    const alreadyUpToDate = Boolean(beforeSha && commitSha && beforeSha === commitSha);
    logLine(
      alreadyUpToDate
        ? `Branch ${branch} already at ${commitSha}; rebuilding assets...`
        : `Pulled ${branch}: ${beforeSha || 'unknown'} -> ${commitSha || 'unknown'}`
    );

    const buildScript = path.join(opts.packageRoot, 'scripts', 'build-assets.mjs');
    const npmInv = resolveNpmInvocation(['install', '--no-audit', '--no-fund']);
    logLine(`Running: ${npmInv.bin} ${npmInv.args.join(' ')}`);
    const installRes = await runStreamingCommand(npmInv.bin, npmInv.args, {
      cwd: opts.packageRoot,
      env,
      logFn: logLine,
      spawnFn,
    });
    if (installRes.exitCode !== 0) {
      throw new Error(`npm install failed (exit ${installRes.exitCode}): ${installRes.outputTail.slice(-400)}`);
    }

    if (existsSync(buildScript)) {
      logLine(`Running asset build: ${process.execPath} ${buildScript}`);
      const buildRes = await runStreamingCommand(process.execPath, [buildScript], {
        cwd: opts.packageRoot,
        env,
        logFn: logLine,
        spawnFn,
      });
      if (buildRes.exitCode !== 0) {
        throw new Error(`Asset build failed (exit ${buildRes.exitCode}): ${buildRes.outputTail.slice(-400)}`);
      }
    }

    await clearLastUpdateError(opts.dataDir);
    logLine(`Nightly update completed on ${branch} (${commitSha || 'unknown'}).`);
    return {
      ok: true,
      installMethod,
      branch,
      commitSha,
      alreadyUpToDate,
    };
  } finally {
    await logChain;
  }
}
