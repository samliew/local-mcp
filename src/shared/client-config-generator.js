// @ts-check
/**
 * MCP client configuration generator (`local-mcp client-config [client]`).
 *
 * Supports Claude Desktop, Cursor, Windsurf, VS Code Copilot, Antigravity,
 * and generic Streamable HTTP / SSE snippets with OS-aware default paths,
 * JSONC fail-closed safety, timestamped `.bak` backups, and workspace
 * secret-leak protection.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyEdits, modify, parse as parseJsonc, printParseErrorCode } from 'jsonc-parser';
import { SERVICE_BY_ID, SERVICE_CATALOG } from './service-catalog.js';

export const SUPPORTED_CLIENTS = ['claude-desktop', 'cursor', 'windsurf', 'vscode', 'antigravity', 'generic'];

export const SUPPORTED_SERVICES = Object.freeze(['shared', ...SERVICE_CATALOG.map((svc) => svc.id)]);

/** @type {Readonly<Record<string, string>>} */
const SERVICE_ROUTE_MAP = Object.freeze({
  shared: '',
  ...Object.fromEntries(SERVICE_CATALOG.map((svc) => [svc.id, SERVICE_BY_ID[svc.id].mcpPath])),
});

/**
 * Resolves the OS-aware default config file path for a supported MCP client.
 * Returns `null` for `'generic'` (stdout only).
 *
 * @param {string} client
 * @param {{ platform?: NodeJS.Platform, homedir?: string, env?: NodeJS.ProcessEnv, cwd?: string, global?: boolean }} [opts]
 * @returns {string | null}
 */
export function getDefaultClientConfigPath(client, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const home = opts.homedir ?? os.homedir();
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const xdgConfig = env.XDG_CONFIG_HOME || path.join(home, '.config');

  switch (client) {
    case 'claude-desktop':
      if (platform === 'win32') return path.join(appData, 'Claude', 'claude_desktop_config.json');
      if (platform === 'darwin') {
        return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
      }
      return path.join(xdgConfig, 'Claude', 'claude_desktop_config.json');
    case 'cursor':
      return opts.global ? path.join(home, '.cursor', 'mcp.json') : path.join(cwd, '.cursor', 'mcp.json');
    case 'windsurf':
      return path.join(home, '.codeium', 'windsurf', 'mcp_config.json');
    case 'vscode':
      return path.join(cwd, '.vscode', 'mcp.json');
    case 'antigravity':
      return path.join(home, '.gemini', 'antigravity', 'mcp_config.json');
    case 'generic':
      return null;
    default:
      throw new Error(`Unsupported client "${client}". Supported: ${SUPPORTED_CLIENTS.join(', ')}.`);
  }
}

/**
 * Returns true if `targetPath` looks like a workspace-local config file that could be committed to git.
 *
 * @param {string} targetPath
 * @returns {boolean}
 */
export function isWorkspaceLocalConfigPath(targetPath) {
  const norm = targetPath.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
  return (
    norm === '.vscode/mcp.json' ||
    norm === '.cursor/mcp.json' ||
    norm.endsWith('/.vscode/mcp.json') ||
    norm.endsWith('/.cursor/mcp.json')
  );
}

/**
 * Checks whether a path is ignored by git (`git check-ignore -q`).
 *
 * @param {string} targetPath
 * @param {(file: string, args: string[], opts: Record<string, unknown>) => unknown} [execFn]
 * @returns {boolean}
 */
export function isPathGitignored(targetPath, execFn = execFileSync) {
  try {
    execFn('git', ['check-ignore', '-q', '--', targetPath], {
      cwd: path.dirname(targetPath),
      stdio: 'ignore',
      timeout: 2000,
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Builds the client-specific JSON payload for a `local-mcp` endpoint.
 *
 * @param {{
 *   client: string,
 *   service?: string,
 *   gatewayPort?: number,
 *   token?: string,
 *   reveal?: boolean,
 *   publicBaseUrl?: string | null,
 * }} opts
 * @returns {{ serverName: string, rootKey: 'mcpServers' | 'servers' | 'endpoints', url: string, sseUrl: string, payload: Record<string, unknown> }}
 */
export function buildClientConfigPayload(opts) {
  const client = String(opts.client || 'generic').toLowerCase();
  if (!SUPPORTED_CLIENTS.includes(client)) {
    throw new Error(`Unsupported client "${client}". Supported: ${SUPPORTED_CLIENTS.join(', ')}.`);
  }
  const service = String(opts.service || 'shared').toLowerCase();
  if (!SUPPORTED_SERVICES.includes(service)) {
    throw new Error(`Unsupported service "${service}". Supported: ${SUPPORTED_SERVICES.join(', ')}.`);
  }

  const routePrefix = SERVICE_ROUTE_MAP[/** @type {keyof typeof SERVICE_ROUTE_MAP} */ (service)];
  const baseOrigin = opts.publicBaseUrl
    ? opts.publicBaseUrl.replace(/\/+$/, '')
    : `http://127.0.0.1:${opts.gatewayPort ?? 8932}`;
  const rawToken = opts.token || '<YOUR_LOCAL_MCP_TOKEN>';
  const displayToken = opts.reveal
    ? rawToken
    : rawToken.startsWith('<')
      ? rawToken
      : rawToken.length > 8
        ? `${rawToken.slice(0, 4)}...${rawToken.slice(-4)}`
        : '********';
  const url = `${baseOrigin}${routePrefix}/mcp/${displayToken}`;
  const sseUrl = `${baseOrigin}${routePrefix}/sse/${displayToken}`;
  const serverName = service === 'shared' ? 'local-mcp' : `local-mcp-${service}`;

  if (client === 'vscode') {
    return {
      serverName,
      rootKey: 'servers',
      url,
      sseUrl,
      payload: {
        servers: {
          [serverName]: {
            type: 'http',
            url,
          },
        },
      },
    };
  }

  if (client === 'generic') {
    return {
      serverName,
      rootKey: 'endpoints',
      url,
      sseUrl,
      payload: {
        serverName,
        streamableHttpUrl: url,
        sseUrl,
        authorizationHeader: `Bearer ${displayToken}`,
      },
    };
  }

  // claude-desktop, cursor, windsurf, antigravity all use `mcpServers`
  const entry = client === 'antigravity' ? { serverUrl: url } : client === 'windsurf' ? { serverUrl: url } : { url };

  return {
    serverName,
    rootKey: 'mcpServers',
    url,
    sseUrl,
    payload: {
      mcpServers: {
        [serverName]: entry,
      },
    },
  };
}

/**
 * Parses a JSON file strictly after stripping a leading UTF-8 BOM.
 * Fails closed with a clear error if JSONC comments or trailing commas are present.
 *
 * @param {string} raw
 * @param {string} filePath
 * @returns {Record<string, unknown>}
 */
export function parseStrictJsonPreserveSafety(raw, filePath) {
  const withoutBom = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const trimmed = withoutBom.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(withoutBom);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Expected top-level JSON object in ${filePath}.`);
    }
    return /** @type {Record<string, unknown>} */ (parsed);
  } catch (err) {
    const hasComments = /(^|\s)\/\/|\/\*/m.test(withoutBom);
    const hasTrailingComma = /,\s*[}\]]/.test(withoutBom);
    if (hasComments || hasTrailingComma) {
      throw new Error(
        `Refusing to modify ${filePath}: file contains JSONC comments or trailing commas. Update it manually so user comments are not lost.`
      );
    }
    throw new Error(`Invalid JSON in ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Surgically merges `[rootKey][serverName]` into an existing JSON or JSONC document using
 * Microsoft's `jsonc-parser`, preserving existing user comments, formatting, and sibling keys.
 *
 * @param {string} raw
 * @param {string} rootKey
 * @param {string} serverName
 * @param {unknown} entryValue
 * @param {string} filePath
 * @returns {string}
 */
export function mergeJsoncConfigPreservingComments(raw, rootKey, serverName, entryValue, filePath) {
  const withoutBom = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  const trimmed = withoutBom.trim();
  if (!trimmed) {
    return `${JSON.stringify({ [rootKey]: { [serverName]: entryValue } }, null, 2)}\n`;
  }
  /** @type {import('jsonc-parser').ParseError[]} */
  const errors = [];
  const parsed = parseJsonc(withoutBom, errors, { allowTrailingComma: true });
  if (errors.length > 0) {
    const first = errors[0];
    throw new Error(`Invalid JSON/JSONC in ${filePath}: ${printParseErrorCode(first.error)} at offset ${first.offset}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected top-level JSON object in ${filePath}.`);
  }
  const edits = modify(withoutBom, [rootKey, serverName], entryValue, {
    formattingOptions: { tabSize: 2, insertSpaces: true, eol: '\n' },
  });
  const updated = applyEdits(withoutBom, edits);
  return updated.endsWith('\n') ? updated : `${updated}\n`;
}

/**
 * Atomically merges a generated `local-mcp` server entry into a client config file,
 * creating a timestamped `.bak` backup when overwriting an existing file.
 *
 * @param {{
 *   targetPath: string,
 *   client: string,
 *   serverName: string,
 *   rootKey: 'mcpServers' | 'servers' | 'endpoints',
 *   payload: Record<string, unknown>,
 *   reveal?: boolean,
 *   force?: boolean,
 *   isGitignoredFn?: (p: string) => boolean,
 * }} opts
 * @returns {Promise<{ targetPath: string, backupPath: string | null }>}
 */
export async function writeClientConfigFile(opts) {
  const { targetPath, serverName, rootKey, payload, reveal = false, force = false } = opts;
  if (rootKey === 'endpoints') {
    throw new Error('Cannot use --write with client "generic". Specify a concrete client or omit --write.');
  }

  // Workspace secret-leak guard
  if (reveal && !force && isWorkspaceLocalConfigPath(targetPath)) {
    const checkIgnored = opts.isGitignoredFn ?? isPathGitignored;
    if (!checkIgnored(targetPath)) {
      throw new Error(
        `Refusing to write unredacted token into non-gitignored workspace config (${targetPath}). Add it to .gitignore, omit --reveal, or pass --force.`
      );
    }
  }

  /** @type {string | null} */
  let backupPath = null;
  const incomingRoot = /** @type {Record<string, unknown>} */ (payload[rootKey] ?? {});
  let outputText = `${JSON.stringify({ [rootKey]: { [serverName]: incomingRoot[serverName] } }, null, 2)}\n`;

  await mkdir(path.dirname(targetPath), { recursive: true });

  if (existsSync(targetPath)) {
    const raw = await readFile(targetPath, 'utf8');
    outputText = mergeJsoncConfigPreservingComments(raw, rootKey, serverName, incomingRoot[serverName], targetPath);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupPath = `${targetPath}.${stamp}.bak`;
    await copyFile(targetPath, backupPath);
    await chmod(backupPath, 0o600);
  }

  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await writeFile(tmpPath, outputText, { encoding: 'utf8', mode: 0o600 });
    await rename(tmpPath, targetPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  return { targetPath, backupPath };
}

/**
 * Checks whether a named service is currently enabled in the user's config.
 *
 * @param {string} service
 * @param {Record<string, { enabled?: boolean }>} [servicesConfig]
 * @returns {boolean}
 */
export function isServiceEnabledInConfig(service, servicesConfig) {
  if (service === 'shared') return true;
  if (!servicesConfig || typeof servicesConfig !== 'object') return true;
  const entry = servicesConfig[service];
  if (!entry || typeof entry !== 'object') return false;
  return entry.enabled !== false;
}

/**
 * Executes the `local-mcp client-config [client]` CLI command.
 *
 * @param {{
 *   client?: string,
 *   service?: string,
 *   gatewayPort?: number,
 *   token?: string,
 *   publicBaseUrl?: string | null,
 *   servicesConfig?: Record<string, { enabled?: boolean }>,
 *   write?: boolean,
 *   reveal?: boolean,
 *   force?: boolean,
 *   yes?: boolean,
 *   global?: boolean,
 *   customPath?: string | null,
 *   confirmFn?: (msg: string) => Promise<boolean>,
 *   isGitignoredFn?: (p: string) => boolean,
 *   stdout?: (line: string) => void,
 *   stderr?: (line: string) => void,
 * }} opts
 * @returns {Promise<{ ok: boolean, exitCode: number, targetPath: string | null, backupPath: string | null, payload: Record<string, unknown> | null }>}
 */
export async function runClientConfigCommand(opts) {
  const stdout = opts.stdout ?? ((line) => console.log(line));
  const stderr = opts.stderr ?? ((line) => console.error(line));
  const client = String(opts.client || 'generic').toLowerCase();
  const service = String(opts.service || 'shared').toLowerCase();

  if (!isServiceEnabledInConfig(service, opts.servicesConfig)) {
    stderr(`Warning: service "${service}" is currently disabled in config.json. Enable it before connecting.`);
    return { ok: false, exitCode: 1, targetPath: null, backupPath: null, payload: null };
  }

  const built = buildClientConfigPayload({
    client,
    service,
    gatewayPort: opts.gatewayPort,
    token: opts.token,
    reveal: opts.reveal,
    publicBaseUrl: opts.publicBaseUrl,
  });

  if (!opts.write) {
    stdout(JSON.stringify(built.payload, null, 2));
    if (!opts.reveal && opts.token) {
      stderr('Note: token is redacted. Pass --reveal to output the full bearer/path token.');
    }
    return { ok: true, exitCode: 0, targetPath: null, backupPath: null, payload: built.payload };
  }

  const targetPath = opts.customPath || getDefaultClientConfigPath(client, { global: opts.global });
  if (!targetPath) {
    throw new Error(`No default config file path exists for client "${client}". Pass --path <file> or omit --write.`);
  }

  if (!opts.yes && opts.confirmFn) {
    const confirmed = await opts.confirmFn(`Write local-mcp entry into ${targetPath}?`);
    if (!confirmed) {
      stderr('Cancelled without writing.');
      return { ok: false, exitCode: 1, targetPath, backupPath: null, payload: built.payload };
    }
  }

  const result = await writeClientConfigFile({
    targetPath,
    client,
    serverName: built.serverName,
    rootKey: built.rootKey,
    payload: built.payload,
    reveal: opts.reveal,
    force: opts.force,
    isGitignoredFn: opts.isGitignoredFn,
  });

  stdout(`Updated ${result.targetPath}${result.backupPath ? ` (backup: ${result.backupPath})` : ''}`);
  return {
    ok: true,
    exitCode: 0,
    targetPath: result.targetPath,
    backupPath: result.backupPath,
    payload: built.payload,
  };
}
