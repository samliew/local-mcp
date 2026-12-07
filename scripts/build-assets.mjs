// @ts-check
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import * as sass from 'sass';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const TEMPLATE_PATH = path.join(ROOT_DIR, 'src', 'local-browser', 'mcp-app', 'template.html');
const ENTRY_PATH = path.join(ROOT_DIR, 'src', 'local-browser', 'mcp-app', 'app.js');
const OUTPUT_PATH = path.join(ROOT_DIR, 'src', 'local-browser', 'mcp-app', 'inspector.html');
const CSS_DIST_DIR = path.join(ROOT_DIR, 'src', 'shared', 'css', 'dist');

/** @type {Array<{ src: string, out: string }>} */
const SCSS_ENTRIES = [
  {
    src: path.join(ROOT_DIR, 'src', 'shared', 'css', 'common.scss'),
    out: path.join(CSS_DIST_DIR, 'common.css'),
  },
  {
    src: path.join(ROOT_DIR, 'src', 'shared', 'css', 'shared-dashboard.scss'),
    out: path.join(CSS_DIST_DIR, 'shared-dashboard.css'),
  },
  {
    src: path.join(ROOT_DIR, 'src', 'local-browser', 'dashboard.scss'),
    out: path.join(CSS_DIST_DIR, 'local-browser.css'),
  },
  {
    src: path.join(ROOT_DIR, 'src', 'local-folder', 'dashboard.scss'),
    out: path.join(CSS_DIST_DIR, 'local-folder.css'),
  },
];

const MAX_APP_BYTES = 10 * 1024 * 1024;

/**
 * Compiles all present SCSS entrypoints into `src/shared/css/dist/*.css`.
 *
 * @returns {Promise<Array<{ out: string, css: string }>>}
 */
export async function buildScssAssets() {
  /** @type {Array<{ out: string, css: string }>} */
  const results = [];
  for (const entry of SCSS_ENTRIES) {
    if (!existsSync(entry.src)) continue;
    const compiled = sass.compile(entry.src, {
      style: 'compressed',
      loadPaths: [path.join(ROOT_DIR, 'src', 'shared', 'css')],
    });
    results.push({ out: entry.out, css: compiled.css + '\n' });
  }
  return results;
}

/**
 * Bundles `src/mcp-app/app.js` with `esbuild` and injects it into `src/mcp-app/template.html`
 * to produce a single self-contained HTML document suitable for `text/html;profile=mcp-app`.
 *
 * @returns {Promise<string>}
 */
export async function buildInspectorHtml() {
  const [template, bundleResult] = await Promise.all([
    fs.readFile(TEMPLATE_PATH, 'utf8'),
    esbuild.build({
      entryPoints: [ENTRY_PATH],
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      target: ['es2022'],
      minify: true,
      legalComments: 'none',
    }),
  ]);

  const bundledJs = bundleResult.outputFiles?.[0]?.text ?? '';
  if (!bundledJs) {
    throw new Error('esbuild produced empty bundle for src/mcp-app/app.js');
  }
  // Prevent accidental </script> termination inside the inline script block.
  const safeJs = bundledJs.replace(/<\/script/gi, '<\\/script');
  const html = template.replace('/* <!--APP_SCRIPT--> */', () => safeJs);

  if (!html.includes(safeJs)) {
    throw new Error('Template placeholder /* <!--APP_SCRIPT--> */ not found in src/mcp-app/template.html');
  }
  const byteLen = Buffer.byteLength(html, 'utf8');
  if (byteLen >= MAX_APP_BYTES) {
    throw new Error(`Bundled MCP App HTML exceeds 10 MiB limit (${byteLen} bytes)`);
  }
  return html;
}

async function main() {
  const isCheck = process.argv.includes('--check');
  const [html, cssOutputs] = await Promise.all([buildInspectorHtml(), buildScssAssets()]);

  if (isCheck) {
    let stale = false;
    /** @type {string} */
    let existing;
    try {
      existing = await fs.readFile(OUTPUT_PATH, 'utf8');
      if (existing !== html) {
        console.error(`Built MCP App HTML at ${OUTPUT_PATH} is out of date. Run "npm run build".`);
        stale = true;
      }
    } catch {
      console.error(`Missing built MCP App HTML at ${OUTPUT_PATH}. Run "npm run build".`);
      stale = true;
    }

    for (const item of cssOutputs) {
      try {
        const cur = await fs.readFile(item.out, 'utf8');
        if (cur !== item.css) {
          console.error(`Built CSS at ${item.out} is out of date. Run "npm run build".`);
          stale = true;
        }
      } catch {
        console.error(`Missing built CSS at ${item.out}. Run "npm run build".`);
        stale = true;
      }
    }

    if (stale) {
      process.exitCode = 1;
      return;
    }
    console.log(
      `Assets up to date (inspector.html: ${Buffer.byteLength(html, 'utf8')} bytes, ${cssOutputs.length} CSS bundle(s)).`
    );
    return;
  }

  await fs.mkdir(CSS_DIST_DIR, { recursive: true });
  await Promise.all([
    fs.writeFile(OUTPUT_PATH, html, 'utf8'),
    ...cssOutputs.map((item) => fs.writeFile(item.out, item.css, 'utf8')),
  ]);
  console.log(
    `Built ${OUTPUT_PATH} (${Buffer.byteLength(html, 'utf8')} bytes) and ${cssOutputs.length} CSS bundle(s).`
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  await main();
}
