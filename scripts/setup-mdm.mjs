// @ts-check
/**
 * Standalone idempotent CLI installer for Mister Download Manager (`npm run setup:mdm`).
 *
 * Downloads the verified portable MDM archive into `<config.dataDir>/bin/mdm/`
 * (overridable via `LOCAL_MCP_MDM_BIN_DIR` or `--bin-dir`), verifies SHA-256 against
 * `SHA256SUMS.txt`, extracts safely, and runs `misterdownloadmanager --self-check`.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_MDM_VERSION,
  installMdmPortable,
  resolveDefaultMdmBinDir,
  resolveMdmBinaries,
  runMdmSelfCheck,
} from '../src/local-download/mdm-installer.js';

/**
 * Parses CLI flags for `scripts/setup-mdm.mjs`.
 *
 * @param {string[]} argv
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ binDir: string, version: string, force: boolean, checkOnly: boolean }}
 */
export function parseSetupMdmArgs(argv = process.argv.slice(2), env = process.env) {
  let binDir = resolveDefaultMdmBinDir(env);
  let version = DEFAULT_MDM_VERSION;
  let force = false;
  let checkOnly = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--force') {
      force = true;
    } else if (arg === '--check' || arg === '--self-check') {
      checkOnly = true;
    } else if (arg === '--latest') {
      version = 'latest';
    } else if (arg === '--version') {
      if (!argv[i + 1]) throw new Error('Missing value for --version.');
      version = argv[++i];
    } else if (arg === '--bin-dir') {
      if (!argv[i + 1]) throw new Error('Missing value for --bin-dir.');
      binDir = path.resolve(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        [
          'Usage: node scripts/setup-mdm.mjs [options]',
          '',
          'Options:',
          `  --version <ver>  Install a specific MDM release (default: ${DEFAULT_MDM_VERSION})`,
          '  --latest         Resolve and install the latest GitHub release',
          '  --bin-dir <dir>  Override managed binary directory (default: ~/.local-mcp/bin/mdm)',
          '  --force          Re-download and overwrite an existing installation',
          '  --check          Run --self-check on the existing binary without downloading',
        ].join('\n')
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument "${arg}". Run with --help for usage.`);
    }
  }

  return { binDir, version, force, checkOnly };
}

/**
 * Ensures portable Mister Download Manager is installed and verified in `binDir`.
 *
 * @param {{
 *   binDir?: string,
 *   version?: string,
 *   force?: boolean,
 *   checkOnly?: boolean,
 *   log?: (line: string) => void,
 * }} [options]
 * @returns {Promise<Record<string, unknown>>}
 */
export async function ensureMdmInstalled(options = {}) {
  const binDir = path.resolve(options.binDir ?? resolveDefaultMdmBinDir());
  const version = options.version ?? DEFAULT_MDM_VERSION;
  const force = Boolean(options.force);
  const checkOnly = Boolean(options.checkOnly);
  const log = options.log ?? ((line) => console.log(line));

  const existing = resolveMdmBinaries({ binDir });

  if (checkOnly) {
    if (!existing.installed || !existing.appBin) {
      throw new Error(`Mister Download Manager is not installed in "${binDir}". Run without --check to install.`);
    }
    const selfCheck = await runMdmSelfCheck(existing.appBin);
    log(`MDM binary     : ${existing.appBin}`);
    log(`MDM version    : ${existing.versionInfo?.version ?? 'unknown'}`);
    log(`Self-check     : ${selfCheck.headlessReady ? 'OK' : 'FAILED'} (code=${selfCheck.code})`);
    if (selfCheck.warning) log(`Warning        : ${selfCheck.warning}`);
    if (selfCheck.error) log(`Error          : ${selfCheck.error}`);
    return {
      ok: selfCheck.headlessReady,
      installed: true,
      skipped: true,
      appBin: existing.appBin,
      cliBin: existing.cliBin,
      selfCheck,
    };
  }

  if (
    !force &&
    existing.installed &&
    existing.appBin &&
    version !== 'latest' &&
    existing.versionInfo?.version === version.replace(/^v/i, '')
  ) {
    const selfCheck = await runMdmSelfCheck(existing.appBin);
    log(`Mister Download Manager v${existing.versionInfo.version} is already installed at ${existing.appBin}.`);
    log(`Self-check     : ${selfCheck.headlessReady ? 'OK' : 'FAILED'} (code=${selfCheck.code})`);
    if (selfCheck.warning) log(`Warning        : ${selfCheck.warning}`);
    return {
      ok: selfCheck.headlessReady,
      skipped: true,
      version: existing.versionInfo.version,
      appBin: existing.appBin,
      cliBin: existing.cliBin,
      selfCheck,
    };
  }

  log(`Installing Mister Download Manager (${version}) into ${binDir}...`);
  const result = await installMdmPortable({ binDir, version });
  log(`Installed      : v${result.version} (${result.asset})`);
  log(`SHA-256        : ${result.sha256}`);
  log(`App binary     : ${result.appBin}`);
  if (result.cliBin) log(`CLI binary     : ${result.cliBin}`);
  if (result.selfCheck) {
    log(`Self-check     : ${result.selfCheck.headlessReady ? 'OK' : 'FAILED'} (code=${result.selfCheck.code})`);
    if (result.selfCheck.warning) log(`Warning        : ${result.selfCheck.warning}`);
    if (result.selfCheck.error) log(`Error          : ${result.selfCheck.error}`);
  }
  return result;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  const args = parseSetupMdmArgs();
  ensureMdmInstalled(args)
    .then((res) => {
      if (res.ok === false) process.exit(1);
    })
    .catch((err) => {
      console.error(`setup:mdm failed: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
