// @ts-check
import { computeWorkflowDagLayout, renderWorkflowDagSvg } from '../local-automation/dag-layout.js';

const VALID_STATUSES = ['queued', 'running', 'succeeded', 'failed', 'skipped', 'cancelled', 'idle'];

/** @type {WeakMap<HTMLElement, AbortController>} */
const dagControllers = new WeakMap();

/**
 * Renders an interactive workflow DAG with zoom/fit controls and keyboard-accessible node selection.
 * Automatically aborts any previous event listeners on `containerEl` to prevent duplicate handlers.
 *
 * @param {HTMLElement} containerEl
 * @param {{ name?: string, steps?: Array<Record<string, unknown>> }} workflow
 * @param {Record<string, { status?: string, durationMs?: number }>} [runState]
 * @param {{ onSelectStep?: (stepId: string) => void }} [options]
 */
export function renderWorkflowDag(containerEl, workflow, runState = {}, options = {}) {
  if (!containerEl) return null;

  const prevController = dagControllers.get(containerEl);
  if (prevController) prevController.abort();
  const controller = new globalThis.AbortController();
  dagControllers.set(containerEl, controller);

  const layout = computeWorkflowDagLayout(/** @type {any} */ (workflow));
  const svgHtml = renderWorkflowDagSvg(layout, runState);

  let scale = 1;
  containerEl.innerHTML =
    `<div class="lmcp-dag-toolbar">` +
    `<button type="button" class="btn btn-sm" data-dag-zoom="out" aria-label="Zoom out">−</button>` +
    `<button type="button" class="btn btn-sm" data-dag-zoom="fit" aria-label="Fit graph">Fit</button>` +
    `<button type="button" class="btn btn-sm" data-dag-zoom="in" aria-label="Zoom in">+</button>` +
    `</div>` +
    `<div class="lmcp-dag-viewport">${svgHtml}</div>`;

  const svgEl = containerEl.querySelector('svg.lmcp-dag-svg');

  const applyScale = () => {
    if (!svgEl) return;
    /** @type {SVGElement} */ (svgEl).style.transform = `scale(${scale.toFixed(2)})`;
    /** @type {SVGElement} */ (svgEl).style.transformOrigin = 'top left';
  };

  containerEl.addEventListener(
    'click',
    (ev) => {
      const target = ev.target instanceof globalThis.Element ? ev.target : null;
      if (!target) return;
      const zoomBtn = target.closest('[data-dag-zoom]');
      if (zoomBtn) {
        const action = zoomBtn.getAttribute('data-dag-zoom');
        if (action === 'in') scale = Math.min(2, scale + 0.15);
        else if (action === 'out') scale = Math.max(0.45, scale - 0.15);
        else scale = 1;
        applyScale();
        return;
      }
      const node = target.closest('.lmcp-dag-node');
      if (node && typeof options.onSelectStep === 'function') {
        const stepId = node.getAttribute('data-step-id');
        if (stepId) options.onSelectStep(stepId);
      }
    },
    { signal: controller.signal }
  );

  containerEl.addEventListener(
    'keydown',
    (ev) => {
      if (ev.key !== 'Enter' && ev.key !== ' ') return;
      const target = ev.target instanceof globalThis.Element ? ev.target : null;
      const node = target?.closest('.lmcp-dag-node');
      if (node && typeof options.onSelectStep === 'function') {
        ev.preventDefault();
        const stepId = node.getAttribute('data-step-id');
        if (stepId) options.onSelectStep(stepId);
      }
    },
    { signal: controller.signal }
  );

  return { layout, destroy: () => controller.abort() };
}

/**
 * Updates live step status classes, pill text, and `aria-label` on an already-rendered DAG without rebuilding layout.
 *
 * @param {HTMLElement} containerEl
 * @param {Record<string, { status?: string }>} runState
 */
export function updateRunStatuses(containerEl, runState = {}) {
  if (!containerEl) return;
  const nodes = Array.from(containerEl.querySelectorAll('.lmcp-dag-node[data-step-id]'));
  for (const node of nodes) {
    const stepId = node.getAttribute('data-step-id') || '';
    const raw = String(runState[stepId]?.status || 'idle').toLowerCase();
    const status = VALID_STATUSES.includes(raw) ? raw : 'idle';
    for (const s of VALID_STATUSES) {
      node.classList.toggle(`lmcp-dag-status-${s}`, s === status);
    }

    const pillEl = node.querySelector('.lmcp-dag-pill');
    const hasWhenAttr = node.getAttribute('data-has-when');
    const hasWhen =
      hasWhenAttr === '1' ||
      hasWhenAttr === 'true' ||
      (hasWhenAttr === null && Boolean(pillEl?.textContent?.trim().startsWith('when')));
    if (pillEl) {
      pillEl.textContent = hasWhen ? (status === 'idle' ? 'when' : `when · ${status}`) : status;
    }

    const tool = node.getAttribute('data-tool');
    if (tool !== null) {
      node.setAttribute('aria-label', `${stepId} (${tool}) — ${status}`);
    } else {
      const prevLabel = node.getAttribute('aria-label') || '';
      if (/ — [^—]+$/.test(prevLabel)) {
        node.setAttribute('aria-label', prevLabel.replace(/ — [^—]+$/, ` — ${status}`));
      } else {
        node.setAttribute('aria-label', `${stepId} — ${status}`);
      }
    }
  }
}

const win = /** @type {any} */ (globalThis.window);
if (win) {
  win.LmcpDag = {
    computeWorkflowDagLayout,
    renderWorkflowDagSvg,
    renderWorkflowDag,
    updateRunStatuses,
  };
}
