// @ts-check
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildMinimalSubprocessEnv } from '../shared/subprocess-env.js';

const execFileAsync = promisify(execFile);

const UI_TREE_CACHE_TTL_MS = 1_000;
/** @type {Map<string, { ts: number, result: any }>} */
const _uiTreeCache = new Map();

/**
 * Invalidates the short-lived OS UI accessibility tree cache (call after input actions).
 */
export function invalidateUiTreeCache() {
  _uiTreeCache.clear();
}

const PASSWORD_ROLE_RE = /password|securetext/i;

/**
 * @typedef {Object} UiTreeNode
 * @property {string} role
 * @property {string} name
 * @property {string} [value]
 * @property {boolean} [isPassword]
 * @property {{ x: number, y: number, width: number, height: number }} [bounds]
 * @property {UiTreeNode[]} [children]
 */

/**
 * Checks whether a UI accessibility node represents a password or secure text field.
 *
 * @param {Partial<UiTreeNode>} node
 * @returns {boolean}
 */
export function isSensitiveUiNode(node) {
  if (node.isPassword === true) return true;
  if (typeof node.role === 'string' && PASSWORD_ROLE_RE.test(node.role)) return true;
  return false;
}

/**
 * Recursively sanitizes an accessibility tree: masks password/secure values as `"[REDACTED]"`,
 * enforces `maxDepth` (1-8) and `maxNodes` (1-500), and optionally strips bounding boxes.
 *
 * @param {UiTreeNode[]} roots
 * @param {{ maxDepth?: number, maxNodes?: number, includeBounds?: boolean }} [opts]
 * @returns {{ nodes: UiTreeNode[], nodeCount: number, truncated: boolean }}
 */
export function sanitizeUiTree(roots, opts = {}) {
  const maxDepth = Math.min(8, Math.max(1, Math.floor(Number(opts.maxDepth) || 4)));
  const maxNodes = Math.min(500, Math.max(1, Math.floor(Number(opts.maxNodes) || 200)));
  const includeBounds = opts.includeBounds !== false;

  let count = 0;
  let truncated = false;

  /**
   * @param {UiTreeNode} node
   * @param {number} depth
   * @returns {UiTreeNode | null}
   */
  const visit = (node, depth) => {
    if (count >= maxNodes) {
      truncated = true;
      return null;
    }
    count += 1;
    const sensitive = isSensitiveUiNode(node);
    /** @type {UiTreeNode} */
    const clean = {
      role: String(node.role || 'unknown').slice(0, 80),
      name: String(node.name || '').slice(0, 240),
      ...(sensitive
        ? { value: '[REDACTED]', isPassword: true }
        : typeof node.value === 'string'
          ? { value: node.value.slice(0, 240) }
          : {}),
      ...(includeBounds && node.bounds
        ? {
            bounds: {
              x: Math.round(Number(node.bounds.x) || 0),
              y: Math.round(Number(node.bounds.y) || 0),
              width: Math.max(0, Math.round(Number(node.bounds.width) || 0)),
              height: Math.max(0, Math.round(Number(node.bounds.height) || 0)),
            },
          }
        : {}),
    };
    if (depth < maxDepth && Array.isArray(node.children) && node.children.length > 0) {
      /** @type {UiTreeNode[]} */
      const kids = [];
      for (const child of node.children) {
        const mapped = visit(child, depth + 1);
        if (!mapped) break;
        kids.push(mapped);
      }
      if (kids.length > 0) clean.children = kids;
    } else if (Array.isArray(node.children) && node.children.length > 0) {
      truncated = true;
    }
    return clean;
  };

  /** @type {UiTreeNode[]} */
  const out = [];
  for (const root of Array.isArray(roots) ? roots : []) {
    const mapped = visit(root, 1);
    if (!mapped) break;
    out.push(mapped);
  }
  return { nodes: out, nodeCount: count, truncated };
}

/**
 * Searches a sanitized UI tree for visible clickable nodes matching `text` and computes click centres.
 *
 * @param {UiTreeNode[]} nodes
 * @param {string} text
 * @param {'exact' | 'contains'} [matchMode]
 * @returns {Array<{ name: string, role: string, x: number, y: number, bounds: { x: number, y: number, width: number, height: number } }>}
 */
export function findMatchingUiNodes(nodes, text, matchMode = 'contains') {
  const needle = String(text || '')
    .trim()
    .toLowerCase();
  if (!needle) return [];
  /** @type {Array<{ name: string, role: string, x: number, y: number, bounds: { x: number, y: number, width: number, height: number } }>} */
  const hits = [];

  /** @param {UiTreeNode} node */
  const walk = (node) => {
    const label = String(node.name || '').trim();
    const lower = label.toLowerCase();
    const matched = matchMode === 'exact' ? lower === needle : lower.includes(needle);
    if (matched && node.bounds && node.bounds.width > 0 && node.bounds.height > 0) {
      hits.push({
        name: label,
        role: node.role,
        x: Math.round(node.bounds.x + node.bounds.width / 2),
        y: Math.round(node.bounds.y + node.bounds.height / 2),
        bounds: node.bounds,
      });
    }
    for (const child of node.children ?? []) {
      walk(child);
    }
  };
  for (const n of nodes) walk(n);
  return hits;
}

/**
 * Queries the OS accessibility / UI Automation tree with graceful headless degradation.
 *
 * @param {{
 *   windowTitle?: string,
 *   maxDepth?: number,
 *   maxNodes?: number,
 *   includeBounds?: boolean,
 *   platform?: NodeJS.Platform,
 *   execFn?: (file: string, args: string[], opts: Record<string, unknown>) => Promise<{ stdout: string }>,
 *   signal?: AbortSignal,
 *   useCache?: boolean,
 * }} [opts]
 */
export async function queryOsUiTree(opts = {}) {
  const platform = opts.platform ?? process.platform;
  const maxDepth = Math.min(8, Math.max(1, Math.floor(Number(opts.maxDepth) || 4)));
  const maxNodes = Math.min(500, Math.max(1, Math.floor(Number(opts.maxNodes) || 200)));
  const useCache = opts.useCache ?? !opts.execFn;
  const cacheKey = `${platform}|${String(opts.windowTitle || '')}|${maxDepth}|${maxNodes}|${opts.includeBounds !== false}`;
  if (useCache) {
    const cached = _uiTreeCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < UI_TREE_CACHE_TTL_MS) {
      return cached.result;
    }
  }
  const result = await _queryOsUiTreeUncached(opts);
  if (useCache && result.supported) {
    if (_uiTreeCache.size > 32) _uiTreeCache.clear();
    _uiTreeCache.set(cacheKey, { ts: Date.now(), result });
  }
  return result;
}

/**
 * @param {Parameters<typeof queryOsUiTree>[0]} [opts]
 */
async function _queryOsUiTreeUncached(opts = {}) {
  const platform = opts.platform ?? process.platform;
  const maxDepth = Math.min(8, Math.max(1, Math.floor(Number(opts.maxDepth) || 4)));
  const maxNodes = Math.min(500, Math.max(1, Math.floor(Number(opts.maxNodes) || 200)));
  const windowTitleFilter =
    typeof opts.windowTitle === 'string' && opts.windowTitle.trim() ? opts.windowTitle.trim() : '';
  const filterByWindowTitle = (/** @type {any[]} */ roots) => {
    if (!windowTitleFilter) return roots;
    const needle = windowTitleFilter.toLowerCase();
    return roots.filter((r) =>
      String(r?.name ?? '')
        .toLowerCase()
        .includes(needle)
    );
  };
  const execFn =
    opts.execFn ??
    ((file, args, execOpts) =>
      execFileAsync(file, args, { ...execOpts, encoding: 'utf8' }).then((r) => ({
        stdout: String(r.stdout ?? ''),
      })));

  try {
    if (platform === 'win32') {
      const ps = [
        'Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes;',
        '$root = $null;',
        'if ($env:LMCP_UI_WINDOW_TITLE) {',
        '  $t = $env:LMCP_UI_WINDOW_TITLE;',
        '  $top = [System.Windows.Automation.AutomationElement]::RootElement;',
        '  $wins = $top.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition);',
        '  foreach ($win in $wins) { if ($win.Current.Name -and $win.Current.Name.IndexOf($t, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) { $root = $win; break } }',
        '}',
        'if (-not $root) { $root = [System.Windows.Automation.AutomationElement]::FocusedElement }',
        'if (-not $root) { $root = [System.Windows.Automation.AutomationElement]::RootElement }',
        `function Walk($el, $d) { if ($d -gt ${maxDepth}) { return $null }`,
        '  $r = $el.Current.BoundingRectangle;',
        '  $isPw = [bool]$el.Current.IsPassword;',
        '  $b = if ([double]::IsFinite($r.X) -and [double]::IsFinite($r.Y) -and [double]::IsFinite($r.Width) -and [double]::IsFinite($r.Height)) { @{ x = [int]$r.X; y = [int]$r.Y; width = [int]$r.Width; height = [int]$r.Height } } else { $null };',
        '  $node = @{ role = $el.Current.ControlType.ProgrammaticName; name = [string]$el.Current.Name; isPassword = $isPw; bounds = $b; children = @() };',
        '  $w = [System.Windows.Automation.TreeWalker]::ControlViewWalker;',
        '  $c = $w.GetFirstChild($el); $i = 0;',
        '  while ($c -and $i -lt 30) { $n = Walk $c ($d+1); if ($n) { $node.children += $n }; $c = $w.GetNextSibling($c); $i++ }',
        '  return $node }',
        'ConvertTo-Json -Depth 12 @(Walk $root 1)',
      ].join(' ');
      const { stdout } = await execFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        shell: false,
        windowsHide: true,
        timeout: 10_000,
        maxBuffer: 2 * 1024 * 1024,
        env: buildMinimalSubprocessEnv(windowTitleFilter ? { LMCP_UI_WINDOW_TITLE: windowTitleFilter } : {}),
      });
      const parsed = JSON.parse(stdout || '[]');
      const roots = filterByWindowTitle(Array.isArray(parsed) ? parsed : [parsed]);
      return {
        supported: true,
        backend: 'win32-uia',
        ...sanitizeUiTree(roots, { maxDepth, maxNodes, includeBounds: opts.includeBounds }),
      };
    }

    if (platform === 'darwin') {
      const script = [
        'const se = Application("System Events");',
        'const filter = ' + JSON.stringify(windowTitleFilter.toLowerCase()) + ';',
        'const out = [];',
        'if (filter) {',
        '  const procs = se.applicationProcesses();',
        '  for (const p of procs) {',
        '    try {',
        '      const wins = p.windows();',
        '      for (const w of wins) {',
        '        const n = String(w.name() || "");',
        '        if (n.toLowerCase().includes(filter)) out.push({ role: "AXWindow", name: n });',
        '      }',
        '    } catch (e) {}',
        '  }',
        '} else {',
        '  const frontApp = se.applicationProcesses.whose({ frontmost: true })[0];',
        '  let winTitle = "";',
        '  try { winTitle = String(frontApp.windows[0].name() || ""); } catch (e) {}',
        '  out.push({ role: "AXWindow", name: winTitle });',
        '}',
        'JSON.stringify(out);',
      ].join(' ');
      const { stdout } = await execFn('osascript', ['-l', 'JavaScript', '-e', script], {
        shell: false,
        timeout: 8_000,
        maxBuffer: 1024 * 1024,
        env: buildMinimalSubprocessEnv(),
      });
      const parsed = JSON.parse(stdout || '[]');
      const roots = filterByWindowTitle(Array.isArray(parsed) ? parsed : [parsed]);
      return {
        supported: true,
        backend: 'darwin-ax',
        ...sanitizeUiTree(roots, { maxDepth, maxNodes, includeBounds: opts.includeBounds }),
      };
    }

    // Linux AT-SPI via python3-pyatspi (graceful fallback on headless environments)
    const py = [
      'import json, os, sys',
      'try:',
      '  import pyatspi',
      'except Exception as e:',
      '  print(json.dumps({"supported": False, "reason": f"AT-SPI unavailable: {e}"})); sys.exit(0)',
      'title_filter = os.environ.get("LMCP_UI_WINDOW_TITLE", "").lower()',
      'desk = pyatspi.Registry.getDesktop(0)',
      'out = []',
      'for app in desk:',
      '  if app is None: continue',
      '  if title_filter:',
      '    for win in app:',
      '      if win is None: continue',
      '      wname = win.name or ""',
      '      if title_filter in wname.lower():',
      '        out.append({"role": win.getRoleName(), "name": wname})',
      '  else:',
      '    out.append({"role": app.getRoleName(), "name": app.name or ""})',
      'print(json.dumps({"supported": True, "nodes": out}))',
    ].join('\n');
    const { stdout } = await execFn('python3', ['-c', py], {
      shell: false,
      timeout: 8_000,
      maxBuffer: 1024 * 1024,
      env: buildMinimalSubprocessEnv(windowTitleFilter ? { LMCP_UI_WINDOW_TITLE: windowTitleFilter } : {}),
    });
    const parsed = JSON.parse(stdout || '{"supported":false}');
    if (!parsed.supported) {
      return {
        supported: false,
        backend: 'linux-atspi',
        reason: String(parsed.reason || 'AT-SPI desktop session unavailable.'),
        nodes: [],
        nodeCount: 0,
        truncated: false,
      };
    }
    return {
      supported: true,
      backend: 'linux-atspi',
      ...sanitizeUiTree(filterByWindowTitle(Array.isArray(parsed.nodes) ? parsed.nodes : []), {
        maxDepth,
        maxNodes,
        includeBounds: opts.includeBounds,
      }),
    };
  } catch (err) {
    return {
      supported: false,
      backend: `${platform}-accessibility`,
      reason: err instanceof Error ? err.message : String(err),
      nodes: [],
      nodeCount: 0,
      truncated: false,
    };
  }
}
