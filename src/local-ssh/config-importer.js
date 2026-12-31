// @ts-check
import { lstat, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { glob } from 'tinyglobby';
import { expandHomePath, isUncOrNetworkPath } from '../shared/subprocess-runner.js';

export { isUncOrNetworkPath };

const MAX_INCLUDE_FILE_BYTES = 256 * 1024;
const MAX_INCLUDE_DEPTH = 5;
const MAX_INCLUDE_COUNT = 20;

/**
 * Strips matching surrounding single or double quotes and trims whitespace.
 *
 * @param {string} raw
 * @returns {string}
 */
function stripQuotes(raw) {
  let trimmed = String(raw || '').trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    trimmed = trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Splits an `Include` directive value into unquoted path tokens, honoring quoted spaces.
 *
 * @param {string} value
 * @returns {string[]}
 */
function splitIncludePatterns(value) {
  /** @type {string[]} */
  const out = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match;
  while ((match = re.exec(value)) !== null) {
    const token = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (token) out.push(token);
  }
  return out;
}

/**
 * Reads an included OpenSSH config file strictly when it is a regular, non-symlink file
 * inside `~/.ssh/` and within `MAX_INCLUDE_FILE_BYTES`.
 *
 * @param {string} fp
 * @returns {Promise<string | null>}
 */
async function defaultReadInclude(fp) {
  try {
    const sshDir = path.join(os.homedir(), '.ssh');
    let canonicalSshDir;
    try {
      canonicalSshDir = await realpath(sshDir);
    } catch {
      return null;
    }
    const st = await lstat(fp);
    if (!st.isFile() || st.isSymbolicLink()) return null;
    if (st.size > MAX_INCLUDE_FILE_BYTES) return null;
    const canonicalParent = await realpath(path.dirname(fp));
    const parentRel = path.relative(canonicalSshDir, canonicalParent);
    if (parentRel.startsWith('..') || path.isAbsolute(parentRel)) return null;
    const canonicalFile = await realpath(fp);
    const fileRel = path.relative(canonicalSshDir, canonicalFile);
    if (fileRel.startsWith('..') || path.isAbsolute(fileRel)) return null;
    return await readFile(canonicalFile, 'utf8');
  } catch {
    return null;
  }
}

/**
 * Parses OpenSSH config text (`~/.ssh/config`) into host profile drafts and warnings.
 * Supports `Host`, `HostName`, `User`, `Port`, `IdentityFile`, `ProxyJump`, `ProxyCommand`, and `Include`.
 * Skips wildcard hosts, rejects UNC/network paths, and flags `ProxyCommand` entries for approval.
 *
 * @param {string} content
 * @param {{
 *   baseDir?: string,
 *   readInclude?: (filePath: string) => Promise<string | null>,
 *   _visited?: Set<string>,
 *   _depth?: number,
 *   _includeState?: { count: number },
 * }} [opts]
 * @returns {Promise<{ hosts: Array<Partial<import('./host-store.js').SshHostProfile>>, warnings: string[] }>}
 */
export async function parseSshConfig(content, opts = {}) {
  const baseDir = opts.baseDir || path.join(os.homedir(), '.ssh');
  const visited = opts._visited || new Set();
  const depth = opts._depth ?? 0;
  const includeState = opts._includeState || { count: 0 };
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
      const patterns = splitIncludePatterns(value);
      for (const pat of patterns) {
        if (isUncOrNetworkPath(pat)) {
          warnings.push(`Skipped UNC Include path: ${pat}`);
          continue;
        }
        if (depth >= MAX_INCLUDE_DEPTH) {
          warnings.push(`Skipped Include path exceeding max depth (${MAX_INCLUDE_DEPTH}): ${pat}`);
          continue;
        }
        let expanded;
        try {
          expanded = expandHomePath(pat);
        } catch {
          warnings.push(`Skipped UNC Include path: ${pat}`);
          continue;
        }
        if (!expanded) continue;

        /** @type {string[]} */
        let targetPaths;
        if (pat.includes('*') || pat.includes('?')) {
          if (opts.readInclude) {
            warnings.push(`Skipped glob Include pattern (import files explicitly): ${pat}`);
            continue;
          }
          const sshDir = path.join(os.homedir(), '.ssh');
          let canonicalSshDir;
          try {
            canonicalSshDir = await realpath(sshDir);
          } catch {
            warnings.push(`Skipped glob Include pattern (cannot resolve ~/.ssh): ${pat}`);
            continue;
          }
          const resolvedPattern = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseDir, expanded);
          let globCwd = path.dirname(resolvedPattern);
          while (/[*?]/.test(globCwd) && path.dirname(globCwd) !== globCwd) {
            globCwd = path.dirname(globCwd);
          }
          let canonicalGlobCwd;
          try {
            canonicalGlobCwd = await realpath(globCwd);
          } catch {
            continue;
          }
          const relToSsh = path.relative(canonicalSshDir, canonicalGlobCwd);
          if (relToSsh.startsWith('..') || path.isAbsolute(relToSsh)) {
            warnings.push(`Skipped glob Include pattern outside ~/.ssh/: ${pat}`);
            continue;
          }
          const relPattern = path
            .relative(canonicalGlobCwd, path.resolve(canonicalGlobCwd, path.relative(globCwd, resolvedPattern)))
            .replace(/\\/g, '/');
          try {
            const matched = await glob([relPattern], {
              cwd: canonicalGlobCwd,
              dot: true,
              onlyFiles: true,
              absolute: true,
              followSymbolicLinks: false,
            });
            targetPaths = matched.map((m) => path.resolve(m)).sort();
          } catch {
            warnings.push(`Failed to expand glob Include pattern: ${pat}`);
            continue;
          }
        } else {
          targetPaths = [path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(baseDir, expanded)];
        }

        const reader = opts.readInclude ?? defaultReadInclude;
        for (const resolved of targetPaths) {
          if (includeState.count >= MAX_INCLUDE_COUNT) {
            warnings.push(`Skipped Include path exceeding max include count (${MAX_INCLUDE_COUNT}): ${pat}`);
            break;
          }
          if (isUncOrNetworkPath(resolved)) {
            warnings.push(`Skipped UNC Include path: ${resolved}`);
            continue;
          }
          if (visited.has(resolved)) continue;
          visited.add(resolved);
          includeState.count += 1;
          const included = await reader(resolved);
          if (included !== null) {
            if (Buffer.byteLength(included, 'utf8') > MAX_INCLUDE_FILE_BYTES) {
              warnings.push(`Skipped Include file exceeding max size (${MAX_INCLUDE_FILE_BYTES} bytes): ${pat}`);
              continue;
            }
            const sub = await parseSshConfig(included, {
              baseDir: path.dirname(resolved),
              readInclude: opts.readInclude,
              _visited: visited,
              _depth: depth + 1,
              _includeState: includeState,
            });
            hosts.push(...sub.hosts);
            warnings.push(...sub.warnings);
          }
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
      const cleanHost = stripQuotes(value);
      if (isUncOrNetworkPath(cleanHost)) {
        warnings.push(`Rejected UNC HostName for Host ${current.aliases.join(' ')}: ${cleanHost}`);
      } else {
        current.hostname = cleanHost;
      }
    } else if (directive === 'user') {
      const cleanUser = stripQuotes(value);
      if (isUncOrNetworkPath(cleanUser)) {
        warnings.push(`Rejected UNC User for Host ${current.aliases.join(' ')}: ${cleanUser}`);
      } else {
        current.username = cleanUser;
      }
    } else if (directive === 'port') {
      const parsedPort = Number(stripQuotes(value));
      if (Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535) {
        current.port = parsedPort;
      }
    } else if (directive === 'identityfile') {
      const cleanId = stripQuotes(value);
      if (isUncOrNetworkPath(cleanId)) {
        warnings.push(`Rejected UNC IdentityFile for Host ${current.aliases.join(' ')}: ${cleanId}`);
      } else if (!current.identityFile) {
        try {
          current.identityFile = expandHomePath(cleanId);
        } catch {
          warnings.push(`Rejected UNC IdentityFile for Host ${current.aliases.join(' ')}: ${cleanId}`);
        }
      }
    } else if (directive === 'proxyjump') {
      const cleanJump = stripQuotes(value);
      if (isUncOrNetworkPath(cleanJump)) {
        warnings.push(`Rejected UNC ProxyJump for Host ${current.aliases.join(' ')}: ${cleanJump}`);
      } else {
        current.proxyJump = cleanJump;
      }
    } else if (directive === 'proxycommand') {
      const cleanCmd = stripQuotes(value);
      if (isUncOrNetworkPath(cleanCmd)) {
        warnings.push(`Rejected UNC ProxyCommand for Host ${current.aliases.join(' ')}: ${cleanCmd}`);
      } else {
        current.proxyCommand = cleanCmd;
        warnings.push(
          `Host "${current.aliases.join(' ')}" uses ProxyCommand — imported disabled for ProxyCommand until explicitly approved.`
        );
      }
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
        const v = stripQuotes(line.slice(eq + 1));
        if (k === 'ansible_user' || k === 'ansible_ssh_user') {
          groups[currentGroup].username = v;
        } else if (k === 'ansible_port' || k === 'ansible_ssh_port') {
          const p = Number(v);
          if (Number.isInteger(p) && p >= 1 && p <= 65535) groups[currentGroup].port = p;
        } else if (k === 'ansible_ssh_private_key_file') {
          if (isUncOrNetworkPath(v)) {
            warnings.push(`Rejected UNC key path in [${currentGroup}:vars]: ${v}`);
          } else {
            try {
              groups[currentGroup].identityFile = expandHomePath(v);
            } catch {
              warnings.push(`Rejected UNC key path in [${currentGroup}:vars]: ${v}`);
            }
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
        vars[tok.slice(0, eq)] = stripQuotes(tok.slice(eq + 1));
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
        try {
          identityFile = expandHomePath(vars.ansible_ssh_private_key_file);
        } catch {
          warnings.push(`Rejected UNC key path for host "${alias}": ${vars.ansible_ssh_private_key_file}`);
        }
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
