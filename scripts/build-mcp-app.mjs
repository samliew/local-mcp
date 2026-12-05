// @ts-check
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const TEMPLATE_PATH = path.join(ROOT_DIR, 'src', 'mcp-app', 'template.html');
const ENTRY_PATH = path.join(ROOT_DIR, 'src', 'mcp-app', 'app.js');
const OUTPUT_PATH = path.join(ROOT_DIR, 'src', 'mcp-app', 'inspector.html');

const MAX_APP_BYTES = 10 * 1024 * 1024;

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
  const html = await buildInspectorHtml();

  if (isCheck) {
    /** @type {string} */
    let existing;
    try {
      existing = await fs.readFile(OUTPUT_PATH, 'utf8');
    } catch {
      console.error(`Missing built MCP App HTML at ${OUTPUT_PATH}. Run "npm run build:app".`);
      process.exitCode = 1;
      return;
    }
    if (existing !== html) {
      console.error(`Built MCP App HTML at ${OUTPUT_PATH} is out of date. Run "npm run build:app".`);
      process.exitCode = 1;
      return;
    }
    console.log(`MCP App bundle is up to date (${Buffer.byteLength(html, 'utf8')} bytes).`);
    return;
  }

  await fs.writeFile(OUTPUT_PATH, html, 'utf8');
  console.log(`Built ${OUTPUT_PATH} (${Buffer.byteLength(html, 'utf8')} bytes).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  await main();
}
