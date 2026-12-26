// @ts-check
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/**
 * Checks whether a path is a UNC / network share path (`\\host\share` or `//host/share`).
 *
 * @param {string} p
 * @returns {boolean}
 */
export function isUncOrNetworkPath(p) {
  return /^(\\\\|\/\/)/.test(String(p || '').trim());
}

/**
 * Expands leading `~/` to the user's home directory while rejecting UNC/network paths.
 *
 * @param {string} rawPath
 * @returns {string}
 */
function expandHome(rawPath) {
  const trimmed = String(rawPath || '')
    .trim()
    .replace(/^["']|["']$/g, '');
  if (!trimmed) return '';
  if (isUncOrNetworkPath(trimmed)) {
    throw new Error(`Rejected UNC/network path in SSH config: ${trimmed}`);
  }
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

/**
 * Parses OpenSSH config text (`~/.ssh/config`) into host profile drafts and warnings.
 * Supports `Host`, `HostName`, `User`, `Port`, `IdentityFile`, `ProxyJump`, `ProxyCommand`, and `Include`.
 * Skips wildcard hosts, rejects UNC/network paths, and flags `ProxyCommand` entries for approval.
 *
 * @param {string} content
 * @param {{ baseDir?: string, readInclude?: (filePath: string) => Promise<string | null>, _visited?: Set<string> }} [opts]
 * @returns {Promise<{ hosts: Array<Partial<import('./host-store.js').SshHostProfile>>, warnings: string[] }>}
 */
export async function parseSshConfig(content, opts = {}) {
  const baseDir = opts.baseDir || path.join(os.homedir(), '.ssh');
  const visited = opts._visited || new Set();
  /** @type {Array<Partial<import('./host-store.js').SshHostProfile>>} */
  const hosts = [];
  /** @type {string[]} */
  const warnings = [];

  /** @type {Array<{ aliases: string[], hostname?: string, username?: string, port?: number, identityFile?: string, proxyJump?: string, proxyCommand?: string }>} */
  const blocks = [];
  /** @type {{ aliases: string[], hostname?: string, username?: string, port?: number, identityFile?: string, proxyJump?: string, proxyCommand?: string } | null} */
  let current = null;

  const lines = String(content || '').split(/\r?\n/);
  for (const rawLine of lines) {
    let quote = '';
    let cutAt = rawLine.length;
    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i];
      if (quote) {
        if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '#') {
        cutAt = i;
        break;
      }
    }
    const line = rawLine.slice(0, cutAt).trim();
    if (!line) continue;
    const m = /^([A-Za-z][A-Za-z0-9_-]*)(?:\s*=\s*|\s+)(.+)$/.exec(line);
    if (!m) continue;
    const directive = m[1].toLowerCase();
    const value = m[2].trim();

    if (directive === 'include') {
      const patterns = value.split(/\s+/).filter(Boolean);
      for (const pat of patterns) {
        if (isUncOrNetworkPath(pat)) {
          warnings.push(`Skipped UNC Include path: ${pat}`);
          continue;
        }
        if (pat.includes('*') || pat.includes('?')) {
          warnings.push(`Skipped glob Include pattern (import files explicitly): ${pat}`);
          continue;
        }
        const resolved = path.isAbsolute(pat) ? pat : path.resolve(baseDir, expandHome(pat));
        if (visited.has(resolved)) continue;
        visited.add(resolved);
        const reader =
          opts.readInclude ??
          (async (fp) => {
            try {
              return await readFile(fp, 'utf8');
            } catch {
              return null;
            }
          });
        const included = await reader(resolved);
        if (included !== null) {
          const sub = await parseSshConfig(included, {
            baseDir: path.dirname(resolved),
            readInclude: opts.readInclude,
            _visited: visited,
          });
          hosts.push(...sub.hosts);
          warnings.push(...sub.warnings);
        }
      }
      continue;
    }

    if (directive === 'host') {
      const aliases = value.split(/\s+/).filter(Boolean);
      current = { aliases };
      blocks.push(current);
      continue;
    }

    if (!current) continue;
    if (directive === 'hostname') {
      current.hostname = value;
    } else if (directive === 'user') {
      current.username = value;
    } else if (directive === 'port') {
      const parsedPort = Number(value);
      if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
        current.port = parsedPort;
      }
    } else if (directive === 'identityfile') {
      if (isUncOrNetworkPath(value)) {
        warnings.push(`Rejected UNC IdentityFile for Host ${current.aliases.join(' ')}: ${value}`);
      } else if (!current.identityFile) {
        current.identityFile = expandHome(value);
      }
    } else if (directive === 'proxyjump') {
      current.proxyJump = value;
    } else if (directive === 'proxycommand') {
      current.proxyCommand = value;
      warnings.push(
        `Host "${current.aliases.join(' ')}" uses ProxyCommand — imported disabled for ProxyCommand until explicitly approved.`
      );
    }
  }

  for (const blk of blocks) {
    for (const alias of blk.aliases) {
      if (!alias || alias.includes('*') || alias.includes('?') || alias.startsWith('!')) continue;
      const hostname = blk.hostname || alias;
      if (/[\0\r\n\s]/.test(hostname)) continue;
      hosts.push({
        name: alias,
        hostname,
        port: blk.port || 22,
        username: blk.username || '',
        ...(blk.identityFile ? { identityFile: blk.identityFile } : {}),
        ...(blk.proxyJump ? { proxyJump: blk.proxyJump } : {}),
        ...(blk.proxyCommand ? { proxyCommand: blk.proxyCommand, proxyCommandApproved: false } : {}),
        source: 'ssh-config',
        enabled: true,
        allowAiCommands: false,
        allowAiFiles: false,
        allowRemoteMcp: false,
      });
    }
  }

  return { hosts, warnings };
}

/**
 * Parses an Ansible INI inventory into host profile drafts and group defaults.
 * Never imports plaintext passwords (`ansible_password` / `ansible_ssh_pass`) and rejects UNC key paths.
 *
 * @param {string} content
 * @returns {{
 *   hosts: Array<Partial<import('./host-store.js').SshHostProfile>>,
 *   groups: Record<string, import('./host-store.js').SshGroupDefaults>,
 *   warnings: string[]
 * }}
 */
export function parseAnsibleInventory(content) {
  /** @type {Array<Partial<import('./host-store.js').SshHostProfile>>} */
  const hosts = [];
  /** @type {Record<string, import('./host-store.js').SshGroupDefaults>} */
  const groups = {};
  /** @type {string[]} */
  const warnings = [];

  let currentGroup = '';
  let inVarsSection = false;

  const lines = String(content || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.replace(/[#;].*$/, '').trim();
    if (!line) continue;

    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch) {
      const header = sectionMatch[1].trim();
      if (header.endsWith(':vars')) {
        currentGroup = header.slice(0, -5).trim();
        inVarsSection = true;
        if (currentGroup && !groups[currentGroup]) groups[currentGroup] = {};
      } else if (header.endsWith(':children')) {
        currentGroup = '';
        inVarsSection = false;
      } else {
        currentGroup = header;
        inVarsSection = false;
        if (currentGroup && !groups[currentGroup]) groups[currentGroup] = {};
      }
      continue;
    }

    if (inVarsSection && currentGroup) {
      const eq = line.indexOf('=');
      if (eq > 0) {
        const k = line.slice(0, eq).trim();
        const v = line
          .slice(eq + 1)
          .trim()
          .replace(/^["']|["']$/g, '');
        if (k === 'ansible_user' || k === 'ansible_ssh_user') {
          groups[currentGroup].username = v;
        } else if (k === 'ansible_port' || k === 'ansible_ssh_port') {
          const p = Number(v);
          if (Number.isInteger(p) && p >= 1 && p <= 65535) groups[currentGroup].port = p;
        } else if (k === 'ansible_ssh_private_key_file') {
          if (isUncOrNetworkPath(v)) {
            warnings.push(`Rejected UNC key path in [${currentGroup}:vars]: ${v}`);
          } else {
            groups[currentGroup].identityFile = expandHome(v);
          }
        } else if (k === 'ansible_password' || k === 'ansible_ssh_pass') {
          warnings.push(`Ignored plaintext password in [${currentGroup}:vars]; configure secrets in the SSH vault.`);
        }
      }
      continue;
    }

    const tokens = line.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const alias = tokens[0];
    if (!alias || alias.includes('[')) continue;

    /** @type {Record<string, string>} */
    const vars = {};
    for (const tok of tokens.slice(1)) {
      const eq = tok.indexOf('=');
      if (eq > 0) {
        vars[tok.slice(0, eq)] = tok.slice(eq + 1).replace(/^["']|["']$/g, '');
      }
    }

    if (vars.ansible_password || vars.ansible_ssh_pass) {
      warnings.push(`Ignored plaintext password for Ansible host "${alias}"; add credentials in the SSH vault.`);
    }

    let identityFile;
    if (vars.ansible_ssh_private_key_file) {
      if (isUncOrNetworkPath(vars.ansible_ssh_private_key_file)) {
        warnings.push(`Rejected UNC key path for host "${alias}": ${vars.ansible_ssh_private_key_file}`);
      } else {
        identityFile = expandHome(vars.ansible_ssh_private_key_file);
      }
    }

    const hostname = vars.ansible_host || vars.ansible_ssh_host || alias;
    const rawPort = vars.ansible_port || vars.ansible_ssh_port;
    const parsedPort = rawPort ? Number(rawPort) : undefined;
    const port =
      parsedPort !== undefined && Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
        ? parsedPort
        : undefined;

    hosts.push({
      name: alias,
      ...(currentGroup ? { group: currentGroup } : {}),
      hostname,
      ...(port !== undefined ? { port } : {}),
      username: vars.ansible_user || vars.ansible_ssh_user || '',
      ...(identityFile ? { identityFile } : {}),
      source: 'ansible',
      enabled: true,
      allowAiCommands: false,
      allowAiFiles: false,
      allowRemoteMcp: false,
    });
  }

  for (const h of hosts) {
    if (h.port === undefined) {
      const grpPort = h.group && groups[h.group]?.port;
      h.port = grpPort || 22;
    }
  }
  return { hosts, groups, warnings };
}
