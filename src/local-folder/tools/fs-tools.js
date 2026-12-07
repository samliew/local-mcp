// @ts-check
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { checkSecretGuard } from '../secret-guard.js';

/**
 * @typedef {Object} FolderToolContext
 * @property {import('../mount-manager.js').MountManager} mounts
 * @property {import('../snapshot-store.js').SnapshotStore} snapshots
 * @property {() => { readOnly: boolean, shellEnabled: boolean }} getSecurity
 */

/**
 * @typedef {Object} FolderToolDefinition
 * @property {string} name
 * @property {'read' | 'write' | 'git' | 'preset' | 'shell' | 'web'} category
 * @property {string} requiredScope
 * @property {string} description
 * @property {Record<string, unknown>} inputSchema
 * @property {(args: Record<string, unknown>, ctx: FolderToolContext) => Promise<unknown>} handler
 */

const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'coverage', '__pycache__', '.venv']);

/**
 * Extracts a lightweight structural outline (functions, classes, headings) from a file.
 *
 * @param {string} content
 * @returns {Array<{ line: number, text: string }>}
 */
function extractOutline(content) {
  const lines = content.split(/\r?\n/);
  /** @type {Array<{ line: number, text: string }>} */
  const out = [];
  const symbolRe =
    /^\s*(?:export\s+)?(?:async\s+)?(?:function\s+\w+|class\s+\w+|const\s+\w+\s*=\s*(?:async\s*)?\(|def\s+\w+|fn\s+\w+|#{1,4}\s+.+)/;
  for (let i = 0; i < lines.length; i++) {
    if (symbolRe.test(lines[i])) {
      out.push({ line: i + 1, text: lines[i].trim().slice(0, 120) });
    }
  }
  return out;
}

/**
 * Builds all filesystem read & write tools for `local-folder`.
 *
 * @returns {FolderToolDefinition[]}
 */
export function createFsTools() {
  /** @type {FolderToolDefinition[]} */
  return [
    {
      name: 'list_mounts',
      category: 'read',
      requiredScope: 'folder:read',
      description: 'List all currently mounted local folders and their workspace names.',
      inputSchema: { type: 'object', properties: {} },
      handler: async (_args, ctx) => {
        const mounts = ctx.mounts.listMounts();
        return {
          mounts: mounts.map((m) => ({
            name: m.name,
            readOnly: m.readOnly,
            addedAt: m.addedAt,
          })),
        };
      },
    },
    {
      name: 'project_summary',
      category: 'read',
      requiredScope: 'folder:read',
      description: 'Summarize top-level structure and key manifest files of a mounted folder.',
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string', description: 'Mounted folder name (see list_mounts).' },
        },
        required: ['mount'],
      },
      handler: async (args, ctx) => {
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        const entries = await readdir(absPath, { withFileTypes: true });
        const topLevel = entries
          .filter((e) => !IGNORED_DIRS.has(e.name))
          .slice(0, 100)
          .map((e) => ({ name: e.name, type: e.isDirectory() ? 'dir' : 'file' }));
        return { mount: mount.name, entryCount: entries.length, topLevel };
      },
    },
    {
      name: 'list_directory',
      category: 'read',
      requiredScope: 'folder:read',
      description: 'List files and subdirectories inside a mounted folder path.',
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          path: { type: 'string' },
        },
      },
      handler: async (args, ctx) => {
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: typeof args.path === 'string' ? args.path : '',
          mustExist: true,
        });
        const entries = await readdir(absPath, { withFileTypes: true });
        const items = [];
        for (const e of entries) {
          const childRel = relPath ? `${relPath}/${e.name}` : e.name;
          if (checkSecretGuard(childRel).blocked) continue;
          items.push({ name: e.name, type: e.isDirectory() ? 'dir' : 'file' });
        }
        return { mount: mount.name, path: relPath, items };
      },
    },
    {
      name: 'get_file_info',
      category: 'read',
      requiredScope: 'folder:read',
      description: 'Return size, type, and modification timestamp for a file or directory.',
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          path: { type: 'string' },
        },
        required: ['path'],
      },
      handler: async (args, ctx) => {
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.path || ''),
          mustExist: true,
        });
        const guard = checkSecretGuard(relPath);
        if (guard.blocked) throw new Error(guard.reason);
        const st = await stat(absPath);
        return {
          mount: mount.name,
          path: relPath,
          type: st.isDirectory() ? 'dir' : 'file',
          size: st.size,
          mtime: st.mtime.toISOString(),
        };
      },
    },
    {
      name: 'read_file',
      category: 'read',
      requiredScope: 'folder:read',
      description: 'Read a text file with optional 1-based startLine and endLine range.',
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          path: { type: 'string' },
          startLine: { type: 'number' },
          endLine: { type: 'number' },
        },
        required: ['path'],
      },
      handler: async (args, ctx) => {
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.path || ''),
          mustExist: true,
        });
        const guard = checkSecretGuard(relPath);
        if (guard.blocked) throw new Error(guard.reason);
        const raw = await readFile(absPath, 'utf8');
        const lines = raw.split(/\r?\n/);
        const start = Math.max(1, Number(args.startLine) || 1);
        const end = Math.min(lines.length, Number(args.endLine) || lines.length);
        const slice = lines.slice(start - 1, end).join('\n');
        return {
          mount: mount.name,
          path: relPath,
          totalLines: lines.length,
          startLine: start,
          endLine: end,
          content: slice,
        };
      },
    },
    {
      name: 'read_files',
      category: 'read',
      requiredScope: 'folder:read',
      description: 'Read multiple text files in one call.',
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
        },
        required: ['paths'],
      },
      handler: async (args, ctx) => {
        const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
        const results = [];
        for (const p of paths.slice(0, 20)) {
          try {
            const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
              mount: typeof args.mount === 'string' ? args.mount : undefined,
              path: p,
              mustExist: true,
            });
            const guard = checkSecretGuard(relPath);
            if (guard.blocked) {
              results.push({ path: p, error: guard.reason });
              continue;
            }
            const content = await readFile(absPath, 'utf8');
            results.push({ mount: mount.name, path: relPath, content });
          } catch (err) {
            results.push({ path: p, error: err instanceof Error ? err.message : String(err) });
          }
        }
        return { files: results };
      },
    },
    {
      name: 'file_outline',
      category: 'read',
      requiredScope: 'folder:read',
      description: 'Return symbol/heading line numbers for a source or markdown file.',
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          path: { type: 'string' },
        },
        required: ['path'],
      },
      handler: async (args, ctx) => {
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.path || ''),
          mustExist: true,
        });
        const guard = checkSecretGuard(relPath);
        if (guard.blocked) throw new Error(guard.reason);
        const content = await readFile(absPath, 'utf8');
        return { mount: mount.name, path: relPath, symbols: extractOutline(content) };
      },
    },
    {
      name: 'find_files',
      category: 'read',
      requiredScope: 'folder:read',
      description: 'Find files matching a case-insensitive substring or filename pattern within a mount.',
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          pattern: { type: 'string' },
          maxResults: { type: 'number' },
        },
        required: ['mount', 'pattern'],
      },
      handler: async (args, ctx) => {
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        const needle = String(args.pattern || '').toLowerCase();
        const maxResults = Math.min(200, Math.max(1, Number(args.maxResults) || 50));
        /** @type {string[]} */
        const matches = [];

        /** @param {string} dir @param {string} rel */
        async function walk(dir, rel) {
          if (matches.length >= maxResults) return;
          const entries = await readdir(dir, { withFileTypes: true });
          for (const e of entries) {
            if (matches.length >= maxResults) return;
            if (IGNORED_DIRS.has(e.name)) continue;
            const childRel = rel ? `${rel}/${e.name}` : e.name;
            if (checkSecretGuard(childRel).blocked) continue;
            const full = path.join(dir, e.name);
            if (e.isDirectory()) {
              await walk(full, childRel);
            } else if (!needle || childRel.toLowerCase().includes(needle)) {
              matches.push(childRel);
            }
          }
        }
        await walk(absPath, '');
        return { mount: mount.name, matches };
      },
    },
    {
      name: 'search_files',
      category: 'read',
      requiredScope: 'folder:read',
      description: 'Search text across files in a mounted folder (Secret Guard enforced).',
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          query: { type: 'string' },
          maxResults: { type: 'number' },
        },
        required: ['mount', 'query'],
      },
      handler: async (args, ctx) => {
        const { mount, absPath } = await ctx.mounts.resolvePath({ mount: String(args.mount || ''), path: '' });
        const query = String(args.query || '');
        if (!query) throw new Error('query is required');
        const maxResults = Math.min(100, Math.max(1, Number(args.maxResults) || 30));
        /** @type {Array<{ path: string, line: number, text: string }>} */
        const hits = [];

        /** @param {string} dir @param {string} rel */
        async function walk(dir, rel) {
          if (hits.length >= maxResults) return;
          const entries = await readdir(dir, { withFileTypes: true });
          for (const e of entries) {
            if (hits.length >= maxResults) return;
            if (IGNORED_DIRS.has(e.name)) continue;
            const childRel = rel ? `${rel}/${e.name}` : e.name;
            if (checkSecretGuard(childRel).blocked) continue;
            const full = path.join(dir, e.name);
            if (e.isDirectory()) {
              await walk(full, childRel);
            } else {
              try {
                const st = await stat(full);
                if (st.size > 512 * 1024) continue;
                const text = await readFile(full, 'utf8');
                if (text.includes('\0')) continue;
                const lines = text.split(/\r?\n/);
                for (let i = 0; i < lines.length && hits.length < maxResults; i++) {
                  if (lines[i].includes(query)) {
                    hits.push({ path: childRel, line: i + 1, text: lines[i].trim().slice(0, 160) });
                  }
                }
              } catch {
                // Skip unreadable files.
              }
            }
          }
        }
        await walk(absPath, '');
        return { mount: mount.name, hits };
      },
    },
    {
      name: 'write_file',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'Create or overwrite a file inside a mounted folder (records a 1-click Undo snapshot).',
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Local Folder is in Read-Only mode.');
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.path || ''),
        });
        if (mount.readOnly) throw new Error(`Mount "${mount.name}" is read-only.`);
        const guard = checkSecretGuard(relPath, { isWrite: true, shellEnabled: sec.shellEnabled });
        if (guard.blocked) throw new Error(guard.reason);

        const existedBefore = existsSync(absPath);
        const beforeContent = existedBefore ? await readFile(absPath, 'utf8') : null;
        const afterContent = String(args.content ?? '');
        await mkdir(path.dirname(absPath), { recursive: true });
        await writeFile(absPath, afterContent, 'utf8');
        const snap = ctx.snapshots.record({
          tool: 'write_file',
          mountName: mount.name,
          relPath,
          absPath,
          existedBefore,
          beforeContent,
          afterContent,
        });
        return { ok: true, mount: mount.name, path: relPath, snapshotId: snap.id };
      },
    },
    {
      name: 'write_files',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'Write multiple files in one call (records a 1-click Undo snapshot per file).',
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          files: {
            type: 'array',
            items: {
              type: 'object',
              properties: { path: { type: 'string' }, content: { type: 'string' } },
              required: ['path', 'content'],
            },
          },
        },
        required: ['files'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Local Folder is in Read-Only mode.');
        const files = Array.isArray(args.files) ? args.files : [];
        const written = [];
        for (const item of files.slice(0, 20)) {
          const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
            mount: typeof args.mount === 'string' ? args.mount : undefined,
            path: String(item.path || ''),
          });
          if (mount.readOnly) throw new Error(`Mount "${mount.name}" is read-only.`);
          const guard = checkSecretGuard(relPath, { isWrite: true, shellEnabled: sec.shellEnabled });
          if (guard.blocked) throw new Error(guard.reason);
          const existedBefore = existsSync(absPath);
          const beforeContent = existedBefore ? await readFile(absPath, 'utf8') : null;
          const afterContent = String(item.content ?? '');
          await mkdir(path.dirname(absPath), { recursive: true });
          await writeFile(absPath, afterContent, 'utf8');
          const snap = ctx.snapshots.record({
            tool: 'write_files',
            mountName: mount.name,
            relPath,
            absPath,
            existedBefore,
            beforeContent,
            afterContent,
          });
          written.push({ mount: mount.name, path: relPath, snapshotId: snap.id });
        }
        return { ok: true, written };
      },
    },
    {
      name: 'edit_file',
      category: 'write',
      requiredScope: 'folder:write',
      description:
        'Edit a file using exact search/replace or 1-based line-range replacement (records 1-click Undo snapshot).',
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          path: { type: 'string' },
          oldText: { type: 'string' },
          newText: { type: 'string' },
          startLine: { type: 'number' },
          endLine: { type: 'number' },
        },
        required: ['path', 'newText'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Local Folder is in Read-Only mode.');
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.path || ''),
          mustExist: true,
        });
        if (mount.readOnly) throw new Error(`Mount "${mount.name}" is read-only.`);
        const guard = checkSecretGuard(relPath, { isWrite: true, shellEnabled: sec.shellEnabled });
        if (guard.blocked) throw new Error(guard.reason);

        const beforeContent = await readFile(absPath, 'utf8');
        /** @type {string} */
        let afterContent;
        const newText = String(args.newText ?? '');

        if (typeof args.oldText === 'string' && args.oldText.length > 0) {
          if (!beforeContent.includes(args.oldText)) {
            throw new Error('oldText not found in file.');
          }
          afterContent = beforeContent.replace(args.oldText, () => newText);
        } else if (typeof args.startLine === 'number' && typeof args.endLine === 'number') {
          const lines = beforeContent.split(/\r?\n/);
          const startIdx = Math.max(0, args.startLine - 1);
          const count = Math.max(0, args.endLine - args.startLine + 1);
          lines.splice(startIdx, count, ...newText.split(/\r?\n/));
          afterContent = lines.join('\n');
        } else {
          throw new Error('Provide either oldText or startLine+endLine.');
        }

        await writeFile(absPath, afterContent, 'utf8');
        const snap = ctx.snapshots.record({
          tool: 'edit_file',
          mountName: mount.name,
          relPath,
          absPath,
          existedBefore: true,
          beforeContent,
          afterContent,
        });
        return { ok: true, mount: mount.name, path: relPath, snapshotId: snap.id };
      },
    },
    {
      name: 'create_directory',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'Create a directory (recursively) inside a mounted folder.',
      inputSchema: {
        type: 'object',
        properties: { mount: { type: 'string' }, path: { type: 'string' } },
        required: ['path'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Local Folder is in Read-Only mode.');
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.path || ''),
        });
        if (mount.readOnly) throw new Error(`Mount "${mount.name}" is read-only.`);
        const guard = checkSecretGuard(relPath, { isWrite: true, shellEnabled: sec.shellEnabled });
        if (guard.blocked) throw new Error(guard.reason);
        await mkdir(absPath, { recursive: true });
        return { ok: true, mount: mount.name, path: relPath };
      },
    },
    {
      name: 'move_file',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'Move or rename a file within mounted folders.',
      inputSchema: {
        type: 'object',
        properties: {
          mount: { type: 'string' },
          from: { type: 'string' },
          to: { type: 'string' },
        },
        required: ['from', 'to'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Local Folder is in Read-Only mode.');
        const src = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.from || ''),
          mustExist: true,
        });
        const dst = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.to || ''),
        });
        if (src.mount.readOnly || dst.mount.readOnly) throw new Error('Mount is read-only.');
        if (checkSecretGuard(src.relPath, { isWrite: true, shellEnabled: sec.shellEnabled }).blocked) {
          throw new Error('Secret Guard blocked source path.');
        }
        if (checkSecretGuard(dst.relPath, { isWrite: true, shellEnabled: sec.shellEnabled }).blocked) {
          throw new Error('Secret Guard blocked destination path.');
        }
        await mkdir(path.dirname(dst.absPath), { recursive: true });
        await rename(src.absPath, dst.absPath);
        return { ok: true, from: `${src.mount.name}/${src.relPath}`, to: `${dst.mount.name}/${dst.relPath}` };
      },
    },
    {
      name: 'delete_file',
      category: 'write',
      requiredScope: 'folder:write',
      description: 'Delete a file inside a mounted folder (records a 1-click Undo snapshot for text files).',
      inputSchema: {
        type: 'object',
        properties: { mount: { type: 'string' }, path: { type: 'string' } },
        required: ['path'],
      },
      handler: async (args, ctx) => {
        const sec = ctx.getSecurity();
        if (sec.readOnly) throw new Error('Local Folder is in Read-Only mode.');
        const { mount, absPath, relPath } = await ctx.mounts.resolvePath({
          mount: typeof args.mount === 'string' ? args.mount : undefined,
          path: String(args.path || ''),
          mustExist: true,
        });
        if (mount.readOnly) throw new Error(`Mount "${mount.name}" is read-only.`);
        const guard = checkSecretGuard(relPath, { isWrite: true, shellEnabled: sec.shellEnabled });
        if (guard.blocked) throw new Error(guard.reason);
        const st = await stat(absPath);
        const beforeContent = st.isFile() && st.size <= 512 * 1024 ? await readFile(absPath, 'utf8') : null;
        await rm(absPath, { recursive: false, force: false });
        const snap = ctx.snapshots.record({
          tool: 'delete_file',
          mountName: mount.name,
          relPath,
          absPath,
          existedBefore: true,
          beforeContent,
          afterContent: null,
        });
        return { ok: true, mount: mount.name, path: relPath, snapshotId: snap.id };
      },
    },
  ];
}
