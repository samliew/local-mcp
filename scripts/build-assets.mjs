// @ts-check
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import * as sass from 'sass';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const PKG_VERSION = String(JSON.parse(readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')).version || '0.0.0');
const TEMPLATE_PATH = path.join(ROOT_DIR, 'src', 'local-browser', 'mcp-app', 'template.html');
const ENTRY_PATH = path.join(ROOT_DIR, 'src', 'local-browser', 'mcp-app', 'app.js');
const OUTPUT_PATH = path.join(ROOT_DIR, 'src', 'local-browser', 'mcp-app', 'inspector.html');
const MCP_APP_BASE_CSS_PATH = path.join(ROOT_DIR, 'src', 'shared', 'mcp-app-base.css');
const CSS_DIST_DIR = path.join(ROOT_DIR, 'src', 'shared', 'css', 'dist');
const JS_DIST_DIR = path.join(ROOT_DIR, 'src', 'shared', 'dist');
const XTERM_ENTRY_PATH = path.join(ROOT_DIR, 'src', 'local-terminal', 'xterm-client.js');
const XTERM_BUNDLE_OUT = path.join(JS_DIST_DIR, 'xterm.bundle.js');
const XTERM_CSS_SRC = path.join(ROOT_DIR, 'node_modules', '@xterm', 'xterm', 'css', 'xterm.css');
const XTERM_CSS_OUT = path.join(CSS_DIST_DIR, 'xterm.css');
const IDIOMORPH_ENTRY_PATH = path.join(ROOT_DIR, 'src', 'shared', 'idiomorph-client.js');
const IDIOMORPH_BUNDLE_OUT = path.join(JS_DIST_DIR, 'idiomorph.bundle.js');
const UFUZZY_ENTRY_PATH = path.join(ROOT_DIR, 'src', 'shared', 'ufuzzy-client.js');
const UFUZZY_BUNDLE_OUT = path.join(JS_DIST_DIR, 'ufuzzy.bundle.js');
const EDITOR_ENTRY_PATH = path.join(ROOT_DIR, 'src', 'shared', 'editor-client.js');
const EDITOR_BUNDLE_OUT = path.join(JS_DIST_DIR, 'editor.bundle.js');
const DAG_ENTRY_PATH = path.join(ROOT_DIR, 'src', 'shared', 'dag-client.js');
const DAG_BUNDLE_OUT = path.join(JS_DIST_DIR, 'dag.bundle.js');
const UPLOT_ENTRY_PATH = path.join(ROOT_DIR, 'src', 'shared', 'uplot-client.js');
const UPLOT_BUNDLE_OUT = path.join(JS_DIST_DIR, 'uplot.bundle.js');
const UPLOT_CSS_SRC = path.join(ROOT_DIR, 'node_modules', 'uplot', 'dist', 'uPlot.min.css');
const UPLOT_CSS_OUT = path.join(CSS_DIST_DIR, 'uplot.css');
const CLIENT_BUNDLES = [
  {
    name: 'dashboard-shell.bundle.js',
    src: path.join(ROOT_DIR, 'src', 'shared', 'client', 'dashboard-shell-client.js'),
    out: path.join(JS_DIST_DIR, 'dashboard-shell.bundle.js'),
  },
  {
    name: 'shared-dashboard.bundle.js',
    src: path.join(ROOT_DIR, 'src', 'shared', 'client', 'shared-dashboard-client.js'),
    out: path.join(JS_DIST_DIR, 'shared-dashboard.bundle.js'),
  },
  {
    name: 'browser-dashboard.bundle.js',
    src: path.join(ROOT_DIR, 'src', 'shared', 'client', 'browser-dashboard-client.js'),
    out: path.join(JS_DIST_DIR, 'browser-dashboard.bundle.js'),
  },
  {
    name: 'service-dashboard.bundle.js',
    src: path.join(ROOT_DIR, 'src', 'shared', 'client', 'service-dashboard-client.js'),
    out: path.join(JS_DIST_DIR, 'service-dashboard.bundle.js'),
  },
];

/** @type {Array<{ id: string, templatePath: string, entryPath: string, outPath: string, injectBaseCss: boolean }>} */
export const MCP_APP_BUNDLES = [
  {
    id: 'inspector.html',
    templatePath: TEMPLATE_PATH,
    entryPath: ENTRY_PATH,
    outPath: OUTPUT_PATH,
    injectBaseCss: true,
  },
  {
    id: 'control-center.html',
    templatePath: path.join(ROOT_DIR, 'src', 'shared', 'mcp-app', 'template.html'),
    entryPath: path.join(ROOT_DIR, 'src', 'shared', 'mcp-app', 'app.js'),
    outPath: path.join(ROOT_DIR, 'src', 'shared', 'mcp-app', 'control-center.html'),
    injectBaseCss: true,
  },
  {
    id: 'local-terminal/panel.html',
    templatePath: path.join(ROOT_DIR, 'src', 'local-terminal', 'mcp-app', 'template.html'),
    entryPath: path.join(ROOT_DIR, 'src', 'local-terminal', 'mcp-app', 'app.js'),
    outPath: path.join(ROOT_DIR, 'src', 'local-terminal', 'mcp-app', 'panel.html'),
    injectBaseCss: true,
  },
  {
    id: 'local-download/panel.html',
    templatePath: path.join(ROOT_DIR, 'src', 'local-download', 'mcp-app', 'template.html'),
    entryPath: path.join(ROOT_DIR, 'src', 'local-download', 'mcp-app', 'app.js'),
    outPath: path.join(ROOT_DIR, 'src', 'local-download', 'mcp-app', 'panel.html'),
    injectBaseCss: true,
  },
  {
    id: 'local-folder/panel.html',
    templatePath: path.join(ROOT_DIR, 'src', 'local-folder', 'mcp-app', 'template.html'),
    entryPath: path.join(ROOT_DIR, 'src', 'local-folder', 'mcp-app', 'app.js'),
    outPath: path.join(ROOT_DIR, 'src', 'local-folder', 'mcp-app', 'panel.html'),
    injectBaseCss: true,
  },
  {
    id: 'local-desktop/panel.html',
    templatePath: path.join(ROOT_DIR, 'src', 'local-desktop', 'mcp-app', 'template.html'),
    entryPath: path.join(ROOT_DIR, 'src', 'local-desktop', 'mcp-app', 'app.js'),
    outPath: path.join(ROOT_DIR, 'src', 'local-desktop', 'mcp-app', 'panel.html'),
    injectBaseCss: true,
  },
  {
    id: 'local-connector/panel.html',
    templatePath: path.join(ROOT_DIR, 'src', 'local-connector', 'mcp-app', 'template.html'),
    entryPath: path.join(ROOT_DIR, 'src', 'local-connector', 'mcp-app', 'app.js'),
    outPath: path.join(ROOT_DIR, 'src', 'local-connector', 'mcp-app', 'panel.html'),
    injectBaseCss: true,
  },
  {
    id: 'local-db/panel.html',
    templatePath: path.join(ROOT_DIR, 'src', 'local-db', 'mcp-app', 'template.html'),
    entryPath: path.join(ROOT_DIR, 'src', 'local-db', 'mcp-app', 'app.js'),
    outPath: path.join(ROOT_DIR, 'src', 'local-db', 'mcp-app', 'panel.html'),
    injectBaseCss: true,
  },
  {
    id: 'local-automation/panel.html',
    templatePath: path.join(ROOT_DIR, 'src', 'local-automation', 'mcp-app', 'template.html'),
    entryPath: path.join(ROOT_DIR, 'src', 'local-automation', 'mcp-app', 'app.js'),
    outPath: path.join(ROOT_DIR, 'src', 'local-automation', 'mcp-app', 'panel.html'),
    injectBaseCss: true,
  },
  {
    id: 'local-ssh/panel.html',
    templatePath: path.join(ROOT_DIR, 'src', 'local-ssh', 'mcp-app', 'template.html'),
    entryPath: path.join(ROOT_DIR, 'src', 'local-ssh', 'mcp-app', 'app.js'),
    outPath: path.join(ROOT_DIR, 'src', 'local-ssh', 'mcp-app', 'panel.html'),
    injectBaseCss: true,
  },
];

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
 * Bundles an MCP App entry script with `esbuild` and injects it (plus optional shared base CSS)
 * into its HTML template to produce a single self-contained HTML document (`text/html;profile=mcp-app`).
 *
 * @param {{ templatePath: string, entryPath: string, outPath?: string, baseCss?: string | null }} opts
 * @returns {Promise<string>}
 */
export async function buildMcpAppHtml(opts) {
  const { templatePath, entryPath, baseCss = null } = opts;
  const [template, bundleResult] = await Promise.all([
    fs.readFile(templatePath, 'utf8'),
    esbuild.build({
      entryPoints: [entryPath],
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      target: ['es2022'],
      minify: true,
      legalComments: 'none',
      define: {
        'globalThis.__LMCP_VERSION__': JSON.stringify(PKG_VERSION),
      },
    }),
  ]);

  const bundledJs = bundleResult.outputFiles?.[0]?.text ?? '';
  if (!bundledJs) {
    throw new Error(`esbuild produced empty bundle for ${entryPath}`);
  }
  // Prevent accidental </script> termination inside the inline script block.
  const safeJs = bundledJs.replace(/<\/script/gi, '<\\/script');
  let html = template;
  if (baseCss !== null && html.includes('/* <!--BASE_CSS--> */')) {
    html = html.replace('/* <!--BASE_CSS--> */', () => baseCss);
  }
  html = html.replace('/* <!--APP_SCRIPT--> */', () => safeJs);

  if (!html.includes(safeJs)) {
    throw new Error(`Template placeholder /* <!--APP_SCRIPT--> */ not found in ${templatePath}`);
  }
  const byteLen = Buffer.byteLength(html, 'utf8');
  if (byteLen >= MAX_APP_BYTES) {
    throw new Error(`Bundled MCP App HTML exceeds 10 MiB limit (${byteLen} bytes)`);
  }
  return html;
}

/**
 * Bundles `src/local-browser/mcp-app/app.js` into `src/local-browser/mcp-app/inspector.html`.
 *
 * @returns {Promise<string>}
 */
/**
 * Reads and minifies `src/shared/mcp-app-base.css` via esbuild for inline injection.
 *
 * @returns {Promise<string | null>}
 */
async function loadMinifiedBaseCss() {
  if (!existsSync(MCP_APP_BASE_CSS_PATH)) return null;
  const raw = await fs.readFile(MCP_APP_BASE_CSS_PATH, 'utf8');
  const res = await esbuild.transform(raw, { loader: 'css', minify: true });
  return res.code.trim();
}

export async function buildInspectorHtml() {
  const baseCss = await loadMinifiedBaseCss();
  return buildMcpAppHtml({
    templatePath: TEMPLATE_PATH,
    entryPath: ENTRY_PATH,
    outPath: OUTPUT_PATH,
    baseCss,
  });
}

/**
 * Builds all registered MCP App HTML bundles.
 *
 * @returns {Promise<Array<{ id: string, outPath: string, html: string }>>}
 */
export async function buildAllMcpAppHtmls() {
  const baseCss = await loadMinifiedBaseCss();
  return Promise.all(
    MCP_APP_BUNDLES.map(async (b) => ({
      id: b.id,
      outPath: b.outPath,
      html: await buildMcpAppHtml({
        templatePath: b.templatePath,
        entryPath: b.entryPath,
        outPath: b.outPath,
        baseCss: b.injectBaseCss ? baseCss : null,
      }),
    }))
  );
}

/**
 * Bundles `@xterm/xterm` + `@xterm/addon-fit`, `@xterm/addon-search`, `@xterm/addon-web-links`,
 * and `@xterm/addon-webgl` for the `/terminal` dashboard view.
 *
 * @returns {Promise<{ js: string, css: string | null }>}
 */
export async function buildXtermAssets() {
  const bundleResult = await esbuild.build({
    entryPoints: [XTERM_ENTRY_PATH],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    legalComments: 'none',
  });
  const js = bundleResult.outputFiles?.[0]?.text ?? '';
  if (!js) {
    throw new Error('esbuild produced empty bundle for src/local-terminal/xterm-client.js');
  }
  const css = existsSync(XTERM_CSS_SRC) ? await fs.readFile(XTERM_CSS_SRC, 'utf8') : null;
  return { js, css };
}

/**
 * Bundles `idiomorph` for flicker-free DOM morphing across dashboard views.
 *
 * @returns {Promise<string>}
 */
/**
 * Bundles `@leeoniya/ufuzzy` + `fuzzySearchItems` for the Dashboard Command Palette.
 *
 * @returns {Promise<string>}
 */
export async function buildUfuzzyAsset() {
  const bundleResult = await esbuild.build({
    entryPoints: [UFUZZY_ENTRY_PATH],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    legalComments: 'none',
  });
  const js = bundleResult.outputFiles?.[0]?.text ?? '';
  if (!js) {
    throw new Error('esbuild produced empty bundle for src/shared/ufuzzy-client.js');
  }
  return js;
}

/**
 * Bundles CodeMirror 6 (`editor-client.js`) for lazy-loaded YAML/SQL/JSON editing in the dashboard.
 *
 * @returns {Promise<string>}
 */
export async function buildEditorAsset() {
  const bundleResult = await esbuild.build({
    entryPoints: [EDITOR_ENTRY_PATH],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    legalComments: 'none',
  });
  const js = bundleResult.outputFiles?.[0]?.text ?? '';
  if (!js) {
    throw new Error('esbuild produced empty bundle for src/shared/editor-client.js');
  }
  return js;
}

/**
 * Bundles `@dagrejs/dagre` + workflow DAG visualiser for `/automation`.
 *
 * @returns {Promise<string>}
 */
export async function buildDagAsset() {
  const bundleResult = await esbuild.build({
    entryPoints: [DAG_ENTRY_PATH],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    legalComments: 'none',
  });
  const js = bundleResult.outputFiles?.[0]?.text ?? '';
  if (!js) {
    throw new Error('esbuild produced empty bundle for src/shared/dag-client.js');
  }
  return js;
}

export async function buildIdiomorphAsset() {
  const bundleResult = await esbuild.build({
    entryPoints: [IDIOMORPH_ENTRY_PATH],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    legalComments: 'none',
  });
  const js = bundleResult.outputFiles?.[0]?.text ?? '';
  if (!js) {
    throw new Error('esbuild produced empty bundle for src/shared/idiomorph-client.js');
  }
  return js;
}

/**
 * Bundles `uplot` for interactive latency/throughput time-series charts on `/`.
 *
 * @returns {Promise<{ js: string, css: string | null }>}
 */
export async function buildUplotAssets() {
  const bundleResult = await esbuild.build({
    entryPoints: [UPLOT_ENTRY_PATH],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    legalComments: 'none',
  });
  const js = bundleResult.outputFiles?.[0]?.text ?? '';
  if (!js) {
    throw new Error('esbuild produced empty bundle for src/shared/uplot-client.js');
  }
  let css;
  try {
    css = await fs.readFile(UPLOT_CSS_SRC, 'utf8');
  } catch {
    css = null;
  }
  return { js, css };
}

/**
 * Bundles extracted dashboard client scripts (`src/shared/client/*.js`) into `src/shared/dist/*.bundle.js`.
 *
 * @returns {Promise<Array<{ name: string, out: string, js: string }>>}
 */
export async function buildDashboardClientBundles() {
  return Promise.all(
    CLIENT_BUNDLES.map(async (entry) => {
      const bundleResult = await esbuild.build({
        entryPoints: [entry.src],
        bundle: true,
        write: false,
        format: 'iife',
        platform: 'browser',
        target: ['es2022'],
        minify: true,
        legalComments: 'none',
      });
      const js = bundleResult.outputFiles?.[0]?.text ?? '';
      if (!js) {
        throw new Error(`esbuild produced empty bundle for ${entry.src}`);
      }
      return { name: entry.name, out: entry.out, js };
    })
  );
}

async function main() {
  const isCheck = process.argv.includes('--check');
  const [appOutputs, cssOutputs, xtermAssets, idiomorphJs, ufuzzyJs, editorJs, dagJs, uplotAssets, clientBundles] =
    await Promise.all([
      buildAllMcpAppHtmls(),
      buildScssAssets(),
      buildXtermAssets(),
      buildIdiomorphAsset(),
      buildUfuzzyAsset(),
      buildEditorAsset(),
      buildDagAsset(),
      buildUplotAssets(),
      buildDashboardClientBundles(),
    ]);

  if (isCheck) {
    let stale = false;
    for (const item of appOutputs) {
      try {
        const existing = await fs.readFile(item.outPath, 'utf8');
        if (existing !== item.html) {
          console.error(`Built MCP App HTML at ${item.outPath} is out of date. Run "npm run build".`);
          stale = true;
        }
      } catch {
        console.error(`Missing built MCP App HTML at ${item.outPath}. Run "npm run build".`);
        stale = true;
      }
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

    try {
      const curXtermJs = await fs.readFile(XTERM_BUNDLE_OUT, 'utf8');
      if (curXtermJs !== xtermAssets.js) {
        console.error(`Built xterm bundle at ${XTERM_BUNDLE_OUT} is out of date. Run "npm run build".`);
        stale = true;
      }
    } catch {
      console.error(`Missing built xterm bundle at ${XTERM_BUNDLE_OUT}. Run "npm run build".`);
      stale = true;
    }

    if (xtermAssets.css !== null) {
      try {
        const curXtermCss = await fs.readFile(XTERM_CSS_OUT, 'utf8');
        if (curXtermCss !== xtermAssets.css) {
          console.error(`Built xterm CSS at ${XTERM_CSS_OUT} is out of date. Run "npm run build".`);
          stale = true;
        }
      } catch {
        console.error(`Missing built xterm CSS at ${XTERM_CSS_OUT}. Run "npm run build".`);
        stale = true;
      }
    }

    try {
      const curIdiomorphJs = await fs.readFile(IDIOMORPH_BUNDLE_OUT, 'utf8');
      if (curIdiomorphJs !== idiomorphJs) {
        console.error(`Built idiomorph bundle at ${IDIOMORPH_BUNDLE_OUT} is out of date. Run "npm run build".`);
        stale = true;
      }
    } catch {
      console.error(`Missing built idiomorph bundle at ${IDIOMORPH_BUNDLE_OUT}. Run "npm run build".`);
      stale = true;
    }

    try {
      const curUfuzzyJs = await fs.readFile(UFUZZY_BUNDLE_OUT, 'utf8');
      if (curUfuzzyJs !== ufuzzyJs) {
        console.error(`Built ufuzzy bundle at ${UFUZZY_BUNDLE_OUT} is out of date. Run "npm run build".`);
        stale = true;
      }
    } catch {
      console.error(`Missing built ufuzzy bundle at ${UFUZZY_BUNDLE_OUT}. Run "npm run build".`);
      stale = true;
    }

    try {
      const curEditorJs = await fs.readFile(EDITOR_BUNDLE_OUT, 'utf8');
      if (curEditorJs !== editorJs) {
        console.error(`Built editor bundle at ${EDITOR_BUNDLE_OUT} is out of date. Run "npm run build".`);
        stale = true;
      }
    } catch {
      console.error(`Missing built editor bundle at ${EDITOR_BUNDLE_OUT}. Run "npm run build".`);
      stale = true;
    }

    try {
      const curDagJs = await fs.readFile(DAG_BUNDLE_OUT, 'utf8');
      if (curDagJs !== dagJs) {
        console.error(`Built dag bundle at ${DAG_BUNDLE_OUT} is out of date. Run "npm run build".`);
        stale = true;
      }
    } catch {
      console.error(`Missing built dag bundle at ${DAG_BUNDLE_OUT}. Run "npm run build".`);
      stale = true;
    }

    try {
      const curUplotJs = await fs.readFile(UPLOT_BUNDLE_OUT, 'utf8');
      if (curUplotJs !== uplotAssets.js) {
        console.error(`Built uplot bundle at ${UPLOT_BUNDLE_OUT} is out of date. Run "npm run build".`);
        stale = true;
      }
    } catch {
      console.error(`Missing built uplot bundle at ${UPLOT_BUNDLE_OUT}. Run "npm run build".`);
      stale = true;
    }

    if (uplotAssets.css !== null) {
      try {
        const curUplotCss = await fs.readFile(UPLOT_CSS_OUT, 'utf8');
        if (curUplotCss !== uplotAssets.css) {
          console.error(`Built uplot CSS at ${UPLOT_CSS_OUT} is out of date. Run "npm run build".`);
          stale = true;
        }
      } catch {
        console.error(`Missing built uplot CSS at ${UPLOT_CSS_OUT}. Run "npm run build".`);
        stale = true;
      }
    }

    for (const item of clientBundles) {
      try {
        const cur = await fs.readFile(item.out, 'utf8');
        if (cur !== item.js) {
          console.error(`Built dashboard client bundle at ${item.out} is out of date. Run "npm run build".`);
          stale = true;
        }
      } catch {
        console.error(`Missing built dashboard client bundle at ${item.out}. Run "npm run build".`);
        stale = true;
      }
    }

    if (stale) {
      process.exitCode = 1;
      return;
    }
    const appSummary = appOutputs.map((a) => `${a.id}: ${Buffer.byteLength(a.html, 'utf8')} bytes`).join(', ');
    console.log(
      `Assets up to date (${appSummary}, ${cssOutputs.length} CSS bundle(s), xterm.bundle.js, idiomorph.bundle.js).`
    );
    return;
  }

  await Promise.all([fs.mkdir(CSS_DIST_DIR, { recursive: true }), fs.mkdir(JS_DIST_DIR, { recursive: true })]);
  await Promise.all([
    ...appOutputs.map((a) => fs.writeFile(a.outPath, a.html, 'utf8')),
    fs.writeFile(XTERM_BUNDLE_OUT, xtermAssets.js, 'utf8'),
    ...(xtermAssets.css !== null ? [fs.writeFile(XTERM_CSS_OUT, xtermAssets.css, 'utf8')] : []),
    fs.writeFile(IDIOMORPH_BUNDLE_OUT, idiomorphJs, 'utf8'),
    fs.writeFile(UFUZZY_BUNDLE_OUT, ufuzzyJs, 'utf8'),
    fs.writeFile(EDITOR_BUNDLE_OUT, editorJs, 'utf8'),
    fs.writeFile(DAG_BUNDLE_OUT, dagJs, 'utf8'),
    fs.writeFile(UPLOT_BUNDLE_OUT, uplotAssets.js, 'utf8'),
    ...(uplotAssets.css !== null ? [fs.writeFile(UPLOT_CSS_OUT, uplotAssets.css, 'utf8')] : []),
    ...cssOutputs.map((item) => fs.writeFile(item.out, item.css, 'utf8')),
    ...clientBundles.map((item) => fs.writeFile(item.out, item.js, 'utf8')),
  ]);
  const appSummary = appOutputs.map((a) => `${a.id} (${Buffer.byteLength(a.html, 'utf8')} bytes)`).join(', ');
  console.log(`Built ${appSummary}, xterm.bundle.js, idiomorph.bundle.js, and ${cssOutputs.length} CSS bundle(s).`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  await main();
}
