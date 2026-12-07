// @ts-check
import dns from 'node:dns/promises';
import net from 'node:net';

/**
 * @typedef {Object} ToolPolicyConfig
 * @property {boolean} readOnlyMode
 * @property {boolean} blockInternalUrls
 * @property {string[]} blockedDomains
 * @property {string[]} allowedDomains
 * @property {boolean} approvalEnabled
 * @property {string[]} approvalTools
 */

/**
 * @typedef {Object} ToolCallItem
 * @property {string} toolName
 * @property {string[]} urls
 * @property {string | number | null} rpcId
 * @property {string | null} [tabAction]
 */

/**
 * @typedef {Object} PolicyDecision
 * @property {'allow' | 'block' | 'require_approval'} action
 * @property {number} [rpcErrorCode]
 * @property {string | null} reason
 * @property {string[]} [approvalTools] - Ordered list of tools in the request/batch needing approval.
 */

/**
 * @typedef {(hostname: string) => Promise<Array<{ address: string, family: number }>>} DnsLookupFn
 */

/**
 * Playwright MCP tools considered safe in Read-Only Mode (page inspection & navigation only).
 * Unknown tools fail closed (treated as mutating) when Read-Only Mode is active.
 */
export const READ_ONLY_ALLOWED_TOOLS = new Set([
  'browser_snapshot',
  'browser_take_screenshot',
  'browser_navigate',
  'browser_navigate_back',
  'browser_navigate_forward',
  'browser_tabs',
  'browser_tab_list',
  'browser_tab_select',
  'browser_console_messages',
  'browser_network_requests',
  'browser_wait_for',
  'browser_pdf_save',
  'browser_run_task',
  'browser_batch_steps',
  'browser_inspect_page',
  'browser_extract',
  'browser_scroll_capture',
  'browser_open_monitor',
  'browser_app_get_state',
  'browser_app_get_screenshot',
]);

const BLOCKED_SCHEMES = new Set([
  'file:',
  'chrome:',
  'edge:',
  'about:',
  'javascript:',
  'data:',
  'chrome-extension:',
  'view-source:',
]);

const DNS_CACHE_TTL_MS = 60_000;
const DNS_CACHE_MAX_ENTRIES = 500;
const DNS_LOOKUP_TIMEOUT_MS = 3_000;
/** @type {Map<string, { addresses: Array<{ address: string, family: number }>, expiresAt: number }>} */
const dnsLookupCache = new Map();

/**
 * Default async DNS lookup with 60s TTL cache and 3000ms timeout.
 *
 * @param {string} hostname
 * @returns {Promise<Array<{ address: string, family: number }>>}
 */
async function cachedDnsLookup(hostname) {
  const key = hostname.toLowerCase();
  const now = Date.now();
  const hit = dnsLookupCache.get(key);
  if (hit) {
    if (hit.expiresAt > now) {
      return hit.addresses;
    }
    dnsLookupCache.delete(key);
  }
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {Promise<never>} */
  const timeoutPromise = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`DNS lookup timed out after ${DNS_LOOKUP_TIMEOUT_MS}ms for "${key}"`));
    }, DNS_LOOKUP_TIMEOUT_MS);
    timer.unref();
  });
  /** @type {Array<{ address: string, family: number }>} */
  let results;
  try {
    results = await Promise.race([dns.lookup(key, { all: true, verbatim: true }), timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  const afterNow = Date.now();
  if (dnsLookupCache.size >= DNS_CACHE_MAX_ENTRIES) {
    for (const [entryKey, entry] of dnsLookupCache) {
      if (entry.expiresAt <= afterNow) {
        dnsLookupCache.delete(entryKey);
      }
    }
    if (dnsLookupCache.size >= DNS_CACHE_MAX_ENTRIES) {
      const firstKey = dnsLookupCache.keys().next().value;
      if (firstKey !== undefined) dnsLookupCache.delete(firstKey);
    }
  }
  dnsLookupCache.set(key, { addresses: results, expiresAt: afterNow + DNS_CACHE_TTL_MS });
  return results;
}

/**
 * Checks if an IPv4 address falls within loopback, link-local, CGNAT/Tailscale, or RFC1918 private ranges.
 *
 * @param {string} ip
 * @returns {boolean}
 */
export function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // Cloud metadata / link-local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments (192.0.0.0/24)
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking (198.18.0.0/15)
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale 100.64.0.0/10
  if (a >= 224) return true; // Multicast (224.0.0.0/4) & reserved/broadcast (240.0.0.0/4)
  return false;
}

/**
 * Extracts a dotted IPv4 address from either dotted IPv4 (`127.0.0.1`) or two 16-bit hex groups (`7f00:1`).
 *
 * @param {string} suffix
 * @returns {string | null}
 */
function extractEmbeddedIpv4(suffix) {
  if (net.isIPv4(suffix)) {
    return suffix;
  }
  const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(suffix);
  if (hexMatch) {
    const hi = Number.parseInt(hexMatch[1], 16);
    const lo = Number.parseInt(hexMatch[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

/**
 * Checks if an IPv6 address is loopback, unspecified, link-local (`fe80::/10`), site-local (`fec0::/10`),
 * unique-local (`fc00::/7`), multicast (`ff00::/8`), discard (`100::/64`), documentation (`2001:db8::/32`),
 * or embeds a private IPv4 address (IPv4-mapped, IPv4-translated, IPv4-compatible, NAT64, or 6to4).
 *
 * @param {string} rawIp
 * @returns {boolean}
 */
export function isPrivateIpv6(rawIp) {
  const ip = rawIp
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
    .toLowerCase();
  if (
    ip === '::1' ||
    ip === '::' ||
    ip === '0:0:0:0:0:0:0:1' ||
    ip === '0:0:0:0:0:0:0:0' ||
    /^(?:0{1,4}:){7}0{0,3}[01]$/.test(ip)
  ) {
    return true;
  }
  if (
    /^fe[89ab][0-9a-f]:/.test(ip) ||
    /^fe[cdef][0-9a-f]:/.test(ip) ||
    /^f[cd][0-9a-f]{2}:/.test(ip) ||
    ip.startsWith('ff') ||
    /^100:/.test(ip) ||
    /^2001:0?db8:/.test(ip)
  ) {
    return true;
  }
  // IPv4-translated ::ffff:0:<suffix> (must be checked before ::ffff:<suffix>)
  const translatedMatch = /^::ffff:0:(.+)$/.exec(ip);
  if (translatedMatch) {
    const ipv4 = extractEmbeddedIpv4(translatedMatch[1]);
    return ipv4 ? isPrivateIpv4(ipv4) : true;
  }
  // IPv4-mapped ::ffff:<suffix> or 0:0:0:0:0:ffff:<suffix> (fail closed if malformed)
  const mappedMatch = /^(?:::ffff:|0:0:0:0:0:ffff:)(.+)$/.exec(ip);
  if (mappedMatch) {
    const ipv4 = extractEmbeddedIpv4(mappedMatch[1]);
    return ipv4 ? isPrivateIpv4(ipv4) : true;
  }
  // IPv4-compatible ::<ipv4> or ::<hex1>:<hex2>
  const compatDotted = /^::(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (compatDotted) {
    const ipv4 = extractEmbeddedIpv4(compatDotted[1]);
    return ipv4 ? isPrivateIpv4(ipv4) : true;
  }
  const compatHex = /^::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(ip);
  if (compatHex) {
    const ipv4 = extractEmbeddedIpv4(`${compatHex[1]}:${compatHex[2]}`);
    return ipv4 ? isPrivateIpv4(ipv4) : true;
  }
  // NAT64 local-use 64:ff9b:1::/48 and well-known 64:ff9b::/96 (fail closed if malformed)
  if (/^64:ff9b:1:/.test(ip)) {
    return true;
  }
  const nat64Match = /^64:ff9b::(.+)$/.exec(ip);
  if (nat64Match) {
    const ipv4 = extractEmbeddedIpv4(nat64Match[1]);
    return ipv4 ? isPrivateIpv4(ipv4) : true;
  }
  if (ip === '64:ff9b::') {
    return true;
  }
  // 6to4 2002::/16 (embeds IPv4 in the two 16-bit groups following 2002:)
  const sixToFour = /^2002:([0-9a-f]{1,4}):([0-9a-f]{1,4})(?::|$)/.exec(ip);
  if (sixToFour) {
    const ipv4 = extractEmbeddedIpv4(`${sixToFour[1]}:${sixToFour[2]}`);
    return ipv4 ? isPrivateIpv4(ipv4) : true;
  }
  const sixToFourSingleZero = /^2002:([0-9a-f]{1,4})::/.exec(ip);
  if (sixToFourSingleZero) {
    const ipv4 = extractEmbeddedIpv4(`${sixToFourSingleZero[1]}:0`);
    return ipv4 ? isPrivateIpv4(ipv4) : true;
  }
  if (ip.startsWith('2002::')) {
    return true;
  }
  return false;
}

/**
 * Checks if an IP literal (IPv4 or IPv6) belongs to a private/internal range.
 *
 * @param {string} address
 * @returns {boolean}
 */
export function isPrivateIpAddress(address) {
  const cleaned = address.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const kind = net.isIP(cleaned);
  if (kind === 4) return isPrivateIpv4(cleaned);
  if (kind === 6) return isPrivateIpv6(cleaned);
  return false;
}

/**
 * Checks whether a hostname matches a domain pattern (supports leading `*.` wildcard).
 *
 * @param {string} hostname
 * @param {string} pattern
 * @returns {boolean}
 */
export function matchesDomainPattern(hostname, pattern) {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, '');
  const pat = pattern.trim().toLowerCase().replace(/\.+$/, '');
  if (!host || !pat) return false;
  if (pat.startsWith('*.')) {
    const suffix = pat.slice(2);
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return host === pat;
}

/**
 * Synchronously validates a target URL against lexical SSRF rules, IP literals (including hex IPv4-mapped IPv6),
 * trailing-dot hostnames, and user domain blocklist/allowlist.
 *
 * @param {string} rawUrl
 * @param {Pick<ToolPolicyConfig, 'blockInternalUrls' | 'blockedDomains' | 'allowedDomains'>} policy
 * @returns {string | null} Blocking reason if denied, or `null` if permitted.
 */
export function checkUrlPolicy(rawUrl, policy) {
  const trimmed = String(rawUrl ?? '').trim();
  const normalizedInput = trimmed.startsWith('//') ? `http:${trimmed}` : trimmed;
  let parsed;
  try {
    parsed = new URL(normalizedInput);
  } catch {
    const lower = trimmed.toLowerCase();
    for (const scheme of BLOCKED_SCHEMES) {
      if (lower.startsWith(scheme)) {
        return `Blocked navigation to restricted scheme "${scheme}".`;
      }
    }
    if (policy.blockInternalUrls || policy.allowedDomains.length > 0) {
      return `Blocked invalid or malformed URL "${trimmed.slice(0, 120)}".`;
    }
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (policy.blockInternalUrls && (BLOCKED_SCHEMES.has(protocol) || (protocol !== 'http:' && protocol !== 'https:'))) {
    return `Blocked navigation to non-HTTP(S) scheme "${protocol}".`;
  }

  const rawHost = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (policy.blockInternalUrls) {
    if (
      !rawHost ||
      rawHost === 'localhost' ||
      rawHost.endsWith('.localhost') ||
      rawHost.endsWith('.local') ||
      rawHost.endsWith('.internal') ||
      rawHost.endsWith('.ts.net')
    ) {
      return `Blocked SSRF/internal navigation to "${rawHost || rawUrl}".`;
    }
    if (isPrivateIpAddress(rawHost)) {
      return `Blocked SSRF/private IP navigation to "${rawHost}".`;
    }
  }

  for (const pat of policy.blockedDomains) {
    if (matchesDomainPattern(rawHost, pat)) {
      return `Domain "${rawHost}" matches blocked domain rule "${pat}".`;
    }
  }

  if (policy.allowedDomains.length > 0) {
    const allowed = policy.allowedDomains.some((pat) => matchesDomainPattern(rawHost, pat));
    if (!allowed) {
      return `Domain "${rawHost}" is not in the configured allowedDomains allowlist.`;
    }
  }

  return null;
}

/**
 * Performs full URL policy validation including async DNS resolution (60s TTL cached)
 * to block DNS-based SSRF domains (e.g. `localtest.me`, `127.0.0.1.nip.io`).
 *
 * @param {string} rawUrl
 * @param {Pick<ToolPolicyConfig, 'blockInternalUrls' | 'blockedDomains' | 'allowedDomains'>} policy
 * @param {DnsLookupFn} [lookupFn]
 * @returns {Promise<string | null>}
 */
export async function checkUrlPolicyAsync(rawUrl, policy, lookupFn = cachedDnsLookup) {
  const syncReason = checkUrlPolicy(rawUrl, policy);
  if (syncReason) return syncReason;

  if (!policy.blockInternalUrls) return null;

  const trimmed = String(rawUrl ?? '').trim();
  const normalizedInput = trimmed.startsWith('//') ? `http:${trimmed}` : trimmed;
  let parsed;
  try {
    parsed = new URL(normalizedInput);
  } catch {
    return null;
  }

  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!host || net.isIP(host) !== 0) {
    return null;
  }

  try {
    const records = await lookupFn(host);
    for (const rec of records) {
      if (isPrivateIpAddress(rec.address)) {
        return `Blocked DNS SSRF: "${host}" resolved to private/internal IP "${rec.address}".`;
      }
    }
  } catch {
    // Unresolvable host will fail cleanly in Playwright itself; don't false-block offline/custom errors.
  }
  return null;
}

/**
 * Extracts ALL `tools/call` items from a single JSON-RPC object OR a JSON-RPC batch array,
 * preventing batch-array bypasses of policy checks.
 *
 * @param {unknown} rawBody
 * @returns {ToolCallItem[]}
 */
export function extractToolCallItems(rawBody) {
  if (typeof rawBody !== 'string' || !rawBody.trim()) {
    return [];
  }
  try {
    const parsed = JSON.parse(rawBody);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    /** @type {ToolCallItem[]} */
    const out = [];

    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const rec = /** @type {Record<string, unknown>} */ (item);
      if (rec.method !== 'tools/call' || !rec.params || typeof rec.params !== 'object') continue;
      const params = /** @type {Record<string, unknown>} */ (rec.params);
      const toolName = typeof params.name === 'string' ? params.name : null;
      if (!toolName) continue;
      const rawId = rec.id;
      const rpcId = typeof rawId === 'string' || typeof rawId === 'number' ? rawId : null;

      /** @type {string[]} */
      const urls = [];
      /** @type {string | null | undefined} */
      let tabAction;
      const args =
        params.arguments && typeof params.arguments === 'object'
          ? /** @type {Record<string, unknown>} */ (params.arguments)
          : null;
      if (args) {
        for (const key of ['url', 'href', 'uri', 'targetUrl', 'startUrl']) {
          if (typeof args[key] === 'string' && args[key].trim().length > 0) {
            urls.push(args[key].trim());
          }
        }
      }
      if (toolName === 'browser_tabs') {
        const rawAction = args?.action;
        tabAction = typeof rawAction === 'string' ? rawAction.trim().toLowerCase() : null;
      }
      out.push(tabAction !== undefined ? { toolName, urls, rpcId, tabAction } : { toolName, urls, rpcId });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * Synchronously evaluates EVERY `tools/call` item (single or batched JSON-RPC) against {@link ToolPolicyConfig}.
 *
 * @param {string} bodyText
 * @param {ToolPolicyConfig} policy
 * @returns {PolicyDecision}
 */
export function evaluateToolCallPolicy(bodyText, policy) {
  const items = extractToolCallItems(bodyText);
  if (items.length === 0) {
    return { action: 'allow', reason: null };
  }

  /** @type {string[]} */
  const needsApproval = [];

  for (const item of items) {
    if (policy.readOnlyMode) {
      if (!READ_ONLY_ALLOWED_TOOLS.has(item.toolName)) {
        return {
          action: 'block',
          rpcErrorCode: -32001,
          reason: `Tool "${item.toolName}" blocked: Read-Only Mode is active.`,
        };
      }
      if (item.toolName === 'browser_tabs' && item.tabAction !== 'list' && item.tabAction !== 'select') {
        return {
          action: 'block',
          rpcErrorCode: -32001,
          reason: `Tool "browser_tabs" action "${item.tabAction ?? 'missing'}" blocked: Read-Only Mode only permits "list" and "select".`,
        };
      }
    }

    for (const url of item.urls) {
      const urlBlock = checkUrlPolicy(url, policy);
      if (urlBlock) {
        return {
          action: 'block',
          rpcErrorCode: -32001,
          reason: urlBlock,
        };
      }
    }

    if (policy.approvalEnabled && policy.approvalTools.includes(item.toolName.toLowerCase())) {
      needsApproval.push(item.toolName);
    }
  }

  if (needsApproval.length > 0) {
    return {
      action: 'require_approval',
      reason: `Tool(s) "${needsApproval.join(', ')}" require operator approval.`,
      approvalTools: needsApproval,
    };
  }

  return { action: 'allow', reason: null };
}

/**
 * Asynchronously evaluates EVERY `tools/call` item (single or batched JSON-RPC) against {@link ToolPolicyConfig},
 * including cached `dns.lookup()` SSRF checks on navigation URLs.
 *
 * @param {string} bodyText
 * @param {ToolPolicyConfig} policy
 * @param {DnsLookupFn} [lookupFn]
 * @returns {Promise<PolicyDecision>}
 */
export async function evaluateToolCallPolicyAsync(bodyText, policy, lookupFn = cachedDnsLookup) {
  const syncDecision = evaluateToolCallPolicy(bodyText, policy);
  if (syncDecision.action === 'block') {
    return syncDecision;
  }

  const items = extractToolCallItems(bodyText);
  for (const item of items) {
    for (const url of item.urls) {
      const dnsBlock = await checkUrlPolicyAsync(url, policy, lookupFn);
      if (dnsBlock) {
        return {
          action: 'block',
          rpcErrorCode: -32001,
          reason: dnsBlock,
        };
      }
    }
  }

  return syncDecision;
}
