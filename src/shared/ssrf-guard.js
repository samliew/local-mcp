// @ts-check
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const DNS_TIMEOUT_MS = 3_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_REDIRECTS = 3;

/**
 * Checks whether an IPv4 address belongs to a private, loopback, link-local, multicast,
 * CGNAT, IETF protocol-assignment, or benchmarking range that must be blocked by SSRF protection.
 *
 * @param {string} ip
 * @returns {boolean}
 */
export function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // Cloud metadata / link-local
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale 100.64.0.0/10
  if (a >= 224) return true; // Multicast & reserved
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
  // IPv4-translated ::ffff:0:<suffix>
  const translatedMatch = /^::ffff:0:(.+)$/.exec(ip);
  if (translatedMatch) {
    const ipv4 = extractEmbeddedIpv4(translatedMatch[1]);
    return ipv4 ? isPrivateIpv4(ipv4) : true;
  }
  // IPv4-mapped ::ffff:<suffix> or 0:0:0:0:0:ffff:<suffix>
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
  // NAT64 local-use 64:ff9b:1::/48 and well-known 64:ff9b::/96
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
  // 6to4 2002::/16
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
 * Returns true if the IP (v4 or v6) is private/internal/loopback/reserved.
 *
 * @param {string} ip
 * @returns {boolean}
 */
export function isPrivateIp(ip) {
  const clean = ip.replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const version = net.isIP(clean);
  if (version === 4) return isPrivateIpv4(clean);
  if (version === 6) return isPrivateIpv6(clean);
  return true;
}

/**
 * Alias matching `policy-engine.js` naming: returns `false` for non-IP strings.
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
 * Performs `dns.lookup` with a hard timeout.
 *
 * @param {string} hostname
 * @param {typeof lookup} [lookupFn]
 * @returns {Promise<Array<{ address: string, family: number }>>}
 */
async function lookupWithTimeout(hostname, lookupFn = lookup) {
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {Promise<never>} */
  const timeoutPromise = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`DNS lookup timed out after ${DNS_TIMEOUT_MS}ms for "${hostname}"`));
    }, DNS_TIMEOUT_MS);
    timer.unref();
  });
  try {
    return await Promise.race([lookupFn(hostname, { all: true, verbatim: true }), timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Validates an outbound URL against SSRF rules (http/https only, non-private host,
 * DNS resolution check to prevent DNS rebinding to internal IPs).
 *
 * @param {string} rawUrl
 * @param {{ lookupFn?: typeof lookup }} [options]
 * @returns {Promise<{ ok: true, url: URL, resolvedIps: Array<{ address: string, family: number }> } | { ok: false, reason: string }>}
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

  const hostname = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.ts.net')
  ) {
    return { ok: false, reason: `Blocked internal hostname "${hostname}".` };
  }

  const ipVersion = net.isIP(hostname);
  if (ipVersion !== 0) {
    if (isPrivateIp(hostname)) {
      return { ok: false, reason: `Blocked private/internal IP address "${hostname}".` };
    }
    return { ok: true, url: parsed, resolvedIps: [{ address: hostname, family: ipVersion }] };
  }

  const lookupFn = options.lookupFn ?? lookup;
  /** @type {Array<{ address: string, family: number }>} */
  let records;
  try {
    records = await lookupWithTimeout(hostname, lookupFn);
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

  return {
    ok: true,
    url: parsed,
    resolvedIps: records.map((r) => ({
      address: r.address,
      family: r.family || net.isIP(r.address) || 4,
    })),
  };
}

/**
 * Performs an HTTP(S) GET request pinned to the DNS-validated IP address to prevent DNS rebinding,
 * re-validating every redirect hop and enforcing a hard streaming byte limit.
 *
 * @param {string} rawUrl
 * @param {{
 *   maxBytes?: number,
 *   timeoutMs?: number,
 *   maxRedirects?: number,
 *   headers?: Record<string, string>,
 *   lookupFn?: typeof lookup,
 * }} [options]
 * @returns {Promise<{ finalUrl: string, status: number, contentType: string, body: Buffer }>}
 */
export async function pinnedFetch(rawUrl, options = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const headers = options.headers ?? {};

  let currentUrl = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const check = await validateOutboundUrl(currentUrl, { lookupFn: options.lookupFn });
    if (!check.ok) {
      throw new Error(check.reason);
    }
    const targetUrl = check.url;
    const pinned = check.resolvedIps[0];

    const res = await new Promise((resolve, reject) => {
      const mod = targetUrl.protocol === 'https:' ? https : http;
      /** @type {import('node:http').ClientRequest} */
      const req = mod.request(
        targetUrl,
        {
          method: 'GET',
          headers,
          timeout: timeoutMs,
          lookup: (_hostname, opts, cb) => {
            if (typeof opts === 'function') {
              /** @type {(err: null, addr: string, fam: number) => void} */ (opts)(null, pinned.address, pinned.family);
              return;
            }
            if (opts && typeof opts === 'object' && opts.all) {
              cb(null, [{ address: pinned.address, family: pinned.family }]);
              return;
            }
            cb(null, pinned.address, pinned.family);
          },
        },
        (incoming) => {
          const status = incoming.statusCode ?? 0;
          const location = incoming.headers.location;
          if (status >= 300 && status < 400 && location) {
            incoming.resume();
            resolve({ redirect: new URL(location, targetUrl).toString() });
            return;
          }

          /** @type {Buffer[]} */
          const chunks = [];
          let total = 0;
          let aborted = false;
          incoming.on('data', (chunk) => {
            if (aborted) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > maxBytes) {
              aborted = true;
              incoming.destroy();
              reject(new Error(`Response exceeded ${maxBytes} byte limit`));
              return;
            }
            chunks.push(buf);
          });
          incoming.on('end', () => {
            if (aborted) return;
            resolve({
              status,
              contentType: String(incoming.headers['content-type'] || ''),
              body: Buffer.concat(chunks),
            });
          });
          incoming.on('error', reject);
        }
      );

      req.on('timeout', () => {
        req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
      });
      req.on('error', reject);
      req.end();
    });

    if (res && typeof res === 'object' && 'redirect' in res && typeof res.redirect === 'string') {
      if (hop === maxRedirects) {
        throw new Error(`Too many redirects (>${maxRedirects})`);
      }
      currentUrl = res.redirect;
      continue;
    }

    const finalRes = /** @type {{ status: number, contentType: string, body: Buffer }} */ (res);
    return {
      finalUrl: targetUrl.toString(),
      status: finalRes.status,
      contentType: finalRes.contentType,
      body: finalRes.body,
    };
  }

  throw new Error(`Too many redirects (>${maxRedirects})`);
}
