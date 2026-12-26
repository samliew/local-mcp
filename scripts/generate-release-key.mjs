#!/usr/bin/env node
// @ts-check
/**
 * Offline Ed25519 release signing keypair generator for `local-mcp`.
 *
 * Writes the PKCS#8 private key PEM to a user-specified path outside any git
 * repository with mode `0o600` (refusing to overwrite existing files), and
 * prints the SPKI public key PEM plus setup instructions.
 *
 * Usage:
 *   node scripts/generate-release-key.mjs <path-to-private-key.pem>
 */
import crypto from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

/**
 * Returns `true` if `candidate` is equal to or nested inside `dir`.
 *
 * @param {string} candidate
 * @param {string} dir
 * @returns {boolean}
 */
function isInsideDir(candidate, dir) {
  const rel = path.relative(dir, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Checks whether any existing ancestor directory contains a `.git` entry.
 *
 * @param {string} targetPath
 * @returns {boolean}
 */
function isInsideAnyGitRepo(targetPath) {
  let current = path.dirname(targetPath);
  while (true) {
    if (existsSync(path.join(current, '.git'))) {
      return true;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

/**
 * Resolves the canonical target path by realpath-ing the deepest existing ancestor
 * directory (prevents symlinks from redirecting writes into a git repository).
 *
 * @param {string} rawPath
 * @returns {string}
 */
function resolveCanonicalTarget(rawPath) {
  const abs = path.resolve(rawPath);
  /** @type {string[]} */
  const missingSegments = [];
  let probe = abs;
  while (!existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    missingSegments.unshift(path.basename(probe));
    probe = parent;
  }
  const realBase = existsSync(probe) ? realpathSync(probe) : probe;
  return path.join(realBase, ...missingSegments);
}

/**
 * Parses CLI arguments and returns the destination path for the private key.
 *
 * @param {string[]} argv
 * @returns {string}
 */
function parseOutputPath(argv) {
  const args = argv.slice(2);
  if (args.length === 0 || args.includes('-h') || args.includes('--help')) {
    console.error('Usage: node scripts/generate-release-key.mjs <output-private-key-path>');
    process.exit(args.length === 0 ? 1 : 0);
  }
  if (args[0] === '--out' && args[1] && args.length === 2) {
    return args[1];
  }
  if (args.length === 1 && !args[0].startsWith('-')) {
    return args[0];
  }
  console.error('Error: Provide a single output path for the Ed25519 private key PEM.');
  console.error('Usage: node scripts/generate-release-key.mjs <output-private-key-path>');
  process.exit(1);
}

function main() {
  const rawOut = parseOutputPath(process.argv);
  const targetPath = resolveCanonicalTarget(rawOut);
  const realRepoRoot = existsSync(REPO_ROOT) ? realpathSync(REPO_ROOT) : REPO_ROOT;

  if (isInsideDir(targetPath, realRepoRoot) || isInsideAnyGitRepo(targetPath)) {
    console.error(
      `Refusing to write private signing key inside a git repository: ${targetPath}\n` +
        'Choose an offline path outside the repo (e.g., ~/.config/local-mcp-keys/release-ed25519.pem).'
    );
    process.exit(1);
  }

  if (existsSync(targetPath)) {
    console.error(`Refusing to overwrite existing file: ${targetPath}`);
    process.exit(1);
  }

  const parentDir = path.dirname(targetPath);
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString().trim();

  writeFileSync(targetPath, privatePem, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  chmodSync(targetPath, 0o600);

  const publicLines = publicPem.split('\n');
  console.log(`Ed25519 private signing key written to: ${targetPath} (mode 0600)\n`);
  console.log('Public key PEM:');
  console.log(publicPem);
  console.log('\nNext steps:');
  console.log('1. Store the private key securely offline and set the GitHub Actions secret:');
  console.log(`   gh secret set RELEASE_SIGNING_KEY_PEM < "${targetPath}"`);
  console.log('2. Replace PINNED_RELEASE_PUBLIC_KEY_PEM in src/shared/update-manager.js with:');
  console.log('   export const PINNED_RELEASE_PUBLIC_KEY_PEM = [');
  for (const line of publicLines) {
    console.log(`     '${line}',`);
  }
  console.log("   ].join('\\n');");
  console.log('3. Commit and publish the updated public key BEFORE cutting your next signed release.');
}

main();
