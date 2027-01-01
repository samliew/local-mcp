// @ts-check
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { LocalAgentsService } from '../../src/local-agents/service.js';
import { LocalAutomationService } from '../../src/local-automation/service.js';
import { LocalConnectorService } from '../../src/local-connector/service.js';
import { LocalDbService } from '../../src/local-db/service.js';
import { LocalDesktopService } from '../../src/local-desktop/service.js';
import { LocalDownloadService } from '../../src/local-download/service.js';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { LocalSshService } from '../../src/local-ssh/service.js';
import { LocalTerminalService } from '../../src/local-terminal/service.js';
import { API_ENDPOINTS } from '../../src/shared/api-docs-catalog.js';
import { createTempDir } from '../helpers/test-utils.js';

/**
 * Extracts `key: '<cat>'` category keys passed to `renderToolTogglesHtml` in a service's `dashboard-view.js`.
 *
 * @param {string} viewRelPath
 * @returns {Set<string>}
 */
function extractDeclaredToolCategories(viewRelPath) {
  const src = readFileSync(path.resolve(viewRelPath), 'utf8');
  const callIdx = src.indexOf('renderToolTogglesHtml(');
  assert.ok(callIdx !== -1, `${viewRelPath} must call renderToolTogglesHtml()`);
  const cats = new Set();
  for (const m of src.matchAll(/renderToolTogglesHtml\(/g)) {
    const snippet = src.slice(m.index ?? 0, (m.index ?? 0) + 1200);
    for (const km of snippet.matchAll(/key:\s*['"]([a-z0-9_-]+)['"]/g)) {
      cats.add(km[1]);
    }
  }
  const groupsIdx = src.indexOf('toolGroupsMeta');
  if (groupsIdx !== -1) {
    const snippet = src.slice(groupsIdx, groupsIdx + 600);
    for (const km of snippet.matchAll(/key:\s*['"]([a-z0-9_-]+)['"]/g)) {
      cats.add(km[1]);
    }
  }
  return cats;
}

describe('dashboard tool category coverage and API docs parity', () => {
  it('every service dashboard-view.js covers 100% of its registered MCP tool categories', async (t) => {
    const tmp = await createTempDir('lmcp-tool-cats-', t);
    const services = [
      { id: 'folder', view: 'src/local-folder/dashboard-view.js', svc: new LocalFolderService({ initialMounts: [] }) },
      { id: 'terminal', view: 'src/local-terminal/dashboard-view.js', svc: new LocalTerminalService({}) },
      { id: 'ssh', view: 'src/local-ssh/dashboard-view.js', svc: new LocalSshService({}) },
      { id: 'db', view: 'src/local-db/dashboard-view.js', svc: new LocalDbService({}) },
      { id: 'connector', view: 'src/local-connector/dashboard-view.js', svc: new LocalConnectorService({}) },
      { id: 'desktop', view: 'src/local-desktop/dashboard-view.js', svc: new LocalDesktopService({}) },
      { id: 'download', view: 'src/local-download/dashboard-view.js', svc: new LocalDownloadService({}) },
      {
        id: 'automation',
        view: 'src/local-automation/dashboard-view.js',
        svc: new LocalAutomationService({ dataDir: tmp }),
      },
      { id: 'agents', view: 'src/local-agents/dashboard-view.js', svc: new LocalAgentsService({ dataDir: tmp }) },
    ];

    for (const entry of services) {
      const declared = extractDeclaredToolCategories(entry.view);
      /** @type {Set<string>} */
      const registered = new Set();
      for (const tool of entry.svc._tools.values()) {
        if (tool.category) registered.add(tool.category);
      }
      for (const cat of registered) {
        assert.ok(
          declared.has(cat),
          `Service "${entry.id}" registered tool category "${cat}" is missing from renderToolTogglesHtml() in ${entry.view} (declared: ${[...declared].join(', ')})`
        );
      }
    }
  });

  it('documents POST /api/agents/settings in API_ENDPOINTS', () => {
    const found = API_ENDPOINTS.some((entry) => entry.method === 'POST' && entry.path === '/api/agents/settings');
    assert.equal(found, true, 'POST /api/agents/settings must be documented in API_ENDPOINTS');
  });
});
