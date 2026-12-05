// @ts-check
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
 * @typedef {Object} PolicyDecision
 * @property {'allow' | 'block' | 'require_approval'} action
 * @property {number} [rpcErrorCode]
 * @property {string | null} reason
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
]);

const BLOCKED_SCHEMES = new Set(['file:', 'chrome:', 'edge:', 'about:', 'javascript:', 'data:', 'chrome-extension:', 'view-source:']);

/**
 * Checks if an IPv4 address falls within loopback, link-local, or RFC1918 private ranges.
 *
 * @param {string} ip
 * @returns {boolean}
 */
function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // Cloud metadata / link-local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale 100.64.0.0/10
  return false;
}

/**
 * Checks if an IPv6 address is loopback, link-local, or unique-local (`fc00::/7`, `fe80::/10`, `::1`, `::ffff:127.*`).
 *
 * @param {string} rawIp
 * @returns {boolean}
 */
function isPrivateIpv6(rawIp) {
  const ip = rawIp.replace(/^\[|\]$/g, '').toLowerCase();
  if (ip === '::1' || ip === '::') return true;
  if (ip.startsWith('fe80:') || ip.startsWith('fc') || ip.startsWith('fd')) return true;
  if (ip.startsWith('::ffff:')) {
    return isPrivateIpv4(ip.slice(7));
  }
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
  const host = hostname.trim().toLowerCase().replace(/\.$/, '');
  const pat = pattern.trim().toLowerCase().replace(/\.$/, '');
  if (!host || !pat) return false;
  if (pat.startsWith('*.')) {
    const suffix = pat.slice(2);
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return host === pat;
}

/**
 * Validates a target URL against SSRF internal-host rules and user domain blocklist/allowlist.
 *
 * @param {string} rawUrl
 * @param {Pick<ToolPolicyConfig, 'blockInternalUrls' | 'blockedDomains' | 'allowedDomains'>} policy
 * @returns {string | null} Blocking reason if denied, or `null` if permitted.
 */
export function checkUrlPolicy(rawUrl, policy) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    // Reject non-URL strings only if they look like blocked schemes.
    const lower = rawUrl.trim().toLowerCase();
    for (const scheme of BLOCKED_SCHEMES) {
      if (lower.startsWith(scheme)) {
        return `Blocked navigation to restricted scheme "${scheme}".`;
      }
    }
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();
  if (policy.blockInternalUrls && (BLOCKED_SCHEMES.has(protocol) || (protocol !== 'http:' && protocol !== 'https:'))) {
    return `Blocked navigation to non-HTTP(S) scheme "${protocol}".`;
  }

  const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (policy.blockInternalUrls) {
    if (
      rawHost === 'localhost' ||
      rawHost.endsWith('.localhost') ||
      rawHost.endsWith('.local') ||
      rawHost.endsWith('.internal') ||
      rawHost.endsWith('.ts.net')
    ) {
      return `Blocked SSRF/internal navigation to "${rawHost}".`;
    }
    const ipType = net.isIP(rawHost);
    if ((ipType === 4 && isPrivateIpv4(rawHost)) || (ipType === 6 && isPrivateIpv6(rawHost))) {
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
 * Extracts URL-like string values from MCP tool arguments (`url`, `href`, `uri`).
 *
 * @param {unknown} rawBody
 * @returns {{ rpcMethod: string | null, toolName: string | null, urls: string[] }}
 */
export function extractToolCallContext(rawBody) {
  if (typeof rawBody !== 'string' || !rawBody.trim()) {
    return { rpcMethod: null, toolName: null, urls: [] };
  }
  try {
    const parsed = JSON.parse(rawBody);
    const item = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!item || typeof item !== 'object') {
      return { rpcMethod: null, toolName: null, urls: [] };
    }
    const rec = /** @type {Record<string, unknown>} */ (item);
    const rpcMethod = typeof rec.method === 'string' ? rec.method : null;
    if (rpcMethod !== 'tools/call' || !rec.params || typeof rec.params !== 'object') {
      return { rpcMethod, toolName: null, urls: [] };
    }
    const params = /** @type {Record<string, unknown>} */ (rec.params);
    const toolName = typeof params.name === 'string' ? params.name : null;
    /** @type {string[]} */
    const urls = [];
    if (params.arguments && typeof params.arguments === 'object') {
      const args = /** @type {Record<string, unknown>} */ (params.arguments);
      for (const key of ['url', 'href', 'uri', 'targetUrl']) {
        if (typeof args[key] === 'string' && args[key].trim().length > 0) {
          urls.push(args[key].trim());
        }
      }
    }
    return { rpcMethod, toolName, urls };
  } catch {
    return { rpcMethod: null, toolName: null, urls: [] };
  }
}

/**
 * Evaluates a parsed MCP JSON-RPC `tools/call` against the active {@link ToolPolicyConfig}.
 *
 * @param {string} bodyText
 * @param {ToolPolicyConfig} policy
 * @returns {PolicyDecision}
 */
export function evaluateToolCallPolicy(bodyText, policy) {
  const ctx = extractToolCallContext(bodyText);
  if (ctx.rpcMethod !== 'tools/call' || !ctx.toolName) {
    return { action: 'allow', reason: null };
  }

  // 1. Read-Only Mode check
  if (policy.readOnlyMode && !READ_ONLY_ALLOWED_TOOLS.has(ctx.toolName)) {
    return {
      action: 'block',
      rpcErrorCode: -32001,
      reason: `Tool "${ctx.toolName}" blocked: Read-Only Mode is active.`,
    };
  }

  // 2. SSRF & Domain Blocklist/Allowlist check on any URL argument
  for (const url of ctx.urls) {
    const urlBlock = checkUrlPolicy(url, policy);
    if (urlBlock) {
      return {
        action: 'block',
        rpcErrorCode: -32001,
        reason: urlBlock,
      };
    }
  }

  // 3. Opt-in Interactive Tool Approval Queue check
  if (policy.approvalEnabled && policy.approvalTools.includes(ctx.toolName.toLowerCase())) {
    return {
      action: 'require_approval',
      reason: `Tool "${ctx.toolName}" requires operator approval.`,
    };
  }

  return { action: 'allow', reason: null };
}
