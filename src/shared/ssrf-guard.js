// @ts-check
import { lookup } from 'node:dns/promises';
import net from 'node:net';
import os from 'node:os';
import { Pool } from 'undici';
import { LruCache } from './perf.js';
import { redactWebhookText } from './webhook-notifier.js';

const DNS_TIMEOUT_MS = 3_000;
const DNS_CACHE_TTL_MS = 20_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_REDIRECTS = 3;
const VALID_PINNED_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const CONNECT_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);
const BODY_HEADERS_ON_GET_REWRITE = new Set([
  'content-length',
  'content-type',
  'content-encoding',
  'transfer-encoding',
]);

/** @type {LruCache<Pool>} */
const PINNED_POOL_CACHE = new LruCache(64, 5 * 60_000, (pool) => {
  void pool.close().catch(() => {});
});

/** @type {LruCache<Array<{ address: string, family: number }>>} */
const DNS_LOOKUP_CACHE = new LruCache(256, DNS_CACHE_TTL_MS);

/**
 * Evicts a cached DNS lookup entry for `hostname` (called on connection errors).
 *
 * @param {string} hostname
 */
export function evictDnsCache(hostname) {
  const key = String(hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (key) DNS_LOOKUP_CACHE.delete(key);
}

/**
 * Clears all cached DNS lookup entries (useful for testing).
 */
export function clearDnsCache() {
  DNS_LOOKUP_CACHE.clear();
}

/**
 * Returns a keep-alive `undici` `Pool` pinned to a specific validated `(origin, IP)` pair.
 *
 * @param {URL} targetUrl
 * @param {{ address: string, family: number }} pinned
 * @returns {Pool}
 */
export function getPinnedPool(targetUrl, pinned) {
  const key = `${targetUrl.origin}|${pinned.address}`;
  const existing = PINNED_POOL_CACHE.get(key);
  if (existing && !existing.closed && !existing.destroyed) {
    return existing;
  }
  const pool = new Pool(targetUrl.origin, {
    connections: 8,
    keepAliveTimeout: 30_000,
    keepAliveMaxTimeout: 60_000,
    connect: {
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
  });
  PINNED_POOL_CACHE.set(key, pool);
  return pool;
}

/**
 * Closes all cached `undici` keep-alive pools cleanly during shutdown.
 *
 * @returns {Promise<void>}
 */
export async function closePinnedFetchAgent() {
  const pools = [];
  for (const [, pool] of PINNED_POOL_CACHE.entries()) {
    pools.push(pool.close().catch(() => {}));
  }
  PINNED_POOL_CACHE.clear();
  await Promise.all(pools);
}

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
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true;
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale 100.64.0.0/10
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

/**
 * Parses an IPv6 literal into 8 canonical 16-bit integer groups, expanding `::` and
 * optional trailing dotted-quad IPv4 suffixes. Returns `null` if invalid.
 *
 * @param {string} ip
 * @returns {number[] | null}
 */
function parseIpv6Groups(ip) {
  let working = ip
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
    .toLowerCase();
  if (!working) return null;

  // Handle optional embedded dotted IPv4 suffix (e.g. ::ffff:127.0.0.1)
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const ipv4Part = working.slice(lastColon + 1);
    const octets = ipv4Part.split('.');
    if (octets.length !== 4) return null;
    const nums = octets.map((o) => Number.parseInt(o, 10));
    if (nums.some((n, i) => !Number.isInteger(n) || n < 0 || n > 255 || String(n) !== octets[i])) {
      return null;
    }
    const hi = ((nums[0] << 8) | nums[1]).toString(16);
    const lo = ((nums[2] << 8) | nums[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;

  const rawGroups = [...left, ...Array(missing).fill('0'), ...right];
  if (rawGroups.length !== 8) return null;

  /** @type {number[]} */
  const groups = [];
  for (const g of rawGroups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    groups.push(Number.parseInt(g, 16));
  }
  return groups;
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
  const g = parseIpv6Groups(rawIp);
  if (!g) return true; // Fail closed on unparseable IPv6

  const isAllZeroPrefix = (/** @type {number} */ count) => {
    for (let i = 0; i < count; i++) {
      if (g[i] !== 0) return false;
    }
    return true;
  };
  const embeddedIpv4 = (/** @type {number} */ hi, /** @type {number} */ lo) =>
    `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;

  // ::/128 (unspecified) and ::1/128 (loopback)
  if (isAllZeroPrefix(7) && (g[7] === 0 || g[7] === 1)) return true;

  // fe80::/10 (link-local), fec0::/10 (site-local), fc00::/7 (ULA), ff00::/8 (multicast)
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  if ((g[0] & 0xffc0) === 0xfec0) return true;
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  if ((g[0] & 0xff00) === 0xff00) return true;

  // 100::/64 (discard-only)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;

  // 2001:db8::/32 (documentation) and 2001:0000::/32 (Teredo)
  if (g[0] === 0x2001 && (g[1] === 0x0db8 || g[1] === 0x0000)) return true;

  // IPv4-mapped ::ffff:0:0/96
  if (isAllZeroPrefix(5) && g[5] === 0xffff) {
    return isPrivateIpv4(embeddedIpv4(g[6], g[7]));
  }
  // IPv4-translated ::ffff:0:0:0/96
  if (isAllZeroPrefix(4) && g[4] === 0xffff && g[5] === 0) {
    return isPrivateIpv4(embeddedIpv4(g[6], g[7]));
  }
  // IPv4-compatible ::/96 (deprecated, e.g. ::127.0.0.1, ::2)
  if (isAllZeroPrefix(6)) {
    return isPrivateIpv4(embeddedIpv4(g[6], g[7]));
  }
  // NAT64 local-use 64:ff9b:1::/48 and well-known 64:ff9b::/96
  if (g[0] === 0x0064 && g[1] === 0xff9b) {
    if (g[2] === 0x0001) return true;
    if (g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
      return isPrivateIpv4(embeddedIpv4(g[6], g[7]));
    }
  }
  // 6to4 2002::/16
  if (g[0] === 0x2002) {
    return isPrivateIpv4(embeddedIpv4(g[1], g[2]));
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
  });
  try {
    return await Promise.race([lookupFn(hostname, { all: true, verbatim: true }), timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Returns true if the IP (v4 or v6, including IPv4-mapped IPv6) is a cloud instance metadata
 * address (`169.254.169.254` or `fd00:ec2::254`).
 *
 * @param {string} rawIp
 * @returns {boolean}
 */
export function isCloudMetadataIp(rawIp) {
  const clean = String(rawIp || '')
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
    .toLowerCase();
  const kind = net.isIP(clean);
  if (kind === 4) {
    return clean === '169.254.169.254';
  }
  if (kind === 6) {
    const g = parseIpv6Groups(clean);
    if (!g) return false;
    // fd00:ec2::254
    if (
      g[0] === 0xfd00 &&
      g[1] === 0x0ec2 &&
      g[2] === 0 &&
      g[3] === 0 &&
      g[4] === 0 &&
      g[5] === 0 &&
      g[6] === 0 &&
      g[7] === 0x0254
    ) {
      return true;
    }
    const embedded = extractEmbeddedIpv4(g);
    if (embedded) {
      return embedded === '169.254.169.254';
    }
  }
  return false;
}

/**
 * Extracts an embedded IPv4 address from IPv4-mapped (`::ffff:0:0/96`), IPv4-translated
 * (`::ffff:0:0:0/96`), IPv4-compatible (`::/96`), NAT64 (`64:ff9b::/96`), or 6to4 (`2002::/16`)
 * IPv6 group tuples.
 *
 * @param {number[]} g
 * @returns {string | null}
 */
function extractEmbeddedIpv4(g) {
  const toIpv4 = (/** @type {number} */ hi, /** @type {number} */ lo) =>
    `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  const isAllZero = (/** @type {number} */ count) => g.slice(0, count).every((v) => v === 0);
  if ((isAllZero(5) && g[5] === 0xffff) || (isAllZero(4) && g[4] === 0xffff && g[5] === 0) || isAllZero(6)) {
    return toIpv4(g[6], g[7]);
  }
  // NAT64 well-known prefix 64:ff9b::/96
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return toIpv4(g[6], g[7]);
  }
  // 6to4 2002::/16
  if (g[0] === 0x2002) {
    return toIpv4(g[1], g[2]);
  }
  return null;
}

/**
 * Collects all normalized local IP addresses currently bound on this host via `os.networkInterfaces()`.
 *
 * @returns {Set<string>}
 */
function getHostLocalIps() {
  /** @type {Set<string>} */
  const ips = new Set();
  try {
    const ifaces = os.networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (entry && typeof entry.address === 'string') {
          ips.add(entry.address.replace(/%.*$/, '').toLowerCase());
        }
      }
    }
  } catch {
    // Ignore interface enumeration errors
  }
  return ips;
}

/**
 * Checks whether an IP points to this local host (loopback `127.0.0.0/8` / `::1`,
 * wildcard `0.0.0.0` / `::`, IPv4-mapped forms of any of those, or any active host LAN IP).
 *
 * @param {string} rawIp
 * @param {Set<string>} [hostIps]
 * @returns {boolean}
 */
export function isLocalHostIp(rawIp, hostIps = getHostLocalIps()) {
  const clean = String(rawIp || '')
    .replace(/^\[|\]$/g, '')
    .replace(/%.*$/, '')
    .toLowerCase();
  if (!clean) return false;
  if (hostIps.has(clean)) return true;
  const kind = net.isIP(clean);
  if (kind === 4) {
    const parts = clean.split('.').map(Number);
    return parts.length === 4 && (parts[0] === 127 || clean === '0.0.0.0');
  }
  if (kind === 6) {
    const g = parseIpv6Groups(clean);
    if (!g) return false;
    const isAllZero = (/** @type {number} */ count) => g.slice(0, count).every((v) => v === 0);
    // :: and ::1
    if (isAllZero(7) && (g[7] === 0 || g[7] === 1)) return true;
    // IPv4-mapped / IPv4-translated / IPv4-compatible / NAT64 / 6to4
    const embedded = extractEmbeddedIpv4(g);
    if (embedded) {
      return isLocalHostIp(embedded, hostIps);
    }
  }
  return false;
}

/**
 * Resolves the effective TCP port for an http/https URL.
 *
 * @param {URL} parsed
 * @returns {number}
 */
function resolveEffectivePort(parsed) {
  if (parsed.port) {
    const n = Number(parsed.port);
    if (Number.isInteger(n) && n > 0 && n <= 65535) return n;
  }
  return parsed.protocol === 'https:' ? 443 : 80;
}

/**
 * Resolves `blockedLocalPorts` option (Set or live getter) into a Set of ports.
 *
 * @param {Set<number> | (() => Set<number>) | undefined} opt
 * @returns {Set<number> | null}
 */
function resolveBlockedLocalPorts(opt) {
  if (!opt) return null;
  const set = typeof opt === 'function' ? opt() : opt;
  return set instanceof Set && set.size > 0 ? set : null;
}

/**
 * Validates an outbound URL against SSRF rules (http/https only, non-private host,
 * DNS resolution check to prevent DNS rebinding to internal IPs).
 *
 * @param {string} rawUrl
 * @param {{
 *   lookupFn?: typeof lookup,
 *   allowPrivate?: boolean,
 *   blockedLocalPorts?: Set<number> | (() => Set<number>),
 *   blockMetadataIps?: boolean,
 *   useDnsCache?: boolean,
 * }} [options]
 * @returns {Promise<{ ok: true, url: URL, resolvedIps: Array<{ address: string, family: number }> } | { ok: false, reason: string }>}
 */
export async function validateOutboundUrl(rawUrl, options = {}) {
  const allowPrivate = Boolean(options.allowPrivate);
  const blockMetadataIps = options.blockMetadataIps ?? true;
  const blockedPorts = resolveBlockedLocalPorts(options.blockedLocalPorts);

  /** @type {URL} */
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    const safeUrl = redactWebhookText(
      String(rawUrl || '')
        .replace(/\/\/[^:@/\s]+:[^@/\s]+@/g, '//[REDACTED]@')
        .replace(/([?#]).*$/, '$1[REDACTED]')
    );
    return { ok: false, reason: `Invalid URL: "${safeUrl}"` };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `Blocked URL protocol "${parsed.protocol}" (only http/https allowed).` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: 'Blocked URL with embedded credentials.' };
  }

  const hostname = parsed.hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!hostname) {
    return { ok: false, reason: 'Blocked empty hostname.' };
  }
  if (
    !allowPrivate &&
    (hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') ||
      hostname.endsWith('.internal') ||
      hostname.endsWith('.ts.net'))
  ) {
    return { ok: false, reason: `Blocked internal hostname "${hostname}".` };
  }

  const port = resolveEffectivePort(parsed);
  const hostIps = blockedPorts && blockedPorts.has(port) ? getHostLocalIps() : null;

  /**
   * @param {string} ip
   * @param {boolean} fromDns
   * @returns {string | null}
   */
  const checkResolvedIp = (ip, fromDns) => {
    if (blockMetadataIps && isCloudMetadataIp(ip)) {
      return `Blocked SSRF: cloud metadata IP address "${ip}".`;
    }
    if (hostIps && isLocalHostIp(ip, hostIps)) {
      return `Blocked SSRF: local-mcp internal port ${port} on host address "${ip}".`;
    }
    if (!allowPrivate && isPrivateIp(ip)) {
      return fromDns
        ? `Blocked SSRF: "${hostname}" resolved to private/internal IP ${ip}.`
        : `Blocked private/internal IP address "${ip}".`;
    }
    return null;
  };

  const ipVersion = net.isIP(hostname);
  if (ipVersion !== 0) {
    const err = checkResolvedIp(hostname, false);
    if (err) return { ok: false, reason: redactWebhookText(err) };
    return { ok: true, url: parsed, resolvedIps: [{ address: hostname, family: ipVersion }] };
  }

  const lookupFn = options.lookupFn ?? lookup;
  const shouldUseDnsCache = options.useDnsCache !== undefined ? Boolean(options.useDnsCache) : !options.lookupFn;
  /** @type {Array<{ address: string, family: number }>} */
  let records;
  const cachedRecords = shouldUseDnsCache ? DNS_LOOKUP_CACHE.get(hostname) : undefined;
  if (cachedRecords && cachedRecords.length > 0) {
    records = cachedRecords;
  } else {
    try {
      records = await lookupWithTimeout(hostname, lookupFn);
    } catch (err) {
      return {
        ok: false,
        reason: redactWebhookText(
          `DNS lookup failed for "${hostname}": ${err instanceof Error ? err.message : String(err)}`
        ),
      };
    }
    if (shouldUseDnsCache && records && records.length > 0) {
      DNS_LOOKUP_CACHE.set(hostname, records);
    }
  }

  if (!records || records.length === 0) {
    return { ok: false, reason: `DNS lookup returned no addresses for "${hostname}".` };
  }

  for (const rec of records) {
    const err = checkResolvedIp(rec.address, true);
    if (err) return { ok: false, reason: redactWebhookText(err) };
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
 * Filters response headers from undici, dropping `set-cookie` and normalizing values to strings.
 *
 * @param {Record<string, string | string[] | undefined>} rawHeaders
 * @returns {Record<string, string>}
 */
function filterResponseHeaders(rawHeaders) {
  /** @type {Record<string, string>} */
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders ?? {})) {
    const lower = k.toLowerCase();
    if (lower === 'set-cookie' || v === undefined) continue;
    out[lower] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

/**
 * @param {URL} targetUrl
 * @param {{ address: string, family: number }} pinned
 * @param {Record<string, string>} headers
 * @param {number} timeoutMs
 * @param {number} maxBytes
 * @param {AbortSignal} [signal]
 * @param {'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS'} [method]
 * @param {string | Buffer} [body]
 * @returns {Promise<{ redirect: string, status: number, crossOrigin: boolean } | { status: number, contentType: string, headers: Record<string, string>, etag?: string, body: Buffer }>}
 */
async function pinnedHttpGet(targetUrl, pinned, headers, timeoutMs, maxBytes, signal, method = 'GET', body) {
  if (signal?.aborted) {
    throw new Error('Request cancelled.');
  }
  const pool = getPinnedPool(targetUrl, pinned);
  const ac = new AbortController();
  const onAbort = () => ac.abort(new Error('Request cancelled.'));
  signal?.addEventListener('abort', onAbort, { once: true });
  const deadlineTimer = setTimeout(() => {
    ac.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    const res = await pool.request({
      path: `${targetUrl.pathname}${targetUrl.search}`,
      method,
      headers,
      ...(body !== undefined && method !== 'GET' && method !== 'HEAD' ? { body } : {}),
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
      signal: ac.signal,
    });

    const status = res.statusCode ?? 0;
    const rawLocation = res.headers.location;
    const location = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;
    if (status >= 300 && status < 400 && location) {
      try {
        await res.body?.dump?.({ limit: 16_384 });
      } catch {
        // Ignore bounded drain errors on redirects.
      }
      const nextUrl = new URL(location, targetUrl);
      return { redirect: nextUrl.toString(), status, crossOrigin: nextUrl.origin !== targetUrl.origin };
    }

    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    for await (const chunk of res.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        ac.abort(new Error(`Response exceeded ${maxBytes} byte limit`));
        throw new Error(`Response exceeded ${maxBytes} byte limit`);
      }
      chunks.push(buf);
    }

    const filteredHeaders = filterResponseHeaders(res.headers);
    const contentType = filteredHeaders['content-type'] ?? '';
    const etag = filteredHeaders.etag?.trim() || undefined;

    return {
      status,
      contentType,
      headers: filteredHeaders,
      ...(etag ? { etag } : {}),
      body: Buffer.concat(chunks),
    };
  } catch (err) {
    if (ac.signal.aborted && ac.signal.reason instanceof Error) {
      throw ac.signal.reason;
    }
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(deadlineTimer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Performs an HTTP(S) request pinned to the DNS-validated IP address to prevent DNS rebinding,
 * re-validating every redirect hop and enforcing a hard streaming byte limit.
 *
 * @param {string} rawUrl
 * @param {{
 *   method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS',
 *   body?: string | Buffer,
 *   maxBytes?: number,
 *   timeoutMs?: number,
 *   maxRedirects?: number,
 *   headers?: Record<string, string>,
 *   lookupFn?: typeof lookup,
 *   signal?: AbortSignal,
 *   allowPrivate?: boolean,
 *   blockedLocalPorts?: Set<number> | (() => Set<number>),
 *   blockMetadataIps?: boolean,
 *   stripAuthHeaders?: string[],
 * }} [options]
 * @returns {Promise<{ finalUrl: string, status: number, contentType: string, headers?: Record<string, string>, etag?: string, body: Buffer }>}
 */
export async function pinnedFetch(rawUrl, options = {}) {
  const rawMethod = options.method === undefined ? 'GET' : String(options.method).trim().toUpperCase();
  if (!VALID_PINNED_METHODS.has(rawMethod)) {
    throw new Error(`Unsupported HTTP method: ${rawMethod}`);
  }
  const method = /** @type {'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS'} */ (rawMethod);
  let currentMethod = method;
  let currentBody = options.body;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const isReadMethod = method === 'GET' || method === 'HEAD';
  const maxRedirects = options.maxRedirects ?? (isReadMethod ? DEFAULT_MAX_REDIRECTS : 0);
  let currentHeaders = { ...(options.headers ?? {}) };

  let currentUrl = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const remainingBeforeDns = deadline - Date.now();
    if (remainingBeforeDns <= 0) {
      throw new Error(`Request timed out after ${timeoutMs}ms`);
    }
    const check = await validateOutboundUrl(currentUrl, {
      lookupFn: options.lookupFn,
      allowPrivate: options.allowPrivate,
      blockedLocalPorts: options.blockedLocalPorts,
      blockMetadataIps: options.blockMetadataIps,
    });
    if (!check.ok) {
      throw new Error(check.reason);
    }
    const targetUrl = check.url;
    /** @type {Awaited<ReturnType<typeof pinnedHttpGet>> | undefined} */
    let res;
    /** @type {Error | null} */
    let lastIpErr = null;
    for (const pinned of check.resolvedIps) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Request timed out after ${timeoutMs}ms`);
      }
      try {
        res = await pinnedHttpGet(
          targetUrl,
          pinned,
          currentHeaders,
          remaining,
          maxBytes,
          options.signal,
          currentMethod,
          currentBody
        );
        lastIpErr = null;
        break;
      } catch (err) {
        lastIpErr = err instanceof Error ? err : new Error(String(err));
        const code = /** @type {{ code?: string }} */ (lastIpErr).code;
        const isConnectErr = typeof code === 'string' && CONNECT_ERROR_CODES.has(code);
        if (isConnectErr) {
          evictDnsCache(targetUrl.hostname);
        }
        if (!isConnectErr || options.signal?.aborted) {
          break;
        }
      }
    }
    if (lastIpErr || !res) {
      throw lastIpErr ?? new Error('Connection failed');
    }

    if (res && typeof res === 'object' && 'redirect' in res && typeof res.redirect === 'string') {
      if (hop === maxRedirects) {
        throw new Error(`Too many redirects (>${maxRedirects})`);
      }
      const is307Or308 = res.status === 307 || res.status === 308;
      if (res.crossOrigin) {
        currentHeaders = stripCrossOriginAuthHeaders(currentHeaders, options.stripAuthHeaders);
        if (currentMethod !== 'GET' && currentMethod !== 'HEAD') {
          if (is307Or308) {
            throw new Error('Blocked cross-origin 307/308 redirect for non-GET/HEAD request.');
          }
          currentMethod = 'GET';
          currentBody = undefined;
          currentHeaders = stripBodyHeaders(currentHeaders);
        }
      } else if (!is307Or308 && currentMethod !== 'GET' && currentMethod !== 'HEAD') {
        currentMethod = 'GET';
        currentBody = undefined;
        currentHeaders = stripBodyHeaders(currentHeaders);
      }
      currentUrl = res.redirect;
      continue;
    }

    const finalRes =
      /** @type {{ status: number, contentType: string, headers: Record<string, string>, etag?: string, body: Buffer }} */ (
        res
      );
    return {
      finalUrl: targetUrl.toString(),
      status: finalRes.status,
      contentType: finalRes.contentType,
      headers: finalRes.headers,
      ...(finalRes.etag ? { etag: finalRes.etag } : {}),
      body: finalRes.body,
    };
  }

  throw new Error(`Too many redirects (>${maxRedirects})`);
}

/**
 * Streaming variant of {@link pinnedFetch} sharing SSRF validation, DNS pinning,
 * blocked local ports, IMDS blocking, and cross-origin auth header stripping.
 * Supports streaming request bodies (`Readable` / `AsyncIterable`) and incremental
 * `maxBytes`-bounded response consumption via `onResponseStream(meta, readable)`.
 *
 * @template [T=any]
 * @param {string} rawUrl
 * @param {{
 *   method?: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS',
 *   body?: string | Buffer | import('node:stream').Readable | AsyncIterable<Uint8Array | Buffer>,
 *   maxBytes?: number,
 *   timeoutMs?: number,
 *   maxRedirects?: number,
 *   headers?: Record<string, string>,
 *   lookupFn?: typeof lookup,
 *   signal?: AbortSignal,
 *   allowPrivate?: boolean,
 *   blockedLocalPorts?: Set<number> | (() => Set<number>),
 *   blockMetadataIps?: boolean,
 *   stripAuthHeaders?: string[],
 *   onResponseStream?: (
 *     meta: {
 *       finalUrl: string,
 *       status: number,
 *       contentType: string,
 *       headers: Record<string, string>,
 *       contentLength: number | null,
 *     },
 *     readable: AsyncIterable<Buffer>,
 *   ) => Promise<T>,
 * }} [options]
 * @returns {Promise<{
 *   finalUrl: string,
 *   status: number,
 *   contentType: string,
 *   headers: Record<string, string>,
 *   bytes: number,
 *   result?: T,
 *   body?: Buffer,
 * }>}
 */
export async function pinnedFetchStream(rawUrl, options = {}) {
  const rawMethod = options.method === undefined ? 'GET' : String(options.method).trim().toUpperCase();
  if (!VALID_PINNED_METHODS.has(rawMethod)) {
    throw new Error(`Unsupported HTTP method: ${rawMethod}`);
  }
  const method = /** @type {'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS'} */ (rawMethod);
  const isStreamingBody =
    options.body !== undefined &&
    typeof options.body !== 'string' &&
    !Buffer.isBuffer(options.body) &&
    typeof (/** @type {any} */ (options.body)?.[Symbol.asyncIterator]) === 'function';

  let currentMethod = method;
  /** @type {typeof options.body} */
  let currentBody = options.body;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const isReadMethod = method === 'GET' || method === 'HEAD';
  const maxRedirects = options.maxRedirects ?? (isReadMethod ? DEFAULT_MAX_REDIRECTS : 0);
  let currentHeaders = { ...(options.headers ?? {}) };

  let currentUrl = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (options.signal?.aborted) {
      throw new Error('Request cancelled.');
    }
    const remainingBeforeDns = deadline - Date.now();
    if (remainingBeforeDns <= 0) {
      throw new Error(`Request timed out after ${timeoutMs}ms`);
    }
    const check = await validateOutboundUrl(currentUrl, {
      lookupFn: options.lookupFn,
      allowPrivate: options.allowPrivate,
      blockedLocalPorts: options.blockedLocalPorts,
      blockMetadataIps: options.blockMetadataIps,
    });
    if (!check.ok) {
      throw new Error(check.reason);
    }
    const targetUrl = check.url;

    /** @type {Error | null} */
    let lastIpErr = null;
    /** @type {{ redirect: string, status: number, crossOrigin: boolean } | null} */
    let redirectInfo = null;

    for (const pinned of check.resolvedIps) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Request timed out after ${timeoutMs}ms`);
      }
      const pool = getPinnedPool(targetUrl, pinned);
      const ac = new AbortController();
      const onAbort = () => ac.abort(new Error('Request cancelled.'));
      options.signal?.addEventListener('abort', onAbort, { once: true });
      const deadlineTimer = setTimeout(() => {
        ac.abort(new Error(`Request timed out after ${timeoutMs}ms`));
      }, remaining);

      try {
        const res = await pool.request({
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method: currentMethod,
          headers: currentHeaders,
          ...(currentBody !== undefined && currentMethod !== 'GET' && currentMethod !== 'HEAD'
            ? { body: /** @type {any} */ (currentBody) }
            : {}),
          headersTimeout: remaining,
          bodyTimeout: remaining,
          signal: ac.signal,
        });

        const status = res.statusCode ?? 0;
        const rawLocation = res.headers.location;
        const location = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;
        if (status >= 300 && status < 400 && location) {
          try {
            await res.body?.dump?.({ limit: 16_384 });
          } catch {
            // ignore bounded drain errors on redirects
          }
          const nextUrl = new URL(location, targetUrl);
          redirectInfo = { redirect: nextUrl.toString(), status, crossOrigin: nextUrl.origin !== targetUrl.origin };
          lastIpErr = null;
          break;
        }

        const filteredHeaders = filterResponseHeaders(res.headers);
        const contentType = filteredHeaders['content-type'] ?? '';
        const contentLength = parseContentLength(filteredHeaders['content-length'] ?? null);
        if (contentLength !== null && contentLength > maxBytes) {
          ac.abort(new Error(`Response exceeded ${maxBytes} byte limit`));
          try {
            await res.body?.dump?.({ limit: 16_384 });
          } catch {
            // ignore
          }
          throw new Error(`Response exceeded ${maxBytes} byte limit`);
        }

        let totalBytes = 0;
        /** @returns {AsyncGenerator<Buffer>} */
        async function* boundedStream() {
          for await (const chunk of res.body) {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.length;
            if (totalBytes > maxBytes) {
              ac.abort(new Error(`Response exceeded ${maxBytes} byte limit`));
              throw new Error(`Response exceeded ${maxBytes} byte limit`);
            }
            yield buf;
          }
        }

        if (options.onResponseStream) {
          let result;
          /** @type {unknown} */
          let streamErr;
          let streamThrew = false;
          try {
            result = await options.onResponseStream(
              {
                finalUrl: targetUrl.toString(),
                status,
                contentType,
                headers: filteredHeaders,
                contentLength,
              },
              boundedStream()
            );
          } catch (err) {
            streamThrew = true;
            streamErr = err;
            throw err;
          } finally {
            if (res.body && !res.body.destroyed) {
              if (streamThrew) {
                ac.abort(streamErr);
              } else {
                ac.abort();
              }
              res.body.destroy?.();
            }
          }
          return {
            finalUrl: targetUrl.toString(),
            status,
            contentType,
            headers: filteredHeaders,
            bytes: totalBytes,
            result,
          };
        }

        /** @type {Buffer[]} */
        const chunks = [];
        for await (const buf of boundedStream()) {
          chunks.push(buf);
        }
        return {
          finalUrl: targetUrl.toString(),
          status,
          contentType,
          headers: filteredHeaders,
          bytes: totalBytes,
          body: Buffer.concat(chunks),
        };
      } catch (err) {
        const mapped =
          ac.signal.aborted && ac.signal.reason instanceof Error
            ? ac.signal.reason
            : err instanceof Error
              ? err
              : new Error(String(err));
        lastIpErr = mapped;
        const code = /** @type {{ code?: string }} */ (mapped).code;
        const isConnectErr = typeof code === 'string' && CONNECT_ERROR_CODES.has(code);
        if (isConnectErr) {
          evictDnsCache(targetUrl.hostname);
        }
        if (!isConnectErr || isStreamingBody || options.signal?.aborted) {
          break;
        }
      } finally {
        clearTimeout(deadlineTimer);
        options.signal?.removeEventListener('abort', onAbort);
      }
    }

    if (lastIpErr) {
      throw lastIpErr;
    }

    if (redirectInfo) {
      if (hop === maxRedirects) {
        throw new Error(`Too many redirects (>${maxRedirects})`);
      }
      const is307Or308 = redirectInfo.status === 307 || redirectInfo.status === 308;
      if (isStreamingBody && is307Or308) {
        throw new Error('Blocked 307/308 redirect for streaming request body.');
      }
      if (redirectInfo.crossOrigin) {
        currentHeaders = stripCrossOriginAuthHeaders(currentHeaders, options.stripAuthHeaders);
        if (currentMethod !== 'GET' && currentMethod !== 'HEAD') {
          if (is307Or308) {
            throw new Error('Blocked cross-origin 307/308 redirect for non-GET/HEAD request.');
          }
          currentMethod = 'GET';
          currentBody = undefined;
          currentHeaders = stripBodyHeaders(currentHeaders);
        }
      } else if (!is307Or308 && currentMethod !== 'GET' && currentMethod !== 'HEAD') {
        currentMethod = 'GET';
        currentBody = undefined;
        currentHeaders = stripBodyHeaders(currentHeaders);
      }
      currentUrl = redirectInfo.redirect;
      continue;
    }
  }

  throw new Error(`Too many redirects (>${maxRedirects})`);
}

/**
 * Extracts a single string header value from a Node/undici header map.
 *
 * @param {Record<string, string | string[] | undefined>} headers
 * @param {string} name
 * @returns {string | null}
 */
function readHeaderValue(headers, name) {
  const raw = headers[name];
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed || null;
}

/**
 * Parses a non-negative integer `Content-Length` header value.
 *
 * @param {string | null} raw
 * @returns {number | null}
 */
function parseContentLength(raw) {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}

/**
 * Parses total byte size from an HTTP `Content-Range` header (e.g. `bytes 0-0/12345`).
 *
 * @param {string | null} raw
 * @returns {number | null}
 */
function parseContentRangeTotal(raw) {
  if (!raw) return null;
  const match = /^bytes\s+\d+-\d+\/(\d+)$/i.exec(raw);
  if (!match) return null;
  const total = Number(match[1]);
  return Number.isSafeInteger(total) && total >= 0 ? total : null;
}

/**
 * Strips sensitive authentication headers when following a cross-origin redirect.
 *
 * @param {Record<string, string>} headers
 * @param {string[]} [extraHeaderNames]
 * @returns {Record<string, string>}
 */
function stripCrossOriginAuthHeaders(headers, extraHeaderNames) {
  const extra = new Set((extraHeaderNames ?? []).map((h) => String(h).trim().toLowerCase()).filter(Boolean));
  /** @type {Record<string, string>} */
  const stripped = {};
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === 'authorization' || lower === 'cookie' || lower === 'proxy-authorization' || extra.has(lower))
      continue;
    stripped[k] = v;
  }
  return stripped;
}

/**
 * Strips request body framing headers when a redirect rewrites a non-GET/HEAD request to `GET`.
 *
 * @param {Record<string, string>} headers
 * @returns {Record<string, string>}
 */
function stripBodyHeaders(headers) {
  /** @type {Record<string, string>} */
  const stripped = {};
  for (const [k, v] of Object.entries(headers)) {
    if (BODY_HEADERS_ON_GET_REWRITE.has(k.toLowerCase())) continue;
    stripped[k] = v;
  }
  return stripped;
}

/**
 * @typedef {Object} PinnedProbeResult
 * @property {string} finalUrl
 * @property {number} status
 * @property {string} contentType
 * @property {string | null} contentDisposition
 * @property {number | null} contentLength
 * @property {string | null} acceptRanges
 * @property {string | null} etag
 * @property {string | null} lastModified
 */

/**
 * @typedef {(
 *   targetUrl: URL,
 *   pinned: { address: string, family: number },
 *   opts: { method: 'HEAD' | 'GET', headers: Record<string, string>, timeoutMs: number, signal: AbortSignal }
 * ) => Promise<{
 *   statusCode?: number,
 *   headers: Record<string, string | string[] | undefined>,
 *   body: { dump?: () => Promise<unknown>, destroy?: () => void }
 * }>} PinnedProbeRequestFn
 */

/**
 * Executes a single IP-pinned `HEAD` or `GET` (Range) probe request without buffering body bytes.
 *
 * @param {URL} targetUrl
 * @param {{ address: string, family: number }} pinned
 * @param {'HEAD' | 'GET'} method
 * @param {Record<string, string>} headers
 * @param {number} timeoutMs
 * @param {AbortSignal} [signal]
 * @param {PinnedProbeRequestFn} [requestFn]
 * @returns {Promise<{ redirect: string, crossOrigin: boolean } | Omit<PinnedProbeResult, 'finalUrl'>>}
 */
async function pinnedHttpProbe(targetUrl, pinned, method, headers, timeoutMs, signal, requestFn) {
  if (signal?.aborted) {
    throw new Error('Request cancelled.');
  }
  const ac = new AbortController();
  const onAbort = () => ac.abort(new Error('Request cancelled.'));
  signal?.addEventListener('abort', onAbort, { once: true });
  const deadlineTimer = setTimeout(() => {
    ac.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    const res = requestFn
      ? await requestFn(targetUrl, pinned, { method, headers, timeoutMs, signal: ac.signal })
      : await getPinnedPool(targetUrl, pinned).request({
          path: `${targetUrl.pathname}${targetUrl.search}`,
          method,
          headers,
          headersTimeout: timeoutMs,
          bodyTimeout: timeoutMs,
          signal: ac.signal,
        });

    const status = res.statusCode ?? 0;
    const rawHeaders = res.headers ?? {};
    const location = readHeaderValue(rawHeaders, 'location');

    if (status >= 300 && status < 400 && location) {
      try {
        res.body?.destroy?.();
      } catch {
        // Ignore stream cleanup errors on redirect.
      }
      const nextUrl = new URL(location, targetUrl);
      return { redirect: nextUrl.toString(), crossOrigin: nextUrl.origin !== targetUrl.origin };
    }

    // Never buffer body bytes during probe (especially if server ignores Range and returns 200 OK).
    try {
      res.body?.destroy?.();
    } catch {
      // Ignore stream destroy errors.
    }

    const contentType = readHeaderValue(rawHeaders, 'content-type') ?? '';
    const contentDisposition = readHeaderValue(rawHeaders, 'content-disposition');
    const contentRange = readHeaderValue(rawHeaders, 'content-range');
    let contentLength = parseContentLength(readHeaderValue(rawHeaders, 'content-length'));
    let acceptRanges = readHeaderValue(rawHeaders, 'accept-ranges');

    if (method === 'GET' && status === 206) {
      const rangeTotal = parseContentRangeTotal(contentRange);
      if (rangeTotal !== null) {
        contentLength = rangeTotal;
      }
      if (!acceptRanges) {
        acceptRanges = 'bytes';
      }
    }

    return {
      status,
      contentType,
      contentDisposition,
      contentLength,
      acceptRanges,
      etag: readHeaderValue(rawHeaders, 'etag'),
      lastModified: readHeaderValue(rawHeaders, 'last-modified'),
    };
  } catch (err) {
    if (ac.signal.aborted && ac.signal.reason instanceof Error) {
      throw ac.signal.reason;
    }
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    clearTimeout(deadlineTimer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * Walks IP-pinned redirects for a probe request (`HEAD` or `GET`) with SSRF re-validation on every hop.
 *
 * @param {string} rawUrl
 * @param {'HEAD' | 'GET'} method
 * @param {{
 *   deadline: number,
 *   timeoutMs: number,
 *   maxRedirects: number,
 *   headers: Record<string, string>,
 *   stripAuthHeaders?: string[],
 *   lookupFn?: typeof lookup,
 *   allowPrivate?: boolean,
 *   blockedLocalPorts?: Set<number> | (() => Set<number>),
 *   blockMetadataIps?: boolean,
 *   signal?: AbortSignal,
 *   requestFn?: PinnedProbeRequestFn,
 * }} opts
 * @returns {Promise<{ result: PinnedProbeResult, finalHeaders: Record<string, string> }>}
 */
async function walkPinnedProbe(rawUrl, method, opts) {
  let currentUrl = rawUrl;
  let currentHeaders = { ...opts.headers };

  for (let hop = 0; hop <= opts.maxRedirects; hop++) {
    if (opts.deadline - Date.now() <= 0) {
      throw new Error(`Request timed out after ${opts.timeoutMs}ms`);
    }
    const check = await validateOutboundUrl(currentUrl, {
      lookupFn: opts.lookupFn,
      allowPrivate: opts.allowPrivate,
      blockedLocalPorts: opts.blockedLocalPorts,
      blockMetadataIps: opts.blockMetadataIps,
    });
    if (!check.ok) {
      throw new Error(check.reason);
    }
    const targetUrl = check.url;
    /** @type {Awaited<ReturnType<typeof pinnedHttpProbe>> | undefined} */
    let res;
    /** @type {Error | null} */
    let lastIpErr = null;
    for (const pinned of check.resolvedIps) {
      const remaining = opts.deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Request timed out after ${opts.timeoutMs}ms`);
      }
      try {
        res = await pinnedHttpProbe(targetUrl, pinned, method, currentHeaders, remaining, opts.signal, opts.requestFn);
        lastIpErr = null;
        break;
      } catch (err) {
        lastIpErr = err instanceof Error ? err : new Error(String(err));
        const code = /** @type {{ code?: string }} */ (lastIpErr).code;
        const isConnectErr = typeof code === 'string' && CONNECT_ERROR_CODES.has(code);
        if (!isConnectErr || opts.signal?.aborted) {
          break;
        }
      }
    }
    if (lastIpErr || !res) {
      evictDnsCache(targetUrl.hostname);
      throw lastIpErr ?? new Error('Connection failed');
    }

    if ('redirect' in res && typeof res.redirect === 'string') {
      if (hop === opts.maxRedirects) {
        throw new Error(`Too many redirects (>${opts.maxRedirects})`);
      }
      if (res.crossOrigin) {
        currentHeaders = stripCrossOriginAuthHeaders(currentHeaders, opts.stripAuthHeaders);
      }
      currentUrl = res.redirect;
      continue;
    }

    const probe = /** @type {Omit<PinnedProbeResult, 'finalUrl'>} */ (res);
    return {
      result: {
        finalUrl: targetUrl.toString(),
        ...probe,
      },
      finalHeaders: currentHeaders,
    };
  }

  throw new Error(`Too many redirects (>${opts.maxRedirects})`);
}

/**
 * Performs an SSRF-safe, IP-pinned HTTP(S) `HEAD` probe (re-validating every redirect hop
 * and stripping auth headers on cross-origin hops), automatically falling back to an IP-pinned
 * `GET` with `Range: bytes=0-0` when `HEAD` returns `405`/`501` or omits `Content-Length`.
 * Immediately destroys the response stream without buffering body bytes.
 *
 * @param {string} rawUrl
 * @param {{
 *   timeoutMs?: number,
 *   maxRedirects?: number,
 *   headers?: Record<string, string>,
 *   stripAuthHeaders?: string[],
 *   lookupFn?: typeof lookup,
 *   allowPrivate?: boolean,
 *   blockedLocalPorts?: Set<number> | (() => Set<number>),
 *   blockMetadataIps?: boolean,
 *   signal?: AbortSignal,
 *   requestFn?: PinnedProbeRequestFn,
 * }} [options]
 * @returns {Promise<PinnedProbeResult>}
 */
export async function pinnedProbe(rawUrl, options = {}) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const baseHeaders = { ...(options.headers ?? {}) };

  const head = await walkPinnedProbe(rawUrl, 'HEAD', {
    deadline,
    timeoutMs,
    maxRedirects,
    headers: baseHeaders,
    stripAuthHeaders: options.stripAuthHeaders,
    lookupFn: options.lookupFn,
    allowPrivate: options.allowPrivate,
    blockedLocalPorts: options.blockedLocalPorts,
    blockMetadataIps: options.blockMetadataIps,
    signal: options.signal,
    requestFn: options.requestFn,
  });

  const needsRangeFallback =
    head.result.status === 405 ||
    head.result.status === 501 ||
    (head.result.status >= 200 && head.result.status < 300 && head.result.contentLength === null);

  if (!needsRangeFallback || deadline - Date.now() <= 0) {
    return head.result;
  }

  // Fail closed on SSRF, redirect, DNS, network, cancellation, or timeout errors during GET Range fallback.
  const rangeHeaders = { ...head.finalHeaders, range: 'bytes=0-0' };
  const rangeProbe = await walkPinnedProbe(head.result.finalUrl, 'GET', {
    deadline,
    timeoutMs,
    maxRedirects,
    headers: rangeHeaders,
    stripAuthHeaders: options.stripAuthHeaders,
    lookupFn: options.lookupFn,
    allowPrivate: options.allowPrivate,
    blockedLocalPorts: options.blockedLocalPorts,
    blockMetadataIps: options.blockMetadataIps,
    signal: options.signal,
    requestFn: options.requestFn,
  });

  if (rangeProbe.result.status >= 200 && rangeProbe.result.status < 300) {
    return {
      finalUrl: rangeProbe.result.finalUrl,
      status: rangeProbe.result.status,
      contentType: rangeProbe.result.contentType || head.result.contentType,
      contentDisposition: rangeProbe.result.contentDisposition ?? head.result.contentDisposition,
      contentLength: rangeProbe.result.contentLength ?? head.result.contentLength,
      acceptRanges: rangeProbe.result.acceptRanges ?? head.result.acceptRanges,
      etag: rangeProbe.result.etag ?? head.result.etag,
      lastModified: rangeProbe.result.lastModified ?? head.result.lastModified,
    };
  }

  return head.result;
}
