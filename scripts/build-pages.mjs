// @ts-check
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { escapeHtml } from '../src/shared/audit-formatter.js';
import { renderMarkdownToHtml } from '../src/shared/markdown-renderer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const DEFAULT_REPO_URL = ['https://', 'github', '.com', '/samliew/local-mcp'].join('');
const DEFAULT_PAGES_URL = ['https://', 'samliew', '.github.io', '/local-mcp/'].join('');
const NPM_PACKAGE_BASE = ['https://', 'www.npmjs', '.com', '/package/'].join('');
const SCHEMA_ORG_CONTEXT = ['https://', 'schema', '.org'].join('');
const SITEMAP_NS = ['http://', 'www.sitemaps', '.org', '/schemas/sitemap/0.9'].join('');

/**
 * @typedef {Object} BuildPagesOptions
 * @property {string} [rootDir] - Repository root directory.
 * @property {string} [outDir] - Output directory for generated static site.
 * @property {string} [pagesUrl] - Canonical GitHub Pages URL (defaults to `package.json` `homepage`).
 * @property {string} [repoUrl] - Canonical GitHub repository URL (defaults to `package.json` `repository.url`).
 * @property {string} [googleSiteVerification] - Optional Google Search Console verification token.
 */

/**
 * @typedef {Object} BuildPagesResult
 * @property {string} outDir
 * @property {string} pagesUrl
 * @property {string} repoUrl
 * @property {string} version
 * @property {number} headingCount
 */

/**
 * Normalizes a git repository URL to an `https://` browseable repository URL.
 *
 * @param {string | undefined} rawUrl
 * @returns {string}
 */
function normalizeRepoUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return DEFAULT_REPO_URL;
  return trimmed
    .replace(/^git\+/, '')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '');
}

/**
 * Ensures a base site URL ends with a single trailing slash.
 *
 * @param {string | undefined} rawUrl
 * @returns {string}
 */
function normalizePagesUrl(rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return DEFAULT_PAGES_URL;
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

/**
 * Builds the small docs-specific layout stylesheet layered on top of `common.css`.
 *
 * @returns {string}
 */
function buildDocsCss() {
  return [
    ':root { color-scheme: dark light; }',
    '.docs-shell { max-width: 1200px; margin: 0 auto; padding: 24px 20px 64px; }',
    '.docs-header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px; padding-bottom: 18px; margin-bottom: 24px; border-bottom: 1px solid var(--border, #2b3441); }',
    '.docs-brand { display: flex; align-items: baseline; gap: 10px; }',
    '.docs-brand-title { font-size: 20px; font-weight: 600; color: inherit; text-decoration: none; }',
    '.docs-version { font-size: 12px; opacity: 0.75; }',
    '.docs-nav { display: flex; flex-wrap: wrap; gap: 12px; font-size: 14px; }',
    '.docs-nav a { color: var(--accent, #60a5fa); text-decoration: none; }',
    '.docs-nav a:hover { text-decoration: underline; }',
    '.docs-grid { display: grid; grid-template-columns: 240px minmax(0, 1fr); gap: 32px; align-items: start; }',
    '.docs-toc { position: sticky; top: 20px; font-size: 13px; line-height: 1.5; max-height: calc(100vh - 40px); overflow-y: auto; padding-right: 8px; }',
    '.docs-toc-title { font-size: 12px; text-transform: uppercase; letter-spacing: 0.06em; opacity: 0.7; margin: 0 0 10px; }',
    '.docs-toc ul { list-style: none; margin: 0; padding: 0; }',
    '.docs-toc li { margin: 4px 0; }',
    '.docs-toc li.toc-level-3 { padding-left: 14px; opacity: 0.85; }',
    '.docs-toc a { color: inherit; text-decoration: none; opacity: 0.85; }',
    '.docs-toc a:hover { opacity: 1; text-decoration: underline; }',
    '.docs-main { min-width: 0; max-width: 860px; line-height: 1.65; }',
    '.docs-main .markdown-body table { display: block; width: 100%; overflow-x: auto; border-collapse: collapse; }',
    '.docs-main .md-copy-btn { display: none; }',
    '@media (max-width: 860px) {',
    '  .docs-grid { grid-template-columns: 1fr; }',
    '  .docs-toc { position: static; max-height: none; border-bottom: 1px solid var(--border, #2b3441); padding-bottom: 16px; }',
    '}',
    '',
  ].join('\n');
}

/**
 * Generates the compact `llms.txt` Markdown summary for AI assistants and crawlers.
 *
 * @param {{ name: string, version: string, description: string, pagesUrl: string, repoUrl: string }} meta
 * @returns {string}
 */
function buildLlmsTxt(meta) {
  return [
    `# Local MCP (${meta.name})`,
    '',
    `> ${meta.description}`,
    '',
    `- Version: ${meta.version}`,
    `- Documentation: ${meta.pagesUrl}`,
    `- Repository: ${meta.repoUrl}`,
    `- npm Package: ${NPM_PACKAGE_BASE}${meta.name}`,
    `- Agent Setup Runbook: ${meta.repoUrl}/blob/main/AGENT_SETUP.md (plus tiered \`local-mcp doctor --json\`)`,
    '',
    '## Services',
    '',
    '- **Local Browser (`/browser/mcp`)**: Playwright MCP automation with Bridge extension auto-detect, managed Chrome fallback, opt-in loopback `headlessCdpEndpoint`, explicit `session_id` handles (`browser_session_{new,list,close}`), Read-Only Mode, granular capability scopes, `<untrusted-page-content>` wrapping + hidden-text stripping, selector oracle guard, opt-in ad/tracker filtering, monotonic refs, incremental DOM diffs, `viewport_only` snapshots, `browser_read_article`, trace-to-recipe/YAML export, SSRF/domain guardrails, ApprovalQueue, screenshot optimization, `browser_batch_steps`, and LLM-driven `browser_run_task`.',
    '- **Local Folder (`/folder/mcp`)**: Scoped multi-mount filesystem, ripgrep search, hybrid BM25 + optional vector semantic search, read-only git tools, code outline tools, `batch_edit`, web fetch to Markdown, preset shell commands, and snapshot rollback.',
    '- **Local Terminal (`/terminal/mcp`)**: Interactive PTY sessions (`node-pty` with `spawn` fallback), batch session reads & command execution (`terminal_read_batch`, `terminal_exec_batch`), Command Presets, Read-Only Mode, and ApprovalQueue.',
    '- **Local Desktop (`/desktop/mcp`)**: Clipboard, semantic `monitor` screen capture (with `/dev/shm` Wayland fallback), warm-pooled OCR, `desktop_snapshot`, `desktop_ui_tree` + zero-mouse `desktop_act_element`, 4-state co-driving `desktop_hud`, `ESC`-interruptible `desktop_wait`, compound clipboard-preserving paste on `desktop_keyboard`, opt-in Linux Wayland input, `window_batch_manage`, and integrated MeshCentral browser Remote Desktop.',
    '- **Local Download (`/download/mcp`)**: Headless Mister Download Manager sidecar for multi-connection HTTP(S)/FTP(S)/magnet downloads, batch URL probing & control (`download_probe_batch`, `download_control_batch`), media inspection/download, and safe archive extraction.',
    '- **Local Connector (`/connector/mcp`)**: Disabled-by-default authenticated REST/GraphQL APIs, OAuth 2.0 (PKCE S256 & Client Credentials), outbound webhooks, external MCP server federation (Streamable HTTP & opt-in `stdio`), 12 presets, Saved Actions, and `connector_run_task`.',
    '- **Local DB (`/db/mcp`)**: Disabled-by-default multi-engine SQLite, PostgreSQL, MySQL, DuckDB, and Redis access with table/column redaction, read-only defaults, and ApprovalQueue write gates.',
    '- **Local Automation (`/automation/mcp`)**: Disabled-by-default cross-service topological DAG workflows with cron scheduling, template interpolation, per-step safety enforcement, and bounded run history.',
    '',
    '## Quick Start',
    '',
    '```sh',
    `npx ${meta.name} start`,
    '```',
    '',
  ].join('\n');
}

/**
 * Generates `robots.txt` pointing crawlers to `sitemap.xml`.
 *
 * @param {string} pagesUrl
 * @returns {string}
 */
function buildRobotsTxt(pagesUrl) {
  return ['User-agent: *', 'Allow: /', '', `Sitemap: ${pagesUrl}sitemap.xml`, ''].join('\n');
}

/**
 * Generates a valid `sitemap.xml` for the documentation site.
 *
 * @param {string} pagesUrl
 * @param {string} isoDate
 * @returns {string}
 */
function buildSitemapXml(pagesUrl, isoDate) {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<urlset xmlns="${SITEMAP_NS}">`,
    '  <url>',
    `    <loc>${escapeHtml(pagesUrl)}</loc>`,
    `    <lastmod>${escapeHtml(isoDate)}</lastmod>`,
    '    <changefreq>weekly</changefreq>',
    '    <priority>1.0</priority>',
    '  </url>',
    '</urlset>',
    '',
  ].join('\n');
}

/**
 * Builds the complete static documentation HTML page.
 *
 * @param {{
 *   name: string,
 *   version: string,
 *   description: string,
 *   license: string,
 *   pagesUrl: string,
 *   repoUrl: string,
 *   googleSiteVerification: string,
 *   html: string,
 *   headings: Array<{ level: number, text: string, id: string }>,
 * }} params
 * @returns {string}
 */
function buildIndexHtml(params) {
  const { name, version, description, license, pagesUrl, repoUrl, googleSiteVerification, html, headings } = params;

  const tocItems = headings
    .filter((h) => h.level === 2 || h.level === 3)
    .map((h) => `<li class="toc-level-${h.level}"><a href="#${escapeHtml(h.id)}">${escapeHtml(h.text)}</a></li>`)
    .join('\n          ');

  const npmUrl = `${NPM_PACKAGE_BASE}${name}`;
  const releasesUrl = `${repoUrl}/releases`;
  const verificationMeta = googleSiteVerification
    ? `\n  <meta name="google-site-verification" content="${escapeHtml(googleSiteVerification)}">`
    : '';

  const structuredData = JSON.stringify(
    {
      '@context': SCHEMA_ORG_CONTEXT,
      '@type': 'SoftwareApplication',
      name: 'Local MCP',
      alternateName: name,
      applicationCategory: 'DeveloperApplication',
      operatingSystem: 'Windows, macOS, Linux',
      softwareVersion: version,
      description,
      url: pagesUrl,
      codeRepository: repoUrl,
      license: `${repoUrl}/blob/main/LICENCE`,
      author: {
        '@type': 'Person',
        name: 'Sam Liew',
      },
      offers: {
        '@type': 'Offer',
        price: '0',
        priceCurrency: 'USD',
      },
    },
    null,
    2
  ).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Local MCP (${escapeHtml(name)}) — Documentation</title>
  <meta name="description" content="${escapeHtml(description)}">
  <link rel="canonical" href="${escapeHtml(pagesUrl)}">
  <meta property="og:title" content="Local MCP — Multi-Service Local MCP Gateway">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:url" content="${escapeHtml(pagesUrl)}">
  <meta property="og:type" content="website">${verificationMeta}
  <link rel="stylesheet" href="assets/common.css">
  <link rel="stylesheet" href="assets/docs.css">
  <script type="application/ld+json">
${structuredData}
  </script>
</head>
<body>
  <div class="docs-shell">
    <header class="docs-header">
      <div class="docs-brand">
        <a class="docs-brand-title" href="${escapeHtml(pagesUrl)}">Local MCP</a>
        <span class="docs-version">v${escapeHtml(version)} · ${escapeHtml(license)}</span>
      </div>
      <nav class="docs-nav" aria-label="Primary links">
        <a href="${escapeHtml(repoUrl)}">GitHub</a>
        <a href="${escapeHtml(releasesUrl)}">Releases</a>
        <a href="${escapeHtml(npmUrl)}">npm</a>
        <a href="llms.txt">llms.txt</a>
      </nav>
    </header>
    <div class="docs-grid">
      <aside class="docs-toc" aria-label="On this page">
        <h2 class="docs-toc-title">On This Page</h2>
        <ul>
          ${tocItems}
        </ul>
      </aside>
      <main class="docs-main">
        <article class="markdown-body">
${html}
        </article>
      </main>
    </div>
  </div>
</body>
</html>
`;
}

/**
 * Builds the static GitHub Pages documentation site into `outDir`.
 *
 * @param {BuildPagesOptions} [opts]
 * @returns {Promise<BuildPagesResult>}
 */
export async function buildPages(opts = {}) {
  const rootDir = opts.rootDir ?? ROOT_DIR;
  const outDir = opts.outDir ?? path.join(rootDir, 'dist', 'pages');
  const assetsDir = path.join(outDir, 'assets');

  const [pkgRaw, readme] = await Promise.all([
    readFile(path.join(rootDir, 'package.json'), 'utf8'),
    readFile(path.join(rootDir, 'README.md'), 'utf8'),
  ]);
  const pkg = JSON.parse(pkgRaw);

  const name = String(pkg.name ?? 'local-mcp');
  const version = String(pkg.version ?? '0.0.0');
  const description = String(pkg.description ?? 'Extensible multi-service local MCP gateway.').trim();
  const license = String(pkg.license ?? 'MIT');
  const pagesUrl = normalizePagesUrl(opts.pagesUrl ?? pkg.homepage);
  const repoUrl = normalizeRepoUrl(
    opts.repoUrl ?? (typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url)
  );
  const googleSiteVerification = String(
    opts.googleSiteVerification ?? process.env.GOOGLE_SITE_VERIFICATION ?? ''
  ).trim();

  const rendered = renderMarkdownToHtml(readme, {
    repoBaseUrl: repoUrl,
    repoBranch: 'main',
  });

  await mkdir(assetsDir, { recursive: true });

  const commonCssSrc = path.join(rootDir, 'src', 'shared', 'css', 'dist', 'common.css');
  await copyFile(commonCssSrc, path.join(assetsDir, 'common.css'));

  const isoDate = new Date().toISOString().slice(0, 10);

  await Promise.all([
    writeFile(path.join(assetsDir, 'docs.css'), buildDocsCss(), 'utf8'),
    writeFile(
      path.join(outDir, 'index.html'),
      buildIndexHtml({
        name,
        version,
        description,
        license,
        pagesUrl,
        repoUrl,
        googleSiteVerification,
        html: rendered.html,
        headings: rendered.headings,
      }),
      'utf8'
    ),
    writeFile(path.join(outDir, 'robots.txt'), buildRobotsTxt(pagesUrl), 'utf8'),
    writeFile(path.join(outDir, 'sitemap.xml'), buildSitemapXml(pagesUrl, isoDate), 'utf8'),
    writeFile(path.join(outDir, 'llms.txt'), buildLlmsTxt({ name, version, description, pagesUrl, repoUrl }), 'utf8'),
    writeFile(path.join(outDir, '.nojekyll'), '', 'utf8'),
  ]);

  return {
    outDir,
    pagesUrl,
    repoUrl,
    version,
    headingCount: rendered.headings.length,
  };
}

const isCli =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isCli) {
  const result = await buildPages();
  console.log(
    `Built docs site in ${result.outDir} (${result.headingCount} headings, v${result.version}) -> ${result.pagesUrl}`
  );
}
