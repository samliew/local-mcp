// @ts-check
/**
 * Deterministic repository invariant checker run in `npm run ci`.
 * Enforces documentation token budgets, security guardrails, UI rules,
 * Windows `.bat` compatibility, and MCP tool annotation completeness.
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_AGENTS_BYTES = 5 * 1024;
const MAX_RULES_BYTES = 5 * 1024;
const MAX_CONTEXT_BYTES = 12 * 1024;
const MAX_ARCHITECTURE_BYTES = 12 * 1024;
const MAX_REQUIREMENTS_BYTES = 10 * 1024;
const MAX_TASK_BYTES = 8 * 1024;
const MAX_SKILL_BYTES = 6 * 1024;
const MAX_ACTIVE_PLANS = 12;
const MAX_TOOL_DESC_CHARS = 200;
/** @type {Set<string>} */
const LEGACY_MKDTEMP_SYNC_TESTS = new Set();
const LEGACY_COVERAGE_WAVE_TESTS = new Set([
  'tests/local-automation/automation-branch-coverage.test.js',
  'tests/local-automation/wave4-completeness.test.js',
  'tests/local-browser/browser-proxy-branch-coverage.test.js',
  'tests/local-browser/egress-and-state-coverage.test.js',
  'tests/local-browser/playwright-manager-deep-coverage.test.js',
  'tests/local-browser/proxy-agent-deep-coverage.test.js',
  'tests/local-connector/connector-deep-coverage.test.js',
  'tests/local-connector/http-tools-deep-coverage.test.js',
  'tests/local-connector/service-view-branch-coverage.test.js',
  'tests/local-connector/wave4-completeness.test.js',
  'tests/local-db/db-tools-deep-coverage.test.js',
  'tests/local-db/wave4-completeness.test.js',
  'tests/local-desktop/desktop-agent-branch-coverage.test.js',
  'tests/local-desktop/desktop-deep-coverage.test.js',
  'tests/local-desktop/desktop-mesh-deep-coverage.test.js',
  'tests/local-desktop/wave4-completeness.test.js',
  'tests/local-download/download-deep-coverage.test.js',
  'tests/local-download/download-tools-branch-coverage.test.js',
  'tests/local-folder/semantic-fs-deep-coverage.test.js',
  'tests/local-folder/tools-branch-coverage.test.js',
  'tests/local-folder/wave4-tools.test.js',
  'tests/local-ssh/ssh-branch-coverage.test.js',
  'tests/local-ssh/ssh-terminal-branch-coverage.test.js',
  'tests/local-ssh/wave4-completeness.test.js',
  'tests/local-terminal/pty-branch-coverage.test.js',
  'tests/shared/core-infra-deep-coverage.test.js',
  'tests/shared/dashboard-oauth-repair-coverage.test.js',
  'tests/shared/dashboard-routes-coverage.test.js',
  'tests/shared/dashboard-server-deep-coverage.test.js',
  'tests/shared/editor-audit-startup-coverage.test.js',
  'tests/shared/elevated-branch-coverage.test.js',
  'tests/shared/orchestrator-controller-coverage.test.js',
  'tests/shared/orchestrator-dashboard-coverage.test.js',
  'tests/shared/orchestrator-deep-coverage.test.js',
  'tests/shared/orchestrator-lifecycle-coverage.test.js',
  'tests/shared/shared-core-coverage.test.js',
]);

// Pre-existing Wave 2 files using optional `if (ctx?.requestApproval)` / `if (deps.requestApproval)`.
// Remove entries as each service is migrated to `requireApprovalAndRevalidate()`.
const LEGACY_OPTIONAL_APPROVAL_FILES = new Set([]);
const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage']);
const REQUIRED_ANNOTATIONS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];

/** @typedef {{ file: string, line: number, rule: string, message: string, fix: string }} InvariantIssue */

/**
 * Recursively collects files under `dir` matching `predicate`.
 *
 * @param {string} dir
 * @param {(relPath: string) => boolean} predicate
 * @returns {Promise<string[]>}
 */
async function collectFiles(dir, predicate) {
  /** @type {string[]} */
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectFiles(full, predicate)));
    } else if (entry.isFile()) {
      const rel = path.relative(ROOT, full).replace(/\\/g, '/');
      if (predicate(rel)) out.push(rel);
    }
  }
  return out;
}

/**
 * Returns true if a trimmed line looks like a JS/CSS comment line.
 *
 * @param {string} trimmed
 * @returns {boolean}
 */
function isCommentLine(trimmed) {
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

/**
 * Strips CSS block comments and `//` comment lines while preserving line counts.
 *
 * @param {string} css
 * @returns {string}
 */
function stripCssCommentsPreserveLines(css) {
  const withoutBlock = css.replace(/\/\*[\s\S]*?\*\//g, (match) => match.replace(/[^\n]/g, ' '));
  return withoutBlock
    .split(/\r?\n/)
    .map((line) => (line.trim().startsWith('//') ? '' : line))
    .join('\n');
}

/**
 * Splits top-level comma-separated arguments starting immediately after `(` at `openParenIdx`.
 * Respects nested `()`, `[]`, `{}`, quoted strings, and JS comments.
 *
 * @param {string} src
 * @param {number} openParenIdx
 * @returns {string[] | null}
 */
function parseCallArgs(src, openParenIdx) {
  /** @type {string[]} */
  const args = [];
  let depth = 0;
  let start = openParenIdx + 1;
  /** @type {string | null} */
  let quote = null;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = openParenIdx + 1; i < src.length; i += 1) {
    const ch = src[i];
    const next = src[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }

    if (ch === '(' || ch === '[' || ch === '{') {
      depth += 1;
    } else if (ch === ')' || ch === ']' || ch === '}') {
      if (ch === ')' && depth === 0) {
        const last = src.slice(start, i).trim();
        if (last.length > 0 || args.length > 0) args.push(last);
        return args;
      }
      depth = Math.max(0, depth - 1);
    } else if (ch === ',' && depth === 0) {
      args.push(src.slice(start, i).trim());
      start = i + 1;
    }
  }
  return null;
}

/**
 * Returns `<table ...>` snippets in rendered HTML (outside `<script>` blocks) that lack
 * an `aria-label`, `aria-labelledby`, or immediate `<caption>` element.
 *
 * @param {string} html
 * @returns {string[]}
 */
export function findUnlabeledTables(html) {
  const htmlNoScripts = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  /** @type {string[]} */
  const unlabeled = [];
  const tableRegex = /<table\b([^>]*)>/gi;
  let m;
  while ((m = tableRegex.exec(htmlNoScripts)) !== null) {
    const attrs = m[1] || '';
    const tail = htmlNoScripts.slice(m.index + m[0].length, m.index + m[0].length + 200);
    const hasLabel = /\baria-label(?:ledby)?\s*=/i.test(attrs) || /<caption\b/i.test(tail);
    if (!hasLabel) {
      unlabeled.push(m[0].slice(0, 80));
    }
  }
  return unlabeled;
}

/**
 * Returns true if a test file path uses the discouraged `*-edge.test.js` suffix.
 *
 * @param {string} relPath
 * @returns {boolean}
 */
export function isEdgeTestFilename(relPath) {
  return /-edge\.test\.js$/i.test(relPath);
}

/**
 * Returns true if a test file path uses a fragmented `*-coverage.test.js` or `wave<N>-*.test.js` name.
 *
 * @param {string} relPath
 * @returns {boolean}
 */
export function isFragmentedCoverageOrWaveTestFilename(relPath) {
  const base = path.posix.basename(relPath.replace(/\\/g, '/'));
  return /-coverage\.test\.js$/i.test(base) || /^wave\d+-.*\.test\.js$/i.test(base);
}

/**
 * Checks whether a single HTML `class` attribute value contains both standalone `btn` and `sm` tokens.
 *
 * @param {string} rawClassAttr
 * @returns {boolean}
 */
export function hasStandaloneBtnAndSmClass(rawClassAttr) {
  const sanitized = rawClassAttr.replace(/\$\{[^}]*\}/g, ' ');
  const tokens = sanitized.split(/\s+/).filter(Boolean);
  return tokens.includes('btn') && tokens.includes('sm');
}

/**
 * Checks active implementation plan hygiene directly inside `specDir` (non-recursive).
 *
 * @param {string} [specDir]
 * @param {number} [maxActivePlans]
 * @returns {Promise<InvariantIssue[]>}
 */
export async function checkActivePlans(specDir = path.join(ROOT, 'spec'), maxActivePlans = MAX_ACTIVE_PLANS) {
  /** @type {InvariantIssue[]} */
  const issues = [];
  const entries = await readdir(specDir, { withFileTypes: true });
  const activePlans = entries
    .filter((entry) => entry.isFile() && /^implementation-plan-.*\.md$/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  if (activePlans.length > maxActivePlans) {
    issues.push({
      file: 'spec/',
      line: 1,
      rule: 'active-plan-count',
      message: `Found ${activePlans.length} active plans in spec/ (max ${maxActivePlans}).`,
      fix: 'Move completed implementation plans into spec/done/.',
    });
  }
  for (const base of activePlans) {
    if (/(?:^|[-_])v\d+|\d+\.\d+/i.test(base)) {
      issues.push({
        file: `spec/${base}`,
        line: 1,
        rule: 'no-versioned-plan-filename',
        message: `Version number detected in active plan filename: ${base}.`,
        fix: 'Rename the plan without version numbers (e.g. spec/implementation-plan-<topic>.md).',
      });
    }
  }
  return issues;
}

/**
 * Flags bare optional `if (ctx?.requestApproval)` / `if (deps?.requestApproval)` /
 * `if (ctx.requestApproval)` / `if (deps.requestApproval)` guards that can fail open.
 *
 * @param {Array<{ file: string, content: string }>} files
 * @param {Set<string>} [allowlist]
 * @returns {InvariantIssue[]}
 */
export function checkOptionalApprovalGuards(files, allowlist = LEGACY_OPTIONAL_APPROVAL_FILES) {
  /** @type {InvariantIssue[]} */
  const issues = [];
  const pattern = /\bif\s*\(\s*(?:ctx|deps|context)(?:\s*&&\s*(?:ctx|deps|context))?\??\.requestApproval\b/g;
  for (const { file, content } of files) {
    if (allowlist.has(file)) continue;
    const stripped = content
      .split(/\r?\n/)
      .map((line) => (isCommentLine(line.trim()) ? '' : line))
      .join('\n');
    pattern.lastIndex = 0;
    let match;
    while ((match = pattern.exec(stripped)) !== null) {
      let lineNum = 1;
      for (let i = 0; i < match.index; i += 1) {
        if (stripped.charCodeAt(i) === 10) lineNum += 1;
      }
      issues.push({
        file,
        line: lineNum,
        rule: 'no-optional-approval-guard',
        message: 'Bare optional `requestApproval` guard can fail open when approval queue is absent.',
        fix: 'Use `requireApprovalAndRevalidate()` from `src/shared/approval-guard.js` so missing approval queues fail closed.',
      });
    }
  }
  return issues;
}

/**
 * Runs all invariant checks against `ROOT`.
 *
 * @returns {Promise<InvariantIssue[]>}
 */
export async function checkInvariants() {
  /** @type {InvariantIssue[]} */
  const issues = [];

  /** @param {string} rel @param {number} maxBytes @param {string} fix */
  const checkDocSize = async (rel, maxBytes, fix) => {
    try {
      const st = await stat(path.join(ROOT, rel));
      if (st.size > maxBytes) {
        issues.push({
          file: rel,
          line: 1,
          rule: 'doc-budget',
          message: `File size ${st.size} B exceeds budget of ${maxBytes} B.`,
          fix,
        });
      }
    } catch {
      issues.push({
        file: rel,
        line: 1,
        rule: 'doc-budget',
        message: 'Required documentation file is missing.',
        fix: `Restore ${rel}.`,
      });
    }
  };

  await checkDocSize(
    'AGENTS.md',
    MAX_AGENTS_BYTES,
    'Keep AGENTS.md lean (stack, commands, on-demand index) and move details to spec/ or .agents/skills/.'
  );
  await checkDocSize(
    'spec/context.md',
    MAX_CONTEXT_BYTES,
    'Archive older session entries into spec/archive/ and keep only recent commits in spec/context.md.'
  );
  await checkDocSize(
    'spec/architecture.md',
    MAX_ARCHITECTURE_BYTES,
    'Keep spec/architecture.md focused on boundaries and tables; use scripts/find-symbol.mjs instead of manual file trees.'
  );
  await checkDocSize(
    'spec/task.md',
    MAX_TASK_BYTES,
    'Archive completed milestones into spec/archive/ and keep only active/queued items in spec/task.md.'
  );
  await checkDocSize(
    'spec/rules.md',
    MAX_RULES_BYTES,
    'Keep spec/rules.md focused on canonical architecture/security guardrails; graduate mechanical checks into check-invariants.mjs.'
  );
  await checkDocSize(
    'spec/requirements.md',
    MAX_REQUIREMENTS_BYTES,
    'Keep spec/requirements.md domain-scoped and concise.'
  );

  // Cap every on-demand skill SKILL.md under 6 KB to keep skill loading lean
  const skillDocs = await collectFiles(path.join(ROOT, '.agents/skills'), (rel) => rel.endsWith('/SKILL.md'));
  for (const skillRel of skillDocs) {
    await checkDocSize(
      skillRel,
      MAX_SKILL_BYTES,
      'Move mechanical checks into scripts/check-invariants.mjs or scripts and keep SKILL.md concise.'
    );
  }

  // Security, UI, and MCP tool checks across src/
  const srcJsFiles = await collectFiles(
    path.join(ROOT, 'src'),
    (rel) => rel.endsWith('.js') && !rel.includes('/mcp-app/')
  );
  for (const rel of srcJsFiles) {
    const content = await readFile(path.join(ROOT, rel), 'utf8');
    const lines = content.split(/\r?\n/);
    const isViewFile = rel.endsWith('-view.js') || rel === 'src/shared/dashboard-ui.js';

    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (isCommentLine(trimmed)) continue;

      if (/tailscale\s+funnel\s+reset/i.test(trimmed)) {
        issues.push({
          file: rel,
          line: i + 1,
          rule: 'no-tailscale-reset',
          message: 'Forbidden `tailscale funnel reset` invocation detected.',
          fix: 'Tear down only our `(port, path)` mount via `tailscale funnel --https=443 <path> off`.',
        });
      }
      if (/\bshell\s*:\s*true\b/.test(trimmed)) {
        issues.push({
          file: rel,
          line: i + 1,
          rule: 'no-shell-true',
          message: 'Forbidden `shell: true` subprocess option detected.',
          fix: 'Pass `shell: false` (or omit) with an explicit argument array to `execFile`/`spawn`.',
        });
      }
      if (/\benv\s*:\s*process\.env\b/.test(trimmed)) {
        issues.push({
          file: rel,
          line: i + 1,
          rule: 'no-raw-process-env',
          message: 'Forbidden raw `env: process.env` subprocess option detected.',
          fix: 'Use `buildScrubbedEnv()` or an explicit minimal allowlisted env object.',
        });
      }
      const svcMatch = rel.match(/^src\/(local-[a-z]+)\//);
      if (svcMatch) {
        const importMatch = trimmed.match(/from\s+['"]([^'"]*local-[^/'"]+[^'"]*)['"]/);
        if (importMatch) {
          const targetSvc = importMatch[1].match(/(local-[a-z]+)/)?.[1];
          if (targetSvc && targetSvc !== svcMatch[1] && !importMatch[1].endsWith('local-folder/secret-guard.js')) {
            issues.push({
              file: rel,
              line: i + 1,
              rule: 'no-cross-service-import',
              message: `Cross-service import from ${svcMatch[1]} to ${targetSvc} detected.`,
              fix: 'Move shared utilities into `src/shared/` instead of importing across service directories.',
            });
          }
        }
      }
      if (/--allowed-hosts['"\s,]+\*/.test(trimmed) && !trimmed.startsWith('throw ')) {
        issues.push({
          file: rel,
          line: i + 1,
          rule: 'no-allowed-hosts-wildcard',
          message: 'Forbidden `--allowed-hosts "*"` argument detected.',
          fix: 'Keep Playwright bound to 127.0.0.1 and rewrite the upstream Host header in the proxy.',
        });
      }
      if (isViewFile && /<style[\s>]/i.test(trimmed)) {
        issues.push({
          file: rel,
          line: i + 1,
          rule: 'no-inline-style-tag',
          message: 'Inline `<style>` tag detected inside a dashboard view module.',
          fix: 'Move styles into `src/shared/css/common.scss` and run `npm run build`.',
        });
      }
    }

    // Verify all 4 explicit boolean annotations on registered MCP tools.
    if (rel.includes('/tools') || rel === 'src/shared/unified-mcp.js') {
      const re = /readOnlyHint\s*:\s*(true|false)\b/g;
      let match;
      while ((match = re.exec(content)) !== null) {
        const blockStart = Math.max(0, match.index - 200);
        const blockEnd = Math.min(content.length, match.index + 240);
        const windowText = content.slice(blockStart, blockEnd);
        const missing = REQUIRED_ANNOTATIONS.filter(
          (key) => !new RegExp(`\\b${key}\\s*:\\s*(true|false)\\b`).test(windowText)
        );
        if (missing.length > 0) {
          const lineNo = content.slice(0, match.index).split(/\r?\n/).length;
          issues.push({
            file: rel,
            line: lineNo,
            rule: 'mcp-tool-annotations',
            message: `Tool annotation block missing explicit boolean(s): ${missing.join(', ')}.`,
            fix: 'Set all four boolean annotations: readOnlyHint, destructiveHint, idempotentHint, openWorldHint.',
          });
        }
      }
    }
  }

  // Dashboard CSS minimum font-size >= 12px & undefined CSS custom properties
  const scssRel = 'src/shared/css/common.scss';
  const scssRaw = await readFile(path.join(ROOT, scssRel), 'utf8');
  const scssClean = stripCssCommentsPreserveLines(scssRaw);
  const scssLines = scssRaw.split(/\r?\n/);
  for (let i = 0; i < scssLines.length; i += 1) {
    const trimmed = scssLines[i].trim();
    if (isCommentLine(trimmed)) continue;
    const matches = trimmed.matchAll(/font-size\s*:\s*([0-9.]+)px/g);
    for (const m of matches) {
      if (Number(m[1]) < 12) {
        issues.push({
          file: scssRel,
          line: i + 1,
          rule: 'min-font-size',
          message: `Font size ${m[1]}px is below the 12px minimum.`,
          fix: 'Increase `font-size` to at least `12px` in `src/shared/css/common.scss` and run `npm run build`.',
        });
      }
    }
  }

  /** @type {Set<string>} */
  const definedCssVars = new Set();
  for (const m of scssClean.matchAll(/(--[a-zA-Z0-9_-]+)\s*:/g)) {
    definedCssVars.add(m[1]);
  }
  for (const m of scssClean.matchAll(/var\(\s*(--[a-zA-Z0-9_-]+)/g)) {
    const varName = m[1];
    if (!definedCssVars.has(varName)) {
      const lineNo = scssClean.slice(0, m.index).split('\n').length;
      issues.push({
        file: scssRel,
        line: lineNo,
        rule: 'no-undefined-css-var',
        message: `Undefined CSS custom property \`${varName}\` referenced in \`common.scss\`.`,
        fix: `Define \`${varName}:\` in \`:root\` / \`[data-service=...]\` or replace it with an existing theme token in \`src/shared/css/common.scss\`.`,
      });
    }
  }

  // Forbid standalone `class="... btn ... sm"` (must use `btn-sm`) across src/ JS & HTML
  const uiMarkupFiles = await collectFiles(
    path.join(ROOT, 'src'),
    (rel) => rel.endsWith('.js') || rel.endsWith('.html')
  );
  for (const rel of uiMarkupFiles) {
    const content = await readFile(path.join(ROOT, rel), 'utf8');
    const lines = content.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (isCommentLine(line.trim())) continue;
      for (const m of line.matchAll(/\bclass\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
        const clsValue = m[1] ?? m[2] ?? '';
        if (hasStandaloneBtnAndSmClass(clsValue)) {
          issues.push({
            file: rel,
            line: i + 1,
            rule: 'no-btn-sm-class',
            message: `Found non-existent \`.btn ... .sm\` class combination (\`${clsValue}\`).`,
            fix: 'Replace standalone `sm` with `btn-sm`.',
          });
        }
      }
    }
  }

  // Verify every renderToolTogglesHtml(...) call site explicitly passes `groups` (5th argument)
  for (const rel of srcJsFiles) {
    if (rel === 'src/shared/service-dashboard-helpers.js') continue;
    const content = await readFile(path.join(ROOT, rel), 'utf8');
    const re = /\brenderToolTogglesHtml\s*\(/g;
    let match;
    while ((match = re.exec(content)) !== null) {
      const lineStart = content.lastIndexOf('\n', match.index) + 1;
      const beforeOnLine = content.slice(lineStart, match.index).trim();
      if (isCommentLine(beforeOnLine) || /\b(?:function|import|export)\b/.test(beforeOnLine)) {
        continue;
      }
      const openParenIdx = match.index + match[0].length - 1;
      const args = parseCallArgs(content, openParenIdx);
      const groupsArg = args?.[4]?.trim() ?? '';
      if (!args || args.length < 5 || !groupsArg || groupsArg === 'undefined' || groupsArg === 'null') {
        const lineNo = content.slice(0, match.index).split(/\r?\n/).length;
        issues.push({
          file: rel,
          line: lineNo,
          rule: 'render-tool-toggles-groups',
          message: '`renderToolTogglesHtml()` call must explicitly pass a `groups` array as its 5th argument.',
          fix: 'Pass explicit `[{ key, label }, ...]` groups covering 100% of registered tool categories.',
        });
      }
    }
  }

  // Service catalog parity across common.scss, self-repair, workflow targets, and client-config-generator
  const { SERVICE_IDS, SELF_REPAIR_SERVICE_IDS, WORKFLOW_TARGET_SERVICE_IDS } =
    await import('../src/shared/service-catalog.js');
  const { SUPPORTED_SERVICES } = await import('../src/shared/client-config-generator.js');
  const selfRepairSet = new Set(SELF_REPAIR_SERVICE_IDS);
  const workflowTargetSet = new Set(WORKFLOW_TARGET_SERVICE_IDS);
  const clientConfigSet = new Set(SUPPORTED_SERVICES);

  for (const svcId of SERVICE_IDS) {
    if (!new RegExp(`\\[data-service=['"]${svcId}['"]\\]`).test(scssClean)) {
      issues.push({
        file: scssRel,
        line: 1,
        rule: 'service-catalog-parity',
        message: `Service \`${svcId}\` is missing a \`[data-service='${svcId}']\` theme block in \`common.scss\`.`,
        fix: `Add \`[data-service='${svcId}'] { --svc-accent: ...; }\` in \`src/shared/css/common.scss\` and run \`npm run build\`.`,
      });
    }
    if (!selfRepairSet.has(svcId)) {
      issues.push({
        file: 'src/shared/service-catalog.js',
        line: 1,
        rule: 'service-catalog-parity',
        message: `Service \`${svcId}\` is missing from \`SELF_REPAIR_SERVICE_IDS\`.`,
        fix: `Enable \`supportsSelfRepair: true\` for \`${svcId}\` in \`SERVICE_CATALOG\`.`,
      });
    }
    if (!workflowTargetSet.has(svcId)) {
      issues.push({
        file: 'src/shared/service-catalog.js',
        line: 1,
        rule: 'service-catalog-parity',
        message: `Service \`${svcId}\` is missing from \`WORKFLOW_TARGET_SERVICE_IDS\`.`,
        fix: `Enable \`supportsWorkflowTarget: true\` for \`${svcId}\` in \`SERVICE_CATALOG\`.`,
      });
    }
    if (!clientConfigSet.has(svcId)) {
      issues.push({
        file: 'src/shared/client-config-generator.js',
        line: 1,
        rule: 'service-catalog-parity',
        message: `Service \`${svcId}\` is missing from \`client-config-generator.js\` (\`SUPPORTED_SERVICES\`).`,
        fix: `Include \`${svcId}\` in \`SUPPORTED_SERVICES\` in \`src/shared/client-config-generator.js\`.`,
      });
    }
  }

  // Dashboard & MCP App CSS font-weight <= 500 (no bold/bolder or > 500)
  for (const cssRel of ['src/shared/css/common.scss', 'src/shared/mcp-app-base.css']) {
    const cssLines = (await readFile(path.join(ROOT, cssRel), 'utf8')).split(/\r?\n/);
    for (let i = 0; i < cssLines.length; i += 1) {
      const trimmed = cssLines[i].trim();
      if (isCommentLine(trimmed)) continue;
      if (/font-weight\s*:\s*(?:bold|bolder)\b/i.test(trimmed)) {
        issues.push({
          file: cssRel,
          line: i + 1,
          rule: 'max-font-weight',
          message: 'Forbidden bold/bolder font-weight detected (max allowed is 500).',
          fix: `Use font-weight <= 500 in ${cssRel} and run npm run build.`,
        });
      }
      for (const m of trimmed.matchAll(/font-weight\s*:\s*(\d+)/g)) {
        if (Number(m[1]) > 500) {
          issues.push({
            file: cssRel,
            line: i + 1,
            rule: 'max-font-weight',
            message: `Font weight ${m[1]} exceeds the 500 maximum.`,
            fix: `Reduce font-weight to <= 500 in ${cssRel} and run npm run build.`,
          });
        }
      }
    }
  }

  // Windows .bat compatibility: forbid `timeout /t`
  const batFiles = (await readdir(ROOT)).filter((name) => name.toLowerCase().endsWith('.bat'));
  for (const name of batFiles) {
    const lines = (await readFile(path.join(ROOT, name), 'utf8')).split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (/^rem\b/i.test(trimmed) || trimmed.startsWith('::')) continue;
      if (/\btimeout\s+\/t\b/i.test(trimmed)) {
        issues.push({
          file: name,
          line: i + 1,
          rule: 'no-bat-timeout-t',
          message: 'Forbidden `timeout /t` in Windows batch script.',
          fix: 'Use `powershell -NoProfile -Command "Start-Sleep -Seconds N"` instead.',
        });
      }
    }
  }

  // 9-service dashboard parity check: title, overview, sec-details/section-summary, role="switch", no raw checkboxes
  const { renderDashboardHtml } = await import('../src/shared/dashboard-ui.js');
  const { renderFolderDashboardView } = await import('../src/local-folder/dashboard-view.js');
  const { renderTerminalDashboardView } = await import('../src/local-terminal/dashboard-view.js');
  const { renderDesktopDashboardView } = await import('../src/local-desktop/dashboard-view.js');
  const { renderDownloadDashboardView } = await import('../src/local-download/dashboard-view.js');
  const { renderConnectorDashboardView } = await import('../src/local-connector/dashboard-view.js');
  const { renderSshDashboardHtml } = await import('../src/local-ssh/dashboard-view.js');
  const { renderDbDashboardView } = await import('../src/local-db/dashboard-view.js');
  const { renderAutomationDashboardView } = await import('../src/local-automation/dashboard-view.js');
  const { renderAgentsDashboardView } = await import('../src/local-agents/dashboard-view.js');

  /** @type {Array<[string, string, string, string]>} */
  const serviceParityViews = [
    ['browser', 'Local Browser', 'src/shared/dashboard-ui.js', renderDashboardHtml()],
    [
      'folder',
      'Local Folder',
      'src/local-folder/dashboard-view.js',
      renderFolderDashboardView({
        services: [],
        mounts: [],
        presets: [],
        snapshots: [],
        audit: [],
        readOnly: false,
        shellEnabled: false,
        globalReadOnly: true,
      }),
    ],
    [
      'terminal',
      'Local Terminal',
      'src/local-terminal/dashboard-view.js',
      renderTerminalDashboardView({
        services: [],
        sessions: [],
        readOnly: false,
        approvalRequired: false,
        maxSessions: 5,
        globalReadOnly: true,
      }),
    ],
    [
      'desktop',
      'Local Desktop',
      'src/local-desktop/dashboard-view.js',
      renderDesktopDashboardView({
        services: [],
        readOnly: false,
        allowScreenCapture: true,
        allowClipboardWrite: false,
        maxImageWidth: 1280,
        imageQuality: 80,
        globalReadOnly: true,
      }),
    ],
    [
      'download',
      'Local Download',
      'src/local-download/dashboard-view.js',
      renderDownloadDashboardView({ services: [], readOnly: false, downloads: [], globalReadOnly: true }),
    ],
    [
      'connector',
      'Local Connector',
      'src/local-connector/dashboard-view.js',
      renderConnectorDashboardView({
        enabled: true,
        state: 'running',
        readOnly: false,
        connections: [],
        globalReadOnly: true,
      }),
    ],
    [
      'ssh',
      'Local SSH',
      'src/local-ssh/dashboard-view.js',
      renderSshDashboardHtml({
        settings: {},
        status: { state: 'running', hosts: [] },
        services: [],
        globalReadOnly: true,
      }),
    ],
    [
      'agents',
      'Local Agents',
      'src/local-agents/dashboard-view.js',
      renderAgentsDashboardView({
        enabled: true,
        state: 'running',
        readOnly: false,
        runs: [],
        profiles: [],
        adapters: [],
        services: [],
        globalReadOnly: true,
      }),
    ],
    [
      'db',
      'Local DB',
      'src/local-db/dashboard-view.js',
      renderDbDashboardView({
        settings: {},
        status: { state: 'running', connections: [] },
        services: [],
        globalReadOnly: true,
      }),
    ],
    [
      'automation',
      'Local Automation',
      'src/local-automation/dashboard-view.js',
      renderAutomationDashboardView({
        settings: {},
        status: { state: 'running' },
        services: [],
        globalReadOnly: true,
      }),
    ],
  ];

  for (const [svcId, expectedTitle, viewRel, html] of serviceParityViews) {
    const viewSrc = await readFile(path.join(ROOT, viewRel), 'utf8');
    if (!new RegExp(`title:\\s*['"]${expectedTitle}['"]`).test(viewSrc)) {
      issues.push({
        file: viewRel,
        line: 1,
        rule: 'dashboard-parity-title',
        message: `Service \`${svcId}\` view must pass \`title: '${expectedTitle}'\` (without appending \`— local-mcp\`).`,
        fix: `Set \`title: '${expectedTitle}'\` in \`renderDashboardShell({...})\` inside ${viewRel}.`,
      });
    }
    if (!/\bglobalReadOnly\b/.test(viewSrc)) {
      issues.push({
        file: viewRel,
        line: 1,
        rule: 'dashboard-parity-global-readonly',
        message: `Service \`${svcId}\` view does not reference \`globalReadOnly\`.`,
        fix: `Pass \`globalReadOnly: s.readOnlyMode\` into the overview card / view state in ${viewRel}.`,
      });
    }
    if (!/id="sec-[a-z-]*overview"/.test(html)) {
      issues.push({
        file: viewRel,
        line: 1,
        rule: 'dashboard-parity-overview',
        message: `Service \`${svcId}\` rendered HTML is missing \`#sec-overview\` / \`#sec-${svcId}-overview\`.`,
        fix: `Add an overview section with \`id="sec-${svcId}-overview"\` (or \`id="sec-overview"\`).`,
      });
    }
    if (!/class="[^"]*\bsec-details\b/.test(html) || !/class="[^"]*\bsection-summary\b/.test(html)) {
      issues.push({
        file: viewRel,
        line: 1,
        rule: 'dashboard-parity-details',
        message: `Service \`${svcId}\` rendered HTML is missing \`sec-details\` / \`section-summary\` classes.`,
        fix: 'Use `class="sec-details"` and `class="section-summary"` for collapsible sections.',
      });
    }
    for (const tag of findUnlabeledTables(html)) {
      issues.push({
        file: viewRel,
        line: 1,
        rule: 'dashboard-table-label',
        message: `Table in ${svcId} view is missing \`aria-label\`, \`aria-labelledby\`, or \`<caption>\`: ${tag}`,
        fix: 'Add a descriptive `aria-label="..."` attribute or `<caption>` element to every dashboard `<table>`.',
      });
    }
    // Check checkboxes outside inline <script> blocks
    const htmlNoScripts = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    const cbRegex = /<input\b[^>]*\btype=["']checkbox["'][^>]*>/gi;
    let cbMatch;
    while ((cbMatch = cbRegex.exec(htmlNoScripts)) !== null) {
      const tag = cbMatch[0];
      const before = htmlNoScripts.slice(Math.max(0, cbMatch.index - 120), cbMatch.index);
      const inSwitch = /class="[^"]*\bswitch\b[^"]*"\s*>\s*$/.test(before);
      const inAllowedWrapper = /class="[^"]*\b(?:switch|chip-check|row-select-check)\b[^"]*"[^>]*>\s*$/.test(before);
      if (inSwitch && !/\brole=["']switch["']/i.test(tag)) {
        issues.push({
          file: viewRel,
          line: 1,
          rule: 'dashboard-parity-switch-role',
          message: `Checkbox inside \`.switch\` is missing \`role="switch"\` in ${svcId}: ${tag.slice(0, 80)}`,
          fix: 'Use `renderSwitchHtml()` or add `role="switch"` to the `<input type="checkbox">`.',
        });
      }
      if (!inAllowedWrapper && !/\b(?:chip-check|row-select-check)\b/.test(tag)) {
        issues.push({
          file: viewRel,
          line: 1,
          rule: 'dashboard-parity-raw-checkbox',
          message: `Raw checkbox outside \`.switch\`/\`.chip-check\`/\`.row-select-check\` in ${svcId}: ${tag.slice(0, 80)}`,
          fix: 'Wrap the checkbox in `.switch` (with `role="switch"`), `.chip-check`, or `.row-select-check`.',
        });
      }
    }
  }

  // Shared Dashboard table accessibility check
  const { renderSharedDashboardView } = await import('../src/shared/shared-dashboard-view.js');
  const sharedHtml = renderSharedDashboardView({
    settings: { readOnlyMode: false, notifyEnabled: false, linkMode: 'oauth', dashboardSetupDismissed: false },
    services: [],
    tunnel: { provider: 'tailscale', active: false, publicBaseUrl: null, lastError: null, details: {} },
    linkMode: 'oauth',
    keys: [],
    oauthClients: [],
    pendingOAuth: [],
    audit: [],
  });
  for (const tag of findUnlabeledTables(sharedHtml)) {
    issues.push({
      file: 'src/shared/shared-dashboard-view.js',
      line: 1,
      rule: 'dashboard-table-label',
      message: `Table in shared view is missing \`aria-label\`, \`aria-labelledby\`, or \`<caption>\`: ${tag}`,
      fix: 'Add a descriptive `aria-label="..."` attribute or `<caption>` element to every dashboard `<table>`.',
    });
  }

  // Prevent fragmented `*-edge.test.js` files; edge cases belong in the primary module suite
  const testFiles = await collectFiles(path.join(ROOT, 'tests'), (rel) => rel.endsWith('.test.js'));
  for (const testRel of testFiles) {
    if (isEdgeTestFilename(testRel)) {
      issues.push({
        file: testRel,
        line: 1,
        rule: 'no-edge-test-files',
        message: `Fragmented \`*-edge.test.js\` file detected: ${testRel}.`,
        fix: 'Merge edge-case tests into the primary `*.test.js` suite for that module.',
      });
    }
    if (isFragmentedCoverageOrWaveTestFilename(testRel) && !LEGACY_COVERAGE_WAVE_TESTS.has(testRel)) {
      issues.push({
        file: testRel,
        line: 1,
        rule: 'no-coverage-wave-test-files',
        message: `New fragmented coverage/wave test file detected: ${testRel}.`,
        fix: 'Place new tests in the primary module suite `tests/<service>/<module>.test.js` rather than `*-coverage.test.js` or `wave<N>-*.test.js`.',
      });
    }
  }

  // Active plan hygiene: cap active plans and forbid version numbers in plan filenames
  issues.push(...(await checkActivePlans()));

  // Ban innerHTML in MCP App client scripts
  const mcpAppJs = await collectFiles(
    path.join(ROOT, 'src'),
    (rel) => /\/mcp-app\/[^/]+\.js$/.test(rel) && !rel.endsWith('.bundle.js')
  );
  for (const rel of mcpAppJs) {
    const lines = (await readFile(path.join(ROOT, rel), 'utf8')).split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (isCommentLine(trimmed)) continue;
      if (/\.innerHTML\b/.test(trimmed)) {
        issues.push({
          file: rel,
          line: i + 1,
          rule: 'no-innerhtml-in-mcp-app',
          message: 'Forbidden `.innerHTML` usage in MCP App client script.',
          fix: 'Build DOM nodes via `src/shared/mcp-app-shell.js` helpers instead of `innerHTML`.',
        });
      }
    }
  }

  // Ban duplicate beforeunload listeners in service dashboard views (owned by dashboard-shell.js)
  const svcViews = await collectFiles(path.join(ROOT, 'src'), (rel) =>
    /^src\/local-[^/]+\/dashboard-view\.js$/.test(rel)
  );
  for (const rel of svcViews) {
    const lines = (await readFile(path.join(ROOT, rel), 'utf8')).split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (isCommentLine(trimmed)) continue;
      if (/\bbeforeunload\b/.test(trimmed)) {
        issues.push({
          file: rel,
          line: i + 1,
          rule: 'no-duplicate-beforeunload',
          message: 'Duplicate `beforeunload` listener in service dashboard view.',
          fix: 'Rely on `dashboard-shell.js` for shared SSE `beforeunload` cleanup.',
        });
      }
    }
  }

  // Ensure validateOutboundUrl() return value is never discarded unchecked
  for (const rel of srcJsFiles) {
    const lines = (await readFile(path.join(ROOT, rel), 'utf8')).split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (isCommentLine(trimmed)) continue;
      if (/^(?:await\s+)?validateOutboundUrl\(/.test(trimmed)) {
        issues.push({
          file: rel,
          line: i + 1,
          rule: 'validate-outbound-url-checked',
          message: 'Bare `validateOutboundUrl()` call discards `{ ok, reason }` return value.',
          fix: 'Assign the result and check `res.ok` explicitly (`validateOutboundUrl` does not throw).',
        });
      }
    }
  }

  // Ratchet bare optional `if (ctx?.requestApproval)` / `if (deps.requestApproval)` guards in src/
  const approvalGuardInputs = await Promise.all(
    srcJsFiles.map(async (rel) => ({
      file: rel,
      content: await readFile(path.join(ROOT, rel), 'utf8'),
    }))
  );
  issues.push(...checkOptionalApprovalGuards(approvalGuardInputs));

  // Ratchet raw mkdtempSync() in tests/ so new suites use createTempDir()
  for (const testRel of testFiles) {
    if (LEGACY_MKDTEMP_SYNC_TESTS.has(testRel)) continue;
    const lines = (await readFile(path.join(ROOT, testRel), 'utf8')).split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const trimmed = lines[i].trim();
      if (isCommentLine(trimmed)) continue;
      if (/\bmkdtempSync\s*\(/.test(trimmed)) {
        issues.push({
          file: testRel,
          line: i + 1,
          rule: 'no-raw-mkdtemp',
          message: 'Raw `mkdtempSync()` call in test file.',
          fix: 'Use `createTempDir()` from `tests/helpers/test-utils.js` for Windows 8.3-safe realpath temp dirs.',
        });
      }
    }
  }

  // Cap MCP tool description length to keep tools/list context lean
  const toolDefFiles = await collectFiles(
    path.join(ROOT, 'src'),
    (rel) =>
      rel.endsWith('/tools.js') ||
      rel.endsWith('/task-agent.js') ||
      /^src\/local-[^/]+\/tools\/[^/]+\.js$/.test(rel) ||
      /^src\/local-[^/]+\/service\.js$/.test(rel) ||
      rel === 'src/shared/unified-mcp.js'
  );
  const descRe = /name:\s*['"]([a-z0-9_]+)['"][\s\S]{0,200}?description:\s*(['"`])([\s\S]*?)\2/g;
  for (const rel of toolDefFiles) {
    const content = await readFile(path.join(ROOT, rel), 'utf8');
    let m;
    while ((m = descRe.exec(content)) !== null) {
      if (m[1].length < 3 || m[3].length <= MAX_TOOL_DESC_CHARS) continue;
      const line = content.slice(0, m.index).split(/\r?\n/).length;
      issues.push({
        file: rel,
        line,
        rule: 'mcp-tool-desc-budget',
        message: `MCP tool "${m[1]}" description is ${m[3].length} chars (max ${MAX_TOOL_DESC_CHARS}).`,
        fix: 'Tighten the tool description to a concise single sentence without losing safety caveats.',
      });
    }
  }

  const untrustedFiles = [];
  for (const rel of ['src/local-browser/mcp-transform.js', 'src/local-folder/tools/web-tools.js']) {
    try {
      untrustedFiles.push({ file: rel, content: await readFile(path.join(ROOT, rel), 'utf8') });
    } catch {
      // Ignore missing file during isolated test fixtures
    }
  }
  issues.push(...checkUntrustedContentWiring(untrustedFiles));

  const desktopWiringFiles = [];
  for (const rel of [
    'src/local-desktop/service.js',
    'src/local-desktop/tools.js',
    'src/local-desktop/input-tools.js',
  ]) {
    try {
      desktopWiringFiles.push({ file: rel, content: await readFile(path.join(ROOT, rel), 'utf8') });
    } catch {
      // Ignore missing file during isolated test fixtures
    }
  }
  issues.push(...checkDesktopWiringInvariants(desktopWiringFiles));

  // Enforce shared SSR UI/a11y helpers and client button-lock conventions
  for (const rel of srcJsFiles) {
    if (rel.startsWith('src/shared/dist/')) continue;
    const content = await readFile(path.join(ROOT, rel), 'utf8');

    if (rel !== 'src/shared/dashboard-icons.js' && !rel.startsWith('src/shared/client/')) {
      for (const hit of findRawSsrSwitches(content)) {
        issues.push({
          file: rel,
          line: hit.line,
          rule: 'no-raw-ssr-switch',
          message: 'Raw SSR `.switch` markup detected outside `dashboard-icons.js`.',
          fix: 'Use `renderSwitchHtml()`, `renderToggleFieldHtml()`, or `renderReadOnlyToggleHtml()` from `src/shared/dashboard-icons.js`.',
        });
      }
    }

    if (rel !== 'src/shared/dashboard-icons.js' && rel !== 'src/shared/api-docs-catalog.js') {
      for (const hit of findInaccessibleTableWraps(content)) {
        issues.push({
          file: rel,
          line: hit.line,
          rule: 'table-wrap-a11y',
          message: `Scrollable \`.table-wrap\` missing ${hit.missing.join(', ')}.`,
          fix: 'Use `renderTableWrapHtml()` or add `tabindex="0" role="region" aria-label="..."` on the `.table-wrap` container.',
        });
      }
    }

    for (const hit of findNestedLabels(content)) {
      issues.push({
        file: rel,
        line: hit.line,
        rule: 'no-nested-label',
        message: 'Nested `<label>` element detected inside another `<label>`.',
        fix: 'Use `<div class="toggle-row">` or `renderToggleFieldHtml()` instead of nesting `<label>` elements.',
      });
    }

    if (
      (rel.startsWith('src/shared/client/') && rel !== 'src/shared/client/dashboard-shell-client.js') ||
      rel === 'src/shared/dashboard-hub.js' ||
      /^src\/local-[^/]+\/dashboard-view\.js$/.test(rel)
    ) {
      for (const hit of findManualPrevDisabled(content)) {
        issues.push({
          file: rel,
          line: hit.line,
          rule: 'no-manual-prev-disabled',
          message: 'Manual `prevDisabled = ...disabled` boilerplate detected.',
          fix: 'Use `window.lmcpWithButtonLock(el, async () => ...)` instead of saving/restoring `.disabled` manually.',
        });
      }
    }

    if (rel !== 'src/shared/dashboard-icons.js') {
      for (const hit of findUnlabeledHideSmButtons(content)) {
        issues.push({
          file: rel,
          line: hit.line,
          rule: 'btn-label-hide-sm-aria-label',
          message: 'Button with `.btn-label-hide-sm` is missing an explicit `aria-label`.',
          fix: 'Add `aria-label="..."` to the `<button>` so mobile icon-only buttons stay accessible.',
        });
      }
    }

    const isDashboardOrWizardView =
      /(?:^|\/)(?:shared-dashboard-view|dashboard-view|[a-z-]+-wizard-view|wizard-view)\.js$/.test(rel);
    if (isDashboardOrWizardView) {
      const rawDialogMatch = /<dialog/i.exec(content);
      if (rawDialogMatch) {
        const line = content.slice(0, rawDialogMatch.index).split(/\r?\n/).length;
        issues.push({
          file: rel,
          line,
          rule: 'no-raw-dialog-in-views',
          message: 'Raw `<dialog>` tag detected in dashboard/wizard view.',
          fix: 'Use `renderFormModalHtml({ id, title, errorId, bodyHtml, footerHtml })` from service-dashboard-helpers.js.',
        });
      }
      const undefClassRe = /\bclass="[^"]*\b(form-label|form-row|wizard-preset-group)\b[^"]*"/g;
      let ucm;
      while ((ucm = undefClassRe.exec(content)) !== null) {
        const line = content.slice(0, ucm.index).split(/\r?\n/).length;
        issues.push({
          file: rel,
          line,
          rule: 'no-undefined-wizard-classes',
          message: `Undefined CSS utility class \`${ucm[1]}\` used in view markup.`,
          fix: 'Use defined common.scss classes (`.field`, `.wizard-field-row`, `.wizard-summary-grid`, `.wizard-group-label`).',
        });
      }
    }

    const isWizardModalView =
      /(?:^|\/)(?:[a-z-]+-wizard-view|wizard-view)\.js$/.test(rel) && content.includes('renderFormModalHtml(');
    if (isWizardModalView) {
      if (!content.includes('aria-current="step"') && !content.includes("aria-current', 'step'")) {
        issues.push({
          file: rel,
          line: 1,
          rule: 'wizard-a11y-contract',
          message: 'Wizard modal view is missing `aria-current="step"` on active step pills.',
          fix: 'Set `aria-current="step"` on the active `.wizard-step-pill` and toggle it on step transitions.',
        });
      }
      if (!/role="(?:radiogroup|radio)"/.test(content)) {
        issues.push({
          file: rel,
          line: 1,
          rule: 'wizard-a11y-contract',
          message: 'Wizard modal view card selector is missing `role="radiogroup"` / `role="radio"`.',
          fix: 'Add `role="radiogroup"` on `.wizard-card-grid` and `role="radio" aria-checked="..."` on `.wizard-card`.',
        });
      }
      if (!content.includes('role="status"')) {
        issues.push({
          file: rel,
          line: 1,
          rule: 'wizard-a11y-contract',
          message: 'Wizard modal view is missing `role="status"` on live feedback/output panes.',
          fix: 'Add `role="status" aria-live="polite"` on dynamic status/test output containers.',
        });
      }
      if (/footerHtml:\s*['"]['"]/.test(content) && content.includes('wizard-footer-row')) {
        issues.push({
          file: rel,
          line: 1,
          rule: 'wizard-a11y-contract',
          message: 'Wizard passes empty `footerHtml` while placing `.wizard-footer-row` inside scrollable `bodyHtml`.',
          fix: 'Pass `.wizard-footer-row` via `renderFormModalHtml({ footerHtml })` so action buttons stay pinned.',
        });
      }
      if (/<div\b[^>]*\bclass="[^"]*\bwizard-review-grid\b/i.test(content)) {
        issues.push({
          file: rel,
          line: 1,
          rule: 'wizard-a11y-contract',
          message: '`.wizard-review-grid` (150px `<dl>` grid) used on a `<div>` container.',
          fix: 'Use `.wizard-summary-grid` for `<div>` card grids or `<dl class="wizard-review-grid">` for `<dt>`/`<dd>` pairs.',
        });
      }
    }

    if (/^src\/local-[a-z-]+\/dashboard-view\.js$/.test(rel)) {
      const refMatch = /refreshSectionIds:\s*\[([\s\S]*?)\]/.exec(content);
      if (refMatch) {
        const sharedShellIds = new Set(['sec-setup', 'sec-overview']);
        const idRe = /['"](sec-[a-z0-9-]+)['"]/g;
        let idm;
        while ((idm = idRe.exec(refMatch[1])) !== null) {
          const secId = idm[1];
          if (sharedShellIds.has(secId)) continue;
          const hasDom =
            content.includes(`id="${secId}"`) ||
            content.includes(`id='${secId}'`) ||
            content.includes(`sectionId: '${secId}'`) ||
            content.includes(`sectionId: "${secId}"`);
          if (!hasDom) {
            const line = content.slice(0, refMatch.index).split(/\r?\n/).length;
            issues.push({
              file: rel,
              line,
              rule: 'refresh-section-ids-exist',
              message: `\`refreshSectionIds\` references \`${secId}\`, which is not rendered in ${rel}.`,
              fix: `Match the actual section \`id\` / \`sectionId\` rendered in ${rel} (or remove the stale ID).`,
            });
          }
        }
      }
    }
  }

  return issues;
}

/**
 * Finds raw `<label|span class="...switch...">` markup in SSR JS modules.
 *
 * @param {string} content
 * @returns {Array<{ line: number, match: string }>}
 */
export function findRawSsrSwitches(content) {
  /** @type {Array<{ line: number, match: string }>} */
  const hits = [];
  const lines = String(content || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (isCommentLine(trimmed)) continue;
    const m = lines[i].match(/<(?:label|span)\b[^>]*\bclass\s*=\s*(?:"[^"]*\bswitch\b[^"]*"|'[^']*\bswitch\b[^']*')/i);
    if (m) hits.push({ line: i + 1, match: m[0] });
  }
  return hits;
}

/**
 * Finds `<div ... class="...table-wrap...">` elements missing `tabindex="0"`, `role="region"`, or `aria-label=`.
 *
 * @param {string} content
 * @returns {Array<{ line: number, missing: string[] }>}
 */
export function findInaccessibleTableWraps(content) {
  /** @type {Array<{ line: number, missing: string[] }>} */
  const hits = [];
  const text = String(content || '');
  const re = /<div\b([^>]*\bclass\s*=\s*(?:"[^"]*\btable-wrap\b[^"]*"|'[^']*\btable-wrap\b[^']*')[^>]*)>/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const attrs = m[1];
    const lineStart = text.lastIndexOf('\n', m.index) + 1;
    if (isCommentLine(text.slice(lineStart, m.index).trim())) continue;
    const missing = [];
    if (!/\btabindex\s*=\s*["']0["']/i.test(attrs)) missing.push('tabindex="0"');
    if (!/\brole\s*=\s*["']region["']/i.test(attrs)) missing.push('role="region"');
    if (!/\baria-label\s*=/i.test(attrs)) missing.push('aria-label');
    if (missing.length > 0) {
      const line = text.slice(0, m.index).split(/\r?\n/).length;
      hits.push({ line, missing });
    }
  }
  return hits;
}

/**
 * Finds nested `<label>` elements within the same template/string literal (without crossing backticks).
 *
 * @param {string} content
 * @returns {Array<{ line: number }>}
 */
export function findNestedLabels(content) {
  /** @type {Array<{ line: number }>} */
  const hits = [];
  const text = String(content || '');
  const re = /<label\b[^>]*>(?:(?!<\/label>|`)[\s\S])*?<label\b/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const lineStart = text.lastIndexOf('\n', m.index) + 1;
    if (isCommentLine(text.slice(lineStart, m.index).trim())) continue;
    const line = text.slice(0, m.index).split(/\r?\n/).length;
    hits.push({ line });
  }
  return hits;
}

/**
 * Finds manual `const prevDisabled = ... .disabled` boilerplate in client scripts.
 *
 * @param {string} content
 * @returns {Array<{ line: number }>}
 */
export function findManualPrevDisabled(content) {
  /** @type {Array<{ line: number }>} */
  const hits = [];
  const lines = String(content || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (isCommentLine(trimmed)) continue;
    if (/\b(?:const|let|var)\s+prevDisabled\s*=[^;\n]*\.disabled\b/.test(trimmed)) {
      hits.push({ line: i + 1 });
    }
  }
  return hits;
}

/**
 * Finds `<button ...>...btn-label-hide-sm...</button>` tags missing `aria-label=`.
 *
 * @param {string} content
 * @returns {Array<{ line: number }>}
 */
export function findUnlabeledHideSmButtons(content) {
  /** @type {Array<{ line: number }>} */
  const hits = [];
  const text = String(content || '');
  const re = /<button\b((?:[^>"'`]|"[^"]*"|'[^']*'|\$\{[^}]*\})*)>([\s\S]*?)<\/button>/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const openAttrs = m[1];
    const body = m[2];
    if (!/\bbtn-label-hide-sm\b/.test(body)) continue;
    const lineStart = text.lastIndexOf('\n', m.index) + 1;
    if (isCommentLine(text.slice(lineStart, m.index).trim())) continue;
    if (!/\baria-label\s*=/i.test(openAttrs)) {
      const line = text.slice(0, m.index).split(/\r?\n/).length;
      hits.push({ line });
    }
  }
  return hits;
}

/**
 * Verifies that key untrusted-web-content boundaries import and call `wrapUntrustedContent`.
 *
 * @param {Array<{ file: string, content: string }>} files
 * @returns {Array<{ file: string, line: number, rule: string, message: string, fix: string }>}
 */
export function checkUntrustedContentWiring(files) {
  const requiredFiles = ['src/local-browser/mcp-transform.js', 'src/local-folder/tools/web-tools.js'];
  const byFile = new Map(files.map((f) => [f.file, f.content]));
  /** @type {Array<{ file: string, line: number, rule: string, message: string, fix: string }>} */
  const issues = [];
  for (const rel of requiredFiles) {
    const content = byFile.get(rel);
    if (typeof content !== 'string') continue;
    const hasImport = /from\s+['"][^'"]*untrusted-content\.js['"]/.test(content);
    const hasCall = /\b(?:wrapUntrustedContent|wrapBrowserMcpText)\s*\(/.test(content);
    if (!hasImport || !hasCall) {
      issues.push({
        file: rel,
        line: 1,
        rule: 'untrusted-content-wrapping-required',
        message: `${rel} must import from untrusted-content.js and wrap untrusted web output.`,
        fix: 'Import wrapUntrustedContent from src/shared/untrusted-content.js and wrap page-authored outputs.',
      });
    }
  }
  return issues;
}

/**
 * Verifies critical Local Desktop co-driving, Wayland, and password-approval wiring
 * so audit-remediated hooks cannot silently drift out of production files.
 *
 * @param {Array<{ file: string, content: string }>} files
 * @returns {Array<{ file: string, line: number, rule: string, message: string, fix: string }>}
 */
export function checkDesktopWiringInvariants(files) {
  const byFile = new Map(files.map((f) => [f.file, f.content]));
  /** @type {Array<{ file: string, line: number, rule: string, message: string, fix: string }>} */
  const issues = [];

  const serviceSrc = byFile.get('src/local-desktop/service.js');
  if (typeof serviceSrc === 'string') {
    if (!/\bsetPasteHelpers\s*\(/.test(serviceSrc)) {
      issues.push({
        file: 'src/local-desktop/service.js',
        line: 1,
        rule: 'desktop-wiring-required',
        message: 'LocalDesktopService must wire inputAdapter.setPasteHelpers(...) for clipboard-paste input.',
        fix: 'Pass { clipboard, getActiveWindow } into this.inputAdapter.setPasteHelpers(...) in LocalDesktopService.',
      });
    }
    if (!/\bpreferWaylandInput\b/.test(serviceSrc)) {
      issues.push({
        file: 'src/local-desktop/service.js',
        line: 1,
        rule: 'desktop-wiring-required',
        message: 'LocalDesktopService must wire preferWaylandInput from settings into DesktopInputAdapter.',
        fix: 'Forward preferWaylandInput from desktop settings into the input adapter configuration.',
      });
    }
  }

  const toolsSrc = byFile.get('src/local-desktop/tools.js');
  if (typeof toolsSrc === 'string' && !/\bcaptureWaylandScreenshot\s*\(/.test(toolsSrc)) {
    issues.push({
      file: 'src/local-desktop/tools.js',
      line: 1,
      rule: 'desktop-wiring-required',
      message: 'src/local-desktop/tools.js must wire captureWaylandScreenshot(...) for Wayland capture fallback.',
      fix: 'Call captureWaylandScreenshot() in _initScreenshotDesktop() for Wayland sessions and Linux fallbacks.',
    });
  }

  const inputToolsSrc = byFile.get('src/local-desktop/input-tools.js');
  if (typeof inputToolsSrc === 'string' && !/\bPASSWORD_ELEMENT_BLOCKED\b/.test(inputToolsSrc)) {
    issues.push({
      file: 'src/local-desktop/input-tools.js',
      line: 1,
      rule: 'desktop-wiring-required',
      message: 'src/local-desktop/input-tools.js must fail closed with PASSWORD_ELEMENT_BLOCKED on password elements.',
      fix: 'Enforce mandatory non-grantable approval on isPassword elements and throw PASSWORD_ELEMENT_BLOCKED if unavailable.',
    });
  }

  return issues;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const issues = await checkInvariants();
  if (issues.length > 0) {
    console.error(`Invariant check failed with ${issues.length} issue(s):`);
    for (const issue of issues) {
      console.error(`  ${issue.file}:${issue.line} [${issue.rule}] ${issue.message}`);
      console.error(`    Fix: ${issue.fix}`);
    }
    process.exit(1);
  }
  console.log(
    'Invariant check passed (doc budgets, security, UI, CSS vars, btn-sm, service parity, table labels, tool groups, test naming, .bat, and MCP tool annotations).'
  );
}
