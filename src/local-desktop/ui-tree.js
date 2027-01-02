// @ts-check
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildMinimalSubprocessEnv } from '../shared/subprocess-env.js';

const execFileAsync = promisify(execFile);

const UI_TREE_CACHE_TTL_MS = 1_000;
export const ELEMENT_REF_TTL_MS = 15_000;
const MAX_SNAPSHOT_ENTRIES = 16;

/** @type {Map<string, { ts: number, result: any }>} */
const _uiTreeCache = new Map();

/**
 * @typedef {Object} UiElementRef
 * @property {string} elementId
 * @property {string} role
 * @property {string} name
 * @property {boolean} isPassword
 * @property {string} [automationId]
 * @property {number[]} path
 * @property {{ x: number, y: number, width: number, height: number }} [bounds]
 */

/** @type {Map<string, { ts: number, backend: string, elements: Map<string, UiElementRef> }>} */
const _snapshotStore = new Map();

/**
 * Invalidates the short-lived OS UI accessibility tree cache and ephemeral element refs
 * (call after input or semantic UI actions).
 */
export function invalidateUiTreeCache() {
  _uiTreeCache.clear();
  _snapshotStore.clear();
}

const PASSWORD_ROLE_RE = /password|securetext/i;
const INTERACTIVE_ROLE_RE =
  /button|menuitem|edit|textfield|text|checkbox|radio|combobox|dropdown|listbox|listitem|tab|hyperlink|link|slider|toggle|switch|spinbutton|document|search|treeitem|window/i;

/**
 * @typedef {Object} UiTreeNode
 * @property {string} role
 * @property {string} name
 * @property {string} [element_id]
 * @property {string} [automationId]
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
 * Checks whether a UI accessibility node is eligible for an ephemeral `element_id`.
 *
 * @param {Partial<UiTreeNode>} node
 * @param {boolean} sensitive
 * @returns {boolean}
 */
function isInteractiveUiNode(node, sensitive) {
  if (sensitive) return true;
  if (typeof node.automationId === 'string' && node.automationId.trim().length > 0) return true;
  if (typeof node.role === 'string' && INTERACTIVE_ROLE_RE.test(node.role)) return true;
  return false;
}

/**
 * Recursively sanitizes an accessibility tree: masks password/secure values as `"[REDACTED]"`,
 * assigns ephemeral `element_id` tokens to interactive nodes, enforces `maxDepth` (1-8) and
 * `maxNodes` (1-500), and optionally strips bounding boxes.
 *
 * @param {UiTreeNode[]} roots
 * @param {{ maxDepth?: number, maxNodes?: number, includeBounds?: boolean, backend?: string, now?: number }} [opts]
 * @returns {{ snapshot_id: string, nodes: UiTreeNode[], nodeCount: number, truncated: boolean }}
 */
export function sanitizeUiTree(roots, opts = {}) {
  const maxDepth = Math.min(8, Math.max(1, Math.floor(Number(opts.maxDepth) || 4)));
  const maxNodes = Math.min(500, Math.max(1, Math.floor(Number(opts.maxNodes) || 200)));
  const includeBounds = opts.includeBounds !== false;
  const backend = typeof opts.backend === 'string' && opts.backend ? opts.backend : `${process.platform}-accessibility`;
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();

  const snapshotId = `snap_${crypto.randomBytes(6).toString('hex')}`;
  /** @type {Map<string, UiElementRef>} */
  const elements = new Map();

  let count = 0;
  let elementSeq = 0;
  let truncated = false;

  /**
   * @param {UiTreeNode} node
   * @param {number} depth
   * @param {number[]} path
   * @returns {UiTreeNode | null}
   */
  const visit = (node, depth, path) => {
    if (count >= maxNodes) {
      truncated = true;
      return null;
    }
    count += 1;
    const sensitive = isSensitiveUiNode(node);
    const role = String(node.role || 'unknown').slice(0, 80);
    const name = String(node.name || '').slice(0, 240);
    const automationId =
      typeof node.automationId === 'string' && node.automationId.trim()
        ? node.automationId.trim().slice(0, 160)
        : undefined;
    const cleanBounds = node.bounds
      ? {
          x: Math.round(Number(node.bounds.x) || 0),
          y: Math.round(Number(node.bounds.y) || 0),
          width: Math.max(0, Math.round(Number(node.bounds.width) || 0)),
          height: Math.max(0, Math.round(Number(node.bounds.height) || 0)),
        }
      : undefined;

    /** @type {string | undefined} */
    let elementId;
    if (isInteractiveUiNode(node, sensitive)) {
      elementSeq += 1;
      elementId = `el_${elementSeq}`;
      elements.set(elementId, {
        elementId,
        role,
        name,
        isPassword: sensitive,
        ...(automationId ? { automationId } : {}),
        path,
        ...(cleanBounds ? { bounds: cleanBounds } : {}),
      });
    }

    /** @type {UiTreeNode} */
    const clean = {
      ...(elementId ? { element_id: elementId } : {}),
      role,
      name,
      ...(sensitive
        ? { value: '[REDACTED]', isPassword: true }
        : typeof node.value === 'string'
          ? { value: node.value.slice(0, 240) }
          : {}),
      ...(includeBounds && cleanBounds ? { bounds: cleanBounds } : {}),
    };
    if (depth < maxDepth && Array.isArray(node.children) && node.children.length > 0) {
      /** @type {UiTreeNode[]} */
      const kids = [];
      for (let i = 0; i < node.children.length; i += 1) {
        const mapped = visit(node.children[i], depth + 1, [...path, i]);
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
  const rootList = Array.isArray(roots) ? roots : [];
  for (let i = 0; i < rootList.length; i += 1) {
    const mapped = visit(rootList[i], 1, [i]);
    if (!mapped) break;
    out.push(mapped);
  }

  if (_snapshotStore.size >= MAX_SNAPSHOT_ENTRIES) {
    const oldestKey = _snapshotStore.keys().next().value;
    if (oldestKey) _snapshotStore.delete(oldestKey);
  }
  _snapshotStore.set(snapshotId, { ts: now, backend, elements });

  return { snapshot_id: snapshotId, nodes: out, nodeCount: count, truncated };
}

/**
 * Resolves an ephemeral `(snapshotId, elementId)` pair, throwing `STALE_ELEMENT_REF` if expired or invalidated.
 *
 * @param {string} snapshotId
 * @param {string} elementId
 * @param {{ now?: number }} [opts]
 * @returns {{ ref: UiElementRef, backend: string }}
 */
export function resolveUiElementRef(snapshotId, elementId, opts = {}) {
  const now = typeof opts.now === 'number' && Number.isFinite(opts.now) ? opts.now : Date.now();
  const snap = _snapshotStore.get(String(snapshotId || ''));
  if (!snap || now - snap.ts > ELEMENT_REF_TTL_MS) {
    if (snap) _snapshotStore.delete(String(snapshotId || ''));
    const err = /** @type {Error & { code?: string }} */ (
      new Error('STALE_ELEMENT_REF: UI element reference expired or invalidated. Call desktop_ui_tree again.')
    );
    err.code = 'STALE_ELEMENT_REF';
    throw err;
  }
  const ref = snap.elements.get(String(elementId || ''));
  if (!ref) {
    const err = /** @type {Error & { code?: string }} */ (
      new Error(`STALE_ELEMENT_REF: Unknown element_id "${elementId}" for snapshot "${snapshotId}".`)
    );
    err.code = 'STALE_ELEMENT_REF';
    throw err;
  }
  return { ref, backend: snap.backend };
}

/**
 * Executes a zero-mouse background semantic action (`invoke`, `set_value`, `focus`) against an
 * element returned by `desktop_ui_tree`, using safe env/argv parameter passing (never shell interpolation).
 *
 * @param {{
 *   snapshotId: string,
 *   elementId: string,
 *   action: 'invoke' | 'set_value' | 'focus',
 *   value?: string,
 *   platform?: NodeJS.Platform,
 *   allowPasswordAction?: boolean,
 *   now?: number,
 *   execFn?: (file: string, args: string[], opts: Record<string, unknown>) => Promise<{ stdout: string }>,
 *   signal?: AbortSignal,
 * }} opts
 */
export async function actOnUiElement(opts) {
  const action = opts.action;
  if (action !== 'invoke' && action !== 'set_value' && action !== 'focus') {
    throw new Error(`Unsupported UI element action: ${String(action)}`);
  }
  if (action === 'set_value' && typeof opts.value !== 'string') {
    throw new Error('value is required when action is "set_value".');
  }

  const { ref } = resolveUiElementRef(opts.snapshotId, opts.elementId, { now: opts.now });
  if (ref.isPassword && (action === 'set_value' || action === 'invoke') && !opts.allowPasswordAction) {
    const err = /** @type {Error & { code?: string }} */ (
      new Error(
        'PASSWORD_ELEMENT_BLOCKED: Refusing action on password/secure field without explicit operator approval.'
      )
    );
    err.code = 'PASSWORD_ELEMENT_BLOCKED';
    throw err;
  }

  const platform = opts.platform ?? process.platform;
  const execFn =
    opts.execFn ??
    ((file, args, execOpts) =>
      execFileAsync(file, args, { ...execOpts, encoding: 'utf8' }).then((r) => ({
        stdout: String(r.stdout ?? ''),
      })));

  /** @type {string} */
  let backend;

  const allowPwFlag = opts.allowPasswordAction === true;
  const hasLocator = Boolean(
    (ref.automationId && ref.automationId.trim()) ||
    (ref.name && ref.name.trim()) ||
    (Array.isArray(ref.path) && ref.path.length > 0)
  );
  if (!hasLocator) {
    throw new Error('ELEMENT_NOT_FOUND: Element reference has no path, name, or automationId.');
  }
  const throwIfPasswordBlocked = (/** @type {string} */ errText) => {
    if (errText === 'PASSWORD_ELEMENT_BLOCKED') {
      const err = /** @type {Error & { code?: string }} */ (
        new Error(
          'PASSWORD_ELEMENT_BLOCKED: Refusing action on password/secure field without explicit operator approval.'
        )
      );
      err.code = 'PASSWORD_ELEMENT_BLOCKED';
      throw err;
    }
  };

  if (platform === 'win32') {
    backend = 'win32-uia';
    const ps = [
      'Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes;',
      '$action = $env:LMCP_ACT_ACTION;',
      '$autoId = $env:LMCP_ACT_AUTOMATION_ID;',
      '$name = $env:LMCP_ACT_NAME;',
      '$role = $env:LMCP_ACT_ROLE;',
      '$allowPw = $env:LMCP_ACT_ALLOW_PASSWORD -eq "1";',
      '$path = @(ConvertFrom-Json $env:LMCP_ACT_PATH);',
      '$val = $env:LMCP_ACT_VALUE;',
      '$root = [System.Windows.Automation.AutomationElement]::FocusedElement;',
      'if (-not $root) { ConvertTo-Json @{ ok = $false; error = "NO_FOCUSED_WINDOW" }; exit 0 }',
      '$w = [System.Windows.Automation.TreeWalker]::ControlViewWalker;',
      '$win = $root;',
      'while ($win) { $parent = $w.GetParent($win); if (-not $parent -or $parent -eq [System.Windows.Automation.AutomationElement]::RootElement) { break }; $win = $parent }',
      'if ($win) { $root = $win }',
      '$target = $null;',
      'if ($path.Count -gt 1) {',
      '  $cur = $root;',
      '  for ($k = 1; $k -lt $path.Count -and $cur; $k++) {',
      '    $idx = [int]$path[$k];',
      '    $c = $w.GetFirstChild($cur); $i = 0;',
      '    while ($c -and $i -lt $idx) { $c = $w.GetNextSibling($c); $i++ }',
      '    $cur = $c;',
      '  }',
      '  if ($cur) {',
      '    $nameOk = (-not $name) -or ([string]$cur.Current.Name -eq $name);',
      '    $idOk = (-not $autoId) -or ([string]$cur.Current.AutomationId -eq $autoId);',
      '    if ($nameOk -and $idOk) { $target = $cur }',
      '  }',
      '}',
      'if (-not $target -and $autoId) { $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::AutomationIdProperty, $autoId); $target = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond) }',
      'if (-not $target -and $name) { $cond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::NameProperty, $name); $target = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $cond) }',
      'if (-not $target) { ConvertTo-Json @{ ok = $false; error = "ELEMENT_NOT_FOUND" }; exit 0 }',
      'if ($target.Current.IsPassword -and ($action -eq "set_value" -or $action -eq "invoke") -and (-not $allowPw)) { ConvertTo-Json @{ ok = $false; error = "PASSWORD_ELEMENT_BLOCKED" }; exit 0 }',
      'if ($action -eq "invoke") { $p = $target.GetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern); $p.Invoke() }',
      'elseif ($action -eq "set_value") { $p = $target.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern); $p.SetValue($val) }',
      'elseif ($action -eq "focus") { $target.SetFocus() }',
      'ConvertTo-Json @{ ok = $true }',
    ].join(' ');
    const { stdout } = await execFn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      shell: false,
      windowsHide: true,
      timeout: 10_000,
      maxBuffer: 1024 * 1024,
      signal: opts.signal,
      env: buildMinimalSubprocessEnv({
        LMCP_ACT_ACTION: action,
        LMCP_ACT_AUTOMATION_ID: ref.automationId ?? '',
        LMCP_ACT_NAME: ref.name ?? '',
        LMCP_ACT_ROLE: ref.role ?? '',
        LMCP_ACT_ALLOW_PASSWORD: allowPwFlag ? '1' : '0',
        LMCP_ACT_PATH: JSON.stringify(ref.path),
        LMCP_ACT_VALUE: action === 'set_value' ? (opts.value ?? '') : '',
      }),
    });
    const parsed = JSON.parse(stdout || '{"ok":false}');
    if (!parsed.ok) {
      throwIfPasswordBlocked(String(parsed.error || ''));
      throw new Error(String(parsed.error || 'Windows UIA action failed.'));
    }
  } else if (platform === 'darwin') {
    backend = 'darwin-ax';
    const jxa = [
      'function run(argv) {',
      '  const action = argv[0]; const name = argv[1] || ""; const rawPath = argv[2] || "[]"; const val = argv[3] || ""; const allowPw = argv[4] === "1";',
      '  let path = []; try { const p = JSON.parse(rawPath); if (Array.isArray(p)) path = p; } catch (e) {}',
      '  const se = Application("System Events");',
      '  const front = se.applicationProcesses.whose({ frontmost: true })[0];',
      '  if (!front) return JSON.stringify({ ok: false, error: "NO_FRONTMOST_APP" });',
      '  const win = front.windows[0];',
      '  if (!win) return JSON.stringify({ ok: false, error: "NO_FRONTMOST_WINDOW" });',
      '  let target = null;',
      '  if (path.length > 1) {',
      '    let cur = win;',
      '    for (let k = 1; k < path.length && cur; k++) {',
      '      try { const kids = cur.uiElements(); const idx = Number(path[k]); cur = (idx >= 0 && idx < kids.length) ? kids[idx] : null; } catch (e) { cur = null; }',
      '    }',
      '    if (cur) {',
      '      let curName = ""; try { curName = String(cur.name() || ""); } catch (e) {}',
      '      if (!name || curName === name) target = cur;',
      '    }',
      '  }',
      '  if (!target && name) {',
      '    const els = win.entireContents();',
      '    for (const el of els) { try { if (String(el.name() || "") === name) { target = el; break; } } catch (e) {} }',
      '  }',
      '  if (!target) return JSON.stringify({ ok: false, error: "ELEMENT_NOT_FOUND" });',
      '  let isPw = false; try { const sr = String(target.attributes.byName("AXSubrole").value() || ""); const r = String(target.role() || ""); if (sr === "AXSecureTextField" || r === "AXSecureTextField") isPw = true; } catch (e) {}',
      '  if (isPw && (action === "set_value" || action === "invoke") && !allowPw) return JSON.stringify({ ok: false, error: "PASSWORD_ELEMENT_BLOCKED" });',
      '  if (action === "invoke") target.actions.byName("AXPress").perform();',
      '  else if (action === "set_value") target.attributes.byName("AXValue").value = val;',
      '  else if (action === "focus") target.attributes.byName("AXFocused").value = true;',
      '  return JSON.stringify({ ok: true });',
      '}',
    ].join(' ');
    const { stdout } = await execFn(
      'osascript',
      [
        '-l',
        'JavaScript',
        '-e',
        jxa,
        action,
        ref.name ?? '',
        JSON.stringify(ref.path),
        action === 'set_value' ? (opts.value ?? '') : '',
        allowPwFlag ? '1' : '0',
      ],
      {
        shell: false,
        timeout: 8_000,
        maxBuffer: 1024 * 1024,
        signal: opts.signal,
        env: buildMinimalSubprocessEnv(),
      }
    );
    const parsed = JSON.parse(stdout || '{"ok":false}');
    if (!parsed.ok) {
      throwIfPasswordBlocked(String(parsed.error || ''));
      throw new Error(String(parsed.error || 'macOS AX action failed.'));
    }
  } else {
    backend = 'linux-atspi';
    const py = [
      'import json, os, sys',
      'try:',
      '  import pyatspi',
      'except Exception as e:',
      '  print(json.dumps({"ok": False, "error": f"AT-SPI unavailable: {e}"})); sys.exit(0)',
      'payload = json.loads(os.environ.get("LMCP_ACT_PAYLOAD", "{}"))',
      'action = payload.get("action"); name = payload.get("name", ""); val = payload.get("value", "")',
      'path = payload.get("path") or []; allow_pw = bool(payload.get("allowPassword"))',
      'desk = pyatspi.Registry.getDesktop(0)',
      'active_win = None',
      'for app in desk:',
      '  if app is None: continue',
      '  for win in app:',
      '    if win is None: continue',
      '    try:',
      '      if win.getState().contains(pyatspi.STATE_ACTIVE): active_win = win; break',
      '    except Exception: pass',
      '  if active_win is not None: break',
      'if active_win is None:',
      '  print(json.dumps({"ok": False, "error": "NO_ACTIVE_WINDOW"})); sys.exit(0)',
      'target = None',
      'if isinstance(path, list) and len(path) > 1:',
      '  cur = active_win',
      '  for idx in path[1:]:',
      '    if cur is None: break',
      '    try: cur = cur.getChildAtIndex(int(idx))',
      '    except Exception: cur = None',
      '  if cur is not None and ((not name) or (cur.name or "") == name): target = cur',
      'if target is None and name:',
      '  visited = 0',
      '  def walk(node, depth):',
      '    global target, visited',
      '    if target is not None or node is None or depth > 8 or visited >= 1500: return',
      '    visited += 1',
      '    if (node.name or "") == name: target = node; return',
      '    for child in node: walk(child, depth + 1)',
      '  walk(active_win, 0)',
      'if target is None:',
      '  print(json.dumps({"ok": False, "error": "ELEMENT_NOT_FOUND"})); sys.exit(0)',
      'is_pw = False',
      'try: is_pw = (target.getRole() == pyatspi.ROLE_PASSWORD_TEXT)',
      'except Exception: pass',
      'if is_pw and action in ("set_value", "invoke") and not allow_pw:',
      '  print(json.dumps({"ok": False, "error": "PASSWORD_ELEMENT_BLOCKED"})); sys.exit(0)',
      'if action == "invoke": target.queryAction().doAction(0)',
      'elif action == "set_value": target.queryEditableText().setTextContents(val)',
      'elif action == "focus": target.queryComponent().grabFocus()',
      'print(json.dumps({"ok": True}))',
    ].join('\n');
    const { stdout } = await execFn('python3', ['-c', py], {
      shell: false,
      timeout: 8_000,
      maxBuffer: 1024 * 1024,
      signal: opts.signal,
      env: buildMinimalSubprocessEnv({
        LMCP_ACT_PAYLOAD: JSON.stringify({
          action,
          name: ref.name ?? '',
          path: ref.path,
          allowPassword: allowPwFlag,
          value: action === 'set_value' ? (opts.value ?? '') : '',
        }),
      }),
    });
    const parsed = JSON.parse(stdout || '{"ok":false}');
    if (!parsed.ok) {
      throwIfPasswordBlocked(String(parsed.error || ''));
      throw new Error(String(parsed.error || 'Linux AT-SPI action failed.'));
    }
  }

  invalidateUiTreeCache();

  return {
    ok: true,
    backend,
    action,
    elementId: ref.elementId,
    elementName: ref.name,
    role: ref.role,
    isPassword: Boolean(ref.isPassword),
    ...(action === 'set_value' ? { valueLength: (opts.value ?? '').length } : {}),
  };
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
        '  $b = if ((-not [double]::IsInfinity($r.X) -and -not [double]::IsNaN($r.X)) -and (-not [double]::IsInfinity($r.Y) -and -not [double]::IsNaN($r.Y)) -and (-not [double]::IsInfinity($r.Width) -and -not [double]::IsNaN($r.Width)) -and (-not [double]::IsInfinity($r.Height) -and -not [double]::IsNaN($r.Height))) { @{ x = [int]$r.X; y = [int]$r.Y; width = [int]$r.Width; height = [int]$r.Height } } else { $null };',
        '  $node = @{ role = $el.Current.ControlType.ProgrammaticName; name = [string]$el.Current.Name; automationId = [string]$el.Current.AutomationId; isPassword = $isPw; bounds = $b; children = @() };',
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
        ...sanitizeUiTree(roots, { maxDepth, maxNodes, includeBounds: opts.includeBounds, backend: 'win32-uia' }),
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
        ...sanitizeUiTree(roots, { maxDepth, maxNodes, includeBounds: opts.includeBounds, backend: 'darwin-ax' }),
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
        backend: 'linux-atspi',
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
