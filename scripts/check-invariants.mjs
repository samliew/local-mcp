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
const MAX_AGENTS_BYTES = 8 * 1024;
const MAX_CONTEXT_BYTES = 12 * 1024;
const MAX_ARCHITECTURE_BYTES = 12 * 1024;
const MAX_TASK_BYTES = 8 * 1024;
const MAX_SKILL_BYTES = 6 * 1024;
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

  // Dashboard CSS minimum font-size >= 12px
  const scssRel = 'src/shared/css/common.scss';
  const scssLines = (await readFile(path.join(ROOT, scssRel), 'utf8')).split(/\r?\n/);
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
  console.log('Invariant check passed (doc budgets, security, UI, .bat, and MCP tool annotations).');
}
