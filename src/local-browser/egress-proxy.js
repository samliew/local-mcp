// @ts-check
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import { getDefaultDataDir } from '../shared/runtime-info.js';
import { validateOutboundUrl } from '../shared/ssrf-guard.js';
import { matchesDomainPattern } from './policy-engine.js';

/**
 * Compact built-in domain blocklist of common ad, analytics, and tracking hosts.
 * Loaded once at module initialization for O(1) hostname suffix matching.
 */
export const BUILTIN_AD_TRACKER_DOMAINS = Object.freeze([
  'doubleclick.net',
  'googlesyndication.com',
  'googleadservices.com',
  'googletagmanager.com',
  'google-analytics.com',
  'analytics.google.com',
  'adservice.google.com',
  'connect.facebook.net',
  'pixel.facebook.com',
  'ads-twitter.com',
  'analytics.tiktok.com',
  'bat.bing.com',
  'scorecardresearch.com',
  'quantserve.com',
  'taboola.com',
  'outbrain.com',
  'criteo.com',
  'criteo.net',
  'pubmatic.com',
  'rubiconproject.com',
  'adnxs.com',
  'openx.net',
  'casalemedia.com',
  'moatads.com',
  'hotjar.com',
  'fullstory.com',
  'clarity.ms',
  'mixpanel.com',
  'segment.io',
  'segment.com',
  'amplitude.com',
  'bugsnag.com',
  'sentry.io',
  'newrelic.com',
  'nr-data.net',
  'amazon-adsystem.com',
  'adsrvr.org',
  'advertising.com',
  'yieldmo.com',
  'media.net',
]);

/**
 * Resource types blocked when `blockHeavyResourcesInTextMode` is enabled during text-only runs.
 */
export const HEAVY_RESOURCE_TYPES = new Set(['image', 'media', 'font']);

const HEAVY_EXTENSION_RE =
  /\.(?:png|jpe?g|gif|webp|avif|bmp|ico|svg|mp4|webm|m4v|mov|avi|mp3|wav|ogg|flac|woff2?|ttf|otf|eot)(?:[?#]|$)/i;

/**
 * Normalizes a hostname for O(1) suffix-set lookups.
 *
 * @param {string} rawHost
 * @returns {string}
 */
function normalizeHostname(rawHost) {
  return String(rawHost || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
}

/**
 * Parses an EasyList/Adblock-style domain list into normalized hostnames.
 * Supports `||domain.com^`, `||sub.domain.com^$third-party`, and bare `domain.com` lines.
 * Ignores comments (`!`), headers (`[...]`), exception rules (`@@...`), and cosmetic rules (`##`).
 *
 * @param {string} content
 * @returns {string[]}
 */
export function parseEasyListDomains(content) {
  if (typeof content !== 'string' || !content) return [];
  /** @type {string[]} */
  const out = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('!') || line.startsWith('[') || line.startsWith('@@')) continue;
    if (line.includes('##') || line.includes('#@#') || line.includes('#?#')) continue;
    let candidate = line;
    if (candidate.startsWith('||')) {
      candidate = candidate.slice(2);
    }
    const sepIdx = candidate.search(/[\^/$:?#]/);
    if (sepIdx !== -1) {
      candidate = candidate.slice(0, sepIdx);
    }
    candidate = normalizeHostname(candidate).replace(/^\*\./, '');
    if (!candidate || !candidate.includes('.') || /[\s*]/.test(candidate)) continue;
    out.push(candidate);
  }
  return out;
}

/** @type {Set<string>} */
const DEFAULT_AD_TRACKER_SET = new Set(BUILTIN_AD_TRACKER_DOMAINS);

/**
 * Builds the ad/tracker hostname `Set`, merging the built-in list with an optional
 * user-supplied EasyList-style file under `~/.local-mcp/` (or `extraFilePath`).
 *
 * @param {string | null} [extraFilePath]
 * @returns {Set<string>}
 */
export function loadAdTrackerBlocklist(extraFilePath = path.join(getDefaultDataDir(), 'adblock-domains.txt')) {
  const combined = new Set(DEFAULT_AD_TRACKER_SET);
  if (typeof extraFilePath === 'string' && extraFilePath.trim()) {
    try {
      if (existsSync(extraFilePath)) {
        const content = readFileSync(extraFilePath, 'utf8');
        for (const host of parseEasyListDomains(content)) {
          combined.add(host);
        }
      }
    } catch {
      // Ignore unreadable optional user blocklist file.
    }
  }
  return combined;
}

/**
 * O(labels) / O(1)-per-label hostname suffix check against a `Set<string>` blocklist.
 *
 * @param {string} rawHost
 * @param {Set<string>} domainSet
 * @returns {boolean}
 */
export function isDomainInSet(rawHost, domainSet) {
  let host = normalizeHostname(rawHost);
  if (!host || domainSet.size === 0) return false;
  while (host) {
    if (domainSet.has(host)) return true;
    const dot = host.indexOf('.');
    if (dot === -1) break;
    host = host.slice(dot + 1);
  }
  return false;
}

/**
 * Returns `true` when a request targets a heavy resource type (`image`, `media`, `font`)
 * via `resourceType`, `Sec-Fetch-Dest`, or file extension.
 *
 * @param {string} rawUrl
 * @param {http.IncomingHttpHeaders} [headers]
 * @param {string | null} [resourceType]
 * @returns {boolean}
 */
export function isHeavyResourceRequest(rawUrl, headers = {}, resourceType = null) {
  const explicitType = typeof resourceType === 'string' ? resourceType.trim().toLowerCase() : '';
  if (explicitType && HEAVY_RESOURCE_TYPES.has(explicitType)) return true;
  const fetchDest = typeof headers['sec-fetch-dest'] === 'string' ? headers['sec-fetch-dest'].trim().toLowerCase() : '';
  if (fetchDest === 'image' || fetchDest === 'font' || fetchDest === 'video' || fetchDest === 'audio') {
    return true;
  }
  return HEAVY_EXTENSION_RE.test(String(rawUrl || ''));
}

/**
 * Extracts the normalized hostname of an optional `Referer` / `Origin` header for bypass matching.
 *
 * @param {http.IncomingHttpHeaders} [headers]
 * @returns {string | null}
 */
function extractInitiatorHost(headers) {
  if (!headers) return null;
  for (const raw of [headers.origin, headers.referer]) {
    if (typeof raw !== 'string' || !raw.trim() || raw.trim() === 'null') continue;
    try {
      const u = new URL(raw.trim());
      if (u.hostname) return normalizeHostname(u.hostname);
    } catch {
      // Ignore malformed Origin/Referer header.
    }
  }
  return null;
}

/**
 * Checks host against optional domain blocklist/allowlist.
 * @param {string} rawHost
 * @param {{ blockedDomains?: string[], allowedDomains?: string[] }} [policy]
 * @returns {string | null}
 */
function checkHostDomainRules(rawHost, policy) {
  if (!policy) return null;
  const host = normalizeHostname(rawHost);
  if (Array.isArray(policy.blockedDomains)) {
    for (const pat of policy.blockedDomains) {
      if (matchesDomainPattern(host, pat)) {
        return `Domain "${host}" matches blocked domain rule "${pat}".`;
      }
    }
  }
  if (Array.isArray(policy.allowedDomains) && policy.allowedDomains.length > 0) {
    const allowed = policy.allowedDomains.some((pat) => matchesDomainPattern(host, pat));
    if (!allowed) {
      return `Domain "${host}" is not in the configured allowedDomains allowlist.`;
    }
  }
  return null;
}

/**
 * @typedef {Object} EgressRequestPolicy
 * @property {string[]} [blockedDomains]
 * @property {string[]} [allowedDomains]
 * @property {boolean} [blockAdsAndTrackers]
 * @property {boolean} [blockHeavyResourcesInTextMode]
 * @property {string[]} [adBlockBypassDomains]
 */

/**
 * @typedef {Object} EgressBlockedStats
 * @property {number} totalBlocked
 * @property {number} ssrfBlocked
 * @property {number} domainBlocked
 * @property {number} adTrackerBlocked
 * @property {number} heavyResourceBlocked
 */

/**
 * Single-pass egress request policy evaluator:
 * 1. Always runs `validateOutboundUrl()` FIRST (SSRF cannot be bypassed by `adBlockBypassDomains`).
 * 2. Enforces explicit `blockedDomains` / `allowedDomains`.
 * 3. Applies optional `blockAdsAndTrackers` using O(1)-per-label `Set` suffix matching (respecting `adBlockBypassDomains`).
 * 4. Applies optional `blockHeavyResourcesInTextMode` (`image`, `media`, `font`).
 *
 * @param {{
 *   url: string,
 *   headers?: http.IncomingHttpHeaders,
 *   resourceType?: string | null,
 *   policy?: EgressRequestPolicy | null,
 *   blocklist?: Set<string>,
 *   textMode?: boolean,
 *   lookupFn?: import('./policy-engine.js').DnsLookupFn,
 * }} input
 * @returns {Promise<
 *   | { allowed: true, url: URL, resolvedIps: Array<{ address: string, family: number }> }
 *   | { allowed: false, category: 'ssrf' | 'domain' | 'ad_tracker' | 'heavy_resource', reason: string }
 * >}
 */
export async function evaluateEgressRequestPolicy(input) {
  const { url, headers = {}, resourceType = null, policy = null, blocklist = DEFAULT_AD_TRACKER_SET } = input;
  const ssrf = await validateOutboundUrl(url, {
    allowPrivate: false,
    ...(input.lookupFn
      ? {
          lookupFn: /** @type {NonNullable<Parameters<typeof validateOutboundUrl>[1]>['lookupFn']} */ (
            (/** @type {string} */ host) => /** @type {Function} */ (input.lookupFn)(host)
          ),
        }
      : {}),
  });
  if (!ssrf.ok) {
    return { allowed: false, category: 'ssrf', reason: ssrf.reason };
  }

  const host = normalizeHostname(ssrf.url.hostname);
  const domainBlock = checkHostDomainRules(host, policy ?? undefined);
  if (domainBlock) {
    return { allowed: false, category: 'domain', reason: domainBlock };
  }

  const bypassDomains = Array.isArray(policy?.adBlockBypassDomains) ? policy.adBlockBypassDomains : [];
  const initiatorHost = extractInitiatorHost(headers);
  const matchesBypassRule = (/** @type {string} */ candidate, /** @type {string} */ pat) => {
    const cleanPat = normalizeHostname(pat).replace(/^\*\./, '');
    if (!cleanPat) return false;
    return matchesDomainPattern(candidate, pat) || candidate === cleanPat || candidate.endsWith(`.${cleanPat}`);
  };
  const isBypassed =
    bypassDomains.length > 0 &&
    bypassDomains.some(
      (pat) => matchesBypassRule(host, pat) || (initiatorHost ? matchesBypassRule(initiatorHost, pat) : false)
    );

  if (policy?.blockAdsAndTrackers && !isBypassed && isDomainInSet(host, blocklist)) {
    return {
      allowed: false,
      category: 'ad_tracker',
      reason: `Blocked ad/tracker domain "${host}".`,
    };
  }

  const effectiveTextMode = Boolean(input.textMode || headers['x-lmcp-text-mode'] === '1');
  if (
    policy?.blockHeavyResourcesInTextMode &&
    effectiveTextMode &&
    isHeavyResourceRequest(url, headers, resourceType)
  ) {
    return {
      allowed: false,
      category: 'heavy_resource',
      reason: `Blocked heavy resource in text mode: "${host}".`,
    };
  }

  return { allowed: true, url: ssrf.url, resolvedIps: ssrf.resolvedIps };
}

/**
 * Parses a CONNECT authority (`host:port` or `[ipv6]:port`).
 * @param {string} authority
 * @returns {{ host: string, port: number } | null}
 */
function parseConnectAuthority(authority) {
  const raw = String(authority || '').trim();
  if (!raw) return null;
  if (raw.startsWith('[')) {
    const closeIdx = raw.indexOf(']');
    if (closeIdx === -1) return null;
    const host = raw.slice(1, closeIdx);
    const rest = raw.slice(closeIdx + 1);
    const port = rest.startsWith(':') ? Number(rest.slice(1)) : 443;
    if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
    return { host, port };
  }
  const colonIdx = raw.lastIndexOf(':');
  if (colonIdx === -1) return { host: raw, port: 443 };
  const host = raw.slice(0, colonIdx);
  const port = Number(raw.slice(colonIdx + 1));
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

/**
 * Lightweight ephemeral loopback HTTP/CONNECT forward proxy for Chromium egress IP pinning
 * and opt-in network-layer ad/tracker & heavy-resource filtering.
 * Binds strictly to `127.0.0.1` and dials the validated IP directly.
 *
 * @param {{
 *   lookupFn?: import('./policy-engine.js').DnsLookupFn,
 *   getPolicy?: () => EgressRequestPolicy | null | undefined,
 *   connectTimeoutMs?: number,
 *   adBlockListPath?: string | null,
 *   blocklist?: Set<string>,
 *   isTextMode?: () => boolean,
 * }} [options]
 * @returns {Promise<{ url: string, port: number, getStats: () => EgressBlockedStats, resetStats: () => void, close: () => Promise<void> }>}
 */
export async function startEgressProxy(options = {}) {
  const connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
  const blocklist = options.blocklist ?? loadAdTrackerBlocklist(options.adBlockListPath);
  /** @type {EgressBlockedStats} */
  const stats = {
    totalBlocked: 0,
    ssrfBlocked: 0,
    domainBlocked: 0,
    adTrackerBlocked: 0,
    heavyResourceBlocked: 0,
  };
  /** @param {'ssrf' | 'domain' | 'ad_tracker' | 'heavy_resource'} category */
  const recordBlocked = (category) => {
    stats.totalBlocked += 1;
    if (category === 'ssrf') stats.ssrfBlocked += 1;
    else if (category === 'domain') stats.domainBlocked += 1;
    else if (category === 'ad_tracker') stats.adTrackerBlocked += 1;
    else if (category === 'heavy_resource') stats.heavyResourceBlocked += 1;
  };
  /** @type {Set<import('node:net').Socket>} */
  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    const reqUrl = String(req.url || '');
    /** @type {URL} */
    let parsed;
    try {
      parsed = new URL(reqUrl);
    } catch {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('Bad Request: expected absolute proxy URL');
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end(`Forbidden scheme: ${parsed.protocol}`);
      return;
    }
    const targetPort = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
    const verdict = await evaluateEgressRequestPolicy({
      url: reqUrl,
      headers: req.headers,
      policy: options.getPolicy?.() ?? undefined,
      blocklist,
      textMode: Boolean(options.isTextMode?.()),
      lookupFn: options.lookupFn,
    });
    if (!verdict.allowed) {
      recordBlocked(verdict.category);
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end(verdict.reason);
      return;
    }
    const candidates = verdict.resolvedIps.slice(0, 4);
    if (candidates.length === 0) {
      recordBlocked('ssrf');
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end('Blocked SSRF: no resolved public IP.');
      return;
    }

    const HOP_BY_HOP = new Set([
      'connection',
      'keep-alive',
      'proxy-authenticate',
      'proxy-authorization',
      'proxy-connection',
      'te',
      'trailer',
      'transfer-encoding',
      'upgrade',
    ]);
    /** @param {Record<string, string | string[] | undefined>} rawHeaders */
    const stripHopByHop = (rawHeaders) => {
      /** @type {Record<string, string | string[] | undefined>} */
      const out = {};
      const connVal = Array.isArray(rawHeaders.connection)
        ? rawHeaders.connection.join(',')
        : String(rawHeaders.connection || '');
      const extraHop = new Set(
        connVal
          .split(',')
          .map((h) => h.trim().toLowerCase())
          .filter(Boolean)
      );
      for (const [k, v] of Object.entries(rawHeaders)) {
        const lower = k.toLowerCase();
        if (HOP_BY_HOP.has(lower) || extraHop.has(lower)) continue;
        out[k] = v;
      }
      return out;
    };

    const forwardHeaders = stripHopByHop(req.headers);
    if (!forwardHeaders.host) {
      forwardHeaders.host = parsed.host;
    }

    const isIdempotent = ['GET', 'HEAD', 'OPTIONS'].includes(String(req.method || 'GET').toUpperCase());
    const requester = parsed.protocol === 'https:' ? https.request : http.request;
    const deadlineAt = Date.now() + connectTimeoutMs;
    /** @param {number} idx */
    const attemptHttp = (idx) => {
      const pinned = candidates[idx];
      const remainingMs = Math.max(500, deadlineAt - Date.now());
      const upstreamReq = requester(
        {
          host: pinned.address,
          family: pinned.family,
          port: targetPort,
          method: req.method,
          path: `${parsed.pathname}${parsed.search}`,
          headers: forwardHeaders,
          timeout: remainingMs,
          ...(parsed.protocol === 'https:' ? { servername: parsed.hostname } : {}),
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode || 502, stripHopByHop(upstreamRes.headers));
          res.on('close', () => {
            if (!upstreamRes.destroyed) upstreamRes.destroy();
          });
          upstreamRes.pipe(res);
        }
      );
      upstreamReq.on('timeout', () => {
        upstreamReq.destroy(new Error('Upstream request timed out'));
      });
      upstreamReq.on('error', (err) => {
        const code = /** @type {NodeJS.ErrnoException} */ (err)?.code || '';
        const canRetry =
          isIdempotent &&
          !res.headersSent &&
          idx + 1 < candidates.length &&
          Date.now() < deadlineAt &&
          ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT'].includes(code);
        if (canRetry) {
          attemptHttp(idx + 1);
          return;
        }
        if (!res.headersSent) {
          res.writeHead(502, { 'content-type': 'text/plain' });
          res.end(`Bad Gateway: ${err.message}`);
        } else {
          res.destroy();
        }
      });
      req.on('aborted', () => {
        upstreamReq.destroy();
      });
      if (isIdempotent) {
        upstreamReq.end();
      } else {
        req.pipe(upstreamReq);
      }
    };
    attemptHttp(0);
  });

  server.on('connect', async (req, clientSocket, head) => {
    const netClient = /** @type {import('node:net').Socket} */ (clientSocket);
    sockets.add(netClient);
    netClient.on('close', () => sockets.delete(netClient));
    netClient.on('error', () => {
      /* ignore client disconnect errors */
    });

    const authority = parseConnectAuthority(req.url || '');
    if (!authority) {
      netClient.write('HTTP/1.1 400 Bad Request\r\n\r\n');
      netClient.destroy();
      return;
    }

    const formattedHost = net.isIPv6(authority.host) ? `[${authority.host}]` : authority.host;
    const verdict = await evaluateEgressRequestPolicy({
      url: `https://${formattedHost}:${authority.port}/`,
      headers: req.headers,
      policy: options.getPolicy?.() ?? undefined,
      blocklist,
      textMode: Boolean(options.isTextMode?.()),
      lookupFn: options.lookupFn,
    });
    if (!verdict.allowed) {
      recordBlocked(verdict.category);
      const msg = verdict.reason.replace(/[\r\n]/g, ' ');
      netClient.write(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\n${msg}`);
      netClient.destroy();
      return;
    }
    const candidates = verdict.resolvedIps.slice(0, 4);
    if (candidates.length === 0) {
      recordBlocked('ssrf');
      netClient.write('HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nBlocked SSRF: no resolved public IP.');
      netClient.destroy();
      return;
    }

    const connectDeadline = Date.now() + connectTimeoutMs;
    /** @type {import('node:net').Socket | null} */
    let activeUpstream = null;
    netClient.on('close', () => activeUpstream?.destroy());
    /** @param {number} idx */
    const attemptConnect = (idx) => {
      const pinned = candidates[idx];
      let connected = false;
      const upstream = net.connect({
        host: pinned.address,
        family: pinned.family,
        port: authority.port,
      });
      activeUpstream = upstream;
      sockets.add(upstream);
      upstream.setTimeout(Math.max(500, connectDeadline - Date.now()));
      upstream.on('timeout', () => {
        upstream.destroy(new Error('Upstream CONNECT timeout'));
      });
      upstream.on('close', () => sockets.delete(upstream));
      upstream.on('error', (err) => {
        const code = /** @type {NodeJS.ErrnoException} */ (err)?.code || '';
        if (
          !connected &&
          !netClient.destroyed &&
          idx + 1 < candidates.length &&
          Date.now() < connectDeadline &&
          ['ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ETIMEDOUT'].includes(code)
        ) {
          attemptConnect(idx + 1);
          return;
        }
        if (!netClient.destroyed) {
          if (!connected) {
            netClient.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
          }
          netClient.destroy();
        }
      });
      upstream.on('connect', () => {
        upstream.setTimeout(0);
        if (netClient.destroyed) {
          upstream.destroy();
          return;
        }
        connected = true;
        netClient.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length > 0) {
          upstream.write(head);
        }
        upstream.pipe(netClient);
        netClient.pipe(upstream);
      });
    };
    attemptConnect(0);
  });

  server.on('connection', (sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve(undefined);
    });
  });

  const addr = server.address();
  const port = addr && typeof addr === 'object' ? addr.port : 0;
  const url = `http://127.0.0.1:${port}`;

  let closed = false;
  return {
    url,
    port,
    getStats() {
      return { ...stats };
    },
    resetStats() {
      stats.totalBlocked = 0;
      stats.ssrfBlocked = 0;
      stats.domainBlocked = 0;
      stats.adTrackerBlocked = 0;
      stats.heavyResourceBlocked = 0;
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const sock of sockets) {
        sock.destroy();
      }
      sockets.clear();
      await new Promise((resolve) => server.close(() => resolve(undefined)));
    },
  };
}
