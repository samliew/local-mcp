// @ts-check
/**
 * Security policy, URL/SSRF/redirect validation, download directory confinement,
 * filename validation, free-disk floor checks, and audit/approval URL redaction
 * for `LocalDownloadService`.
 */
import { lookup } from 'node:dns/promises';
import { lstatSync, realpathSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { redactInlineCredentials } from '../shared/audit-log.js';
import { validateMountPathSafety } from '../shared/path-safety.js';
import { isPrivateIp, pinnedProbe, validateOutboundUrl } from '../shared/ssrf-guard.js';

const DNS_LOOKUP_TIMEOUT_MS = 3_000;
const MAX_MAGNET_LENGTH = 8_192;
const MAX_FILENAME_LENGTH = 200;
const WINDOWS_RESERVED_FILENAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const BTIH_HEX_RE = /^[0-9a-f]{40}$/i;
const BTIH_BASE32_RE = /^[A-Z2-7]{32}$/i;
const BTMH_HEX_RE = /^1220[0-9a-f]{64}$/i;

/**
 * @typedef {import('../shared/settings-store.js').DownloadServiceSettings} DownloadServiceSettings
 */

/**
 * @typedef {Object} DownloadUrlValidationResult
 * @property {true} ok
 * @property {string} url
 * @property {'http:' | 'https:' | 'ftp:' | 'ftps:' | 'magnet:'} protocol
 * @property {boolean} isMagnet
 * @property {import('../shared/ssrf-guard.js').PinnedProbeResult} [probeResult]
 */

/**
 * Performs `dns.lookup` with a hard timeout for non-HTTP(S) protocols (`ftp:` / `ftps:`).
 *
 * @param {string} hostname
 * @param {typeof lookup} [lookupFn]
 * @returns {Promise<Array<{ address: string, family: number }>>}
 */
async function lookupFtpHost(hostname, lookupFn = lookup) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  const timeoutPromise = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`DNS lookup timed out after ${DNS_LOOKUP_TIMEOUT_MS}ms for "${hostname}".`));
    }, DNS_LOOKUP_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    return /** @type {Promise<Array<{ address: string, family: number }>>} */ (
      Promise.race([lookupFn(hostname, { all: true, verbatim: true }), timeoutPromise])
    );
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Returns `true` if `str` contains any ASCII control character (`0x00–0x1F` or `0x7F`).
 *
 * @param {string} str
 * @returns {boolean}
 */
function hasControlChars(str) {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

/**
 * Validates a `magnet:` URI structure (`xt=urn:btih:...` or `xt=urn:btmh:...` and length <= 8192).
 *
 * @param {string} rawUrl
 * @returns {{ ok: true, url: string } | { ok: false, reason: string }}
 */
export function validateMagnetUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed || /\s/.test(trimmed) || hasControlChars(trimmed)) {
    return { ok: false, reason: 'Magnet URI must not contain whitespace or control characters.' };
  }
  if (trimmed.length > MAX_MAGNET_LENGTH) {
    return { ok: false, reason: `Magnet URI exceeds maximum length of ${MAX_MAGNET_LENGTH} characters.` };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: 'Invalid magnet URI format.' };
  }
  if (parsed.protocol !== 'magnet:') {
    return { ok: false, reason: `Expected magnet: URI, got "${parsed.protocol}".` };
  }
  const xtValues = parsed.searchParams.getAll('xt');
  if (xtValues.length === 0) {
    return { ok: false, reason: 'Magnet URI is missing required "xt" exact-topic parameter.' };
  }
  let hasValidTopic = false;
  for (const xt of xtValues) {
    const lower = xt.toLowerCase();
    if (lower.startsWith('urn:btih:')) {
      const hash = xt.slice('urn:btih:'.length);
      if (BTIH_HEX_RE.test(hash) || BTIH_BASE32_RE.test(hash)) {
        hasValidTopic = true;
      } else {
        return {
          ok: false,
          reason: 'Magnet URI has an invalid BitTorrent v1 info-hash (expected 40-hex or 32-Base32).',
        };
      }
    } else if (lower.startsWith('urn:btmh:')) {
      const hash = xt.slice('urn:btmh:'.length);
      if (BTMH_HEX_RE.test(hash)) {
        hasValidTopic = true;
      } else {
        return { ok: false, reason: 'Magnet URI has an invalid BitTorrent v2 multihash.' };
      }
    }
  }
  if (!hasValidTopic) {
    return { ok: false, reason: 'Magnet URI must specify a valid urn:btih or urn:btmh topic.' };
  }
  return { ok: true, url: trimmed };
}

/**
 * Validates an outbound download URL against protocol allowlists, embedded credential blocks,
 * SSRF rules (`validateOutboundUrl` + `pinnedProbe` redirect walk for HTTP(S), and hostname/DNS
 * private-IP checks for FTP(S)).
 *
 * @param {string} rawUrl
 * @param {Partial<DownloadServiceSettings>} settings
 * @param {{ lookupFn?: typeof lookup, probeFn?: typeof pinnedProbe, resolveRedirects?: boolean, signal?: AbortSignal }} [options]
 * @returns {Promise<DownloadUrlValidationResult | { ok: false, reason: string }>}
 */
export async function validateDownloadUrl(rawUrl, settings, options = {}) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed || /\s/.test(trimmed) || hasControlChars(trimmed)) {
    return { ok: false, reason: 'Download URL must be non-empty and contain no whitespace or control characters.' };
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: `Invalid download URL: "${sanitizeUrlForAudit(trimmed)}"` };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'URLs containing embedded username or password credentials are blocked.' };
  }

  const blockInternal = settings.blockInternalUrls !== false;

  if (parsed.protocol === 'magnet:') {
    if (!settings.allowTorrents) {
      return {
        ok: false,
        reason: 'Torrents and magnet links are disabled in Local Download settings (allowTorrents=false).',
      };
    }
    const magnetCheck = validateMagnetUrl(trimmed);
    if (!magnetCheck.ok) return magnetCheck;
    return {
      ok: true,
      url: magnetCheck.url,
      protocol: 'magnet:',
      isMagnet: true,
    };
  }

  if (parsed.protocol === 'ftp:' || parsed.protocol === 'ftps:') {
    if (!settings.allowFtp) {
      return {
        ok: false,
        reason: 'FTP/FTPS downloads are disabled in Local Download settings (allowFtp=false).',
      };
    }
    const hostname = parsed.hostname
      .toLowerCase()
      .replace(/^\[|\]$/g, '')
      .replace(/\.+$/, '');
    if (!hostname) {
      return { ok: false, reason: 'Invalid FTP URL: missing hostname.' };
    }
    if (blockInternal) {
      if (
        hostname === 'localhost' ||
        hostname.endsWith('.localhost') ||
        hostname.endsWith('.local') ||
        hostname.endsWith('.internal') ||
        hostname.endsWith('.ts.net')
      ) {
        return { ok: false, reason: `Blocked internal FTP hostname "${hostname}".` };
      }
      const ipVersion = net.isIP(hostname);
      if (ipVersion !== 0) {
        if (isPrivateIp(hostname)) {
          return { ok: false, reason: `Blocked private/internal FTP IP address "${hostname}".` };
        }
      } else {
        let records;
        try {
          records = await lookupFtpHost(hostname, options.lookupFn);
        } catch (err) {
          return {
            ok: false,
            reason: `DNS lookup failed for "${hostname}": ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        if (!records || records.length === 0) {
          return { ok: false, reason: `DNS lookup returned no addresses for "${hostname}".` };
        }
        for (const rec of records) {
          if (isPrivateIp(rec.address)) {
            return {
              ok: false,
              reason: `Blocked SSRF: "${hostname}" resolved to private/internal IP ${rec.address}.`,
            };
          }
        }
      }
    }
    return {
      ok: true,
      url: parsed.toString(),
      protocol: /** @type {'ftp:' | 'ftps:'} */ (parsed.protocol),
      isMagnet: false,
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      ok: false,
      reason: `Blocked URL protocol "${parsed.protocol}" (allowed: http, https${settings.allowFtp ? ', ftp, ftps' : ''}${settings.allowTorrents ? ', magnet' : ''}).`,
    };
  }

  if (blockInternal) {
    const ssrfCheck = await validateOutboundUrl(parsed.toString(), { lookupFn: options.lookupFn });
    if (!ssrfCheck.ok) {
      return { ok: false, reason: ssrfCheck.reason };
    }
  }

  if (options.resolveRedirects) {
    const probeFn = options.probeFn ?? pinnedProbe;
    try {
      const probe = await probeFn(parsed.toString(), {
        lookupFn: options.lookupFn,
        allowPrivate: !blockInternal,
        blockMetadataIps: true,
        signal: options.signal,
      });
      const finalParsed = new URL(probe.finalUrl);
      if (finalParsed.protocol !== 'http:' && finalParsed.protocol !== 'https:') {
        return { ok: false, reason: `Blocked redirect protocol "${finalParsed.protocol}" (only http/https allowed).` };
      }
      if (finalParsed.username || finalParsed.password) {
        return { ok: false, reason: 'URLs containing embedded username or password credentials are blocked.' };
      }
      // Re-validate finalUrl when blockInternalUrls is active.
      if (blockInternal) {
        const finalCheck = await validateOutboundUrl(probe.finalUrl, { lookupFn: options.lookupFn });
        if (!finalCheck.ok) {
          return { ok: false, reason: redactInlineCredentials(finalCheck.reason) };
        }
      }
      return {
        ok: true,
        url: probe.finalUrl,
        protocol: /** @type {'http:' | 'https:'} */ (finalParsed.protocol),
        isMagnet: false,
        probeResult: probe,
      };
    } catch (err) {
      const msg = redactInlineCredentials(err instanceof Error ? err.message : String(err));
      return { ok: false, reason: msg || 'Redirect probe failed for download URL.' };
    }
  }

  return {
    ok: true,
    url: parsed.toString(),
    protocol: /** @type {'http:' | 'https:'} */ (parsed.protocol),
    isMagnet: false,
  };
}

/**
 * Validates optional custom `referer` and `user_agent` request headers against
 * `allowCustomHeaders`, CRLF injection, and SSRF rules.
 *
 * @param {{ referer?: string, user_agent?: string }} headers
 * @param {Partial<DownloadServiceSettings>} settings
 * @param {{ lookupFn?: typeof lookup }} [options]
 * @returns {Promise<{ ok: true, referer?: string, user_agent?: string } | { ok: false, reason: string }>}
 */
export async function validateCustomHeaders(headers, settings, options = {}) {
  const hasReferer = typeof headers.referer === 'string' && headers.referer.length > 0;
  const hasUserAgent = typeof headers.user_agent === 'string' && headers.user_agent.length > 0;
  if (!hasReferer && !hasUserAgent) {
    return { ok: true };
  }
  if (!settings.allowCustomHeaders) {
    return {
      ok: false,
      reason:
        'Custom headers (referer / user_agent) are disabled in Local Download settings (allowCustomHeaders=false).',
    };
  }

  /** @type {{ ok: true, referer?: string, user_agent?: string }} */
  const out = { ok: true };

  if (hasReferer) {
    const ref = String(headers.referer);
    if (/[\r\n\0]/.test(ref)) {
      return { ok: false, reason: 'Invalid control characters (CR/LF/NUL) in referer header.' };
    }
    const refUrlCheck = await validateDownloadUrl(
      ref,
      { ...settings, allowFtp: false, allowTorrents: false },
      { lookupFn: options.lookupFn, resolveRedirects: false }
    );
    if (!refUrlCheck.ok) {
      return { ok: false, reason: `Invalid referer URL: ${refUrlCheck.reason}` };
    }
    out.referer = refUrlCheck.url;
  }

  if (hasUserAgent) {
    const ua = String(headers.user_agent);
    if (/[\r\n\0]/.test(ua)) {
      return { ok: false, reason: 'Invalid control characters (CR/LF/NUL) in user_agent header.' };
    }
    if (ua.length > 512) {
      return { ok: false, reason: 'user_agent header must not exceed 512 characters.' };
    }
    out.user_agent = ua;
  }

  return out;
}

/**
 * Resolves a path by canonicalizing its nearest existing ancestor so not-yet-created
 * subdirectories are still protected against symlink escapes.
 *
 * @param {string} targetPath
 * @param {NodeJS.Platform} platform
 * @returns {string}
 */
function canonicalizeWithExistingAncestor(targetPath, platform) {
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const resolved = pathApi.resolve(targetPath);
  if (platform !== process.platform) {
    return resolved;
  }
  /** @type {string[]} */
  const missingTail = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = realpathSync.native(cursor);
      return missingTail.length > 0 ? pathApi.join(real, ...missingTail.reverse()) : real;
    } catch {
      const parent = pathApi.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      missingTail.push(pathApi.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Checks whether `candidatePath` is equal to or nested inside `rootPath`.
 *
 * @param {string} rootPath
 * @param {string} candidatePath
 * @param {NodeJS.Platform} platform
 * @returns {boolean}
 */
function isPathInsideRoot(rootPath, candidatePath, platform) {
  const sep = platform === 'win32' ? '\\' : '/';
  const normRoot = platform === 'win32' ? rootPath.toLowerCase().replace(/\\+$/, '') : rootPath.replace(/\/+$/, '');
  const normCand =
    platform === 'win32' ? candidatePath.toLowerCase().replace(/\\+$/, '') : candidatePath.replace(/\/+$/, '');
  if (normCand === normRoot) return true;
  return normCand.startsWith(`${normRoot}${sep}`);
}

/**
 * Resolves the canonical list of safe allowed download roots from `defaultDownloadDir`
 * and `allowedDownloadDirs`, validating each with `validateMountPathSafety()`.
 *
 * @param {Partial<DownloadServiceSettings>} settings
 * @param {{ platform?: NodeJS.Platform, homeDir?: string }} [options]
 * @returns {{ defaultDir: string | null, defaultReason?: string, roots: string[] }}
 */
export function resolveAllowedDownloadRoots(settings, options = {}) {
  const platform = options.platform ?? process.platform;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const homeDir = pathApi.resolve(options.homeDir ?? os.homedir());

  const desiredDefault =
    typeof settings.defaultDownloadDir === 'string' && settings.defaultDownloadDir.trim()
      ? settings.defaultDownloadDir.trim()
      : pathApi.join(homeDir, 'Downloads');

  /** @type {string[]} */
  const roots = [];
  /** @type {Set<string>} */
  const seen = new Set();

  const addSafeRoot = (/** @type {string} */ candidate) => {
    const safety = validateMountPathSafety(candidate, { platform, homeDir });
    if (!safety.safe || !safety.resolvedPath) {
      return safety;
    }
    const canon = canonicalizeWithExistingAncestor(safety.resolvedPath, platform);
    const key = platform === 'win32' ? canon.toLowerCase() : canon;
    if (!seen.has(key)) {
      seen.add(key);
      roots.push(canon);
    }
    return { safe: true, resolvedPath: canon };
  };

  const defaultSafety = addSafeRoot(desiredDefault);
  const extraDirs = Array.isArray(settings.allowedDownloadDirs) ? settings.allowedDownloadDirs : [];
  for (const extra of extraDirs) {
    if (typeof extra === 'string' && extra.trim()) {
      addSafeRoot(extra.trim());
    }
  }

  return {
    defaultDir: defaultSafety.safe ? defaultSafety.resolvedPath : null,
    ...(defaultSafety.safe ? {} : { defaultReason: defaultSafety.reason }),
    roots,
  };
}

/**
 * Validates and resolves a target download directory against the configured allowed download roots.
 *
 * @param {string | undefined | null} requestedDir
 * @param {Partial<DownloadServiceSettings>} settings
 * @param {{ platform?: NodeJS.Platform, homeDir?: string }} [options]
 * @returns {{ ok: true, dir: string, roots: string[] } | { ok: false, reason: string }}
 */
export function resolveAllowedDownloadDir(requestedDir, settings, options = {}) {
  const platform = options.platform ?? process.platform;
  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const { defaultDir, defaultReason, roots } = resolveAllowedDownloadRoots(settings, options);

  const raw = typeof requestedDir === 'string' ? requestedDir.trim() : '';
  if (!raw) {
    if (!defaultDir) {
      return {
        ok: false,
        reason:
          defaultReason ||
          'Default download folder is invalid or unsafe. Configure a valid Default Download Folder in /download.',
      };
    }
    return { ok: true, dir: defaultDir, roots };
  }

  if (hasControlChars(raw)) {
    return { ok: false, reason: 'Download directory contains invalid control characters.' };
  }
  if (raw.startsWith('\\\\') || raw.startsWith('//') || raw.startsWith('\\\\?\\')) {
    return { ok: false, reason: 'UNC network shares and extended device paths are blocked for downloads.' };
  }
  if (roots.length === 0) {
    return {
      ok: false,
      reason:
        defaultReason ||
        'No valid allowed download directories are configured. Configure a valid Default Download Folder in /download.',
    };
  }

  // Resolve relative paths against defaultDir when available; otherwise require an absolute path inside roots.
  let candidate;
  if (pathApi.isAbsolute(raw)) {
    candidate = pathApi.resolve(raw);
  } else if (defaultDir) {
    candidate = pathApi.resolve(defaultDir, raw);
  } else {
    return { ok: false, reason: `Relative download directory "${raw}" requires a valid default download folder.` };
  }

  const canonicalTarget = canonicalizeWithExistingAncestor(candidate, platform);
  const targetSafety = validateMountPathSafety(canonicalTarget, {
    platform,
    homeDir: options.homeDir,
    skipRealpath: true,
  });
  if (!targetSafety.safe) {
    return { ok: false, reason: targetSafety.reason || `Download directory "${raw}" is blocked.` };
  }

  const allowed = roots.some((root) => isPathInsideRoot(root, canonicalTarget, platform));
  if (!allowed) {
    return {
      ok: false,
      reason: `Download directory "${raw}" escapes allowed download directories (${roots.join(', ')}).`,
    };
  }

  return { ok: true, dir: canonicalTarget, roots };
}

/**
 * Validates that an existing local file (e.g. `.torrent`, `.zip`, `.tar.gz`) resides inside
 * an allowed download directory and is not a symbolic link.
 *
 * @param {string} filePath
 * @param {Partial<DownloadServiceSettings>} settings
 * @param {{ platform?: NodeJS.Platform, homeDir?: string }} [options]
 * @returns {{ ok: true, filePath: string } | { ok: false, reason: string }}
 */
export function resolveAllowedDownloadFile(filePath, settings, options = {}) {
  const platform = options.platform ?? process.platform;
  const raw = typeof filePath === 'string' ? filePath.trim() : '';
  if (!raw || hasControlChars(raw)) {
    return { ok: false, reason: 'File path is empty or contains invalid control characters.' };
  }
  if (raw.startsWith('\\\\') || raw.startsWith('//') || raw.startsWith('\\\\?\\')) {
    return { ok: false, reason: 'UNC network paths and extended device paths are blocked.' };
  }

  const { roots } = resolveAllowedDownloadRoots(settings, options);
  if (roots.length === 0) {
    return { ok: false, reason: 'No valid allowed download directories are configured.' };
  }

  const pathApi = platform === 'win32' ? path.win32 : path.posix;
  const resolved = pathApi.resolve(raw);
  if (platform === process.platform) {
    let lst;
    try {
      lst = lstatSync(resolved);
    } catch {
      return { ok: false, reason: `File not found on disk: "${raw}".` };
    }
    if (lst.isSymbolicLink()) {
      return { ok: false, reason: `Symbolic link "${raw}" is blocked for security.` };
    }
    if (!lst.isFile()) {
      return { ok: false, reason: `Path "${raw}" is not a regular file.` };
    }
  }

  const canonicalFile = canonicalizeWithExistingAncestor(resolved, platform);
  const allowed = roots.some((root) => isPathInsideRoot(root, canonicalFile, platform));
  if (!allowed) {
    return {
      ok: false,
      reason: `File "${raw}" is outside allowed download directories (${roots.join(', ')}).`,
    };
  }

  return { ok: true, filePath: canonicalFile };
}

/**
 * Validates a plain output filename (`name` parameter) so it cannot contain path separators,
 * traversal segments, Windows reserved device names, or invalid characters.
 *
 * @param {string | undefined | null} rawName
 * @returns {{ ok: true, name: string | undefined } | { ok: false, reason: string }}
 */
export function validateDownloadFilename(rawName) {
  if (rawName === undefined || rawName === null || rawName === '') {
    return { ok: true, name: undefined };
  }
  const name = String(rawName);
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code < 32 || code === 127) {
      return { ok: false, reason: 'Filename must not contain control characters.' };
    }
  }
  if (name.includes('/') || name.includes('\\')) {
    return { ok: false, reason: 'Filename must not contain path separators (/ or \\).' };
  }
  if (name === '.' || name === '..' || name.includes('..')) {
    return { ok: false, reason: 'Filename must not contain ".." traversal segments.' };
  }
  if (name.startsWith('.') || name.endsWith('.') || name.startsWith(' ') || name.endsWith(' ')) {
    return { ok: false, reason: 'Filename must not start or end with a dot or space.' };
  }
  if (name.includes(':')) {
    return { ok: false, reason: 'Filename must not contain ":" characters.' };
  }
  if (WINDOWS_RESERVED_FILENAME_RE.test(name)) {
    return { ok: false, reason: `Filename "${name}" is a reserved Windows device name.` };
  }
  if (name.length > MAX_FILENAME_LENGTH) {
    return { ok: false, reason: `Filename exceeds maximum length of ${MAX_FILENAME_LENGTH} characters.` };
  }
  return { ok: true, name };
}

/**
 * Enforces the `minFreeDiskBytes` safety floor against MDM's reported free disk space.
 *
 * @param {number} freeBytes
 * @param {Partial<DownloadServiceSettings>} settings
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function checkMinFreeDisk(freeBytes, settings) {
  const floor = typeof settings.minFreeDiskBytes === 'number' ? settings.minFreeDiskBytes : 0;
  if (!Number.isFinite(floor) || floor <= 0) {
    return { ok: true };
  }
  if (typeof freeBytes === 'number' && Number.isFinite(freeBytes) && freeBytes >= 0 && freeBytes < floor) {
    const freeMiB = Math.round(freeBytes / (1024 * 1024));
    const floorMiB = Math.round(floor / (1024 * 1024));
    return {
      ok: false,
      reason: `Insufficient free disk space (${freeMiB} MiB available, minimum ${floorMiB} MiB required by minFreeDiskBytes).`,
    };
  }
  return { ok: true };
}

/**
 * Strips arbitrary query strings and embedded credentials from a URL for audit logs,
 * approval summaries, and list outputs when `redactUrlsInAudit` is enabled.
 *
 * @param {string} rawUrl
 * @returns {string}
 */
export function sanitizeUrlForAudit(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'magnet:') {
      const xt = parsed.searchParams.get('xt');
      return xt ? `magnet:?xt=${xt}&[REDACTED_PARAMS]` : 'magnet:?[REDACTED_PARAMS]';
    }
    const hadQuery = parsed.search.length > 0;
    const hadHash = parsed.hash.length > 0;
    if (parsed.username) parsed.username = '[REDACTED]';
    if (parsed.password) parsed.password = '[REDACTED]';
    parsed.search = '';
    parsed.hash = '';
    const base = parsed.toString();
    if (hadQuery && hadHash) return `${base}?[REDACTED_QUERY]#[REDACTED_HASH]`;
    if (hadQuery) return `${base}?[REDACTED_QUERY]`;
    if (hadHash) return `${base}#[REDACTED_HASH]`;
    return base;
  } catch {
    let cleaned = trimmed.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@\s]+@)/, '$1[REDACTED]@');
    const qIdx = cleaned.indexOf('?');
    const hIdx = cleaned.indexOf('#');
    if (qIdx !== -1 && (hIdx === -1 || qIdx < hIdx)) {
      cleaned = `${cleaned.slice(0, qIdx)}?[REDACTED_QUERY]${hIdx !== -1 ? '#[REDACTED_HASH]' : ''}`;
    } else if (hIdx !== -1) {
      cleaned = `${cleaned.slice(0, hIdx)}#[REDACTED_HASH]`;
    }
    return cleaned;
  }
}

/**
 * Recursively strips query strings and embedded URL credentials across `url`, `urls`,
 * `referer`, and `source` fields when `settings.redactUrlsInAudit` is enabled.
 *
 * @param {unknown} value
 * @param {Partial<DownloadServiceSettings>} [settings]
 * @param {number} [depth=0]
 * @returns {unknown}
 */
export function sanitizeDownloadArgsForAudit(value, settings = {}, depth = 0) {
  if (settings.redactUrlsInAudit === false) {
    return value;
  }
  if (depth > 5 || value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDownloadArgsForAudit(item, settings, depth + 1));
  }
  if (typeof value !== 'object') {
    return value;
  }

  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (value))) {
    if ((k === 'url' || k === 'referer' || k === 'source') && typeof v === 'string') {
      out[k] = sanitizeUrlForAudit(v);
    } else if (k === 'task' && typeof v === 'string') {
      out[k] = v.replace(/(?:https?|ftps?):\/\/\S+|magnet:\?\S+/gi, (match) => sanitizeUrlForAudit(match));
    } else if (k === 'urls' && Array.isArray(v)) {
      out[k] = v.map((item) =>
        typeof item === 'string' ? sanitizeUrlForAudit(item) : sanitizeDownloadArgsForAudit(item, settings, depth + 1)
      );
    } else if (v && typeof v === 'object') {
      out[k] = sanitizeDownloadArgsForAudit(v, settings, depth + 1);
    } else {
      out[k] = v;
    }
  }
  return out;
}
