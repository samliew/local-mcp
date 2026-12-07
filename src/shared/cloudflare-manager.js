// @ts-check
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * @typedef {'quick' | 'named'} CloudflareTunnelMode
 */

/**
 * @typedef {Object} CloudflareTunnelStatus
 * @property {boolean} active
 * @property {CloudflareTunnelMode | null} mode
 * @property {string | null} publicUrl
 * @property {string | null} binaryPath
 * @property {number | null} pid
 * @property {string | null} lastError
 */

const TRYCLOUDFLARE_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;

/**
 * Manages a Cloudflare Tunnel (`cloudflared`) child process in either:
 * - Quick Tunnel mode (`--url http://127.0.0.1:<port>` -> ephemeral `https://*.trycloudflare.com`)
 * - Named Tunnel mode (`tunnel run --token <token>` -> persistent custom hostname)
 */
export class CloudflareManager {
  /**
   * @param {{
   *   proxyPort: number,
   *   binDir?: string,
   *   cloudflaredBin?: string,
   *   spawnFn?: typeof spawn,
   *   startupTimeoutMs?: number,
   * }} options
   */
  constructor(options) {
    this.proxyPort = options.proxyPort;
    this.binDir = options.binDir ?? '';
    this.cloudflaredBin = options.cloudflaredBin ?? 'cloudflared';
    this._spawn = options.spawnFn ?? spawn;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 20_000;
    /** @type {import('node:child_process').ChildProcess | null} */
    this._child = null;
    /** @type {CloudflareTunnelMode | null} */
    this._mode = null;
    /** @type {string | null} */
    this._publicUrl = null;
    /** @type {string | null} */
    this._lastError = null;
  }

  /**
   * Resolves the `cloudflared` binary path, checking `~/.local-mcp/bin/` first,
   * then explicit `PATH` directories (excluding `.` / `process.cwd()` on Windows to prevent CWD hijacking).
   *
   * @returns {string}
   */
  resolveBinary() {
    const exeName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    if (this.binDir) {
      const localBin = path.join(this.binDir, exeName);
      if (existsSync(localBin)) {
        return localBin;
      }
    }
    if (path.isAbsolute(this.cloudflaredBin)) {
      return this.cloudflaredBin;
    }
    const cwd = path.resolve(process.cwd()).toLowerCase();
    const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const dir of pathDirs) {
      const trimmed = dir.trim();
      if (!trimmed || trimmed === '.') continue;
      if (process.platform === 'win32' && path.resolve(trimmed).toLowerCase() === cwd) continue;
      const candidate = path.join(trimmed, exeName);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
    return this.cloudflaredBin;
  }

  /**
   * Returns current Cloudflare tunnel status.
   *
   * @returns {CloudflareTunnelStatus}
   */
  getStatus() {
    return {
      active: Boolean(this._child && !this._child.killed && this._child.exitCode === null),
      mode: this._mode,
      publicUrl: this._publicUrl,
      binaryPath: this.resolveBinary(),
      pid: this._child?.pid ?? null,
      lastError: this._lastError,
    };
  }

  /**
   * Starts a Cloudflare Quick Tunnel pointing to `http://127.0.0.1:<proxyPort>`.
   * Resolves once the `https://*.trycloudflare.com` URL is emitted on stderr/stdout.
   *
   * @returns {Promise<CloudflareTunnelStatus>}
   */
  async startQuickTunnel() {
    await this.stop();
    this._mode = 'quick';
    this._publicUrl = null;
    this._lastError = null;

    const bin = this.resolveBinary();
    const args = ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${this.proxyPort}`];

    return new Promise((resolve, reject) => {
      let settled = false;
      const child = this._spawn(bin, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this._child = child;

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this._lastError = 'Timed out waiting for Cloudflare Quick Tunnel URL.';
        void this.stop();
        reject(new Error(this._lastError));
      }, this.startupTimeoutMs);

      /** @param {Buffer | string} chunk */
      const onChunk = (chunk) => {
        const text = String(chunk);
        const match = TRYCLOUDFLARE_URL_RE.exec(text);
        if (match && !settled) {
          settled = true;
          clearTimeout(timer);
          this._publicUrl = match[0];
          resolve(this.getStatus());
        }
      };

      child.stdout?.on('data', onChunk);
      child.stderr?.on('data', onChunk);

      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this._lastError = `Failed to launch cloudflared: ${err.message}`;
        this._child = null;
        reject(new Error(this._lastError));
      });

      child.once('exit', (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this._lastError = `cloudflared exited before tunnel became ready (code=${code ?? 'null'}).`;
          this._child = null;
          reject(new Error(this._lastError));
        } else {
          this._child = null;
        }
      });
    });
  }

  /**
   * Starts a Cloudflare Named Tunnel using a connector token.
   *
   * @param {string} tunnelToken
   * @param {string | null} [publicHostname]
   * @returns {Promise<CloudflareTunnelStatus>}
   */
  async startNamedTunnel(tunnelToken, publicHostname = null) {
    if (!tunnelToken || !tunnelToken.trim()) {
      throw new Error('Cloudflare Named Tunnel requires a non-empty tunnel token.');
    }
    await this.stop();
    this._mode = 'named';
    this._publicUrl = publicHostname
      ? `https://${publicHostname.replace(/^https?:\/\//i, '').replace(/\/+$/, '')}`
      : null;
    this._lastError = null;

    const bin = this.resolveBinary();
    const args = ['tunnel', '--no-autoupdate', 'run'];

    return new Promise((resolve, reject) => {
      let settled = false;
      const child = this._spawn(bin, args, {
        shell: false,
        windowsHide: true,
        env: { ...process.env, TUNNEL_TOKEN: tunnelToken.trim() },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this._child = child;

      const readyTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          resolve(this.getStatus());
        }
      }, 1_500);

      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        this._lastError = `Failed to launch cloudflared: ${err.message}`;
        this._child = null;
        reject(new Error(this._lastError));
      });

      child.once('exit', (code) => {
        if (!settled) {
          settled = true;
          clearTimeout(readyTimer);
          this._lastError = `cloudflared named tunnel exited immediately (code=${code ?? 'null'}).`;
          this._child = null;
          reject(new Error(this._lastError));
        } else {
          this._child = null;
        }
      });
    });
  }

  /**
   * Stops any running `cloudflared` child process cleanly.
   *
   * @returns {Promise<void>}
   */
  async stop() {
    const child = this._child;
    this._child = null;
    this._publicUrl = null;
    this._mode = null;
    if (!child || child.exitCode !== null) return;
    await new Promise((resolve) => {
      let resolved = false;
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore.
        }
        done();
      }, 2_000);
      killTimer.unref?.();
      function done() {
        if (resolved) return;
        resolved = true;
        clearTimeout(killTimer);
        resolve(undefined);
      }
      child.once('exit', done);
      try {
        child.kill('SIGTERM');
      } catch {
        done();
      }
    });
  }
}
