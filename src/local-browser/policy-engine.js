// @ts-check
import dns from 'node:dns/promises';
import net from 'node:net';
import { isPrivateIpAddress, isPrivateIpv4, isPrivateIpv6 } from '../shared/ssrf-guard.js';
import { redactInlineCredentials } from '../shared/audit-log.js';

export { isPrivateIpAddress, isPrivateIpv4, isPrivateIpv6 };

/**
 * @typedef {Object} ToolPolicyConfig
 * @property {boolean} readOnlyMode
 * @property {boolean} blockInternalUrls
 * @property {string[]} blockedDomains
 * @property {string[]} allowedDomains
 * @property {boolean} approvalEnabled
 * @property {string[]} approvalTools
 * @property {string[]} [disabledTools]
 */

/**
 * @typedef {Object} ToolCallItem
 * @property {string} toolName
 * @property {string[]} urls
 * @property {string | number | null} rpcId
 * @property {string | null} [tabAction]
 * @property {Record<string, unknown> | null} [args]
 * @property {string | null} [argsSummary]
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
export const NON_GRANTABLE_BROWSER_TOOLS = new Set([
  'browser_evaluate',
  'browser_run_code',
  'browser_file_upload',
  'browser_install',
  'browser_close',
]);

/**
 * Builds a consistent approval grant scope key for a browser tool call.
 *
 * @param {string} toolName
 * @param {Record<string, unknown> | null | undefined} [args]
 * @returns {string}
 */
export function buildBrowserScopeKey(toolName, args) {
  const lower = String(toolName || '').toLowerCase();
  if (!NON_GRANTABLE_BROWSER_TOOLS.has(lower) && args && typeof args === 'object') {
    const directUrl = typeof args.url === 'string' ? args.url.trim() : '';
    if (/^https?:\/\//i.test(directUrl)) {
      try {
        return `browser:${toolName}@${new URL(directUrl).hostname.toLowerCase()}`;
      } catch {
        // Keep tool-scoped fallback.
      }
    }
  }
  return `browser:${toolName}`;
}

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
  'browser_screenshot_diff',
  'browser_profile_list',
  'browser_state_list',
  'browser_state_export',
  'browser_recipe_list',
  'browser_find',
  'browser_network_request',
  'browser_verify_element_visible',
  'browser_verify_text_visible',
  'browser_verify_list_visible',
  'browser_verify_value',
  'browser_generate_locator',
  'browser_route_list',
  'browser_get_config',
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

const DNS_CACHE_TTL_MS = 5_000;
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
    return `Blocked invalid or malformed URL "${trimmed.slice(0, 120)}".`;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (BLOCKED_SCHEMES.has(protocol)) {
    return `Blocked navigation to restricted scheme "${protocol}".`;
  }
  if (policy.blockInternalUrls && protocol !== 'http:' && protocol !== 'https:') {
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
 * Resolves a hostname once and validates every returned IP against private/loopback/link-local blocks.
 * Fails closed on `ENOTFOUND`/`ENODATA`/timeouts/empty results.
 *
 * @param {string} hostname
 * @param {DnsLookupFn} [lookupFn]
 * @returns {Promise<{ address: string, family: number }>}
 */
export async function resolveAndValidatePublicHost(hostname, lookupFn = cachedDnsLookup) {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!host) {
    throw new Error('Blocked empty hostname while SSRF protection is enabled.');
  }
  if (net.isIP(host) !== 0) {
    if (isPrivateIpAddress(host)) {
      throw new Error(`Blocked SSRF/private IP navigation to "${host}".`);
    }
    return { address: host, family: net.isIP(host) };
  }
  let records;
  try {
    records = await lookupFn(host);
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
    const msg = err instanceof Error ? err.message : String(err);
    if (code === 'ETIMEOUT' || /timed?\s*out/i.test(msg)) {
      throw new Error(`Blocked DNS lookup timeout for "${host}" while SSRF protection is enabled.`);
    }
    throw new Error(`Blocked DNS lookup error (${code || 'error'}) for "${host}" while SSRF protection is enabled.`);
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`Blocked DNS lookup error (EMPTY) for "${host}" while SSRF protection is enabled.`);
  }
  for (const rec of records) {
    if (isPrivateIpAddress(rec.address)) {
      throw new Error(`Blocked DNS SSRF: "${host}" resolved to private/internal IP "${rec.address}".`);
    }
  }
  return records[0];
}

/**
 * Performs full URL policy validation including async DNS resolution (5s TTL cached)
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
    return `Blocked invalid or malformed URL "${trimmed.slice(0, 120)}".`;
  }

  const host = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!host || net.isIP(host) !== 0) {
    return null;
  }

  try {
    await resolveAndValidatePublicHost(host, lookupFn);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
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
        const secretsMap =
          (toolName === 'browser_run_task' || toolName === 'browser_batch_steps') &&
          args.secrets &&
          typeof args.secrets === 'object' &&
          !Array.isArray(args.secrets)
            ? /** @type {Record<string, unknown>} */ (args.secrets)
            : null;
        const URL_KEYS = new Set(['url', 'href', 'uri', 'targetUrl', 'startUrl']);
        const URL_LIKE_RE = /^(?:https?|file|ws|wss|chrome|edge|javascript|data|chrome-extension|view-source):/i;
        const interpolateSecret = (/** @type {string} */ raw) => {
          const trimmed = raw.trim();
          if (!secretsMap) return trimmed;
          return trimmed.replace(/\{\{([^{}]+)\}\}/g, (match, sk) =>
            Object.prototype.hasOwnProperty.call(secretsMap, sk) && typeof secretsMap[sk] === 'string'
              ? secretsMap[sk]
              : match
          );
        };
        const collectNestedUrls = (
          /** @type {unknown} */ node,
          /** @type {number} */ depth,
          /** @type {string} */ key
        ) => {
          if (depth > 8 || node === null || node === undefined) return;
          if (typeof node === 'string') {
            const trimmed = node.trim();
            if (trimmed.length > 0 && (URL_KEYS.has(key) || URL_LIKE_RE.test(trimmed))) {
              urls.push(interpolateSecret(trimmed));
            }
            return;
          }
          if (typeof node !== 'object') return;
          if (Array.isArray(node)) {
            for (const el of node) collectNestedUrls(el, depth + 1, key === 'urls' ? 'url' : '');
            return;
          }
          const rec = /** @type {Record<string, unknown>} */ (node);
          for (const [k, v] of Object.entries(rec)) {
            collectNestedUrls(v, depth + 1, k);
          }
        };
        collectNestedUrls(args, 0, '');
      }
      if (toolName === 'browser_tabs') {
        const rawAction = args?.action;
        tabAction = typeof rawAction === 'string' ? rawAction.trim().toLowerCase() : null;
      }
      let argsSummary = null;
      if (args) {
        try {
          const SENSITIVE_KEY_RE =
            /^(?:secrets?|tokens?|passwords?|cookies?|authorization|auth|state|params|code|text|api[_-]?key|access[_-]?token|refresh[_-]?token)$/i;
          /** @type {(val: unknown, depth: number) => unknown} */
          const redactValue = (val, depth) => {
            if (depth > 6) return '[TRUNCATED]';
            if (typeof val === 'string') return redactInlineCredentials(val);
            if (!val || typeof val !== 'object') return val;
            if (Array.isArray(val)) return val.map((item) => redactValue(item, depth + 1));
            /** @type {Record<string, unknown>} */
            const outObj = {};
            for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (val))) {
              outObj[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : redactValue(v, depth + 1);
            }
            return outObj;
          };
          const serialized = JSON.stringify(redactValue(args, 0));
          argsSummary = serialized.length > 180 ? `${serialized.slice(0, 177)}...` : serialized;
        } catch {
          argsSummary = null;
        }
      }
      out.push(
        tabAction !== undefined
          ? { toolName, urls, rpcId, tabAction, args, argsSummary }
          : { toolName, urls, rpcId, args, argsSummary }
      );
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
    const toolLower = item.toolName.toLowerCase();
    if (
      Array.isArray(policy.disabledTools) &&
      policy.disabledTools.some((t) => String(t).toLowerCase() === toolLower)
    ) {
      return {
        action: 'block',
        rpcErrorCode: -32001,
        reason: `Tool "${item.toolName}" is disabled in Per-Tool Access settings.`,
      };
    }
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

    if (
      policy.approvalEnabled &&
      policy.approvalTools.some((t) => String(t).toLowerCase() === item.toolName.toLowerCase())
    ) {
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
