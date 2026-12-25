// @ts-check
/**
 * Shared minimal, Windows-safe subprocess environment builder.
 *
 * Strips ambient secrets (`OPENAI_*`, `ANTHROPIC_*`, `GEMINI_*`, `GH_TOKEN`, `AWS_*`, `LMCP_*`,
 * `NODE_OPTIONS`, `LD_PRELOAD`, `DYLD_*`, `GIT_*`, etc.) while preserving OS runtime essentials
 * required on Linux, macOS, and Windows (including `SystemRoot`, `WINDIR`, `COMSPEC`, `PATHEXT`,
 * `APPDATA`, `LOCALAPPDATA`, `USERPROFILE`, `ProgramFiles`, `TEMP`, `TMP`).
 */

const ALLOWED_SUBPROCESS_ENV_KEYS = new Set([
  // Cross-platform runtime & locale
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'NO_COLOR',
  // Linux / macOS GUI & XDG
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS',
  'XAUTHORITY',
  // Windows runtime essentials
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'APPDATA',
  'LOCALAPPDATA',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'SYSTEMDRIVE',
  'PUBLIC',
  'OS',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
  'USERNAME',
  'USERDOMAIN',
]);

/**
 * Builds an allowlisted subprocess environment map from `baseEnv`, merged with explicit `extra` overrides.
 *
 * @param {Record<string, string | undefined>} [extra]
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @returns {NodeJS.ProcessEnv}
 */
export function buildMinimalSubprocessEnv(extra = {}, baseEnv = process.env) {
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const [k, v] of Object.entries(baseEnv ?? {})) {
    if (v === undefined) continue;
    if (ALLOWED_SUBPROCESS_ENV_KEYS.has(k.toUpperCase())) {
      env[k] = v;
    }
  }
  for (const [k, v] of Object.entries(extra ?? {})) {
    if (v === undefined) {
      delete env[k];
    } else {
      env[k] = v;
    }
  }
  return env;
}
