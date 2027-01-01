// @ts-check
/**
 * Zero-exemption MCP tool schema hygiene linter.
 *
 * Parses all tool definitions across all 9 services (`src/local-*`) and `src/shared/unified-mcp.js`
 * using the TypeScript AST parser (no runtime side effects) and fails if:
 *  1. Any tool name is not `snake_case`.
 *  2. Any top-level `inputSchema.properties` or `zodSchema` key is not `snake_case`.
 *  3. Any tool description is missing/empty or exceeds `MAX_TOOL_DESC_CHARS` (200).
 *  4. Duplicate tool names exist.
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_TOOL_DESC_CHARS = 200;
const SNAKE_CASE_RE = /^[a-z][a-z0-9_]*$/;
const NON_TOOL_NAMES = new Set(['local-mcp']);

/**
 * @typedef {Object} SchemaIssue
 * @property {string} file
 * @property {number} line
 * @property {string} tool
 * @property {string} rule
 * @property {string} message
 */

/**
 * Recursively collects candidate tool-definition files under `src/`.
 *
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
async function collectToolFiles(dir) {
  /** @type {string[]} */
  const out = [];
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'mcp-app' || entry.name === 'dist' || entry.name === 'client') continue;
      out.push(...(await collectToolFiles(full)));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      const rel = path.relative(ROOT, full).replace(/\\/g, '/');
      if (
        rel === 'src/shared/unified-mcp.js' ||
        /^src\/local-[^/]+\/service\.js$/.test(rel) ||
        /^src\/local-[^/]+\/tools\.js$/.test(rel) ||
        /^src\/local-[^/]+\/tools\/[^/]+\.js$/.test(rel) ||
        /^src\/local-[^/]+\/task-agent\.js$/.test(rel) ||
        /^src\/local-[^/]+\/[^/]*tools\.js$/.test(rel) ||
        rel === 'src/local-browser/browser-agent.js' ||
        rel === 'src/local-browser/browser-proxy.js'
      ) {
        out.push(rel);
      }
    }
  }
  return out.sort();
}

/**
 * Extracts a property key name from an object literal property assignment.
 *
 * @param {ts.PropertyName} nameNode
 * @returns {string | null}
 */
function getPropertyName(nameNode) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNoSubstitutionTemplateLiteral(nameNode)) {
    return nameNode.text;
  }
  return null;
}

/**
 * Extracts a static string value from an AST expression when possible.
 *
 * @param {ts.Expression | undefined} expr
 * @returns {string | null}
 */
function getStaticString(expr) {
  if (!expr) return null;
  if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
    return expr.text;
  }
  if (ts.isParenthesizedExpression(expr)) {
    return getStaticString(expr.expression);
  }
  if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = getStaticString(expr.left);
    const right = getStaticString(expr.right);
    if (left !== null && right !== null) return left + right;
  }
  return null;
}

/**
 * Extracts top-level property names from an `inputSchema` or `zodSchema` AST expression.
 *
 * @param {ts.Expression} expr
 * @param {boolean} isZod
 * @returns {string[]}
 */
function extractTopLevelPropKeys(expr, isZod) {
  /** @type {string[]} */
  const keys = [];
  /** @type {ts.ObjectLiteralExpression | null} */
  let propsObj = null;

  if (ts.isObjectLiteralExpression(expr)) {
    if (isZod) {
      propsObj = expr;
    } else {
      for (const prop of expr.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        if (getPropertyName(prop.name) === 'properties' && ts.isObjectLiteralExpression(prop.initializer)) {
          propsObj = prop.initializer;
          break;
        }
      }
    }
  } else if (isZod && ts.isCallExpression(expr) && expr.arguments.length >= 1) {
    const firstArg = expr.arguments[0];
    if (ts.isObjectLiteralExpression(firstArg)) {
      propsObj = firstArg;
    }
  }

  if (!propsObj) return keys;
  for (const prop of propsObj.properties) {
    if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
      const name = getPropertyName(prop.name);
      if (name) keys.push(name);
    }
  }
  return keys;
}

/**
 * Scans a single source file for MCP tool definition object literals.
 *
 * @param {string} rel
 * @param {string} content
 * @returns {{ tools: Array<{ file: string, line: number, name: string, description: string | null, propKeys: string[] }>, issues: SchemaIssue[] }}
 */
export function scanToolDefinitions(rel, content) {
  const sf = ts.createSourceFile(rel, content, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS);
  /** @type {Array<{ file: string, line: number, name: string, description: string | null, propKeys: string[] }>} */
  const tools = [];
  /** @type {SchemaIssue[]} */
  const issues = [];

  /**
   * @param {ts.Node} node
   */
  const visit = (node) => {
    if (ts.isObjectLiteralExpression(node)) {
      /** @type {string | null} */
      let name = null;
      /** @type {string | null} */
      let description = null;
      let hasDescription = false;
      /** @type {ts.Expression | null} */
      let inputSchemaExpr = null;
      /** @type {ts.Expression | null} */
      let zodSchemaExpr = null;

      for (const prop of node.properties) {
        if (!ts.isPropertyAssignment(prop)) continue;
        const propName = getPropertyName(prop.name);
        if (propName === 'name') {
          name = getStaticString(prop.initializer);
        } else if (propName === 'description') {
          hasDescription = true;
          description = getStaticString(prop.initializer);
        } else if (propName === 'inputSchema') {
          inputSchemaExpr = prop.initializer;
        } else if (propName === 'zodSchema') {
          zodSchemaExpr = prop.initializer;
        }
      }

      const looksLikeToolDef =
        name !== null &&
        !NON_TOOL_NAMES.has(name) &&
        (inputSchemaExpr !== null || zodSchemaExpr !== null) &&
        hasDescription;

      if (looksLikeToolDef && name !== null) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        /** @type {string[]} */
        const propKeys = [];
        if (inputSchemaExpr) propKeys.push(...extractTopLevelPropKeys(inputSchemaExpr, false));
        if (zodSchemaExpr) propKeys.push(...extractTopLevelPropKeys(zodSchemaExpr, true));

        tools.push({ file: rel, line, name, description, propKeys: [...new Set(propKeys)] });
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return { tools, issues };
}

/**
 * Validates collected tools against all zero-exemption schema hygiene rules.
 *
 * @param {Array<{ file: string, line: number, name: string, description: string | null, propKeys: string[] }>} allTools
 * @returns {SchemaIssue[]}
 */
export function validateTools(allTools) {
  /** @type {SchemaIssue[]} */
  const issues = [];
  /** @type {Map<string, { file: string, line: number }>} */
  const seen = new Map();

  for (const tool of allTools) {
    if (!SNAKE_CASE_RE.test(tool.name)) {
      issues.push({
        file: tool.file,
        line: tool.line,
        tool: tool.name,
        rule: 'tool-name-snake-case',
        message: `Tool name "${tool.name}" is not snake_case.`,
      });
    }

    const prev = seen.get(tool.name);
    if (prev) {
      issues.push({
        file: tool.file,
        line: tool.line,
        tool: tool.name,
        rule: 'duplicate-tool-name',
        message: `Duplicate tool name "${tool.name}" (first defined at ${prev.file}:${prev.line}).`,
      });
    } else {
      seen.set(tool.name, { file: tool.file, line: tool.line });
    }

    if (tool.description !== null) {
      const trimmed = tool.description.trim();
      if (trimmed.length === 0) {
        issues.push({
          file: tool.file,
          line: tool.line,
          tool: tool.name,
          rule: 'missing-tool-description',
          message: `Tool "${tool.name}" has an empty description.`,
        });
      } else if (trimmed.length > MAX_TOOL_DESC_CHARS) {
        issues.push({
          file: tool.file,
          line: tool.line,
          tool: tool.name,
          rule: 'tool-desc-too-long',
          message: `Tool "${tool.name}" description is ${trimmed.length} chars (max ${MAX_TOOL_DESC_CHARS}).`,
        });
      }
    }

    for (const key of tool.propKeys) {
      if (!SNAKE_CASE_RE.test(key)) {
        issues.push({
          file: tool.file,
          line: tool.line,
          tool: tool.name,
          rule: 'input-prop-snake-case',
          message: `Tool "${tool.name}" input property "${key}" is not snake_case.`,
        });
      }
    }
  }

  return issues;
}

async function main() {
  const files = await collectToolFiles(path.join(ROOT, 'src'));
  /** @type {Array<{ file: string, line: number, name: string, description: string | null, propKeys: string[] }>} */
  const allTools = [];
  for (const rel of files) {
    const content = await readFile(path.join(ROOT, rel), 'utf8');
    const { tools } = scanToolDefinitions(rel, content);
    allTools.push(...tools);
  }

  const issues = validateTools(allTools);
  if (issues.length === 0) {
    console.log(`Schema lint passed (${allTools.length} tools across ${files.length} files, 0 issues).`);
    return 0;
  }

  console.error(`Schema lint failed with ${issues.length} issue(s) across ${allTools.length} tools:`);
  for (const issue of issues) {
    console.error(`  [${issue.rule}] ${issue.file}:${issue.line} (${issue.tool}) ${issue.message}`);
  }
  return 1;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  process.exitCode = await main();
}
