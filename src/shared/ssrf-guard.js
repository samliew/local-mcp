// @ts-check
import { lookup } from 'node:dns/promises';
import net from 'node:net';

/**
 * Checks whether an IPv4 address belongs to a private, loopback, link-local, multicast,
 * or CGNAT range that must be blocked by SSRF protection.
 *
 * @param {string} ip
 * @returns {boolean}
 */
export function isPrivateIpv4(ip) {
  const parts = ip.split('.').map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT / Tailscale
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

/**
 * Checks whether an IPv6 address is loopback, link-local, unique-local, multicast,
 * or an IPv4-mapped private address.
 *
 * @param {string} ip
 * @returns {boolean}
 */
export function isPrivateIpv6(ip) {
  const lower = ip.toLowerCase().replace(/^\[|\]$/g, '');
  if (lower === '::' || lower === '::1') return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // fc00::/7 ULA
  if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) {
    return true; // fe80::/10 link-local
  }
  if (lower.startsWith('ff')) return true; // multicast
  const v4Mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (v4Mapped) {
    return isPrivateIpv4(v4Mapped[1]);
  }
  return false;
}

/**
 * Returns true if the IP (v4 or v6) is private/internal/loopback/reserved.
 *
 * @param {string} ip
 * @returns {boolean}
 */
export function isPrivateIp(ip) {
  const clean = ip.replace(/^\[|\]$/g, '');
  const version = net.isIP(clean);
  if (version === 4) return isPrivateIpv4(clean);
  if (version === 6) return isPrivateIpv6(clean);
  return true;
}

/**
 * Validates an outbound URL against SSRF rules (http/https only, non-private host,
 * DNS resolution check to prevent DNS rebinding to internal IPs).
 *
 * @param {string} rawUrl
 * @param {{ lookupFn?: typeof lookup }} [options]
 * @returns {Promise<{ ok: true, url: URL, resolvedIps: string[] } | { ok: false, reason: string }>}
 */
export async function validateOutboundUrl(rawUrl, options = {}) {
  /** @type {URL} */
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: `Invalid URL: "${rawUrl}"` };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `Blocked URL protocol "${parsed.protocol}" (only http/https allowed).` };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) {
    return { ok: false, reason: `Blocked internal hostname "${hostname}".` };
  }

  if (net.isIP(hostname) !== 0) {
    if (isPrivateIp(hostname)) {
      return { ok: false, reason: `Blocked private/internal IP address "${hostname}".` };
    }
    return { ok: true, url: parsed, resolvedIps: [hostname] };
  }

  const lookupFn = options.lookupFn ?? lookup;
  /** @type {Array<{ address: string, family: number }>} */
  let records;
  try {
    records = await lookupFn(hostname, { all: true, verbatim: true });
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

  return { ok: true, url: parsed, resolvedIps: records.map((r) => r.address) };
}
