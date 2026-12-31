// @ts-check
import { isSameMachineRequest } from './rate-limiter.js';

/**
 * @typedef {Object} RemoteExposureContext
 * @property {boolean} [isLocalhost]
 * @property {boolean} [isRemoteClient]
 */

/**
 * Returns true when an incoming HTTP request arrives from a non-loopback host,
 * reverse proxy, or remote tunnel (Tailscale Funnel, Cloudflare Tunnel, LAN).
 *
 * @param {{ headers?: import('node:http').IncomingHttpHeaders, socket?: { remoteAddress?: string } }} req
 * @returns {boolean}
 */
export function isRemoteRequest(req) {
  return !isSameMachineRequest(req);
}

/**
 * Resolves whether an MCP/REST auth or tool context represents a remote client.
 * Fails closed: when both `isRemoteClient` and `isLocalhost` are omitted (or `ctx`
 * is missing), treats the caller as remote (`true`). Only explicit
 * `isRemoteClient: false` or `isLocalhost: true` grants local caller status.
 *
 * @param {RemoteExposureContext | null | undefined} ctx
 * @returns {boolean}
 */
export function isRemoteCallerContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return true;
  if (typeof ctx.isRemoteClient === 'boolean') return ctx.isRemoteClient;
  if (typeof ctx.isLocalhost === 'boolean') return !ctx.isLocalhost;
  return true;
}

/**
 * Normalizes caller locality flags from an auth or tool context into explicit booleans.
 *
 * @param {RemoteExposureContext | null | undefined} auth
 * @returns {{ isRemoteClient: boolean, isLocalhost: boolean }}
 */
export function normalizeCallerFlags(auth) {
  return {
    isRemoteClient: Boolean(auth?.isRemoteClient ?? auth?.isLocalhost === false),
    isLocalhost: auth?.isLocalhost !== false && !auth?.isRemoteClient,
  };
}

/**
 * Evaluates whether a target (mount, DB connection, connector, workflow, SSH host)
 * is visible and callable by the current caller under the Local vs Remote AI gate.
 *
 * @param {{ allowRemoteMcp?: boolean } | null | undefined} target
 * @param {RemoteExposureContext | null | undefined} ctx
 * @param {{ enforceRemoteTargetOptIn?: boolean, defaultAllow?: boolean }} [options]
 * @returns {boolean}
 */
export function isTargetAllowedForCaller(target, ctx, options = {}) {
  if (options.enforceRemoteTargetOptIn === false) return true;
  if (!isRemoteCallerContext(ctx)) return true;
  if (!target || typeof target !== 'object') return false;
  if (typeof target.allowRemoteMcp === 'boolean') return target.allowRemoteMcp;
  return Boolean(options.defaultAllow);
}
