// @ts-check
import { execFile, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir } from 'node:fs/promises';
import net from 'node:net';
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
 * Quotes a single Windows cmd.exe argument safely.
 *
 * @param {string} arg
 * @returns {string}
 */
function quoteWindowsArg(arg) {
  if (/^[A-Za-z0-9_./:@=-]+$/.test(arg)) {
    return arg;
  }
  return `"${arg.replace(/"/g, '\\"')}"`;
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
      socket.once('connect', () => {
        socket.end();
        resolve(undefined);
      });
      socket.once('error', () => {
        socket.destroy();
        const timer = setTimeout(attempt, 150);
        timer.unref();
      });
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
  async start() {
    if (this._child && (this._status === 'running' || this._status === 'starting')) {
      return;
    }

    const pwArgs = buildPlaywrightArgs(this.options);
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
        const cmdLine = [customCmd, ...pwArgs].map(quoteWindowsArg).join(' ');
        this._appendLog('system', `Starting custom Playwright command: ${cmdLine}`);
        child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdLine], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } else {
        this._appendLog('system', `Starting custom Playwright command: ${customCmd} ${pwArgs.join(' ')}`);
        child = spawn(customCmd, pwArgs, {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
      }
    } else if (process.platform === 'win32') {
      const cmdLine = ['npx', '--yes', '@playwright/mcp@latest', ...pwArgs].map(quoteWindowsArg).join(' ');
      this._appendLog('system', `Starting Playwright MCP: ${cmdLine}`);
      child = spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', cmdLine], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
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
      this._child = null;
      this._appendLog('system', `Playwright MCP exited (code=${code ?? 'null'}, signal=${signal ?? 'none'}).`);
      if (this._stopping) {
        this._setStatus('stopped', null);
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
      this._setStatus('crashed', msg);
      await this.stop();
      throw err;
    }
  }

  /**
   * Cleanly terminates the Playwright MCP process tree (including Windows cmd/npx children).
   *
   * @returns {Promise<void>}
   */
  async stop() {
    const child = this._child;
    this._stopping = true;
    if (!child || !child.pid) {
      this._child = null;
      this._setStatus('stopped', null);
      return;
    }

    const pid = child.pid;
    const exitPromise = new Promise((resolve) => {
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
    this._setStatus('stopped', null);
  }

  /**
   * Stops and restarts the Playwright MCP child process.
   *
   * @returns {Promise<void>}
   */
  async restart() {
    await this.stop();
    await this.start();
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
