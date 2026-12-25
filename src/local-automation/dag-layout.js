// @ts-check
import dagre from '@dagrejs/dagre';

const VALID_STATUSES = new Set(['queued', 'running', 'succeeded', 'failed', 'skipped', 'cancelled', 'idle']);

/**
 * Escapes XML/HTML special characters for safe SVG text rendering.
 *
 * @param {unknown} value
 * @returns {string}
 */
function escapeXml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Truncates a label cleanly so it fits inside a fixed-width DAG node.
 *
 * @param {string} text
 * @param {number} maxLen
 * @returns {string}
 */
function truncateLabel(text, maxLen) {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, Math.max(1, maxLen - 1))}…`;
}

/**
 * Computes a deterministic directed acyclic graph layout for a `local-automation` workflow
 * using `@dagrejs/dagre`.
 *
 * @param {{ name?: string, steps?: Array<{ id?: string, tool?: string, dependsOn?: string[], if?: string, foreach?: unknown }> }} workflow
 * @param {{ rankdir?: 'TB' | 'LR', nodeWidth?: number, nodeHeight?: number }} [options]
 * @returns {{
 *   title: string,
 *   width: number,
 *   height: number,
 *   nodes: Array<{ id: string, tool: string, hasIf: boolean, hasForeach: boolean, x: number, y: number, width: number, height: number }>,
 *   edges: Array<{ from: string, to: string, points: Array<{ x: number, y: number }> }>,
 * }}
 */
export function computeWorkflowDagLayout(workflow, options = {}) {
  const steps = Array.isArray(workflow?.steps) ? workflow.steps : [];
  const title = String(workflow?.name || 'Workflow DAG');
  const nodeWidth = typeof options.nodeWidth === 'number' && options.nodeWidth > 60 ? options.nodeWidth : 210;
  const nodeHeight = typeof options.nodeHeight === 'number' && options.nodeHeight > 32 ? options.nodeHeight : 64;

  if (steps.length === 0) {
    return { title, width: 260, height: 100, nodes: [], edges: [] };
  }

  const g = new dagre.graphlib.Graph();
  g.setGraph({
    rankdir: options.rankdir === 'LR' ? 'LR' : 'TB',
    nodesep: 36,
    ranksep: 48,
    marginx: 24,
    marginy: 24,
  });
  g.setDefaultEdgeLabel(() => ({}));

  /** @type {Map<string, { id: string, tool: string, hasIf: boolean, hasForeach: boolean }>} */
  const metaMap = new Map();
  /** @type {string[]} */
  const orderedIds = [];

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i] || {};
    let id = String(step.id || `step_${i + 1}`);
    if (metaMap.has(id)) {
      let suffix = 2;
      while (metaMap.has(`${id}_${suffix}`)) suffix += 1;
      id = `${id}_${suffix}`;
    }
    const tool = String(step.tool || 'action');
    const hasIf = typeof step.if === 'string' && step.if.trim().length > 0;
    const hasForeach = step.foreach !== undefined && step.foreach !== null && step.foreach !== '';
    metaMap.set(id, { id, tool, hasIf, hasForeach });
    orderedIds.push(id);
    g.setNode(id, { width: nodeWidth, height: nodeHeight });
  }

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i] || {};
    const id = orderedIds[i];
    if (Array.isArray(step.dependsOn)) {
      for (const dep of step.dependsOn) {
        const depId = String(dep);
        if (metaMap.has(depId) && depId !== id) {
          g.setEdge(depId, id);
        }
      }
    } else if (i > 0) {
      // Implicit sequential edge when dependsOn is omitted
      g.setEdge(orderedIds[i - 1], id);
    }
  }

  dagre.layout(g);

  const graphMeta = g.graph() || {};
  const width = Math.max(260, Math.ceil((graphMeta.width || 0) + 24));
  const height = Math.max(120, Math.ceil((graphMeta.height || 0) + 24));

  const nodes = orderedIds.map((id) => {
    const pos = g.node(id) || { x: nodeWidth / 2, y: nodeHeight / 2, width: nodeWidth, height: nodeHeight };
    const meta = metaMap.get(id) || { id, tool: 'action', hasIf: false, hasForeach: false };
    return {
      ...meta,
      x: Math.round(pos.x),
      y: Math.round(pos.y),
      width: pos.width,
      height: pos.height,
    };
  });

  const edges = g.edges().map((/** @type {{ v: string, w: string }} */ e) => {
    const edgeData = g.edge(e) || { points: [] };
    const points = Array.isArray(edgeData.points)
      ? edgeData.points.map((/** @type {{ x: number, y: number }} */ pt) => ({
          x: Math.round(pt.x),
          y: Math.round(pt.y),
        }))
      : [];
    return { from: e.v, to: e.w, points };
  });

  return { title, width, height, nodes, edges };
}

/**
 * Renders a computed workflow DAG layout into an accessible, XSS-safe SVG string.
 *
 * @param {ReturnType<typeof computeWorkflowDagLayout>} layout
 * @param {Record<string, { status?: string, durationMs?: number }>} [runState]
 * @returns {string}
 */
export function renderWorkflowDagSvg(layout, runState = {}) {
  const safeTitle = escapeXml(layout.title || 'Workflow DAG');
  if (!layout.nodes.length) {
    return (
      `<svg class="lmcp-dag-svg" role="img" aria-label="${safeTitle}" viewBox="0 0 260 80" width="260" height="80">` +
      `<title>${safeTitle}</title>` +
      `<text x="130" y="44" text-anchor="middle" class="lmcp-dag-empty">No workflow steps</text>` +
      `</svg>`
    );
  }

  const edgePaths = layout.edges
    .map((edge) => {
      if (!edge.points.length) return '';
      const d = edge.points.map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${pt.x} ${pt.y}`).join(' ');
      return (
        `<path class="lmcp-dag-edge" d="${d}" fill="none" marker-end="url(#lmcp-dag-arrow)" ` +
        `data-edge-from="${escapeXml(edge.from)}" data-edge-to="${escapeXml(edge.to)}" />`
      );
    })
    .join('');

  const nodeGroups = layout.nodes
    .map((node) => {
      const state = runState && runState[node.id] ? runState[node.id] : {};
      const rawStatus = String(state.status || 'idle').toLowerCase();
      const status = VALID_STATUSES.has(rawStatus) ? rawStatus : 'idle';
      const x = Math.round(node.x - node.width / 2);
      const y = Math.round(node.y - node.height / 2);
      const safeId = escapeXml(node.id);
      const safeIdLabel = escapeXml(truncateLabel(node.id, 22));
      const safeToolLabel = escapeXml(truncateLabel(node.tool, 26));
      const pills = [];
      if (node.hasIf) pills.push('if');
      if (node.hasForeach) pills.push('foreach');
      const pillText = pills.length > 0 ? pills.join(' · ') : status;

      return (
        `<g class="lmcp-dag-node lmcp-dag-status-${status}" tabindex="0" role="button" ` +
        `aria-label="${safeId} (${escapeXml(node.tool)}) — ${status}" ` +
        `data-step-id="${safeId}" transform="translate(${x}, ${y})">` +
        `<rect class="lmcp-dag-box" width="${node.width}" height="${node.height}" rx="8" ry="8" />` +
        `<text class="lmcp-dag-title" x="12" y="24">${safeIdLabel}</text>` +
        `<text class="lmcp-dag-tool" x="12" y="44">${safeToolLabel}</text>` +
        `<text class="lmcp-dag-pill" x="${node.width - 10}" y="22" text-anchor="end">${escapeXml(pillText)}</text>` +
        `</g>`
      );
    })
    .join('');

  return (
    `<svg class="lmcp-dag-svg" role="img" aria-label="${safeTitle}" ` +
    `viewBox="0 0 ${layout.width} ${layout.height}" width="${layout.width}" height="${layout.height}">` +
    `<title>${safeTitle}</title>` +
    `<defs>` +
    `<marker id="lmcp-dag-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">` +
    `<path d="M 0 0 L 10 5 L 0 10 z" class="lmcp-dag-arrow-head" />` +
    `</marker>` +
    `</defs>` +
    `<g class="lmcp-dag-edges">${edgePaths}</g>` +
    `<g class="lmcp-dag-nodes">${nodeGroups}</g>` +
    `</svg>`
  );
}
