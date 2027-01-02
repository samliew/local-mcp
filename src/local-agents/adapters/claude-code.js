// @ts-check
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Resolves a Windows/POSIX executable directly without `shell: true`
 * (avoids Node 22 `.cmd`/`.bat` `EINVAL`).
 *
 * @param {string[]} candidates
 * @returns {{ bin: string, prefixArgs: string[] } | null}
 */
export function resolveDirectBinary(candidates) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const name of candidates) {
    if (path.isAbsolute(name)) {
      if (fs.existsSync(name)) return { bin: name, prefixArgs: [] };
      continue;
    }
    for (const dir of dirs) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) {
        if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(name)) {
          // Resolve underlying JS entrypoint inside npm global bin shim directory if present.
          const jsCandidate = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
          if (fs.existsSync(jsCandidate)) {
            return { bin: process.execPath, prefixArgs: [jsCandidate] };
          }
          continue;
        }
        return { bin: full, prefixArgs: [] };
      }
    }
  }
  return null;
}

/**
 * Edge CLI adapter for Anthropic Claude Code (`claude`).
 *
 * @type {{
 *   id: 'claude-code',
 *   label: string,
 *   extraEnvAllowlist: readonly string[],
 *   detect: () => Promise<{ available: boolean, bin: string | null, reason?: string }>,
 *   buildCommand: (opts: { profile: import('../profiles.js').AgentProfile, prompt: string, cwd: string, readOnly: boolean }) => { bin: string, args: string[], cwd: string, stdin: string, cleanup?: () => void },
 *   parseOutput: (stdout: string, stderr: string, exitCode: number) => { summary: string, output: string, ok: boolean },
 * }}
 */
export const claudeCodeAdapter = {
  id: 'claude-code',
  label: 'Claude Code',
  extraEnvAllowlist: Object.freeze(['ANTHROPIC_API_KEY', 'CLAUDE_CONFIG_DIR']),

  async detect() {
    const candidates = process.platform === 'win32' ? ['claude.exe', 'claude.cmd', 'claude'] : ['claude'];
    const found = resolveDirectBinary(candidates);
    if (!found) {
      return { available: false, bin: null, reason: 'claude binary not found on PATH.' };
    }
    return { available: true, bin: found.bin };
  },

  buildCommand({ profile, prompt, cwd, readOnly }) {
    const candidates = process.platform === 'win32' ? ['claude.exe', 'claude.cmd', 'claude'] : ['claude'];
    const found = resolveDirectBinary(candidates);
    if (!found) {
      throw new Error('Claude Code CLI binary not found on PATH.');
    }
    const args = [...found.prefixArgs, '--print', '--output-format', 'text'];
    if (readOnly) {
      args.push('--permission-mode', 'plan');
    }
    if (Array.isArray(profile.allowed_tools) && profile.allowed_tools.length > 0) {
      args.push('--allowedTools', profile.allowed_tools.join(','));
    }
    /** @type {(() => void) | undefined} */
    let cleanup;
    if (profile.instructions) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lmcp-claude-'));
      const promptFile = path.join(tmpDir, 'system-prompt.md');
      fs.writeFileSync(promptFile, profile.instructions, { encoding: 'utf8', mode: 0o600 });
      args.push('--append-system-prompt-file', promptFile);
      cleanup = () => {
        try {
          fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // Ignore temp cleanup errors.
        }
      };
    }
    return { bin: found.bin, args, cwd, stdin: prompt, ...(cleanup ? { cleanup } : {}) };
  },

  parseOutput(stdout, stderr, exitCode) {
    const out = String(stdout ?? '').trim();
    const err = String(stderr ?? '').trim();
    const ok = exitCode === 0;
    const combined = out || err || (ok ? 'Completed.' : `Exited with code ${exitCode}.`);
    return {
      ok,
      output: combined,
      summary: combined.split(/\r?\n/).slice(0, 6).join('\n').slice(0, 800),
    };
  },
};
