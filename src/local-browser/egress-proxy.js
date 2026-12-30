// @ts-check
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { isPrivateIpAddress, matchesDomainPattern, resolveAndValidatePublicHost } from './policy-engine.js';

/**
 * Checks whether a hostname is explicitly local/internal.
 * @param {string} rawHost
 * @returns {boolean}
 */
function isInternalHostname(rawHost) {
  const host = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  return (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.ts.net')
  );
}

/**
 * Checks host against optional domain blocklist/allowlist.
 * @param {string} rawHost
 * @param {{ blockedDomains?: string[], allowedDomains?: string[] }} [policy]
 * @returns {string | null}
 */
function checkHostDomainRules(rawHost, policy) {
  if (!policy) return null;
  const host = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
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
 * Resolves and validates a target host once, returning a pinned IP address to dial directly.
 * Prevents DNS-rebinding TOCTOU SSRF between validation and socket connect.
 *
 * @param {string} rawHost
 * @param {{ lookupFn?: import('./policy-engine.js').DnsLookupFn, policy?: { blockedDomains?: string[], allowedDomains?: string[] } }} opts
 * @returns {Promise<{ address: string, family: number }>}
 */
async function resolvePinnedTarget(rawHost, opts) {
  const host = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (isInternalHostname(host)) {
    throw new Error(`Blocked SSRF/internal target "${host || rawHost}".`);
  }
  const domainBlock = checkHostDomainRules(host, opts.policy);
  if (domainBlock) {
    throw new Error(domainBlock);
  }
  if (net.isIP(host) !== 0) {
    if (isPrivateIpAddress(host)) {
      throw new Error(`Blocked SSRF/private IP target "${host}".`);
    }
    return { address: host, family: net.isIP(host) };
  }
  return resolveAndValidatePublicHost(host, opts.lookupFn);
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
 * Lightweight ephemeral loopback HTTP/CONNECT forward proxy for Chromium egress IP pinning.
 * Binds strictly to `127.0.0.1` and dials the validated IP directly.
 *
 * @param {{
 *   lookupFn?: import('./policy-engine.js').DnsLookupFn,
 *   getPolicy?: () => { blockedDomains?: string[], allowedDomains?: string[] } | null | undefined,
 *   connectTimeoutMs?: number,
 * }} [options]
 * @returns {Promise<{ url: string, port: number, close: () => Promise<void> }>}
 */
export async function startEgressProxy(options = {}) {
  const connectTimeoutMs = options.connectTimeoutMs ?? 10_000;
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
    let pinned;
    try {
      pinned = await resolvePinnedTarget(parsed.hostname, {
        lookupFn: options.lookupFn,
        policy: options.getPolicy?.() ?? undefined,
      });
    } catch (err) {
      res.writeHead(403, { 'content-type': 'text/plain' });
      res.end(err instanceof Error ? err.message : 'Forbidden');
      return;
    }

    const forwardHeaders = { ...req.headers };
    delete forwardHeaders['proxy-connection'];
    delete forwardHeaders['proxy-authorization'];
    if (!forwardHeaders.host) {
      forwardHeaders.host = parsed.host;
    }

    const requester = parsed.protocol === 'https:' ? https.request : http.request;
    const upstreamReq = requester(
      {
        host: pinned.address,
        family: pinned.family,
        port: targetPort,
        method: req.method,
        path: `${parsed.pathname}${parsed.search}`,
        headers: forwardHeaders,
        timeout: connectTimeoutMs,
        ...(parsed.protocol === 'https:' ? { servername: parsed.hostname } : {}),
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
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
    req.pipe(upstreamReq);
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

    let pinned;
    try {
      pinned = await resolvePinnedTarget(authority.host, {
        lookupFn: options.lookupFn,
        policy: options.getPolicy?.() ?? undefined,
      });
    } catch (err) {
      const msg = (err instanceof Error ? err.message : 'Forbidden').replace(/[\r\n]/g, ' ');
      netClient.write(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\n\r\n${msg}`);
      netClient.destroy();
      return;
    }

    let connected = false;
    const upstream = net.connect({
      host: pinned.address,
      family: pinned.family,
      port: authority.port,
    });
    sockets.add(upstream);
    upstream.setTimeout(connectTimeoutMs);
    upstream.on('timeout', () => {
      upstream.destroy(new Error('Upstream CONNECT timeout'));
    });
    upstream.on('close', () => sockets.delete(upstream));
    upstream.on('error', () => {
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
    netClient.on('close', () => upstream.destroy());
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
