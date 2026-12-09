// @ts-check
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { checkSecretGuard } from './secret-guard.js';
import { IGNORED_DIRS } from './tools/fs-tools.js';

/** Maximum bytes returned inline by `resources/read`. */
const MAX_RESOURCE_BYTES = 2 * 1024 * 1024;
/** Maximum bytes of a binary file returned as a base64 blob. */
const MAX_BLOB_BYTES = 1024 * 1024;
/** Default `resources/list` and `tools/list` page size. */
export const DEFAULT_PAGE_SIZE = 100;

/** @type {Readonly<Record<string, string>>} */
const MIME_BY_EXT = Object.freeze({
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.ts': 'text/typescript',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.html': 'text/html',
  '.css': 'text/css',
  '.scss': 'text/x-scss',
  '.yml': 'text/yaml',
  '.yaml': 'text/yaml',
  '.txt': 'text/plain',
  '.py': 'text/x-python',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
});

/**
 * @typedef {Object} McpResource
 * @property {string} uri
 * @property {string} name
 * @property {string} [description]
 * @property {string} [mimeType]
 * @property {number} [size]
 */

/**
 * Guesses a MIME type from a file name.
 *
 * @param {string} name
 * @returns {string}
 */
export function mimeFor(name) {
  return MIME_BY_EXT[path.extname(name).toLowerCase()] ?? 'text/plain';
}

/**
 * Builds a `lmcp-folder:///<mount>/<path>` resource URI.
 *
 * @param {string} mountName
 * @param {string} relPath
 * @returns {string}
 */
export function buildResourceUri(mountName, relPath) {
  const segments = [mountName, ...relPath.split('/').filter(Boolean)].map(encodeURIComponent);
  return `lmcp-folder:///${segments.join('/')}`;
}

/**
 * Parses a resource URI produced by {@link buildResourceUri}.
 *
 * @param {string} uri
 * @returns {{ mount: string, path: string }}
 */
export function parseResourceUri(uri) {
  /** @type {URL} */
  let url;
  try {
    url = new URL(uri);
  } catch {
    throw new Error(`Invalid resource URI: ${uri}`);
  }
  if (url.protocol !== 'lmcp-folder:') throw new Error(`Unsupported resource URI scheme: ${url.protocol}`);
  const segments = url.pathname
    .split('/')
    .filter(Boolean)
    .map((s) => decodeURIComponent(s));
  const [mount, ...rest] = segments;
  if (!mount) throw new Error('Resource URI is missing a mount name.');
  return { mount, path: rest.join('/') };
}

/**
 * Slices `items` using an opaque offset cursor.
 *
 * @template T
 * @param {T[]} items
 * @param {string | undefined} cursor
 * @param {number} [pageSize]
 * @returns {{ page: T[], nextCursor?: string }}
 */
export function paginate(items, cursor, pageSize = DEFAULT_PAGE_SIZE) {
  let offset = 0;
  if (cursor !== undefined && cursor !== '') {
    const decoded = Number(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    if (!Number.isInteger(decoded) || decoded < 0) throw new Error('Invalid cursor.');
    offset = decoded;
  }
  const page = items.slice(offset, offset + pageSize);
  const end = offset + page.length;
  return end < items.length ? { page, nextCursor: Buffer.from(String(end)).toString('base64url') } : { page };
}

/**
 * Lists mount roots and their visible top-level files as MCP resources.
 *
 * @param {import('./mount-manager.js').MountManager} mounts
 * @param {{ secretGuardEnabled?: boolean }} [opts]
 * @returns {Promise<McpResource[]>}
 */
export async function listAllResources(mounts, opts = {}) {
  /** @type {McpResource[]} */
  const out = [];
  for (const mount of mounts.listMounts()) {
    out.push({
      uri: buildResourceUri(mount.name, ''),
      name: mount.name,
      description: `Root of mounted folder "${mount.name}" (directory listing).`,
      mimeType: 'application/json',
    });
    /** @type {import('node:fs').Dirent[]} */
    let entries;
    try {
      entries = await readdir(mount.rootPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isFile()) continue;
      if (checkSecretGuard(e.name, { enabled: opts.secretGuardEnabled !== false }).blocked) continue;
      out.push({
        uri: buildResourceUri(mount.name, e.name),
        name: `${mount.name}/${e.name}`,
        mimeType: mimeFor(e.name),
      });
    }
  }
  return out;
}

/**
 * Reads a resource: directories return a JSON listing, text files return text, small binaries return base64.
 *
 * @param {import('./mount-manager.js').MountManager} mounts
 * @param {string} uri
 * @param {{ secretGuardEnabled?: boolean }} [opts]
 * @returns {Promise<{ uri: string, mimeType: string, text?: string, blob?: string }>}
 */
export async function readResourceContents(mounts, uri, opts = {}) {
  const parsed = parseResourceUri(uri);
  const { mount, absPath, relPath } = await mounts.resolvePath({
    mount: parsed.mount,
    path: parsed.path,
    mustExist: true,
  });
  const sg = opts.secretGuardEnabled !== false;
  if (relPath && checkSecretGuard(relPath, { enabled: sg }).blocked) {
    throw new Error(checkSecretGuard(relPath, { enabled: sg }).reason ?? 'Blocked by Secret Guard.');
  }
  const st = await stat(absPath);
  if (st.isDirectory()) {
    const entries = await readdir(absPath, { withFileTypes: true });
    const items = entries
      .filter((e) => !IGNORED_DIRS.has(e.name))
      .filter((e) => !checkSecretGuard(relPath ? `${relPath}/${e.name}` : e.name, { enabled: sg }).blocked)
      .map((e) => ({
        name: e.name,
        type: e.isDirectory() ? 'dir' : 'file',
        uri: buildResourceUri(mount.name, relPath ? `${relPath}/${e.name}` : e.name),
      }));
    return { uri, mimeType: 'application/json', text: JSON.stringify({ mount: mount.name, path: relPath, items }) };
  }
  if (st.size > MAX_RESOURCE_BYTES) {
    throw new Error(`Resource exceeds maximum inline size (${MAX_RESOURCE_BYTES} bytes).`);
  }
  const buf = await readFile(absPath);
  if (buf.includes(0)) {
    if (buf.length > MAX_BLOB_BYTES) throw new Error(`Binary resource exceeds ${MAX_BLOB_BYTES} bytes.`);
    return {
      uri,
      mimeType: mimeFor(absPath) === 'text/plain' ? 'application/octet-stream' : mimeFor(absPath),
      blob: buf.toString('base64'),
    };
  }
  return { uri, mimeType: mimeFor(absPath), text: buf.toString('utf8') };
}

/**
 * Suggests argument values for `completion/complete` (mount names and paths).
 *
 * @param {import('./mount-manager.js').MountManager} mounts
 * @param {string} argName
 * @param {string} value
 * @param {Record<string, string>} [context]
 * @param {{ secretGuardEnabled?: boolean }} [opts]
 * @returns {Promise<string[]>}
 */
export async function completeArgument(mounts, argName, value, context = {}, opts = {}) {
  const needle = value.toLowerCase();
  if (argName === 'mount') {
    return mounts
      .listMounts()
      .map((m) => m.name)
      .filter((n) => n.toLowerCase().startsWith(needle));
  }
  if (argName !== 'path') return [];
  const mountName = context.mount ?? mounts.listMounts()[0]?.name;
  if (!mountName) return [];
  const normalized = value.replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  const dirPart = slash === -1 ? '' : normalized.slice(0, slash);
  const prefix = (slash === -1 ? normalized : normalized.slice(slash + 1)).toLowerCase();
  try {
    const { absPath, relPath } = await mounts.resolvePath({ mount: mountName, path: dirPart, mustExist: true });
    const entries = await readdir(absPath, { withFileTypes: true });
    return entries
      .filter((e) => !IGNORED_DIRS.has(e.name) && e.name.toLowerCase().startsWith(prefix))
      .map((e) => {
        const rel = relPath ? `${relPath}/${e.name}` : e.name;
        return {
          rel: e.isDirectory() ? `${rel}/` : rel,
          blocked: checkSecretGuard(rel, { enabled: opts.secretGuardEnabled !== false }).blocked,
        };
      })
      .filter((e) => !e.blocked)
      .map((e) => e.rel)
      .slice(0, 100);
  } catch {
    return [];
  }
}
