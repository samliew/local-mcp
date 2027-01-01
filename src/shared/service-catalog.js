// @ts-check
/**
 * Single source of truth for all 10 managed `local-mcp` services.
 *
 * Centralizes IDs, display labels, dashboard/MCP routes, settings keys,
 * accent colors (kept in sync with `src/shared/css/common.scss`), and
 * feature capability flags.
 */

/**
 * @typedef {'browser' | 'folder' | 'terminal' | 'desktop' | 'download' | 'connector' | 'db' | 'automation' | 'ssh' | 'agents'} ServiceId
 */

/**
 * @typedef {Object} ServiceMeta
 * @property {ServiceId} id
 * @property {string} label
 * @property {string} route
 * @property {string} mcpPath
 * @property {ServiceId} settingsKey
 * @property {string} accentColor
 * @property {boolean} supportsSelfRepair
 * @property {boolean} supportsWorkflowTarget
 */

/**
 * Ordered catalog of all managed services.
 * @type {readonly ServiceMeta[]}
 */
export const SERVICE_CATALOG = Object.freeze([
  Object.freeze({
    id: /** @type {const} */ ('browser'),
    label: 'Local Browser',
    route: '/browser',
    mcpPath: '/browser',
    settingsKey: /** @type {const} */ ('browser'),
    accentColor: '#60a5fa',
    supportsSelfRepair: true,
    supportsWorkflowTarget: true,
  }),
  Object.freeze({
    id: /** @type {const} */ ('folder'),
    label: 'Local Folder',
    route: '/folder',
    mcpPath: '/folder',
    settingsKey: /** @type {const} */ ('folder'),
    accentColor: '#f59e0b',
    supportsSelfRepair: true,
    supportsWorkflowTarget: true,
  }),
  Object.freeze({
    id: /** @type {const} */ ('terminal'),
    label: 'Local Terminal',
    route: '/terminal',
    mcpPath: '/terminal',
    settingsKey: /** @type {const} */ ('terminal'),
    accentColor: '#34d399',
    supportsSelfRepair: true,
    supportsWorkflowTarget: true,
  }),
  Object.freeze({
    id: /** @type {const} */ ('desktop'),
    label: 'Local Desktop',
    route: '/desktop',
    mcpPath: '/desktop',
    settingsKey: /** @type {const} */ ('desktop'),
    accentColor: '#a78bfa',
    supportsSelfRepair: true,
    supportsWorkflowTarget: true,
  }),
  Object.freeze({
    id: /** @type {const} */ ('download'),
    label: 'Local Download',
    route: '/download',
    mcpPath: '/download',
    settingsKey: /** @type {const} */ ('download'),
    accentColor: '#22d3ee',
    supportsSelfRepair: true,
    supportsWorkflowTarget: true,
  }),
  Object.freeze({
    id: /** @type {const} */ ('connector'),
    label: 'Local Connector',
    route: '/connector',
    mcpPath: '/connector',
    settingsKey: /** @type {const} */ ('connector'),
    accentColor: '#f472b6',
    supportsSelfRepair: true,
    supportsWorkflowTarget: true,
  }),
  Object.freeze({
    id: /** @type {const} */ ('db'),
    label: 'Local DB',
    route: '/db',
    mcpPath: '/db',
    settingsKey: /** @type {const} */ ('db'),
    accentColor: '#818cf8',
    supportsSelfRepair: true,
    supportsWorkflowTarget: true,
  }),
  Object.freeze({
    id: /** @type {const} */ ('automation'),
    label: 'Local Automation',
    route: '/automation',
    mcpPath: '/automation',
    settingsKey: /** @type {const} */ ('automation'),
    accentColor: '#fb923c',
    supportsSelfRepair: true,
    supportsWorkflowTarget: true,
  }),
  Object.freeze({
    id: /** @type {const} */ ('ssh'),
    label: 'Local SSH',
    route: '/ssh',
    mcpPath: '/ssh',
    settingsKey: /** @type {const} */ ('ssh'),
    accentColor: '#2dd4bf',
    supportsSelfRepair: true,
    supportsWorkflowTarget: true,
  }),
  Object.freeze({
    id: /** @type {const} */ ('agents'),
    label: 'Local Agents',
    route: '/agents',
    mcpPath: '/agents',
    settingsKey: /** @type {const} */ ('agents'),
    accentColor: '#e879f9',
    supportsSelfRepair: true,
    supportsWorkflowTarget: true,
  }),
]);

/**
 * Ordered list of all managed service IDs.
 * @type {readonly ServiceId[]}
 */
export const SERVICE_IDS = Object.freeze(SERVICE_CATALOG.map((svc) => svc.id));

/**
 * Lookup table mapping each `ServiceId` to its frozen `ServiceMeta` record.
 * @type {Readonly<Record<ServiceId, ServiceMeta>>}
 */
export const SERVICE_BY_ID = Object.freeze(
  /** @type {Record<ServiceId, ServiceMeta>} */ (Object.fromEntries(SERVICE_CATALOG.map((svc) => [svc.id, svc])))
);

/**
 * Ordered list of service IDs supported by unified self-repair.
 * @type {readonly ServiceId[]}
 */
export const SELF_REPAIR_SERVICE_IDS = Object.freeze(
  SERVICE_CATALOG.filter((svc) => svc.supportsSelfRepair).map((svc) => svc.id)
);

/**
 * Ordered list of service IDs allowed as workflow step targets.
 * @type {readonly ServiceId[]}
 */
export const WORKFLOW_TARGET_SERVICE_IDS = Object.freeze(
  SERVICE_CATALOG.filter((svc) => svc.supportsWorkflowTarget).map((svc) => svc.id)
);

/**
 * Returns metadata for a known service ID, or `null` if unknown.
 * Uses `Object.hasOwn` so inherited property names (e.g. `__proto__`, `toString`) return `null`.
 *
 * @param {string | null | undefined} id
 * @returns {ServiceMeta | null}
 */
export function getServiceMeta(id) {
  if (typeof id !== 'string' || !Object.hasOwn(SERVICE_BY_ID, id)) {
    return null;
  }
  return SERVICE_BY_ID[/** @type {ServiceId} */ (id)];
}
