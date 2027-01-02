// @ts-check
import fs from 'node:fs';
import path from 'node:path';

/**
 * Resolves the `codex` binary directly without `shell: true`
 * (avoids Node 22 `.cmd`/`.bat` `EINVAL`).
 *
 * @param {string[]} candidates
 * @returns {{ bin: string, prefixArgs: string[] } | null}
 */
function resolveCodexBinary(candidates) {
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
          const jsCandidate = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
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
 * Edge CLI adapter for OpenAI Codex (`codex`).
 *
 * @type {{
 *   id: 'codex',
 *   label: string,
 *   extraEnvAllowlist: readonly string[],
 *   detect: () => Promise<{ available: boolean, bin: string | null, reason?: string }>,
 *   buildCommand: (opts: { profile: import('../profiles.js').AgentProfile, prompt: string, cwd: string, readOnly: boolean }) => { bin: string, args: string[], cwd: string, stdin: string },
 *   parseOutput: (stdout: string, stderr: string, exitCode: number) => { summary: string, output: string, ok: boolean },
 * }}
 */
export const codexAdapter = {
  id: 'codex',
  label: 'Codex CLI',
  extraEnvAllowlist: Object.freeze(['OPENAI_API_KEY', 'CODEX_HOME']),

  async detect() {
    const candidates = process.platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex'] : ['codex'];
    const found = resolveCodexBinary(candidates);
    if (!found) {
      return { available: false, bin: null, reason: 'codex binary not found on PATH.' };
    }
    return { available: true, bin: found.bin };
  },

  buildCommand({ profile, prompt, cwd, readOnly }) {
    const candidates = process.platform === 'win32' ? ['codex.exe', 'codex.cmd', 'codex'] : ['codex'];
    const found = resolveCodexBinary(candidates);
    if (!found) {
      throw new Error('Codex CLI binary not found on PATH.');
    }
    const sandboxMode = readOnly ? 'read-only' : 'workspace-write';
    const fullPrompt = profile.instructions ? `${profile.instructions}\n\nTask:\n${prompt}` : prompt;
    const args = [...found.prefixArgs, 'exec', '--sandbox', sandboxMode, '--cd', cwd, '-'];
    return { bin: found.bin, args, cwd, stdin: fullPrompt };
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
