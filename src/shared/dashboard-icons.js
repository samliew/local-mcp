// @ts-check
/**
 * Shared inline SVG icon registry for the loopback dashboard.
 * All icons are 14x14 Lucide-style stroke="currentColor" SVGs with aria-hidden="true".
 */

/** @param {string} body */
function svg(body) {
  return `<svg class="lmcp-ico" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

export const ICONS = Object.freeze({
  copy: svg(
    '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>'
  ),
  refresh: svg(
    '<polyline points="23 4 23 10 17 10"></polyline><polyline points="1 20 1 14 7 14"></polyline><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path>'
  ),
  search: svg('<circle cx="11" cy="11" r="8"></circle><line x1="21" y1="21" x2="16.65" y2="16.65"></line>'),
  check: svg('<polyline points="20 6 9 17 4 12"></polyline>'),
  rotateCw: svg('<polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path>'),
  refreshCcw: svg('<polyline points="1 4 1 10 7 10"></polyline><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"></path>'),
  power: svg('<path d="M18.36 6.64a9 9 0 1 1-12.73 0"></path><line x1="12" y1="2" x2="12" y2="12"></line>'),
  wrench: svg(
    '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"></path>'
  ),
  pencil: svg('<path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"></path>'),
  trash: svg(
    '<polyline points="3 6 5 6 21 6"></polyline><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"></path>'
  ),
  play: svg('<polygon points="5 3 19 12 5 21 5 3"></polygon>'),
  pause: svg('<rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect>'),
  square: svg('<rect x="4" y="4" width="16" height="16" rx="2"></rect>'),
  download: svg(
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="7 10 12 15 17 10"></polyline><line x1="12" y1="15" x2="12" y2="3"></line>'
  ),
  upload: svg(
    '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"></path><polyline points="17 8 12 3 7 8"></polyline><line x1="12" y1="3" x2="12" y2="15"></line>'
  ),
  shield: svg('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"></path>'),
  lock: svg(
    '<rect x="3" y="11" width="18" height="11" rx="2" ry="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path>'
  ),
  bookOpen: svg(
    '<path d="M2 3h6a4 4 0 0 1 4 4v14a3 3 0 0 0-3-3H2z"></path><path d="M22 3h-6a4 4 0 0 0-4 4v14a3 3 0 0 1 3-3h7z"></path>'
  ),
  externalLink: svg(
    '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path><polyline points="15 3 21 3 21 9"></polyline><line x1="10" y1="14" x2="21" y2="3"></line>'
  ),
  chevronRight: svg('<polyline points="9 18 15 12 9 6"></polyline>'),
  chevronUp: svg('<polyline points="18 15 12 9 6 15"></polyline>'),
  chevronDown: svg('<polyline points="6 9 12 15 18 9"></polyline>'),
  key: svg(
    '<path d="M21 2l-2 2m-7.61 7.61a5.5 5.5 0 1 1-7.778 7.778 5.5 5.5 0 0 1 7.777-7.777zm0 0L15.5 7.5m0 0l3 3L22 7l-3-3m-3.5 3.5L19 4"></path>'
  ),
  zap: svg('<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"></polygon>'),
  x: svg('<line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line>'),
  arrowUp: svg('<line x1="12" y1="19" x2="12" y2="5"></line><polyline points="5 12 12 5 19 12"></polyline>'),
  arrowDown: svg('<line x1="12" y1="5" x2="12" y2="19"></line><polyline points="19 12 12 19 5 12"></polyline>'),
});

/**
 * Escapes HTML attribute characters.
 * @param {string} str
 */
function escAttr(str) {
  return String(str).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Renders a compact icon-only or responsive icon+label button.
 *
 * @param {{
 *   icon: keyof typeof ICONS,
 *   label: string,
 *   tooltip?: string,
 *   className?: string,
 *   attrs?: string,
 *   iconOnly?: boolean,
 *   hideLabelSm?: boolean,
 * }} opts
 * @returns {string}
 */
export function renderIconButton(opts) {
  const ico = ICONS[opts.icon] || '';
  const tip = opts.tooltip || opts.label;
  const cls = ['btn', opts.iconOnly ? 'btn-icon' : '', opts.className || ''].filter(Boolean).join(' ');
  const extraAttrs = opts.attrs ? ` ${opts.attrs.trim()}` : '';
  const labelHtml = opts.iconOnly
    ? ''
    : opts.hideLabelSm
      ? `<span class="btn-label-hide-sm">${escAttr(opts.label)}</span>`
      : `<span>${escAttr(opts.label)}</span>`;
  return `<button type="button" class="${cls}" aria-label="${escAttr(opts.label)}" data-tooltip="${escAttr(tip)}"${extraAttrs}>${ico}${labelHtml}</button>`;
}

/**
 * Renders an accessible toggle switch (`role="switch"`).
 *
 * @param {{
 *   id?: string,
 *   checked?: boolean,
 *   disabled?: boolean,
 *   title?: string,
 *   size?: 'sm' | 'default',
 *   ariaLabel?: string,
 *   attrs?: string,
 *   name?: string,
 *   className?: string,
 * }} [opts]
 * @returns {string}
 */
export function renderSwitchHtml(opts = {}) {
  const wrapCls = opts.size === 'sm' ? 'switch switch-sm' : 'switch';
  const parts = ['type="checkbox"', 'role="switch"'];
  if (opts.id) parts.push(`id="${escAttr(opts.id)}"`);
  if (opts.name) parts.push(`name="${escAttr(opts.name)}"`);
  if (opts.className) parts.push(`class="${escAttr(opts.className)}"`);
  if (opts.ariaLabel) parts.push(`aria-label="${escAttr(opts.ariaLabel)}"`);
  if (opts.attrs && opts.attrs.trim()) parts.push(opts.attrs.trim());
  if (opts.checked) parts.push('checked');
  if (opts.disabled) parts.push('disabled');
  if (opts.title) parts.push(`title="${escAttr(opts.title)}"`);
  return `<span class="${wrapCls}"><input ${parts.join(' ')} /><span class="slider"></span></span>`;
}

/**
 * Renders a complete labelled toggle field (`.toggle-field` + `<label class="toggle-row">` + `renderSwitchHtml`).
 *
 * @param {{
 *   id: string,
 *   label?: string,
 *   labelHtml?: string,
 *   description?: string,
 *   descriptionHtml?: string,
 *   extraHtml?: string,
 *   checked?: boolean,
 *   disabled?: boolean,
 *   title?: string,
 *   size?: 'sm' | 'default',
 *   ariaLabel?: string,
 *   attrs?: string,
 *   name?: string,
 *   className?: string,
 *   fieldClassName?: string,
 *   rowClassName?: string,
 *   fieldAttrs?: string,
 * }} opts
 * @returns {string}
 */
export function renderToggleFieldHtml(opts) {
  const fieldCls = ['toggle-field', opts.fieldClassName || ''].filter(Boolean).join(' ');
  const fieldAttrs = opts.fieldAttrs ? ` ${opts.fieldAttrs.trim()}` : '';
  const rowCls = ['toggle-row', opts.rowClassName || ''].filter(Boolean).join(' ');
  const labelHtml =
    opts.labelHtml !== undefined && opts.labelHtml !== null
      ? opts.labelHtml
      : `<span class="toggle-title">${escAttr(opts.label || '')}</span>`;
  const descHtml = opts.descriptionHtml
    ? `
        <div class="field-desc">${opts.descriptionHtml}</div>`
    : opts.description
      ? `
        <div class="field-desc">${escAttr(opts.description)}</div>`
      : '';
  const extraHtml = opts.extraHtml
    ? `
        ${opts.extraHtml}`
    : '';
  const switchHtml = renderSwitchHtml({
    id: opts.id,
    name: opts.name,
    className: opts.className,
    checked: opts.checked,
    disabled: opts.disabled,
    title: opts.title,
    size: opts.size,
    ariaLabel: opts.ariaLabel,
    attrs: opts.attrs,
  });
  return `<div class="${escAttr(fieldCls)}"${fieldAttrs}>
        <label class="${escAttr(rowCls)}" for="${escAttr(opts.id)}">
          ${labelHtml}
          ${switchHtml}
        </label>${descHtml}${extraHtml}
      </div>`;
}

/**
 * Renders an accessible scrollable table wrapper region.
 *
 * @param {{
 *   label: string,
 *   className?: string,
 *   tableHtml: string,
 * }} opts
 * @returns {string}
 */
export function renderTableWrapHtml(opts) {
  const cls = ['table-wrap', opts.className || ''].filter(Boolean).join(' ');
  return `<div class="${escAttr(cls)}" tabindex="0" role="region" aria-label="${escAttr(opts.label)}">${opts.tableHtml}</div>`;
}

/**
 * Renders an accessible inline error banner for form modals.
 *
 * @param {string} id
 * @returns {string}
 */
export function renderFormModalErrorHtml(id) {
  return `<div id="${escAttr(id)}" class="svc-note svc-note-error mt-10 hidden" role="alert" aria-live="assertive"></div>`;
}
