// @ts-check
import net from 'node:net';
import os from 'node:os';
import { redactInlineCredentials } from './audit-log.js';
import { createTtlCache } from './cache.js';
import { redactToken } from './keyring-store.js';
import { OS_HOSTNAME_LOWER } from './runtime-info.js';

/**
 * Normalizes a socket or Host IP string (strips IPv6-mapped IPv4 prefix and zone ID).
 *
 * @param {string} rawIp
 * @returns {string}
 */
export function normalizeIp(rawIp) {
  let ip = rawIp
    .trim()
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);
  if (ip.startsWith('::ffff:')) {
    const v4 = ip.slice(7);
    if (net.isIPv4(v4)) return v4;
  }
  return ip;
}

/**
 * Static `net.BlockList` for loopback addresses (`127.0.0.0/8`, `::1`).
 */
const LOOPBACK_BLOCKLIST = new net.BlockList();
LOOPBACK_BLOCKLIST.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK_BLOCKLIST.addAddress('::1', 'ipv6');

/**
 * Static `net.BlockList` for private/intranet/Tailscale subnets.
 */
const PRIVATE_LAN_BLOCKLIST = new net.BlockList();
PRIVATE_LAN_BLOCKLIST.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE_LAN_BLOCKLIST.addAddress('::1', 'ipv6');
PRIVATE_LAN_BLOCKLIST.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE_LAN_BLOCKLIST.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE_LAN_BLOCKLIST.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE_LAN_BLOCKLIST.addSubnet('169.254.0.0', 16, 'ipv4');
PRIVATE_LAN_BLOCKLIST.addSubnet('100.64.0.0', 10, 'ipv4');
PRIVATE_LAN_BLOCKLIST.addSubnet('fc00::', 7, 'ipv6');
PRIVATE_LAN_BLOCKLIST.addSubnet('fe80::', 10, 'ipv6');

/** @type {{ raw: string, blockList: net.BlockList } | null} */
let cachedAllowlistBlockList = null;

/**
 * Checks a normalized IP against a `net.BlockList` safely.
 *
 * @param {net.BlockList} blockList
 * @param {string} ip
 * @returns {boolean}
 */
function checkBlockList(blockList, ip) {
  if (net.isIPv4(ip)) return blockList.check(ip, 'ipv4');
  if (net.isIPv6(ip)) return blockList.check(ip, 'ipv6');
  return false;
}

/**
 * Returns true if the normalized IP is a loopback address.
 *
 * @param {string} ip
 * @returns {boolean}
 */
function isLoopbackIp(ip) {
  return checkBlockList(LOOPBACK_BLOCKLIST, ip);
}

/**
 * Parses a comma/whitespace-separated LAN IP/CIDR allowlist string.
 *
 * @param {string} [allowlist]
 * @returns {string[]}
 */
export function parseLanAllowlistEntries(allowlist = '') {
  return String(allowlist || '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const slash = s.indexOf('/');
      if (slash === -1) return normalizeIp(s);
      return `${normalizeIp(s.slice(0, slash))}/${s.slice(slash + 1)}`;
    });
}

/**
 * Builds or returns a cached `net.BlockList` for an explicit LAN IP/CIDR allowlist string.
 *
 * @param {string} allowlist
 * @returns {net.BlockList}
 */
function getLanAllowlistBlockList(allowlist) {
  if (cachedAllowlistBlockList && cachedAllowlistBlockList.raw === allowlist) {
    return cachedAllowlistBlockList.blockList;
  }
  const blockList = new net.BlockList();
  for (const entry of parseLanAllowlistEntries(allowlist)) {
    const slashIdx = entry.indexOf('/');
    if (slashIdx === -1) {
      if (net.isIPv4(entry)) {
        blockList.addAddress(entry, 'ipv4');
      } else if (net.isIPv6(entry)) {
        blockList.addAddress(entry, 'ipv6');
      }
      continue;
    }
    const netIp = entry.slice(0, slashIdx);
    const prefix = Number(entry.slice(slashIdx + 1));
    if (!Number.isInteger(prefix) || prefix < 0) continue;
    if (net.isIPv4(netIp) && prefix <= 32) {
      blockList.addSubnet(netIp, prefix, 'ipv4');
    } else if (net.isIPv6(netIp) && prefix <= 128) {
      blockList.addSubnet(netIp, prefix, 'ipv6');
    }
  }
  cachedAllowlistBlockList = { raw: allowlist, blockList };
  return blockList;
}

/**
 * Returns true when an explicit LAN IP/CIDR whitelist is configured.
 *
 * @param {string} [allowlist]
 * @returns {boolean}
 */
export function hasExplicitLanAllowlist(allowlist = '') {
  return parseLanAllowlistEntries(allowlist).length > 0;
}

/**
 * Returns true if the normalized IP is a private/intranet/Tailscale address.
 *
 * @param {string} ip
 * @returns {boolean}
 */
export function isPrivateLanIp(ip) {
  return checkBlockList(PRIVATE_LAN_BLOCKLIST, ip);
}

/**
 * Validates whether a remote socket IP is permitted to access the dashboard.
 * Loopback is always allowed; non-loopback requires `lanEnabled` and either
 * matching an explicit IP/CIDR allowlist or (when blank) private/intranet subnets.
 *
 * @param {string | undefined} remoteAddress
 * @param {boolean} [lanEnabled]
 * @param {string} [allowlist]
 * @returns {boolean}
 */
export function isAllowedDashboardClientIp(remoteAddress, lanEnabled = false, allowlist = '') {
  if (!remoteAddress) return false;
  const ip = normalizeIp(remoteAddress);
  if (isLoopbackIp(ip)) return true;
  if (!lanEnabled) return false;

  if (!hasExplicitLanAllowlist(allowlist)) {
    return isPrivateLanIp(ip);
  }
  return checkBlockList(getLanAllowlistBlockList(allowlist), ip);
}

const LAN_URLS_CACHE_TTL_MS = 20_000;
/** @type {ReturnType<typeof createTtlCache<string, string[]>>} */
const lanDashboardUrlsCache = createTtlCache({ max: 16, ttlMs: LAN_URLS_CACHE_TTL_MS });

/**
 * Returns sorted LAN dashboard URLs for non-internal IPv4 interfaces.
 *
 * @param {number} port
 * @returns {string[]}
 */
export function getLanDashboardUrls(port) {
  const key = String(port);
  const cached = lanDashboardUrlsCache.get(key);
  if (cached) {
    return cached.slice();
  }
  /** @type {string[]} */
  const urls = [];
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const info of list) {
      if (!info.internal && info.family === 'IPv4' && info.address) {
        urls.push(`http://${info.address}:${port}`);
      }
    }
  }
  const sorted = [...new Set(urls)].sort();
  lanDashboardUrlsCache.set(key, sorted);
  return sorted.slice();
}

/**
 * Returns true if `ip` matches any local host network interface address.
 *
 * @param {string} ip
 * @returns {boolean}
 */
function isLocalHostInterfaceIp(ip) {
  const normalizedTarget = normalizeIp(ip);
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces)) {
    if (!list) continue;
    for (const info of list) {
      if (info.address && normalizeIp(info.address) === normalizedTarget) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Validates that the HTTP `Host` header targets loopback (or an allowed LAN host
 * when `lanEnabled` is true) on the bound dashboard port, defending against DNS rebinding.
 *
 * @param {string | undefined} hostHeader
 * @param {number} boundPort
 * @param {boolean} [lanEnabled]
 * @param {string} [lanAllowlist]
 * @returns {boolean}
 */
export function isAllowedDashboardHost(hostHeader, boundPort, lanEnabled = false, lanAllowlist = '') {
  if (!hostHeader) return false;
  const normalized = hostHeader.trim().toLowerCase();
  if (
    normalized === `127.0.0.1:${boundPort}` ||
    normalized === `localhost:${boundPort}` ||
    normalized === `[::1]:${boundPort}`
  ) {
    return true;
  }
  if (!lanEnabled) return false;

  const portSuffix = `:${boundPort}`;
  if (!normalized.endsWith(portSuffix)) return false;
  const hostPart = normalized.slice(0, -portSuffix.length);
  const hasAllowlist = hasExplicitLanAllowlist(lanAllowlist);
  if (hostPart.startsWith('[') && hostPart.endsWith(']')) {
    const inner = normalizeIp(hostPart.slice(1, -1));
    if (!net.isIPv6(inner) || !isPrivateLanIp(inner)) return false;
    return !hasAllowlist || isAllowedDashboardClientIp(inner, true, lanAllowlist) || isLocalHostInterfaceIp(inner);
  }
  if (net.isIPv4(hostPart)) {
    if (!isPrivateLanIp(hostPart)) return false;
    return (
      !hasAllowlist || isAllowedDashboardClientIp(hostPart, true, lanAllowlist) || isLocalHostInterfaceIp(hostPart)
    );
  }
  return Boolean(OS_HOSTNAME_LOWER) && (hostPart === OS_HOSTNAME_LOWER || hostPart === `${OS_HOSTNAME_LOWER}.local`);
}

/**
 * Validates `Origin`, `Sec-Fetch-Site`, and (for JSON mutations) `Content-Type: application/json`
 * headers to prevent cross-site data leaks and browser CSRF attacks.
 *
 * @param {import('node:http').IncomingHttpHeaders} headers
 * @param {number} boundPort
 * @param {boolean} [isMutation]
 * @param {boolean} [lanEnabled]
 * @param {boolean} [requireJsonContentType]
 * @param {string} [lanAllowlist]
 * @returns {boolean}
 */
export function isAllowedMutationOrigin(
  headers,
  boundPort,
  isMutation = true,
  lanEnabled = false,
  requireJsonContentType = true,
  lanAllowlist = ''
) {
  const fetchSite = headers['sec-fetch-site'];
  if (typeof fetchSite === 'string') {
    const normalizedFetchSite = fetchSite.trim().toLowerCase();
    if (normalizedFetchSite !== 'same-origin' && normalizedFetchSite !== 'none') {
      return false;
    }
  }
  const origin = headers.origin;
  if (typeof origin === 'string' && origin.length > 0) {
    const normalized = origin.trim().toLowerCase();
    const isLoopbackOrigin =
      normalized === `http://127.0.0.1:${boundPort}` ||
      normalized === `http://localhost:${boundPort}` ||
      normalized === `http://[::1]:${boundPort}`;
    const hostHeader = typeof headers.host === 'string' ? headers.host.trim().toLowerCase() : '';
    const isSameLanOrigin =
      lanEnabled &&
      isAllowedDashboardHost(hostHeader, boundPort, true, lanAllowlist) &&
      normalized === `http://${hostHeader}`;
    if (!isLoopbackOrigin && !isSameLanOrigin) {
      return false;
    }
  }
  if (isMutation && requireJsonContentType) {
    const ct = String(headers['content-type'] ?? '').toLowerCase();
    if (!ct.startsWith('application/json')) {
      return false;
    }
  }
  return true;
}

const SENSITIVE_LAN_KEY_RE =
  /^(?:secret|activeSecret|token|accessToken|refreshToken|authToken|sessionToken|authCode|statusSecret|csrfToken|codeChallenge|apiKey|api_key|password|passwd|passphrase|privateKey|clientSecret|webhookSecret|cloudflareToken|playwrightExtensionToken|extensionToken|cookie|cookies|authorization|secretKey|dsn|connectionString|masterToken|botToken|bearerToken|oauthToken|sshKey|pem|keyPassphrase)$/i;

/**
 * Scrubs tokenized MCP/OpenAPI paths, query-string tokens, and path-embedded webhook secrets from a string.
 *
 * @param {string} val
 * @param {boolean} forceFullRedact
 * @returns {string}
 */
function scrubLanString(val, forceFullRedact) {
  let out = val
    .replace(/([?&](?:token|api_?key|key|secret|access_token)=)[^&#\s]+/gi, '$1[REDACTED]')
    .replace(/(\/(?:t|mcp|sse|messages|openapi\.json)\/)[^/?#\s]+/gi, '$1[REDACTED]')
    .replace(/(\/api\/webhooks\/\d+\/)[^/?#\s]+/gi, '$1[REDACTED]')
    .replace(/(\/services\/[A-Z0-9]+\/[A-Z0-9]+\/)[^/?#\s]+/gi, '$1[REDACTED]')
    .replace(/(\/bot)[^/?#\s]+(\/|$|[?#])/gi, '$1[REDACTED]$2')
    .replace(/((?:^|\/\/)[^/\s]*ntfy\.sh\/)[^/?#\s]+/gi, '$1[REDACTED]');
  if (forceFullRedact || out !== val) {
    out = redactInlineCredentials(redactToken(out));
  }
  return out;
}

/**
 * Redacts raw bearer tokens, webhook secrets, and sensitive grants from status payloads served to
 * non-loopback LAN dashboard clients without relying on `structuredClone()`.
 *
 * @param {unknown} value
 * @returns {unknown}
 */
export function redactLanStatusPayload(value) {
  if (!value || typeof value !== 'object') {
    return typeof value === 'string' ? scrubLanString(value, false) : value;
  }
  /** @type {WeakMap<object, unknown>} */
  const seen = new WeakMap();

  /**
   * @param {unknown} node
   * @returns {unknown}
   */
  const cloneAndScrub = (node) => {
    if (node === null || node === undefined) return node;
    if (typeof node === 'string') return scrubLanString(node, false);
    if (typeof node !== 'object') return node;
    if (node instanceof Date) return new Date(node.getTime());
    if (node instanceof RegExp) return new RegExp(node.source, node.flags);
    if (Buffer.isBuffer(node) || ArrayBuffer.isView(node) || node instanceof ArrayBuffer) return node;
    if (seen.has(node)) return seen.get(node);

    if (Array.isArray(node)) {
      /** @type {unknown[]} */
      const arr = [];
      seen.set(node, arr);
      for (const item of node) {
        arr.push(cloneAndScrub(item));
      }
      return arr;
    }

    if (node instanceof Map) {
      const copy = new Map();
      seen.set(node, copy);
      for (const [k, v] of node.entries()) {
        if (typeof k === 'string' && SENSITIVE_LAN_KEY_RE.test(k)) {
          copy.set(k, typeof v === 'string' && v.length > 0 ? '[REDACTED]' : null);
        } else {
          copy.set(k, cloneAndScrub(v));
        }
      }
      return copy;
    }

    if (node instanceof Set) {
      const copy = new Set();
      seen.set(node, copy);
      for (const item of node.values()) {
        copy.add(cloneAndScrub(item));
      }
      return copy;
    }

    /** @type {Record<string, unknown>} */
    const out = {};
    seen.set(node, out);
    for (const [key, val] of Object.entries(node)) {
      if (key === 'approvalGrants' || key === 'pendingApprovals') {
        out[key] = [];
        continue;
      }
      if (key === 'argsPayload') {
        out[key] = val !== null && val !== undefined && val !== '' ? '[REDACTED]' : val;
        continue;
      }
      if (SENSITIVE_LAN_KEY_RE.test(key)) {
        if (typeof val === 'string' && val.length > 0) {
          out[key] = '[REDACTED]';
        } else if (val && typeof val === 'object') {
          out[key] = '[REDACTED]';
        } else {
          out[key] = val;
        }
        continue;
      }
      if (typeof val === 'string') {
        const lowerKey = key.toLowerCase();
        const isUrlKey = lowerKey.includes('url') || lowerKey.includes('endpoint') || lowerKey.includes('webhook');
        out[key] = scrubLanString(val, isUrlKey);
      } else if (val && typeof val === 'object') {
        out[key] = cloneAndScrub(val);
      } else {
        out[key] = val;
      }
    }
    return out;
  };

  return cloneAndScrub(value);
}

/**
 * Returns true if a GET `/api/*` endpoint exposes secrets, grants, sensitive reads, or live
 * terminal streams and must therefore remain restricted to loopback or explicitly allowlisted LAN.
 *
 * @param {string} pathname
 * @returns {boolean}
 */
export function isLoopbackOnlyGetApiPath(pathname) {
  return (
    pathname === '/api/terminal/stream' ||
    pathname === '/api/approvals/grants' ||
    pathname === '/api/settings/export' ||
    pathname === '/api/update/log' ||
    pathname === '/api/folder/snapshots' ||
    pathname.startsWith('/api/folder/snapshots/') ||
    pathname === '/api/audit' ||
    pathname.startsWith('/api/audit/') ||
    pathname.startsWith('/api/screenshots/') ||
    pathname === '/api/desktop/remote/shares' ||
    pathname === '/api/desktop/remote/logs' ||
    pathname === '/api/desktop/remote/devices' ||
    pathname === '/api/browser/profiles' ||
    pathname.startsWith('/api/browser/profiles/') ||
    pathname === '/api/browser/storage-states' ||
    pathname.startsWith('/api/browser/storage-states/') ||
    pathname.startsWith('/api/keyring') ||
    pathname.startsWith('/api/oauth') ||
    pathname.startsWith('/api/connector/secrets') ||
    pathname.startsWith('/api/db/secrets') ||
    pathname.startsWith('/api/ssh/secrets') ||
    pathname.startsWith('/api/agent/secrets') ||
    pathname.startsWith('/api/elevated')
  );
}

/**
 * Returns true if the request carries reverse-proxy or tunnel forwarding headers
 * that disqualify it from direct LAN maintenance authorisation.
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function hasProxyForwardingHeaders(req) {
  const headers = req?.headers || {};
  return Boolean(
    headers['cf-connecting-ip'] ||
    headers['true-client-ip'] ||
    headers['tailscale-user-login'] ||
    headers['forwarded'] ||
    headers['x-forwarded-host'] ||
    headers['x-forwarded-proto'] ||
    headers['x-forwarded-for'] ||
    headers['x-real-ip']
  );
}

/**
 * Non-destructive UI preference keys editable from non-allowlisted LAN clients.
 */
const UI_ONLY_SETTING_KEYS = new Set([
  'dashboardCollapsedSections',
  'dashboardAdvancedMode',
  'dashboardSetupDismissed',
  'dashboardSetupDismissedPages',
  'dashboardSetupSteps',
  'dismissedUpdateVersion',
]);

/**
 * Returns true when a `POST /api/settings` body only touches non-destructive UI preference keys
 * (collapsed sections, setup guide dismissal/progress, update banner dismissal).
 *
 * @param {unknown} body
 * @returns {boolean}
 */
export function isUiOnlySettingsPatch(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const keys = Object.keys(body);
  return keys.length > 0 && keys.every((k) => UI_ONLY_SETTING_KEYS.has(k));
}

/**
 * Returns true for non-destructive POST `/api/*` maintenance and UI routes
 * permitted for unallowlisted private-subnet LAN clients when `dashboardLanEnabled` is ON.
 * Destructive/install/launch operations require loopback or explicit LAN allowlist.
 *
 * @param {string} pathname
 * @returns {boolean}
 */
export function isLanMaintenancePostPath(pathname) {
  return (
    pathname === '/api/self-repair' ||
    /^\/api\/services\/[a-z0-9-]+\/self-repair$/.test(pathname) ||
    pathname === '/api/diagnostics/dismiss' ||
    pathname === '/api/update/dismiss' ||
    pathname === '/api/update/check' ||
    pathname === '/api/agent/probe' ||
    pathname === '/api/download/self-check'
  );
}
