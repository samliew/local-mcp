// @ts-check
import crypto from 'node:crypto';
import net from 'node:net';

export const MAX_CONCURRENT_TUNNELS = 10;
const DEFAULT_IDLE_TIMEOUT_MS = 15 * 60_000;
const MIN_IDLE_TIMEOUT_MS = 1_000;
const MAX_IDLE_TIMEOUT_MS = 4 * 60 * 60_000;

/**
 * @typedef {Object} ActiveSshTunnel
 * @property {string} tunnelId
 * @property {string} hostId
 * @property {string} hostName
 * @property {'127.0.0.1'} localHost
 * @property {number} localPort
 * @property {string} remoteHost
 * @property {number} remotePort
 * @property {string} createdAt
 * @property {number} lastActivityAt
 * @property {number} idleTimeoutMs
 * @property {number} bytesIn
 * @property {number} bytesOut
 * @property {net.Server} server
 * @property {Set<net.Socket>} sockets
 * @property {ReturnType<typeof setInterval>} idleTimer
 */

/**
 * Manages strictly loopback-only (`127.0.0.1`) local port-forwarding SSH tunnels
 * with concurrency caps, idle-timeout auto-close, and clean daemon shutdown teardown.
 */
export class SshTunnelManager {
  /**
   * @param {{
   *   maxTunnels?: number,
   *   forwardFactory?: (opts: { hostId: string, remoteHost: string, remotePort: number, clientSocket: net.Socket }) => Promise<import('node:stream').Duplex>,
   * }} [options]
   */
  constructor(options = {}) {
    this.maxTunnels = options.maxTunnels ?? MAX_CONCURRENT_TUNNELS;
    this._forwardFactory = options.forwardFactory ?? null;
    /** @type {Map<string, ActiveSshTunnel>} */
    this._tunnels = new Map();
  }

  /**
   * Opens a strictly loopback-bound (`127.0.0.1`) TCP listener forwarding to `remoteHost:remotePort`.
   *
   * @param {{
   *   hostId: string,
   *   hostName: string,
   *   remoteHost?: string,
   *   remotePort: number,
   *   localPort?: number,
   *   localHost?: string,
   *   idleTimeoutMs?: number,
   * }} opts
   */
  async openTunnel(opts) {
    if (opts.localHost && opts.localHost !== '127.0.0.1') {
      throw new Error(`SSH tunnels may only bind to 127.0.0.1 (refused "${opts.localHost}").`);
    }
    if (this._tunnels.size >= this.maxTunnels) {
      throw new Error(`Maximum concurrent SSH tunnels reached (${this.maxTunnels}).`);
    }
    const remoteHost = String(opts.remoteHost || '127.0.0.1').trim();
    if (!remoteHost || /[\r\n\0\s]/.test(remoteHost)) {
      throw new Error('Invalid remoteHost.');
    }
    const remotePort = Math.floor(Number(opts.remotePort));
    if (!Number.isFinite(remotePort) || remotePort < 1 || remotePort > 65535) {
      throw new Error('remotePort must be an integer between 1 and 65535.');
    }
    const requestedLocalPort = opts.localPort === undefined ? 0 : Math.floor(Number(opts.localPort));
    if (!Number.isFinite(requestedLocalPort) || requestedLocalPort < 0 || requestedLocalPort > 65535) {
      throw new Error('localPort must be an integer between 0 and 65535.');
    }
    const idleTimeoutMs = Math.min(
      MAX_IDLE_TIMEOUT_MS,
      Math.max(MIN_IDLE_TIMEOUT_MS, Math.floor(Number(opts.idleTimeoutMs) || DEFAULT_IDLE_TIMEOUT_MS))
    );

    const tunnelId = `tun_${crypto.randomBytes(6).toString('hex')}`;
    /** @type {Set<net.Socket>} */
    const sockets = new Set();

    /** @type {ActiveSshTunnel | null} */
    let record = null;

    const server = net.createServer((clientSocket) => {
      sockets.add(clientSocket);
      if (record) record.lastActivityAt = Date.now();
      clientSocket.on('close', () => sockets.delete(clientSocket));

      if (!this._forwardFactory) {
        clientSocket.destroy(new Error('SSH tunnel forwarding backend is not configured.'));
        return;
      }

      void this._forwardFactory({
        hostId: opts.hostId,
        remoteHost,
        remotePort,
        clientSocket,
      })
        .then((remoteStream) => {
          if (clientSocket.destroyed) {
            try {
              remoteStream?.destroy?.();
            } catch {
              // Ignore destroy errors.
            }
            return;
          }
          clientSocket.on('data', (chunk) => {
            if (record) {
              record.bytesOut += chunk.length;
              record.lastActivityAt = Date.now();
            }
          });
          remoteStream.on('data', (chunk) => {
            if (record) {
              record.bytesIn += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(String(chunk));
              record.lastActivityAt = Date.now();
            }
          });
          clientSocket.pipe(remoteStream);
          remoteStream.pipe(clientSocket);
          const teardown = () => {
            clientSocket.destroy();
            remoteStream.destroy();
          };
          clientSocket.on('error', teardown);
          remoteStream.on('error', teardown);
          clientSocket.on('close', () => remoteStream.destroy());
          remoteStream.on('close', () => clientSocket.destroy());
        })
        .catch(() => {
          clientSocket.destroy();
        });
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(requestedLocalPort, '127.0.0.1', () => {
        server.off('error', reject);
        resolve(undefined);
      });
    });

    const addr = server.address();
    const localPort = addr && typeof addr === 'object' ? addr.port : requestedLocalPort;
    const now = Date.now();
    const idleTimer = setInterval(
      () => {
        if (record && Date.now() - record.lastActivityAt >= record.idleTimeoutMs && sockets.size === 0) {
          void this.closeTunnel(tunnelId);
        }
      },
      Math.min(5_000, Math.max(250, Math.floor(idleTimeoutMs / 2)))
    );
    idleTimer.unref?.();

    record = {
      tunnelId,
      hostId: opts.hostId,
      hostName: opts.hostName,
      localHost: '127.0.0.1',
      localPort,
      remoteHost,
      remotePort,
      createdAt: new Date(now).toISOString(),
      lastActivityAt: now,
      idleTimeoutMs,
      bytesIn: 0,
      bytesOut: 0,
      server,
      sockets,
      idleTimer,
    };
    this._tunnels.set(tunnelId, record);

    return {
      tunnelId,
      hostId: record.hostId,
      host: record.hostName,
      localHost: record.localHost,
      localPort: record.localPort,
      remoteHost: record.remoteHost,
      remotePort: record.remotePort,
      createdAt: record.createdAt,
      idleTimeoutMs: record.idleTimeoutMs,
    };
  }

  /**
   * Lists all currently active tunnels with byte counters and age.
   */
  listTunnels() {
    const now = Date.now();
    return [...this._tunnels.values()].map((t) => ({
      tunnelId: t.tunnelId,
      hostId: t.hostId,
      host: t.hostName,
      localHost: t.localHost,
      localPort: t.localPort,
      remoteHost: t.remoteHost,
      remotePort: t.remotePort,
      createdAt: t.createdAt,
      ageMs: Math.max(0, now - Date.parse(t.createdAt)),
      activeConnections: t.sockets.size,
      bytesIn: t.bytesIn,
      bytesOut: t.bytesOut,
    }));
  }

  /**
   * Closes a single tunnel by ID.
   *
   * @param {string} tunnelId
   * @returns {Promise<boolean>}
   */
  async closeTunnel(tunnelId) {
    const rec = this._tunnels.get(tunnelId);
    if (!rec) return false;
    this._tunnels.delete(tunnelId);
    clearInterval(rec.idleTimer);
    for (const sock of rec.sockets) {
      sock.destroy();
    }
    rec.sockets.clear();
    await new Promise((resolve) => {
      rec.server.close(() => resolve(undefined));
    });
    return true;
  }

  /**
   * Closes all active tunnels cleanly on service shutdown.
   */
  async closeAll() {
    const ids = [...this._tunnels.keys()];
    await Promise.all(ids.map((id) => this.closeTunnel(id)));
  }
}
