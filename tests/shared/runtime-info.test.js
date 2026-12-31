// @ts-check
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { renderDashboardFooterHtml } from '../../src/shared/dashboard-shell.js';
import {
  DEFAULT_DATA_DIR,
  getDefaultDataDir,
  getRuntimeInfo,
  HOME_DIR,
  NODE_VERSION,
  OS_ARCH,
  OS_CPU_COUNT,
  OS_HOSTNAME,
  OS_HOSTNAME_LOWER,
  OS_PLATFORM,
  OS_RELEASE,
  OS_TOTAL_MEM_BYTES,
  RUNTIME_INFO,
} from '../../src/shared/runtime-info.js';
import { PACKAGE_VERSION } from '../../src/shared/version.js';

describe('runtime-info startup cache', () => {
  it('caches immutable runtime and OS metadata once at startup', () => {
    assert.equal(Object.isFrozen(RUNTIME_INFO), true);
    assert.equal(getRuntimeInfo(), RUNTIME_INFO);
    assert.equal(RUNTIME_INFO.version, PACKAGE_VERSION);
    assert.equal(RUNTIME_INFO.nodeVersion, NODE_VERSION);
    assert.equal(NODE_VERSION, process.version);
    assert.equal(OS_PLATFORM, os.platform());
    assert.equal(OS_ARCH, os.arch());
    assert.equal(OS_RELEASE, os.release());
    assert.equal(OS_HOSTNAME, os.hostname().trim());
    assert.equal(OS_HOSTNAME_LOWER, os.hostname().trim().toLowerCase());
    assert.equal(OS_TOTAL_MEM_BYTES, Math.max(0, Number(os.totalmem()) || 0));
    assert.ok(OS_CPU_COUNT >= 1);
    assert.equal(HOME_DIR, os.homedir());
    assert.equal(DEFAULT_DATA_DIR, path.resolve(path.join(os.homedir(), '.local-mcp')));
    assert.equal(getDefaultDataDir(), DEFAULT_DATA_DIR);
  });

  it('returns cached default footer HTML when no custom version is passed', () => {
    const first = renderDashboardFooterHtml();
    const second = renderDashboardFooterHtml({});
    assert.equal(first, second);
    assert.ok(first.includes(`Local MCP v${PACKAGE_VERSION}`));
    const custom = renderDashboardFooterHtml({ version: '9.0.0' });
    assert.notEqual(custom, first);
    assert.ok(custom.includes('Local MCP v9.0.0'));
  });
});
