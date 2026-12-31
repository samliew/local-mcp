// @ts-check
import { randomBytes } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { defaultProfileDirForEngine, VALID_BROWSER_ENGINES } from '../shared/config.js';

/** Valid profile or storage-state identifier: lowercase alphanumeric start, max 48 chars. */
export const PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/;

/**
 * Checks whether a profile or storage-state name is safe and matches {@link PROFILE_NAME_RE}.
 *
 * @param {unknown} name
 * @returns {boolean}
 */
export function isValidProfileName(name) {
  return typeof name === 'string' && PROFILE_NAME_RE.test(name);
}

/**
 * Validates and normalises a browser engine string.
 *
 * @param {string} engine
 * @returns {import('../shared/config.js').BrowserEngine}
 */
function assertValidEngine(engine) {
  const norm = typeof engine === 'string' ? engine.trim().toLowerCase() : '';
  if (!VALID_BROWSER_ENGINES.has(norm)) {
    throw new Error(`Invalid browserEngine "${engine}". Must be chrome, chromium, msedge, firefox, or webkit.`);
  }
  return /** @type {import('../shared/config.js').BrowserEngine} */ (norm);
}

/**
 * Validates a profile or storage-state name, rejecting traversal and invalid characters.
 *
 * @param {string} name
 * @returns {string}
 */
function assertValidProfileName(name) {
  if (!isValidProfileName(name)) {
    throw new Error(
      `Invalid profile name "${name}". Use 1-48 lowercase letters, digits, hyphens, or underscores starting with a letter or digit.`
    );
  }
  return name;
}

/**
 * Ensures `targetPath` is strictly confined within `baseDir`.
 *
 * @param {string} baseDir
 * @param {string} targetPath
 * @param {string} label
 * @returns {string}
 */
function assertConfined(baseDir, targetPath, label) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new Error(`Refusing ${label} outside confined directory.`);
  }
  // Verify realpath containment for the deepest existing ancestor chain to defeat symlink escapes.
  let realBase = resolvedBase;
  try {
    realBase = realpathSync(resolvedBase);
  } catch {
    // Base dir may not exist yet; check deepest existing ancestor of baseDir.
    let probeBase = resolvedBase;
    while (probeBase !== path.dirname(probeBase)) {
      try {
        const rp = realpathSync(probeBase);
        realBase = path.join(rp, path.relative(probeBase, resolvedBase));
        break;
      } catch {
        probeBase = path.dirname(probeBase);
      }
    }
  }
  let probeTarget = resolvedTarget;
  while (probeTarget !== path.dirname(probeTarget)) {
    try {
      const lst = lstatSync(probeTarget);
      if (lst.isSymbolicLink()) {
        throw new Error(`Refusing ${label} symbolic link outside confined directory.`);
      }
      const realProbe = realpathSync(probeTarget);
      const effectiveTarget = path.join(realProbe, path.relative(probeTarget, resolvedTarget));
      if (!effectiveTarget.startsWith(realBase + path.sep) && effectiveTarget !== realBase) {
        throw new Error(`Refusing ${label} symbolic link outside confined directory.`);
      }
      break;
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('Refusing ')) throw err;
      probeTarget = path.dirname(probeTarget);
    }
  }
  return resolvedTarget;
}

/**
 * Resolves the filesystem directory for a named per-engine browser profile.
 * Preserves `~/.local-mcp/chrome-profile` (and engine default dirs) when `name === 'default'`.
 *
 * @param {string} dataDir
 * @param {string} engine
 * @param {string} [name]
 * @returns {string}
 */
export function resolveNamedProfileDir(dataDir, engine, name = 'default') {
  const eng = assertValidEngine(engine);
  const profileName = assertValidProfileName(name);
  if (profileName === 'default') {
    return defaultProfileDirForEngine(dataDir, eng);
  }
  const baseDir = path.join(dataDir, 'profiles', eng);
  return assertConfined(baseDir, path.join(baseDir, profileName), 'profile path');
}

/**
 * Resolves the confined filesystem path for a Playwright `storageState.json` file.
 *
 * @param {string} dataDir
 * @param {string} engine
 * @param {string} name
 * @returns {string}
 */
export function resolveStorageStatePath(dataDir, engine, name) {
  const eng = assertValidEngine(engine);
  const stateName = assertValidProfileName(name);
  const statesDir = path.join(dataDir, 'profiles', eng, 'states');
  return assertConfined(statesDir, path.join(statesDir, `${stateName}.json`), 'storageState path');
}

/**
 * Returns `true` if a path points inside a protected `profiles/<engine>/states/` directory.
 *
 * @param {string} filePath
 * @returns {boolean}
 */
export function isStorageStateProtectedPath(filePath) {
  if (typeof filePath !== 'string' || !filePath) return false;
  const normalised = path.posix.normalize(filePath.replace(/\\/g, '/')).toLowerCase();
  return /(?:^|\/)profiles\/(?:chrome|chromium|msedge|firefox|webkit)\/states\/[^/]+\.json$/.test(normalised);
}

/**
 * Refuses operations on symbolic links to prevent escaping confined profile directories.
 *
 * @param {string} targetPath
 * @param {string} label
 * @returns {Promise<boolean>} True if the path exists and is not a symlink; false if ENOENT.
 */
async function assertNotSymlink(targetPath, label) {
  try {
    const info = await lstat(targetPath);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing ${label}: target must not be a symbolic link.`);
    }
    return true;
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

/**
 * Lists named profiles available for the given engine (always includes `'default'`).
 *
 * @param {string} dataDir
 * @param {string} engine
 * @returns {Promise<Array<{ name: string, path: string, exists: boolean }>>}
 */
export async function listNamedProfiles(dataDir, engine) {
  const eng = assertValidEngine(engine);
  const defaultPath = defaultProfileDirForEngine(dataDir, eng);
  let defaultExists;
  try {
    defaultExists = (await stat(defaultPath)).isDirectory();
  } catch {
    defaultExists = false;
  }
  /** @type {Array<{ name: string, path: string, exists: boolean }>} */
  const out = [{ name: 'default', path: defaultPath, exists: defaultExists }];

  const baseDir = path.join(dataDir, 'profiles', eng);
  try {
    const entries = await readdir(baseDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === 'states' || entry.name === 'default') continue;
      if (!isValidProfileName(entry.name)) continue;
      out.push({ name: entry.name, path: path.join(baseDir, entry.name), exists: true });
    }
  } catch {
    // Directory not created yet.
  }
  return out;
}

/**
 * Creates a named per-engine profile directory with owner-only (`0o700`) permissions.
 *
 * @param {string} dataDir
 * @param {string} engine
 * @param {string} name
 * @returns {Promise<string>}
 */
export async function createNamedProfile(dataDir, engine, name) {
  const dir = resolveNamedProfileDir(dataDir, engine, name);
  await assertNotSymlink(dir, 'profile creation');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/**
 * Deletes a non-default named per-engine profile directory.
 *
 * @param {string} dataDir
 * @param {string} engine
 * @param {string} name
 * @returns {Promise<boolean>}
 */
export async function deleteNamedProfile(dataDir, engine, name) {
  const profileName = assertValidProfileName(name);
  if (profileName === 'default') {
    throw new Error('Cannot delete the default browser profile.');
  }
  const dir = resolveNamedProfileDir(dataDir, engine, profileName);
  const exists = await assertNotSymlink(dir, 'profile deletion');
  if (!exists) {
    return false;
  }
  await rm(dir, { recursive: true, force: true });
  return true;
}

/**
 * Writes a Playwright `storageState.json` atomically with owner-only (`0o600`) permissions.
 *
 * @param {string} dataDir
 * @param {string} engine
 * @param {string} name
 * @param {unknown} stateObj
 * @returns {Promise<string>}
 */
export async function writeStorageState(dataDir, engine, name, stateObj) {
  if (!stateObj || typeof stateObj !== 'object' || Array.isArray(stateObj)) {
    throw new Error('storageState payload must be a JSON object.');
  }
  const filePath = resolveStorageStatePath(dataDir, engine, name);
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  await assertNotSymlink(filePath, 'storageState write');
  await writeFile(tmpPath, JSON.stringify(stateObj, null, 2), { encoding: 'utf8', mode: 0o600 });
  try {
    if (process.platform !== 'win32') {
      await chmod(tmpPath, 0o600);
    }
    await rename(tmpPath, filePath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  return filePath;
}

/**
 * Reads and parses a confined Playwright `storageState.json` file.
 *
 * @param {string} dataDir
 * @param {string} engine
 * @param {string} name
 * @returns {Promise<Record<string, unknown>>}
 */
export async function readStorageState(dataDir, engine, name) {
  const filePath = resolveStorageStatePath(dataDir, engine, name);
  await assertNotSymlink(filePath, 'storageState read');
  const raw = await readFile(filePath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid storageState JSON in "${name}.json".`);
  }
  return /** @type {Record<string, unknown>} */ (parsed);
}

/**
 * Lists saved `storageState.json` names for the given engine.
 *
 * @param {string} dataDir
 * @param {string} engine
 * @returns {Promise<string[]>}
 */
export async function listStorageStates(dataDir, engine) {
  const eng = assertValidEngine(engine);
  const statesDir = path.join(dataDir, 'profiles', eng, 'states');
  try {
    const entries = await readdir(statesDir, { withFileTypes: true });
    return entries
      .filter((e) => e.isFile() && e.name.endsWith('.json'))
      .map((e) => e.name.slice(0, -'.json'.length))
      .filter((n) => isValidProfileName(n))
      .sort();
  } catch {
    return [];
  }
}

/**
 * Deletes a saved `storageState.json` file.
 *
 * @param {string} dataDir
 * @param {string} engine
 * @param {string} name
 * @returns {Promise<boolean>}
 */
export async function deleteStorageState(dataDir, engine, name) {
  const filePath = resolveStorageStatePath(dataDir, engine, name);
  const exists = await assertNotSymlink(filePath, 'storageState deletion');
  if (!exists) return false;
  try {
    await unlink(filePath);
    return true;
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}
