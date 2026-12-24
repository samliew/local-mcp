// @ts-check
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Patches MeshCentral's entrypoint so it expects `node-windows@1.0.0-beta.8` and
 * never invokes `npm install --save-exact --no-optional --omit=optional` against
 * the host repository.
 *
 * @param {string} [targetPath]
 * @returns {{ exists: boolean, patched: boolean, changes: string[] }}
 */
export function patchMeshCentral(targetPath = path.resolve('node_modules/meshcentral/meshcentral.js')) {
  if (!fs.existsSync(targetPath)) {
    return { exists: false, patched: false, changes: [] };
  }
  const source = fs.readFileSync(targetPath, 'utf8');
  let next = source;
  /** @type {string[]} */
  const changes = [];

  if (next.includes("'node-windows@0.1.14'")) {
    next = next.replaceAll("'node-windows@0.1.14'", "'node-windows@1.0.0-beta.8'");
    changes.push('node-windows@1.0.0-beta.8');
  }
  if (next.includes('--save-exact --no-audit --no-optional --omit=optional')) {
    next = next.replaceAll(
      '--save-exact --no-audit --no-optional --omit=optional',
      '--no-save --no-audit --include=optional'
    );
    changes.push('InstallModuleEx --no-save --include=optional');
  }
  if (next.includes('--save-exact --no-audit --omit=optional --no-fund')) {
    next = next.replaceAll(
      '--save-exact --no-audit --omit=optional --no-fund',
      '--no-save --no-audit --include=optional --no-fund'
    );
    changes.push('InstallModuleEx debug args');
  }

  if (next !== source) {
    fs.writeFileSync(targetPath, next, 'utf8');
    return { exists: true, patched: true, changes };
  }
  return { exists: true, patched: false, changes: [] };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  patchMeshCentral();
}
