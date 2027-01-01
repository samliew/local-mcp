// @ts-check
/**
 * Compact repository context & token budget report.
 * Prints byte sizes, estimated tokens (~4 B/tok), and budget utilisation
 * for AGENTS.md, spec/, .agents/skills/, and MCP tool descriptions.
 */
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** @param {string} dir @param {(rel: string) => boolean} pred @returns {Promise<string[]>} */
async function collect(dir, pred) {
  /** @type {string[]} */
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collect(full, pred)));
    } else if (entry.isFile()) {
      const rel = path.relative(ROOT, full).replace(/\\/g, '/');
      if (pred(rel)) out.push(rel);
    }
  }
  return out;
}

/** @param {number} bytes */
const tok = (bytes) => Math.round(bytes / 4);

/** @param {string} rel */
async function fileBytes(rel) {
  const st = await stat(path.join(ROOT, rel));
  return st.size;
}

async function main() {
  const budgeted = [
    ['AGENTS.md', 5 * 1024],
    ['spec/rules.md', 5 * 1024],
    ['spec/architecture.md', 12 * 1024],
    ['spec/requirements.md', 10 * 1024],
    ['spec/task.md', 8 * 1024],
    ['spec/context.md', 12 * 1024],
  ];

  console.log('=== Core Docs & Rules ===');
  for (const [rel, cap] of budgeted) {
    const b = await fileBytes(/** @type {string} */ (rel));
    const pct = ((b / /** @type {number} */ (cap)) * 100).toFixed(1);
    console.log(
      `  ${String(rel).padEnd(24)} ${String(b).padStart(6)} B (~${String(tok(b)).padStart(4)} tok) / ${cap} B (${pct}%)`
    );
  }

  const skills = (await collect(path.join(ROOT, '.agents/skills'), (r) => r.endsWith('/SKILL.md'))).sort();
  let skillTotal = 0;
  console.log('\n=== Skills (cap 6,144 B each) ===');
  for (const rel of skills) {
    const b = await fileBytes(rel);
    skillTotal += b;
    console.log(`  ${rel.padEnd(46)} ${String(b).padStart(5)} B (~${String(tok(b)).padStart(4)} tok)`);
  }
  console.log(`  TOTAL (${skills.length} skills): ${skillTotal} B (~${tok(skillTotal)} tok)`);

  const activePlans = (
    await collect(path.join(ROOT, 'spec'), (r) => /^spec\/implementation-plan-.*\.md$/.test(r))
  ).sort();
  let planTotal = 0;
  for (const rel of activePlans) planTotal += await fileBytes(rel);
  console.log(`\n=== Active Plans (${activePlans.length} / max 4) ===`);
  console.log(`  TOTAL: ${planTotal} B (~${tok(planTotal)} tok)`);

  const toolFiles = await collect(
    path.join(ROOT, 'src'),
    (r) =>
      r.endsWith('/tools.js') ||
      r.endsWith('/task-agent.js') ||
      /^src\/local-[^/]+\/tools\/[^/]+\.js$/.test(r) ||
      /^src\/local-[^/]+\/service\.js$/.test(r) ||
      r === 'src/shared/unified-mcp.js'
  );
  let toolCount = 0;
  let descBytes = 0;
  let maxDesc = 0;
  const re = /name:\s*['"]([a-z0-9_]+)['"][\s\S]{0,200}?description:\s*(['"`])([\s\S]*?)\2/g;
  for (const rel of toolFiles) {
    const txt = await readFile(path.join(ROOT, rel), 'utf8');
    let m;
    while ((m = re.exec(txt)) !== null) {
      if (m[1].length < 3 || m[3].length < 15) continue;
      toolCount += 1;
      descBytes += m[3].length;
      if (m[3].length > maxDesc) maxDesc = m[3].length;
    }
  }
  console.log(`\n=== MCP Tool Descriptions ===`);
  console.log(`  ${toolCount} tools | ${descBytes} B (~${tok(descBytes)} tok) | max ${maxDesc} chars`);
}

await main();
