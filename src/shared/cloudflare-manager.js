// @ts-check
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { killProcessTree } from './force-stop.js';
import { buildScrubbedEnv } from './preset-runner.js';
import { processRegistry } from './process-registry.js';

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
   *   fetchFn?: typeof fetch,
   *   startupTimeoutMs?: number,
   * }} options
   */
  constructor(options) {
    this.proxyPort = options.proxyPort;
    this.binDir = options.binDir ?? '';
    this.cloudflaredBin = options.cloudflaredBin ?? 'cloudflared';
    this._spawn = options.spawnFn ?? spawn;
    this._hasCustomSpawn = Boolean(options.spawnFn);
    this._fetch = options.fetchFn ?? fetch;
    this.startupTimeoutMs = options.startupTimeoutMs ?? 20_000;
    /** @type {import('node:child_process').ChildProcess | null} */
    this._child = null;
    /** @type {CloudflareTunnelMode | null} */
    this._mode = null;
    /** @type {string | null} */
    this._publicUrl = null;
    /** @type {string | null} */
    this._lastError = null;
    /** @type {Promise<void> | null} */
    this._stopPromise = null;
    /** @type {Promise<string> | null} */
    this._downloadPromise = null;
    this._startGen = 0;
    /** @type {((code: number | null) => void) | null} */
    this._onExit = null;
  }

  /**
   * Registers a callback invoked when the active `cloudflared` child exits.
   *
   * @param {((code: number | null) => void) | null} fn
   */
  setOnExit(fn) {
    this._onExit = typeof fn === 'function' ? fn : null;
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
   * Ensures `cloudflared` is available on disk, downloading the official release
   * binary into `binDir` on first use (or replacing it when `force` is true).
   *
   * @param {{ force?: boolean }} [opts]
   * @returns {Promise<string>}
   */
  async ensureBinary(opts = {}) {
    const force = opts?.force === true;
    const resolved = this.resolveBinary();
    if ((!force && path.isAbsolute(resolved) && existsSync(resolved)) || !this.binDir || this._hasCustomSpawn) {
      return resolved;
    }

    const assetMap = /** @type {Record<string, string>} */ ({
      'win32:x64': 'cloudflared-windows-amd64.exe',
      'win32:ia32': 'cloudflared-windows-386.exe',
      'linux:x64': 'cloudflared-linux-amd64',
      'linux:arm64': 'cloudflared-linux-arm64',
      'linux:arm': 'cloudflared-linux-arm',
    });
    const asset = assetMap[`${process.platform}:${process.arch}`];
    if (!asset) {
      throw new Error(
        `cloudflared binary not found in PATH or "${this.binDir}". Install cloudflared manually (e.g. brew install cloudflared).`
      );
    }

    if (this._downloadPromise) {
      return this._downloadPromise;
    }

    const exeName = process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
    const destPath = path.join(this.binDir, exeName);
    const tmpPath = `${destPath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
    const releaseMetaUrl = 'https://api.github.com/repos/cloudflare/cloudflared/releases/latest';
    const fallbackUrl = `https://github.com/cloudflare/cloudflared/releases/latest/download/${asset}`;

    this._downloadPromise = (async () => {
      try {
        await mkdir(this.binDir, { recursive: true });
        const metaRes = await this._fetch(releaseMetaUrl, {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'local-mcp' },
          redirect: 'follow',
          signal: AbortSignal.timeout(30_000),
        });
        if (!metaRes.ok) {
          throw new Error(
            `Failed to fetch cloudflared release metadata (${metaRes.status} ${metaRes.statusText}) from ${releaseMetaUrl}`
          );
        }
        const metaJson =
          /** @type {{ body?: string, assets?: Array<{ name?: string, browser_download_url?: string }> }} */ (
            await metaRes.json()
          );
        const releaseBody = typeof metaJson?.body === 'string' ? metaJson.body : '';
        const escapedAsset = asset.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const shaRe = new RegExp(
          `(?:${escapedAsset}[^0-9a-f\\n]*(?:sha256[:=]\\s*)?([0-9a-f]{64})|([0-9a-f]{64})\\s+\\*?${escapedAsset})`,
          'i'
        );
        const shaMatch = shaRe.exec(releaseBody);
        const expectedSha256 = (shaMatch?.[1] || shaMatch?.[2] || '').toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(expectedSha256)) {
          throw new Error(`Missing SHA-256 checksum for ${asset} in cloudflared release metadata.`);
        }

        const matchedAsset = Array.isArray(metaJson?.assets)
          ? metaJson.assets.find((a) => a && a.name === asset && typeof a.browser_download_url === 'string')
          : undefined;
        const url = matchedAsset?.browser_download_url || fallbackUrl;
        if (!url.startsWith('https://github.com/cloudflare/cloudflared/releases/')) {
          throw new Error(`Refusing to download cloudflared from untrusted URL: ${url}`);
        }
        const res = await this._fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(60_000) });
        if (!res.ok) {
          throw new Error(`Failed to download cloudflared (${res.status} ${res.statusText}) from ${url}`);
        }
        const maxBytes = 120 * 1024 * 1024;
        const contentLen = Number(res.headers?.get?.('content-length') || 0);
        if (contentLen > maxBytes) {
          throw new Error(`cloudflared binary exceeds maximum allowed size (${contentLen} bytes).`);
        }
        /** @type {Buffer} */
        let buf;
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader();
          /** @type {Buffer[]} */
          const chunks = [];
          let totalBytes = 0;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              const chunkBuf = Buffer.from(value);
              totalBytes += chunkBuf.byteLength;
              if (totalBytes > maxBytes) {
                await reader.cancel().catch(() => {});
                throw new Error(`cloudflared binary exceeds maximum allowed size (${totalBytes} bytes).`);
              }
              chunks.push(chunkBuf);
            }
          } finally {
            reader.releaseLock?.();
          }
          buf = Buffer.concat(chunks, totalBytes);
        } else {
          buf = Buffer.from(await res.arrayBuffer());
          if (buf.byteLength > maxBytes) {
            throw new Error(`cloudflared binary exceeds maximum allowed size (${buf.byteLength} bytes).`);
          }
        }
        const actualSha256 = crypto.createHash('sha256').update(buf).digest('hex').toLowerCase();
        if (actualSha256 !== expectedSha256) {
          throw new Error(`SHA-256 checksum mismatch for ${asset}: expected ${expectedSha256}, got ${actualSha256}`);
        }
        await writeFile(tmpPath, buf);
        if (process.platform !== 'win32') {
          await chmod(tmpPath, 0o755);
        }
        await rename(tmpPath, destPath);
        return destPath;
      } catch (err) {
        await unlink(tmpPath).catch(() => {});
        throw err;
      } finally {
        this._downloadPromise = null;
      }
    })();

    return this._downloadPromise;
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
    const gen = ++this._startGen;
    await this.stop({ _preserveGen: true });
    if (gen !== this._startGen) {
      throw new Error('Cloudflare Quick Tunnel start was cancelled.');
    }
    this._mode = 'quick';
    this._publicUrl = null;
    this._lastError = null;

    let bin;
    try {
      bin = await this.ensureBinary();
    } catch (err) {
      if (gen === this._startGen) {
        this._mode = null;
        this._lastError = err instanceof Error ? err.message : String(err);
      }
      throw err;
    }
    if (gen !== this._startGen) {
      throw new Error('Cloudflare Quick Tunnel start was cancelled.');
    }
    const args = ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${this.proxyPort}`];

    return new Promise((resolve, reject) => {
      let settled = false;
      const child = this._spawn(bin, args, {
        shell: false,
        windowsHide: true,
        env: buildScrubbedEnv(),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this._child = child;
      processRegistry.registerChild(child, { name: bin, label: 'cloudflared' });

      let rollingOutput = '';
      /** @param {Buffer | string} chunk */
      const onChunk = (chunk) => {
        if (settled) return;
        rollingOutput = (rollingOutput + String(chunk)).slice(-4096);
        const match = TRYCLOUDFLARE_URL_RE.exec(rollingOutput);
        if (match) {
          settled = true;
          clearTimeout(timer);
          cleanupListeners();
          this._publicUrl = match[0];
          resolve(this.getStatus());
        }
      };

      const cleanupListeners = () => {
        child.stdout?.off('data', onChunk);
        child.stderr?.off('data', onChunk);
        // Drain stdout/stderr so cloudflared cannot block on a full OS pipe buffer.
        if (typeof child.stdout?.resume === 'function') child.stdout.resume();
        if (typeof child.stderr?.resume === 'function') child.stderr.resume();
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        this._lastError = 'Timed out waiting for Cloudflare Quick Tunnel URL.';
        void this.stop()
          .catch(() => {})
          .finally(() => {
            reject(new Error(this._lastError ?? 'Timed out waiting for Cloudflare Quick Tunnel URL.'));
          });
      }, this.startupTimeoutMs);

      child.stdout?.on('data', onChunk);
      child.stderr?.on('data', onChunk);

      child.once('error', (err) => {
        if (this._child === child) this._child = null;
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupListeners();
        this._lastError = `Failed to launch cloudflared: ${err.message}`;
        reject(new Error(this._lastError));
      });

      child.once('exit', (code) => {
        if (this._child === child) {
          this._child = null;
          this._publicUrl = null;
          this._onExit?.(code);
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          cleanupListeners();
          this._lastError = `cloudflared exited before tunnel became ready (code=${code ?? 'null'}).`;
          reject(new Error(this._lastError));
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
    /** @type {string | null} */
    let validatedPublicUrl = null;
    if (publicHostname) {
      const cleanedHost = publicHostname
        .replace(/^https?:\/\//i, '')
        .replace(/\/+$/, '')
        .trim();
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(cleanedHost)) {
        throw new Error(`Invalid Cloudflare public hostname: "${publicHostname}"`);
      }
      validatedPublicUrl = `https://${cleanedHost}`;
    }
    const gen = ++this._startGen;
    await this.stop({ _preserveGen: true });
    if (gen !== this._startGen) {
      throw new Error('Cloudflare Named Tunnel start was cancelled.');
    }
    this._mode = 'named';
    this._publicUrl = validatedPublicUrl;
    this._lastError = null;

    let bin;
    try {
      bin = await this.ensureBinary();
    } catch (err) {
      if (gen === this._startGen) {
        this._mode = null;
        this._publicUrl = null;
        this._lastError = err instanceof Error ? err.message : String(err);
      }
      throw err;
    }
    if (gen !== this._startGen) {
      throw new Error('Cloudflare Named Tunnel start was cancelled.');
    }
    const args = ['tunnel', '--no-autoupdate', 'run'];

    return new Promise((resolve, reject) => {
      let settled = false;
      let rollingErr = '';
      const child = this._spawn(bin, args, {
        shell: false,
        windowsHide: true,
        env: { ...buildScrubbedEnv(), TUNNEL_TOKEN: tunnelToken.trim() },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      this._child = child;
      processRegistry.registerChild(child, { name: bin, label: 'cloudflared' });

      const onStderr = (/** @type {Buffer | string} */ chunk) => {
        rollingErr = (rollingErr + String(chunk)).slice(-2048);
        if (!settled && /registered tunnel connection|connection registered/i.test(rollingErr)) {
          settled = true;
          clearTimeout(readyTimer);
          child.stderr?.off('data', onStderr);
          child.stderr?.resume?.();
          resolve(this.getStatus());
        } else if (!settled && /failed to parse|invalid tunnel token|unauthorized|err\s+failed/i.test(rollingErr)) {
          settled = true;
          clearTimeout(readyTimer);
          child.stderr?.off('data', onStderr);
          const safeErr = tunnelToken ? rollingErr.split(tunnelToken).join('[REDACTED]') : rollingErr;
          this._lastError = `cloudflared named tunnel failed: ${safeErr.trim().slice(0, 300)}`;
          void this.stop().catch(() => {});
          reject(new Error(this._lastError));
        }
      };
      child.stderr?.on('data', onStderr);

      const readyTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.stderr?.off('data', onStderr);
          this._lastError = 'Timed out waiting for cloudflared named tunnel to register.';
          void this.stop().catch(() => {});
          reject(new Error(this._lastError));
        }
      }, 20_000);

      child.once('error', (err) => {
        if (this._child === child) this._child = null;
        if (settled) return;
        settled = true;
        clearTimeout(readyTimer);
        child.stderr?.off('data', onStderr);
        this._lastError = `Failed to launch cloudflared: ${err.message}`;
        reject(new Error(this._lastError));
      });

      child.once('exit', (code) => {
        if (this._child === child) {
          this._child = null;
          this._publicUrl = null;
          this._onExit?.(code);
        }
        if (!settled) {
          settled = true;
          clearTimeout(readyTimer);
          child.stderr?.off('data', onStderr);
          const safeRolling = tunnelToken ? rollingErr.split(tunnelToken).join('[REDACTED]') : rollingErr;
          const detail = safeRolling.trim() ? `: ${safeRolling.trim().slice(0, 200)}` : '';
          this._lastError = `cloudflared named tunnel exited immediately (code=${code ?? 'null'})${detail}.`;
          reject(new Error(this._lastError));
        }
      });
    });
  }

  /**
   * Regenerates the active Cloudflare Quick Tunnel by cleanly stopping the current
   * `cloudflared` process and starting a fresh quick tunnel.
   *
   * @returns {Promise<CloudflareTunnelStatus>}
   */
  async regenerate() {
    await this.stop();
    return this.startQuickTunnel();
  }

  /**
   * Stops any running `cloudflared` child process cleanly, serialized via `_stopPromise`.
   *
   * @param {number | { graceMs?: number, _preserveGen?: boolean }} [graceMsOrOpts]
   * @returns {Promise<void>}
   */
  async stop(graceMsOrOpts = 3_000) {
    const graceMs = typeof graceMsOrOpts === 'number' ? graceMsOrOpts : (graceMsOrOpts?.graceMs ?? 3_000);
    const preserveGen = typeof graceMsOrOpts === 'object' && Boolean(graceMsOrOpts?._preserveGen);
    if (!preserveGen) {
      this._startGen += 1;
    }
    if (this._stopPromise) {
      return this._stopPromise;
    }
    const child = this._child;
    this._publicUrl = null;
    this._mode = null;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      this._child = null;
      return;
    }
    this._stopPromise = new Promise((resolve) => {
      let resolved = false;
      const done = () => {
        if (resolved) return;
        resolved = true;
        clearTimeout(killTimer);
        if (this._child === child) this._child = null;
        resolve(undefined);
      };
      const killTimer = setTimeout(() => {
        if (typeof child.pid === 'number') {
          void killProcessTree(child.pid).finally(done);
        } else {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore.
          }
          done();
        }
      }, graceMs);
      child.once('exit', done);
      try {
        child.kill('SIGTERM');
      } catch {
        done();
      }
    }).finally(() => {
      this._stopPromise = null;
    });
    return this._stopPromise;
  }
}
