// @ts-check
import os from 'node:os';
import path from 'node:path';
import { PACKAGE_VERSION } from './version.js';

/**
 * Immutable process-lifetime runtime and host metadata cached once at startup.
 * Dynamic values (free memory, CPU utilisation, network interfaces, installed tools)
 * intentionally remain live and are NOT cached here.
 */

export const NODE_VERSION = process.version;
export const OS_PLATFORM = os.platform();
export const OS_ARCH = os.arch();
export const OS_RELEASE = os.release();
export const OS_HOSTNAME = os.hostname().trim();
export const OS_HOSTNAME_LOWER = OS_HOSTNAME.toLowerCase();
export const OS_TOTAL_MEM_BYTES = Math.max(0, Number(os.totalmem()) || 0);
export const OS_CPU_COUNT = Math.max(1, os.cpus().length);
export const HOME_DIR = os.homedir();
export const DEFAULT_DATA_DIR = path.resolve(path.join(HOME_DIR, '.local-mcp'));

/**
 * Frozen snapshot of immutable process-lifetime runtime metadata.
 */
export const RUNTIME_INFO = Object.freeze({
  version: PACKAGE_VERSION,
  nodeVersion: NODE_VERSION,
  osPlatform: OS_PLATFORM,
  osArch: OS_ARCH,
  osRelease: OS_RELEASE,
  hostname: OS_HOSTNAME,
  totalMemBytes: OS_TOTAL_MEM_BYTES,
  cpuCount: OS_CPU_COUNT,
  homeDir: HOME_DIR,
  defaultDataDir: DEFAULT_DATA_DIR,
});

/**
 * Returns the frozen startup-cached runtime metadata snapshot.
 *
 * @returns {typeof RUNTIME_INFO}
 */
export function getRuntimeInfo() {
  return RUNTIME_INFO;
}

/**
 * Returns the startup-cached default Local MCP data directory (`~/.local-mcp`).
 *
 * @returns {string}
 */
export function getDefaultDataDir() {
  return DEFAULT_DATA_DIR;
}
