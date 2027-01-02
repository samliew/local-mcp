// @ts-check
import dns from 'node:dns/promises';
import { realpathSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { isPrivateIpAddress, isPrivateIpv4, isPrivateIpv6 } from '../shared/ssrf-guard.js';
import { redactFormInputArgs, redactInlineCredentials } from '../shared/audit-log.js';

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
 * @property {Partial<import('../shared/settings-store.js').BrowserCapabilityScopes>} [capabilities]
 * @property {string[]} [uploadAllowlistDirs]
 * @property {boolean} [blockAdsAndTrackers]
 * @property {boolean} [blockHeavyResourcesInTextMode]
 * @property {string[]} [adBlockBypassDomains]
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
 * @property {string} [errorCode]
 * @property {string} [remediationHint]
 * @property {string | null} reason
 * @property {string[]} [approvalTools] - Ordered list of tools in the request/batch needing approval.
 */

export const POLICY_BLOCKED_SELECTOR_ORACLE = 'POLICY_BLOCKED_SELECTOR_ORACLE';
export const POLICY_SCOPE_REQUIRED = 'POLICY_SCOPE_REQUIRED';
export const POLICY_UPLOAD_PATH_DENIED = 'POLICY_UPLOAD_PATH_DENIED';
export const SELECTOR_ORACLE_REMEDIATION_HINT =
  'Remove attribute value matchers ([value=], [value^=], [value$=], [value*=]) targeting sensitive fields (password, OTP, token, PIN, secret). Use accessibility refs or non-value selectors instead.';

export const DEFAULT_CAPABILITY_SCOPES = Object.freeze({
  inspect: true,
  interact: true,
  eval: false,
  storageWrite: false,
  upload: false,
  allTabs: false,
});

const MAX_BATCH_POLICY_DEPTH = 8;

const EVAL_SCOPE_TOOLS = new Set(['browser_evaluate', 'browser_run_code', 'browser_run_code_unsafe']);
const UPLOAD_SCOPE_TOOLS = new Set(['browser_file_upload', 'browser_drop']);
const STORAGE_WRITE_SCOPE_TOOLS = new Set([
  'browser_state_load',
  'browser_cookie_set',
  'browser_cookie_delete',
  'browser_cookie_clear',
  'browser_storage_set',
  'browser_storage_delete',
  'browser_storage_clear',
  'browser_localstorage_set',
  'browser_localstorage_delete',
  'browser_localstorage_clear',
  'browser_sessionstorage_set',
  'browser_sessionstorage_delete',
  'browser_sessionstorage_clear',
]);
const INTERACT_SCOPE_TOOLS = new Set([
  'browser_navigate',
  'browser_navigate_back',
  'browser_navigate_forward',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_hover',
  'browser_select_option',
  'browser_drag',
  'browser_press_key',
  'browser_handle_dialog',
  'browser_resize',
  'browser_mouse_click_xy',
  'browser_mouse_move_xy',
  'browser_mouse_drag_xy',
  'browser_scroll_capture',
  'browser_session_new',
  'browser_session_close',
  'click',
  'type',
  'fill',
  'fill_form',
  'navigate',
  'select_option',
]);
const INSPECT_SCOPE_TOOLS = new Set([
  'browser_snapshot',
  'browser_take_screenshot',
  'browser_console_messages',
  'browser_network_requests',
  'browser_network_request',
  'browser_extract',
  'browser_read_article',
  'browser_inspect_page',
  'browser_find',
  'browser_pdf_save',
  'browser_screenshot_diff',
  'browser_session_list',
]);

/**
 * Resolves the required Local Browser capability scope for a given tool invocation.
 *
 * @param {string} toolName
 * @param {string | null | undefined} [tabAction]
 * @returns {'inspect' | 'interact' | 'eval' | 'storageWrite' | 'upload' | null}
 */
export function getRequiredBrowserScope(toolName, tabAction) {
  const lower = String(toolName || '')
    .trim()
    .toLowerCase();
  if (EVAL_SCOPE_TOOLS.has(lower)) return 'eval';
  if (UPLOAD_SCOPE_TOOLS.has(lower)) return 'upload';
  if (STORAGE_WRITE_SCOPE_TOOLS.has(lower)) return 'storageWrite';
  if (lower === 'browser_tabs') {
    const act = String(tabAction || '')
      .trim()
      .toLowerCase();
    return act === 'new' || act === 'close' ? 'interact' : 'inspect';
  }
  if (INTERACT_SCOPE_TOOLS.has(lower)) return 'interact';
  if (INSPECT_SCOPE_TOOLS.has(lower)) return 'inspect';
  return null;
}

/**
 * Evaluates granular Local Browser capability scopes (`inspect`, `interact`, `eval`,
 * `storageWrite`, `upload`). Fails closed for opt-in scopes (`eval`, `storageWrite`, `upload`)
 * when `policy.capabilities` is omitted.
 *
 * @param {string} toolName
 * @param {Record<string, unknown> | null | undefined} args
 * @param {ToolPolicyConfig} policy
 * @param {string | null | undefined} [tabAction]
 * @param {number} [depth]
 * @returns {{ code: string, scope: string, reason: string, remediation_hint: string } | null}
 */
export function checkCapabilityScopePolicy(toolName, args, policy, tabAction, depth = 0) {
  if (depth > MAX_BATCH_POLICY_DEPTH) {
    return {
      code: POLICY_SCOPE_REQUIRED,
      scope: 'interact',
      reason: `${POLICY_SCOPE_REQUIRED}: batch step nesting exceeds maximum allowed depth (${MAX_BATCH_POLICY_DEPTH}).`,
      remediation_hint: `Flatten nested browser_batch_steps to at most ${MAX_BATCH_POLICY_DEPTH} levels.`,
    };
  }
  const caps = { ...DEFAULT_CAPABILITY_SCOPES, ...(policy.capabilities ?? {}) };
  const rawLower = String(toolName || '')
    .trim()
    .toLowerCase();
  const lower =
    rawLower && !rawLower.startsWith('browser_') && getRequiredBrowserScope(`browser_${rawLower}`, tabAction)
      ? `browser_${rawLower}`
      : rawLower === 'batch_steps'
        ? 'browser_batch_steps'
        : rawLower;

  if (lower === 'browser_batch_steps' && args && Array.isArray(args.steps)) {
    for (const rawStep of args.steps) {
      if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) continue;
      const step = /** @type {Record<string, unknown>} */ (rawStep);
      const rawStepTool =
        typeof step.tool === 'string' ? step.tool : typeof step.action === 'string' ? step.action : '';
      const stepToolLower = rawStepTool.trim().toLowerCase();
      const stepTool =
        stepToolLower && !stepToolLower.startsWith('browser_') ? `browser_${stepToolLower}` : rawStepTool;
      const stepArgs =
        step.args && typeof step.args === 'object' && !Array.isArray(step.args)
          ? /** @type {Record<string, unknown>} */ (step.args)
          : step.arguments && typeof step.arguments === 'object' && !Array.isArray(step.arguments)
            ? /** @type {Record<string, unknown>} */ (step.arguments)
            : step;
      const stepAction = typeof stepArgs.action === 'string' ? stepArgs.action : undefined;
      const hit = checkCapabilityScopePolicy(stepTool, stepArgs, policy, stepAction, depth + 1);
      if (hit) return hit;
      if (Array.isArray(step.steps)) {
        const nested = checkCapabilityScopePolicy(
          'browser_batch_steps',
          { steps: step.steps },
          policy,
          undefined,
          depth + 1
        );
        if (nested) return nested;
      }
      if (Array.isArray(step.parallel)) {
        const par = checkCapabilityScopePolicy(
          'browser_batch_steps',
          { steps: step.parallel },
          policy,
          undefined,
          depth + 1
        );
        if (par) return par;
      }
    }
    return null;
  }

  const required = getRequiredBrowserScope(lower, tabAction);
  if (required && !caps[required]) {
    const remediation_hint = `Enable permission "${required}" in /browser dashboard settings to allow "${toolName}".`;
    return {
      code: POLICY_SCOPE_REQUIRED,
      scope: required,
      reason: `${POLICY_SCOPE_REQUIRED}: permission "${required}" is not enabled in Local Browser settings.`,
      remediation_hint,
    };
  }
  if (
    required === 'upload' &&
    Array.isArray(policy.uploadAllowlistDirs) &&
    policy.uploadAllowlistDirs.length > 0 &&
    args
  ) {
    /** @type {string[]} */
    const uploadPaths = [];
    for (const key of ['paths', 'files']) {
      const val = args[key];
      if (Array.isArray(val)) {
        for (const item of val) {
          if (typeof item === 'string' && item.trim()) uploadPaths.push(item.trim());
        }
      }
    }
    for (const key of ['filePath', 'file_path', 'path', 'file']) {
      const val = args[key];
      if (typeof val === 'string' && val.trim()) uploadPaths.push(val.trim());
    }
    /** @type {string[]} */
    const resolvedDirs = [];
    for (const rawDir of policy.uploadAllowlistDirs) {
      if (typeof rawDir !== 'string' || !rawDir.trim()) continue;
      try {
        resolvedDirs.push(realpathSync.native(path.resolve(rawDir.trim())));
      } catch {
        // Fail closed: skip unresolvable allowlist directory entries.
      }
    }
    const norm = (/** @type {string} */ p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    for (const candidate of uploadPaths) {
      let resolved;
      try {
        resolved = realpathSync.native(path.resolve(candidate));
      } catch {
        const remediation_hint =
          'Ensure the upload file exists and resides inside an existing directory in uploadAllowlistDirs.';
        return {
          code: POLICY_UPLOAD_PATH_DENIED,
          scope: 'upload',
          reason: `${POLICY_UPLOAD_PATH_DENIED}: upload path "${candidate}" could not be canonically resolved.`,
          remediation_hint,
        };
      }
      const normTarget = norm(resolved);
      const allowed = resolvedDirs.some((dir) => {
        const normDir = norm(dir);
        const sep = normDir.endsWith(path.sep) ? '' : path.sep;
        return normTarget === normDir || normTarget.startsWith(`${normDir}${sep}`);
      });
      if (!allowed) {
        const remediation_hint =
          'Configure uploadAllowlistDirs in Local Browser settings to include the target directory.';
        return {
          code: POLICY_UPLOAD_PATH_DENIED,
          scope: 'upload',
          reason: `${POLICY_UPLOAD_PATH_DENIED}: upload path "${candidate}" is outside configured uploadAllowlistDirs.`,
          remediation_hint,
        };
      }
    }
  }
  return null;
}

const SELECTOR_GUARDED_TOOLS = new Set([
  'browser_click',
  'browser_hover',
  'browser_wait_for',
  'browser_extract',
  'browser_evaluate',
  'browser_batch_steps',
]);

const SELECTOR_ORACLE_VALUE_MATCHER_RE = /\[\s*(?:[\w-]+\s*\|\s*)?value\s*(?:[\^$*~|]?=)/i;
const SENSITIVE_SELECTOR_TYPE_RE =
  /\[\s*(?:[\w-]+\s*\|\s*)?type\s*(?:[\^$*~|]?=)\s*["']?[^"'\]]*pass(?:word|wd|code)?[^"'\]]*["']?\s*\]/i;
const SENSITIVE_SELECTOR_AUTOCOMPLETE_RE =
  /\[\s*(?:[\w-]+\s*\|\s*)?autocomplete\s*(?:[\^$*~|]?=)\s*["']?[^"'\]]*(?:current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp)[^"'\]]*["']?\s*\]/i;
const SENSITIVE_SELECTOR_HEURISTIC_RE =
  /\[\s*(?:[\w-]+\s*\|\s*)?(?:name|id|aria-label|placeholder|data-testid|data-test|data-cy)\s*(?:[\^$*~|]?=)\s*["']?[^"'\]]*(?<![a-z])(?:pass(?:word|wd|code)?|otp|one[-_]?time|totp|2fa|mfa|pin|secret|token|cvv|cvc|csc|ssn|api[-_]?key)(?![a-z])[^"'\]]*["']?\s*\]/i;

/**
 * Decodes simple CSS hex and backslash escapes so selectors like `input[type=password][\76 alue^="a"]`
 * cannot evade static selector-oracle matching.
 *
 * @param {string} raw
 * @returns {string}
 */
function decodeCssEscapes(raw) {
  return raw
    .replace(/\\([0-9a-f]{1,6})\s?/gi, (_m, hex) => {
      const code = Number.parseInt(hex, 16);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '';
      try {
        return String.fromCodePoint(code);
      } catch {
        return '';
      }
    })
    .replace(/\\([^\r\n])/g, '$1');
}

/**
 * Returns `true` when a CSS selector (or static snippet) combines an attribute value matcher
 * (`[value=`, `[value^=`, `[value$=`, `[value*=`, etc.) with a sensitive input indicator
 * (`type="password"`, `autocomplete*="current-password"`, `autocomplete*="one-time-code"`,
 * or sensitive field name/id/aria-label heuristics).
 *
 * @param {string} selector
 * @returns {boolean}
 */
export function isSelectorOracleBlocked(selector) {
  if (typeof selector !== 'string' || !selector.trim()) return false;
  const decoded = decodeCssEscapes(selector);
  if (!SELECTOR_ORACLE_VALUE_MATCHER_RE.test(decoded)) return false;
  return (
    SENSITIVE_SELECTOR_TYPE_RE.test(decoded) ||
    SENSITIVE_SELECTOR_AUTOCOMPLETE_RE.test(decoded) ||
    SENSITIVE_SELECTOR_HEURISTIC_RE.test(decoded)
  );
}

/**
 * Collects candidate selector or static JS strings from a tool's argument object.
 *
 * @param {string} toolLower
 * @param {unknown} node
 * @param {string} key
 * @param {number} depth
 * @param {string[]} out
 */
function collectSelectorCandidates(toolLower, node, key, depth, out) {
  if (depth > 6 || node === null || node === undefined) return;
  if (typeof node === 'string') {
    const kLower = key.toLowerCase();
    if (
      kLower === 'selector' ||
      kLower === 'waitforselector' ||
      kLower === 'wait_for_selector' ||
      kLower === 'target' ||
      kLower === 'locator' ||
      kLower === 'css' ||
      kLower === 'selectors' ||
      (toolLower === 'browser_extract' && depth >= 1) ||
      (toolLower === 'browser_evaluate' &&
        (kLower === 'function' || kLower === 'script' || kLower === 'code' || kLower === 'expression'))
    ) {
      out.push(node);
    }
    return;
  }
  if (typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectSelectorCandidates(toolLower, item, key, depth + 1, out);
    return;
  }
  for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (node))) {
    collectSelectorCandidates(toolLower, v, k, depth + 1, out);
  }
}

/**
 * Static pre-check blocking CSS attribute-value selector oracles against sensitive inputs across
 * `browser_click`, `browser_hover`, `browser_wait_for`, `browser_extract`, `browser_evaluate`,
 * and `browser_batch_steps`.
 *
 * @param {string} toolName
 * @param {Record<string, unknown> | null | undefined} args
 * @param {number} [depth]
 * @returns {{ code: string, reason: string, remediation_hint: string } | null}
 */
export function checkSelectorOraclePolicy(toolName, args, depth = 0) {
  if (depth > MAX_BATCH_POLICY_DEPTH) {
    return {
      code: POLICY_BLOCKED_SELECTOR_ORACLE,
      reason: `Batch step nesting exceeds maximum allowed depth (${MAX_BATCH_POLICY_DEPTH}) in "${toolName}".`,
      remediation_hint: SELECTOR_ORACLE_REMEDIATION_HINT,
    };
  }
  if (!args || typeof args !== 'object') return null;
  const rawToolLower = String(toolName || '')
    .trim()
    .toLowerCase();
  const toolLower =
    rawToolLower && !rawToolLower.startsWith('browser_') && SELECTOR_GUARDED_TOOLS.has(`browser_${rawToolLower}`)
      ? `browser_${rawToolLower}`
      : rawToolLower;
  if (!SELECTOR_GUARDED_TOOLS.has(toolLower)) return null;

  if (toolLower === 'browser_batch_steps' && Array.isArray(args.steps)) {
    for (const rawStep of args.steps) {
      if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) continue;
      const step = /** @type {Record<string, unknown>} */ (rawStep);
      const rawStepTool =
        typeof step.tool === 'string' ? step.tool : typeof step.action === 'string' ? step.action : '';
      const stepTool =
        rawStepTool &&
        !rawStepTool.toLowerCase().startsWith('browser_') &&
        SELECTOR_GUARDED_TOOLS.has(`browser_${rawStepTool.toLowerCase()}`)
          ? `browser_${rawStepTool.toLowerCase()}`
          : rawStepTool;
      const stepArgs =
        step.args && typeof step.args === 'object' && !Array.isArray(step.args)
          ? /** @type {Record<string, unknown>} */ (step.args)
          : step.arguments && typeof step.arguments === 'object' && !Array.isArray(step.arguments)
            ? /** @type {Record<string, unknown>} */ (step.arguments)
            : step;
      const hit = checkSelectorOraclePolicy(stepTool, stepArgs, depth + 1);
      if (hit) return hit;
      if (Array.isArray(step.steps)) {
        const nestedHit = checkSelectorOraclePolicy('browser_batch_steps', { steps: step.steps }, depth + 1);
        if (nestedHit) return nestedHit;
      }
      if (Array.isArray(step.parallel)) {
        const nestedPar = checkSelectorOraclePolicy('browser_batch_steps', { steps: step.parallel }, depth + 1);
        if (nestedPar) return nestedPar;
      }
    }
    return null;
  }

  /** @type {string[]} */
  const candidates = [];
  collectSelectorCandidates(toolLower, args, '', 0, candidates);
  for (const candidate of candidates) {
    if (isSelectorOracleBlocked(candidate)) {
      return {
        code: POLICY_BLOCKED_SELECTOR_ORACLE,
        reason: `Blocked potential password/token CSS selector oracle in "${toolName}".`,
        remediation_hint: SELECTOR_ORACLE_REMEDIATION_HINT,
      };
    }
  }
  return null;
}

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
  'browser_run_code_unsafe',
  'browser_file_upload',
  'browser_drop',
  'browser_state_export',
  'browser_state_load',
  'browser_state_save',
  'browser_cookie_set',
  'browser_cookie_delete',
  'browser_cookie_clear',
  'browser_storage_set',
  'browser_storage_delete',
  'browser_storage_clear',
  'browser_localstorage_set',
  'browser_localstorage_delete',
  'browser_localstorage_clear',
  'browser_sessionstorage_set',
  'browser_sessionstorage_delete',
  'browser_sessionstorage_clear',
  'browser_recipe_delete',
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
  'browser_read_article',
  'browser_scroll_capture',
  'browser_session_list',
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
  // Allow explicit blank page unconditionally; block all other internal browser schemes.
  if (trimmed.toLowerCase() === 'about:blank') {
    return null;
  }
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
  if (parsed.username || parsed.password) {
    return 'Blocked credentialed URL containing embedded userinfo.';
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
        const URL_KEYS = new Set(['url', 'href', 'uri', 'targetUrl', 'target_url', 'startUrl', 'start_url']);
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
              const isLengthMarker =
                v &&
                typeof v === 'object' &&
                !Array.isArray(v) &&
                /** @type {Record<string, unknown>} */ (v).redacted === true &&
                typeof (/** @type {Record<string, unknown>} */ (v).length) === 'number';
              outObj[k] = SENSITIVE_KEY_RE.test(k) && !isLengthMarker ? '[REDACTED]' : redactValue(v, depth + 1);
            }
            return outObj;
          };
          const serialized = JSON.stringify(redactValue(redactFormInputArgs(toolName, args), 0));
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
      if (item.toolName === 'browser_state_export' && item.args?.include_secrets === true) {
        return {
          action: 'block',
          rpcErrorCode: -32001,
          reason: 'Tool "browser_state_export" with include_secrets=true is blocked: Read-Only Mode is active.',
        };
      }
    }

    const oracleBlock = checkSelectorOraclePolicy(item.toolName, item.args);
    if (oracleBlock) {
      return {
        action: 'block',
        rpcErrorCode: -32001,
        errorCode: oracleBlock.code,
        remediationHint: oracleBlock.remediation_hint,
        reason: `${oracleBlock.reason} Hint: ${oracleBlock.remediation_hint}`,
      };
    }

    const scopeBlock = checkCapabilityScopePolicy(item.toolName, item.args, policy, item.tabAction);
    if (scopeBlock) {
      return {
        action: 'block',
        rpcErrorCode: -32001,
        errorCode: scopeBlock.code,
        remediationHint: scopeBlock.remediation_hint,
        reason: `${scopeBlock.reason} Hint: ${scopeBlock.remediation_hint}`,
      };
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
