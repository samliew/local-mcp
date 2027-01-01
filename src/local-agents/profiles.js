// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import { getDefaultDataDir } from '../shared/runtime-info.js';

/**
 * @typedef {Object} AgentProfile
 * @property {string} name
 * @property {string} adapter - Adapter ID (e.g. `'claude-code'`, `'codex'`).
 * @property {boolean} read_only
 * @property {number} max_duration_sec
 * @property {string[]} allowed_tools
 * @property {string} instructions - Markdown body / system prompt.
 * @property {'data_dir' | 'mount'} source
 * @property {string} filePath
 */

const DEFAULT_MAX_DURATION_SEC = 300;
const MAX_DURATION_SEC_CAP = 900;
const MAX_PROFILE_BYTES = 64 * 1024;

/**
 * Parses minimal YAML frontmatter (`--- ... ---`) from a Markdown agent profile.
 *
 * @param {string} rawText
 * @returns {{ meta: Record<string, unknown>, body: string }}
 */
export function parseProfileFrontmatter(rawText) {
  const normalized = String(rawText ?? '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { meta: {}, body: normalized.trim() };
  }
  const endIdx = normalized.indexOf('\n---\n', 4);
  const altEndIdx = endIdx === -1 ? normalized.indexOf('\n---', 4) : endIdx;
  if (altEndIdx === -1) {
    return { meta: {}, body: normalized.trim() };
  }
  const header = normalized.slice(4, altEndIdx);
  const body = normalized
    .slice(altEndIdx + 4)
    .replace(/^-\s*\n/, '')
    .trim();
  /** @type {Record<string, unknown>} */
  const meta = {};
  for (const rawLine of header.split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    let val = line.slice(colon + 1).trim();
    if (val === 'true') {
      meta[key] = true;
    } else if (val === 'false') {
      meta[key] = false;
    } else if (/^\d+$/.test(val)) {
      meta[key] = Number(val);
    } else if (val.startsWith('[') && val.endsWith(']')) {
      meta[key] = val
        .slice(1, -1)
        .split(',')
        .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
        .filter(Boolean);
    } else {
      val = val.replace(/^['"]|['"]$/g, '');
      meta[key] = val;
    }
  }
  return { meta, body };
}

/**
 * Loads Markdown agent profiles from a single directory safely (skipping symlinks and oversized files).
 *
 * @param {string} dirPath
 * @param {'data_dir' | 'mount'} source
 * @returns {AgentProfile[]}
 */
function loadProfilesFromDir(dirPath, source) {
  /** @type {AgentProfile[]} */
  const out = [];
  if (!dirPath || !fs.existsSync(dirPath)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink() || !entry.name.toLowerCase().endsWith('.md')) {
      continue;
    }
    const filePath = path.join(dirPath, entry.name);
    try {
      const st = fs.statSync(filePath);
      if (st.size > MAX_PROFILE_BYTES) continue;
      const content = fs.readFileSync(filePath, 'utf8');
      const { meta, body } = parseProfileFrontmatter(content);
      const fallbackName = path.basename(entry.name, '.md');
      const name = typeof meta.name === 'string' && meta.name.trim() ? meta.name.trim() : fallbackName;
      const adapter = typeof meta.adapter === 'string' && meta.adapter.trim() ? meta.adapter.trim() : 'claude-code';
      const readOnly = meta.read_only !== false; // Fail-closed default: read-only unless explicitly false.
      const rawDur = Number(meta.max_duration_sec);
      const maxDurationSec =
        Number.isFinite(rawDur) && rawDur > 0
          ? Math.min(MAX_DURATION_SEC_CAP, Math.round(rawDur))
          : DEFAULT_MAX_DURATION_SEC;
      const allowedTools = Array.isArray(meta.allowed_tools)
        ? meta.allowed_tools.map((t) => String(t).trim()).filter(Boolean)
        : [];
      out.push({
        name,
        adapter,
        read_only: readOnly,
        max_duration_sec: maxDurationSec,
        allowed_tools: allowedTools,
        instructions: body,
        source,
        filePath,
      });
    } catch {
      // Skip unreadable profile file.
    }
  }
  return out;
}

/**
 * Loads agent profiles from `<dataDir>/agent-profiles/*.md` and, ONLY when
 * `allowMountProfiles === true`, opt-in per-mount `.local-mcp/agent-profiles/*.md`.
 *
 * @param {{
 *   dataDir?: string,
 *   mountRoot?: string | null,
 *   allowMountProfiles?: boolean,
 * }} [options]
 * @returns {AgentProfile[]}
 */
export function loadAgentProfiles(options = {}) {
  const dataDir = path.resolve(options.dataDir ?? getDefaultDataDir());
  /** @type {Map<string, AgentProfile>} */
  const byName = new Map();

  for (const prof of loadProfilesFromDir(path.join(dataDir, 'agent-profiles'), 'data_dir')) {
    byName.set(prof.name, prof);
  }

  // Opt-in per-mount profiles are strictly OFF by default to mitigate prompt-injection escalation.
  if (options.allowMountProfiles === true && options.mountRoot) {
    const resolvedRoot = path.resolve(options.mountRoot);
    const mountProfDir = path.join(resolvedRoot, '.local-mcp', 'agent-profiles');
    let contained = false;
    try {
      const realRoot = fs.realpathSync(resolvedRoot);
      const realProfDir = fs.realpathSync(mountProfDir);
      contained = realProfDir === realRoot || realProfDir.startsWith(realRoot + path.sep);
    } catch {
      // Ignore missing or unreadable mount profile directory.
    }
    if (contained) {
      for (const prof of loadProfilesFromDir(mountProfDir, 'mount')) {
        // Never allow repo-defined profiles to shadow global dataDir profiles.
        if (!byName.has(prof.name)) {
          byName.set(prof.name, prof);
        }
      }
    }
  }

  return Array.from(byName.values());
}
