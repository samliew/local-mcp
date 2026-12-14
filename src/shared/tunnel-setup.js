// @ts-check
import { existsSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline/promises';
import { CloudflareManager } from './cloudflare-manager.js';
import { SettingsStore } from './settings-store.js';

const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

/**
 * Validates a Cloudflare Named Tunnel connector token.
 *
 * @param {string} raw
 * @returns {{ valid: boolean, token: string, reason?: string }}
 */
export function validateTunnelToken(raw) {
  const token = String(raw ?? '').trim();
  if (!token) {
    return { valid: false, token: '', reason: 'Tunnel token cannot be empty.' };
  }
  if (/[\s\r\n\0]/.test(token)) {
    return { valid: false, token: '', reason: 'Tunnel token must not contain whitespace or control characters.' };
  }
  if (token.length < 20) {
    return { valid: false, token: '', reason: 'Tunnel token looks too short (expected >= 20 characters).' };
  }
  return { valid: true, token };
}

/**
 * Normalizes and validates a public hostname (e.g. `mcp.example.com`).
 *
 * @param {string} raw
 * @returns {{ valid: boolean, hostname: string, reason?: string }}
 */
export function validatePublicHostname(raw) {
  const hostname = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
  if (!hostname) {
    return { valid: false, hostname: '', reason: 'Public hostname cannot be empty.' };
  }
  if (!HOSTNAME_RE.test(hostname)) {
    return {
      valid: false,
      hostname: '',
      reason: `Invalid hostname "${hostname}". Expected a domain like mcp.example.com.`,
    };
  }
  return { valid: true, hostname };
}

/**
 * Returns platform-specific `cloudflared` install instructions.
 *
 * @param {NodeJS.Platform} [platform]
 * @returns {string}
 */
export function getCloudflaredInstallInstructions(platform = process.platform) {
  if (platform === 'win32') {
    return 'Windows: winget install --id Cloudflare.cloudflared (or local-mcp will auto-download on first start)';
  }
  if (platform === 'darwin') {
    return 'macOS: brew install cloudflared';
  }
  return 'Linux: curl -fsSL https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64 -o ~/.local-mcp/bin/cloudflared && chmod +x ~/.local-mcp/bin/cloudflared';
}

/**
 * Checks whether a loopback TCP port is currently accepting connections.
 *
 * @param {number} port
 * @param {number} [timeoutMs]
 * @returns {Promise<boolean>}
 */
export function checkLoopbackPort(port, timeoutMs = 1_000) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let settled = false;
    /** @param {boolean} ok */
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

/**
 * Prompts for a secret on stdin with character masking when running in a TTY.
 *
 * @param {{
 *   prompt: string,
 *   stdin: NodeJS.ReadableStream & { isTTY?: boolean, setRawMode?: (mode: boolean) => void },
 *   stdout: NodeJS.WritableStream,
 * }} opts
 * @returns {Promise<string>}
 */
async function promptMasked({ prompt, stdin, stdout }) {
  if (!stdin.isTTY || typeof stdin.setRawMode !== 'function') {
    const rl = readline.createInterface({ input: stdin, output: stdout });
    try {
      return await rl.question(prompt);
    } finally {
      rl.close();
    }
  }

  stdout.write(prompt);
  const wasRaw = Boolean(/** @type {{ isRaw?: boolean }} */ (stdin).isRaw);
  stdin.setRawMode(true);
  stdin.resume();

  return new Promise((resolve, reject) => {
    let value = '';
    /** @param {Buffer} buf */
    const onData = (buf) => {
      const str = buf.toString('utf8');
      for (const ch of str) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          stdout.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          stdout.write('\n');
          reject(new Error('Setup cancelled by user.'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            stdout.write('\b \b');
          }
          continue;
        }
        if (ch >= ' ') {
          value += ch;
          stdout.write('*');
        }
      }
    };
    const cleanup = () => {
      stdin.off('data', onData);
      try {
        stdin.setRawMode?.(wasRaw);
      } catch {
        // Ignore raw mode restore errors.
      }
      stdin.pause();
    };
    stdin.on('data', onData);
  });
}

/**
 * Interactive CLI wizard for configuring a Cloudflare Named Tunnel (`local-mcp tunnel setup`).
 *
 * @param {{
 *   config: import('./config.js').AppConfig,
 *   stdin?: NodeJS.ReadableStream,
 *   stdout?: NodeJS.WritableStream,
 *   stderr?: NodeJS.WritableStream,
 *   checkPortFn?: (port: number) => Promise<boolean>,
 * }} opts
 * @returns {Promise<{ configured: boolean, hostname: string, binaryFound: boolean }>}
 */
export async function runTunnelSetup(opts) {
  const { config } = opts;
  const stdin = /** @type {NodeJS.ReadableStream & { isTTY?: boolean, setRawMode?: (mode: boolean) => void }} */ (
    opts.stdin ?? process.stdin
  );
  const stdout = opts.stdout ?? process.stdout;
  const checkPort = opts.checkPortFn ?? ((port) => checkLoopbackPort(port));

  stdout.write('\nLocal MCP — Cloudflare Named Tunnel Setup\n');
  stdout.write('==========================================\n\n');

  // 1. Verify cloudflared binary
  const cf = new CloudflareManager({
    proxyPort: config.proxyPort,
    binDir: config.binDir,
  });
  const resolvedBin = cf.resolveBinary();
  const binaryFound = path.isAbsolute(resolvedBin) && existsSync(resolvedBin);
  if (binaryFound) {
    stdout.write(`[OK] Found cloudflared: ${resolvedBin}\n`);
  } else {
    stdout.write('[WARN] cloudflared was not found in PATH or ~/.local-mcp/bin/.\n');
    stdout.write(`       ${getCloudflaredInstallInstructions()}\n`);
    stdout.write('       Continuing setup — you can install cloudflared before starting.\n');
  }
  stdout.write('\n');

  // 2. Prompt for Cloudflare Named Tunnel token (masked)
  /** @type {string} */
  let token;
  for (;;) {
    const rawToken = await promptMasked({
      prompt: 'Enter Cloudflare Named Tunnel token: ',
      stdin,
      stdout,
    });
    const check = validateTunnelToken(rawToken);
    if (check.valid) {
      token = check.token;
      break;
    }
    stdout.write(`[ERR] ${check.reason}\n`);
  }

  // 3. Prompt for public hostname
  const rl = readline.createInterface({ input: stdin, output: stdout });
  /** @type {string} */
  let hostname;
  try {
    for (;;) {
      const rawHost = await rl.question('Enter public hostname (e.g. mcp.example.com): ');
      const check = validatePublicHostname(rawHost);
      if (check.valid) {
        hostname = check.hostname;
        break;
      }
      stdout.write(`[ERR] ${check.reason}\n`);
    }
  } finally {
    rl.close();
  }

  // 4. Short loopback connectivity check
  const proxyListening = await checkPort(config.proxyPort);
  if (proxyListening) {
    stdout.write(`[OK] Loopback gateway 127.0.0.1:${config.proxyPort} is currently listening.\n`);
  } else {
    stdout.write(
      `[INFO] Loopback gateway 127.0.0.1:${config.proxyPort} is not running yet (will bind when you run start).\n`
    );
  }

  // 5. Persist securely (mode 0600 via SettingsStore)
  const store = new SettingsStore(config.configFile);
  await store.load();
  await store.update({
    funnelEnabled: true,
    tunnelProvider: 'cloudflare-named',
    cloudflareHostname: hostname,
    tunnelSecrets: { cloudflareToken: token },
  });

  const maskedToken = `${token.slice(0, 4)}…${token.slice(-4)}`;
  stdout.write('\n[OK] Cloudflare Named Tunnel configuration saved (mode 0600):\n');
  stdout.write(`     Provider : cloudflare-named\n`);
  stdout.write(`     Hostname : https://${hostname}\n`);
  stdout.write(`     Token    : ${maskedToken} (redacted)\n`);
  stdout.write(`     Config   : ${config.configFile}\n\n`);
  stdout.write('Next step: run `node bin/local-mcp.js start` to launch with your Named Tunnel.\n\n');

  return {
    configured: true,
    hostname,
    binaryFound,
  };
}
