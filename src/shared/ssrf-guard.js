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
 * @param {URL} targetUrl
 * @param {{ address: string, family: number }} pinned
 * @param {Record<string, string>} headers
 * @param {number} timeoutMs
 * @param {number} maxBytes
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ redirect: string, crossOrigin: boolean } | { status: number, contentType: string, etag?: string, body: Buffer }>}
 */
function pinnedHttpGet(targetUrl, pinned, headers, timeoutMs, maxBytes, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Request cancelled.'));
      return;
    }
    const mod = targetUrl.protocol === 'https:' ? https : http;
    let settled = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let deadlineTimer = null;
    /** @type {import('node:http').ClientRequest | null} */
    let activeReq = null;
    const onAbort = () => {
      activeReq?.destroy(new Error('Request cancelled.'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const done = (
      /** @type {Error | null} */ err,
      /** @type {{ redirect: string, crossOrigin: boolean } | { status: number, contentType: string, etag?: string, body: Buffer } | null} */ val = null
    ) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = null;
      }
      if (err) reject(err);
      else if (val) resolve(val);
    };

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
          let redirectBytes = 0;
          let redirectSettled = false;
          const finishRedirect = () => {
            if (redirectSettled) return;
            redirectSettled = true;
            try {
              const nextUrl = new URL(location, targetUrl);
              done(null, { redirect: nextUrl.toString(), crossOrigin: nextUrl.origin !== targetUrl.origin });
            } catch (err) {
              done(err instanceof Error ? err : new Error(String(err)));
            }
          };
          incoming.on('data', (chunk) => {
            const len = Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
            redirectBytes += len;
            if (redirectBytes > 64 * 1024 && !redirectSettled) {
              incoming.destroy();
              finishRedirect();
            }
          });
          incoming.once('end', finishRedirect);
          incoming.once('close', finishRedirect);
          incoming.once('error', finishRedirect);
          return;
        }

        /** @type {Buffer[]} */
        const chunks = [];
        let total = 0;
        let aborted = false;
        incoming.on('data', (chunk) => {
          if (aborted || settled) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.length;
          if (total > maxBytes) {
            aborted = true;
            incoming.destroy();
            done(new Error(`Response exceeded ${maxBytes} byte limit`));
            return;
          }
          chunks.push(buf);
        });
        incoming.on('end', () => {
          if (aborted || settled) return;
          const rawEtag = incoming.headers.etag;
          const etag = typeof rawEtag === 'string' && rawEtag.trim() ? rawEtag.trim() : undefined;
          done(null, {
            status,
            contentType: String(incoming.headers['content-type'] || ''),
            ...(etag ? { etag } : {}),
            body: Buffer.concat(chunks),
          });
        });
        incoming.on('error', (err) => done(err instanceof Error ? err : new Error(String(err))));
        incoming.on('close', () => {
          if (!aborted && !settled && !incoming.complete) {
            done(new Error('Response stream closed prematurely'));
          }
        });
      }
    );

    activeReq = req;
    deadlineTimer = setTimeout(() => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    deadlineTimer.unref?.();

    req.on('timeout', () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });
    req.on('error', (err) => done(err instanceof Error ? err : new Error(String(err))));
    req.end();
  });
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
 *   signal?: AbortSignal,
 * }} [options]
 * @returns {Promise<{ finalUrl: string, status: number, contentType: string, etag?: string, body: Buffer }>}
 */
export async function pinnedFetch(rawUrl, options = {}) {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  let currentHeaders = { ...(options.headers ?? {}) };

  let currentUrl = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const remainingBeforeDns = deadline - Date.now();
    if (remainingBeforeDns <= 0) {
      throw new Error(`Request timed out after ${timeoutMs}ms`);
    }
    const check = await validateOutboundUrl(currentUrl, { lookupFn: options.lookupFn });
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
        res = await pinnedHttpGet(targetUrl, pinned, currentHeaders, remaining, maxBytes, options.signal);
        lastIpErr = null;
        break;
      } catch (err) {
        lastIpErr = err instanceof Error ? err : new Error(String(err));
      }
    }
    if (lastIpErr || !res) {
      throw lastIpErr ?? new Error('Connection failed');
    }

    if (res && typeof res === 'object' && 'redirect' in res && typeof res.redirect === 'string') {
      if (hop === maxRedirects) {
        throw new Error(`Too many redirects (>${maxRedirects})`);
      }
      if ('crossOrigin' in res && res.crossOrigin) {
        /** @type {Record<string, string>} */
        const stripped = {};
        for (const [k, v] of Object.entries(currentHeaders)) {
          const lower = k.toLowerCase();
          if (lower === 'authorization' || lower === 'cookie' || lower === 'proxy-authorization') continue;
          stripped[k] = v;
        }
        currentHeaders = stripped;
      }
      currentUrl = res.redirect;
      continue;
    }

    const finalRes = /** @type {{ status: number, contentType: string, etag?: string, body: Buffer }} */ (res);
    return {
      finalUrl: targetUrl.toString(),
      status: finalRes.status,
      contentType: finalRes.contentType,
      ...(finalRes.etag ? { etag: finalRes.etag } : {}),
      body: finalRes.body,
    };
  }

  throw new Error(`Too many redirects (>${maxRedirects})`);
}
