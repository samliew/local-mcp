// @ts-check
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { promisify } from 'node:util';
import { redactToken } from './token-store.js';

const execFileAsync = promisify(execFile);

/**
 * @typedef {'stopped' | 'starting' | 'running' | 'crashed'} PlaywrightStatus
 */

/**
 * @typedef {Object} PlaywrightLogLine
 * @property {string} timestamp
 * @property {'stdout' | 'stderr' | 'system'} stream
 * @property {string} text
 */

/**
 * @typedef {Object} PlaywrightManagerOptions
 * @property {number} port
 * @property {import('./config.js').BrowserMode} browserMode
 * @property {string} profileDir
 * @property {boolean} headless
 * @property {boolean} sharedBrowserContext
 * @property {number} startupTimeoutMs
 * @property {string | null} playwrightCmd
 * @property {string[]} playwrightExtraArgs
 * @property {() => string} [getActiveToken]
 */

/**
 * Quotes a single Windows cmd.exe argument safely and rejects control characters.
 *
 * @param {string} arg
 * @returns {string}
 */
export function quoteWindowsCmdArg(arg) {
  if (/[\r\n\0]/.test(arg)) {
    throw new Error('Playwright CLI arguments must not contain newline or NUL characters.');
  }
  if (/^[A-Za-z0-9_./:@=-]+$/.test(arg)) {
    return arg;
  }
  // Escape trailing backslashes before quotes and double internal quotes; neutralize % env expansion.
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1').replace(/%/g, '%%');
  return `"${escaped}"`;
}

/**
 * Locates npm's `npx-cli.js` beside the running Node.js binary so Windows can spawn Node directly
 * (`shell: false`) without invoking `cmd.exe`.
 *
 * @param {string} [execPath]
 * @returns {string | null}
 */
export function resolveNpxCliScript(execPath = process.execPath) {
  const candidate = path.join(path.dirname(execPath), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  return existsSync(candidate) ? candidate : null;
}

/**
 * Builds validated CLI arguments for `@playwright/mcp`.
 * Always binds strictly to `127.0.0.1` and blocks unsafe host/allowed-hosts overrides.
 *
 * @param {Pick<PlaywrightManagerOptions, 'port' | 'browserMode' | 'profileDir' | 'headless' | 'sharedBrowserContext' | 'playwrightExtraArgs'>} options
 * @returns {string[]}
 */
export function buildPlaywrightArgs(options) {
  /** @type {string[]} */
  const args = ['--port', String(options.port), '--host', '127.0.0.1'];

  if (options.browserMode === 'extension') {
    args.push('--extension');
  } else if (options.browserMode === 'isolated') {
    args.push('--isolated');
  } else {
    args.push('--user-data-dir', options.profileDir);
  }

  if (options.headless) {
    args.push('--headless');
  }
  if (options.sharedBrowserContext) {
    args.push('--shared-browser-context');
  }

  for (let i = 0; i < options.playwrightExtraArgs.length; i++) {
    const token = options.playwrightExtraArgs[i];
    if (/[\r\n\0]/.test(token)) {
      throw new Error('Extra Playwright arguments must not contain newline or NUL characters.');
    }
    if (token === '--host' || token.startsWith('--host=')) {
      throw new Error('Overriding --host in extra Playwright args is forbidden; loopback 127.0.0.1 is mandatory.');
    }
    if (
      token === '--allowed-hosts=*' ||
      (token === '--allowed-hosts' && options.playwrightExtraArgs[i + 1] === '*')
    ) {
      throw new Error('Passing --allowed-hosts "*" is forbidden; the reverse proxy rewrites Host safely.');
    }
    args.push(token);
  }

  return args;
}

/**
 * Checks whether a loopback TCP port is already accepting connections.
 *
 * @param {number} port
 * @returns {Promise<boolean>}
 */
function isLoopbackPortOpen(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let done = false;
    /** @param {boolean} result */
    const finish = (result) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(300);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

/**
 * Polls `127.0.0.1:<port>` until a TCP connection succeeds, the process exits, or timeout expires.
 *
 * @param {number} port
 * @param {number} timeoutMs
 * @param {() => boolean} hasExited
 * @returns {Promise<void>}
 */
function waitForLoopbackPort(port, timeoutMs, hasExited) {
  const deadline = Date.now() + timeoutMs;

  return new Promise((resolve, reject) => {
    const attempt = () => {
      if (hasExited()) {
        reject(new Error('Playwright MCP process exited before listening on loopback port.'));
        return;
      }
      if (Date.now() > deadline) {
        reject(new Error(`Timed out after ${timeoutMs}ms waiting for Playwright MCP on 127.0.0.1:${port}.`));
        return;
      }

      const socket = net.createConnection({ host: '127.0.0.1', port });
      let settled = false;
      socket.setTimeout(500);
      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        socket.end();
        resolve(undefined);
      });
      const retry = () => {
        if (settled) return;
        settled = true;
        socket.destroy();
        const timer = setTimeout(attempt, 150);
        timer.unref();
      };
      socket.once('timeout', retry);
      socket.once('error', retry);
    };

    attempt();
  });
}

/**
 * Manages the local `@playwright/mcp` child process bound strictly to `127.0.0.1`.
 */
export class PlaywrightManager extends EventEmitter {
  /**
   * @param {PlaywrightManagerOptions} options
   */
  constructor(options) {
    super();
    this.options = options;
    this._getActiveToken = options.getActiveToken ?? (() => '');
    /** @type {import('node:child_process').ChildProcess | null} */
    this._child = null;
    /** @type {PlaywrightStatus} */
    this._status = 'stopped';
    /** @type {string | null} */
    this._lastError = null;
    /** @type {number | null} */
    this._exitCode = null;
    /** @type {PlaywrightLogLine[]} */
    this._logs = [];
    this._stopping = false;
    /** @type {Promise<void>} */
    this._lifecycleLock = Promise.resolve();
  }

  /**
   * Serializes lifecycle operations (`start`, `stop`, `restart`) to prevent concurrent spawn races.
   *
   * @param {() => Promise<void>} fn
   * @returns {Promise<void>}
   */
  _withLock(fn) {
    const next = this._lifecycleLock.then(fn, fn);
    this._lifecycleLock = next.catch(() => {});
    return next;
  }

  /**
   * Appends a redacted log line to the ring buffer and notifies listeners.
   *
   * @param {'stdout' | 'stderr' | 'system'} stream
   * @param {string} rawText
   */
  _appendLog(stream, rawText) {
    const lines = rawText.split(/\r?\n/);
    const activeToken = this._getActiveToken();
    for (const rawLine of lines) {
      const cleaned = redactToken(rawLine, activeToken).trimEnd();
      if (!cleaned) continue;
      /** @type {PlaywrightLogLine} */
      const entry = {
        timestamp: new Date().toISOString(),
        stream,
        text: cleaned,
      };
      this._logs.push(entry);
      if (this._logs.length > 200) {
        this._logs.splice(0, this._logs.length - 200);
      }
      this.emit('log', entry);
    }
  }

  /**
   * Updates lifecycle status and emits `'state'`.
   *
   * @param {PlaywrightStatus} status
   * @param {string | null} [error]
   */
  _setStatus(status, error = null) {
    this._status = status;
    this._lastError = error;
    this.emit('state', this.getSnapshot());
  }

  /**
   * Spawns `@playwright/mcp` and waits until `127.0.0.1:<port>` accepts connections.
   *
   * @returns {Promise<void>}
   */
  start() {
    return this._withLock(() => this._startUnlocked());
  }

  /**
   * Internal unlocked start implementation.
   *
   * @returns {Promise<void>}
   */
  async _startUnlocked() {
    if (this._child && (this._status === 'running' || this._status === 'starting')) {
      return;
    }

    const pwArgs = buildPlaywrightArgs(this.options);

    // Fail fast if another process already owns our loopback Playwright port.
    if (await isLoopbackPortOpen(this.options.port)) {
      const errMsg = `Port 127.0.0.1:${this.options.port} is already in use by another process.`;
      this._setStatus('crashed', errMsg);
      throw new Error(errMsg);
    }

    if (this.options.browserMode === 'profile') {
      await mkdir(this.options.profileDir, { recursive: true, mode: 0o700 });
    }

    this._stopping = false;
    this._exitCode = null;
    this._setStatus('starting', null);

    /** @type {import('node:child_process').ChildProcess} */
    let child;
    const customCmd = this.options.playwrightCmd;

    if (customCmd) {
      if (customCmd.endsWith('.js') || customCmd.endsWith('.mjs')) {
        this._appendLog('system', `Starting custom Playwright script: node ${customCmd} ${pwArgs.join(' ')}`);
        child = spawn(process.execPath, [customCmd, ...pwArgs], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } else if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(customCmd)) {
        const innerCmd = [customCmd, ...pwArgs].map(quoteWindowsCmdArg).join(' ');
        this._appendLog('system', `Starting custom Playwright command: ${innerCmd}`);
        // Wrap in outer quotes so cmd.exe /s /c strips only the outer wrapper, never argument quotes.
        child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${innerCmd}"`], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          windowsVerbatimArguments: true,
        });
      } else {
        this._appendLog('system', `Starting custom Playwright command: ${customCmd} ${pwArgs.join(' ')}`);
        child = spawn(customCmd, pwArgs, {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      }
    } else if (process.platform === 'win32') {
      const npxCli = resolveNpxCliScript();
      if (npxCli) {
        const fullArgs = [npxCli, '--yes', '@playwright/mcp@latest', ...pwArgs];
        this._appendLog('system', `Starting Playwright MCP: node npx-cli.js --yes @playwright/mcp@latest ${pwArgs.join(' ')}`);
        child = spawn(process.execPath, fullArgs, {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } else {
        const innerCmd = ['npx', '--yes', '@playwright/mcp@latest', ...pwArgs].map(quoteWindowsCmdArg).join(' ');
        this._appendLog('system', `Starting Playwright MCP: ${innerCmd}`);
        child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${innerCmd}"`], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          windowsVerbatimArguments: true,
        });
      }
    } else {
      const fullArgs = ['--yes', '@playwright/mcp@latest', ...pwArgs];
      this._appendLog('system', `Starting Playwright MCP: npx ${fullArgs.join(' ')}`);
      child = spawn('npx', fullArgs, {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    }

    this._child = child;
    let exited = false;

    child.stdout?.on('data', (chunk) => {
      this._appendLog('stdout', Buffer.from(chunk).toString('utf8'));
    });
    child.stderr?.on('data', (chunk) => {
      this._appendLog('stderr', Buffer.from(chunk).toString('utf8'));
    });

    child.on('error', (err) => {
      exited = true;
      this._appendLog('system', `Process error: ${err.message}`);
      if (!this._stopping) {
        this._setStatus('crashed', err.message);
      }
    });

    child.on('exit', (code, signal) => {
      exited = true;
      this._exitCode = code;
      if (this._child === child) {
        this._child = null;
      }
      this._appendLog('system', `Playwright MCP exited (code=${code ?? 'null'}, signal=${signal ?? 'none'}).`);
      if (this._stopping) {
        this._setStatus('stopped', this._lastError);
      } else {
        this._setStatus('crashed', `Exited unexpectedly (code=${code ?? 'null'}, signal=${signal ?? 'none'})`);
      }
    });

    try {
      await waitForLoopbackPort(this.options.port, this.options.startupTimeoutMs, () => exited);
      this._setStatus('running', null);
      this._appendLog('system', `Playwright MCP listening on http://127.0.0.1:${this.options.port}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this._stopUnlocked(msg);
      this._setStatus('crashed', msg);
      throw err;
    }
  }

  /**
   * Cleanly terminates the Playwright MCP process tree (including Windows child processes).
   *
   * @returns {Promise<void>}
   */
  stop() {
    return this._withLock(() => this._stopUnlocked(null));
  }

  /**
   * Internal unlocked stop implementation.
   *
   * @param {string | null} preserveError
   * @returns {Promise<void>}
   */
  async _stopUnlocked(preserveError) {
    const child = this._child;
    this._stopping = true;
    this._lastError = preserveError;
    if (!child || !child.pid) {
      this._child = null;
      this._setStatus('stopped', preserveError);
      return;
    }

    const pid = child.pid;
    const exitPromise = new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve(undefined);
        return;
      }
      child.once('exit', () => resolve(undefined));
    });

    if (process.platform === 'win32') {
      try {
        await execFileAsync('taskkill', ['/pid', String(pid), '/T', '/F']);
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          // Process already exited.
        }
      }
    } else {
      child.kill('SIGTERM');
      const forceTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // Process already exited.
        }
      }, 3000);
      forceTimer.unref();
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 3500))]);
      clearTimeout(forceTimer);
    }

    await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 2000))]);
    this._child = null;
    this._setStatus('stopped', preserveError);
  }

  /**
   * Stops and restarts the Playwright MCP child process atomically under the lifecycle lock.
   *
   * @returns {Promise<void>}
   */
  restart() {
    return this._withLock(async () => {
      await this._stopUnlocked(null);
      await this._startUnlocked();
    });
  }

  /**
   * Returns a dashboard-safe snapshot of Playwright MCP state and recent logs.
   *
   * @returns {{ status: PlaywrightStatus, pid: number | null, port: number, browserMode: import('./config.js').BrowserMode, lastError: string | null, exitCode: number | null, logs: PlaywrightLogLine[] }}
   */
  getSnapshot() {
    return {
      status: this._status,
      pid: this._child?.pid ?? null,
      port: this.options.port,
      browserMode: this.options.browserMode,
      lastError: this._lastError,
      exitCode: this._exitCode,
      logs: this._logs.slice(-80),
    };
  }
}
