// @ts-check
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_COMPACT_HIDDEN_PREFIXES,
  McpServiceBase,
  VALID_TOOLSET_PROFILES,
} from '../../src/shared/mcp-service-base.js';

function createService(extraOptions = {}) {
  const service = new McpServiceBase({
    id: 'test-service',
    name: 'Test Service',
    description: 'Unit test service for toolsetProfile',
    routePrefix: '/test',
    scopes: ['test:read', 'test:write'],
    ...extraOptions,
  });

  const tools = [
    { name: 'core_list', category: 'read', requiredScope: 'test:read' },
    { name: 'remote_desktop_connect', category: 'write', requiredScope: 'test:write' },
    { name: 'pdf_extract_text', category: 'read', requiredScope: 'test:read' },
    { name: 'git_status', category: 'read', requiredScope: 'test:read' },
    { name: 'folder_open_panel', category: 'read', requiredScope: 'test:read' },
    { name: 'db_app_query', category: 'read', requiredScope: 'test:read' },
    { name: 'git_diff_essential', category: 'read', requiredScope: 'test:read', compactIncluded: true },
    { name: 'experimental_batch', category: 'experimental', requiredScope: 'test:write' },
  ];

  for (const t of tools) {
    service.registerTool({
      ...t,
      description: `Tool ${t.name}`,
      inputSchema: { type: 'object', properties: {} },
      handler: async () => ({ ok: true }),
    });
  }

  return service;
}

describe('McpServiceBase toolsetProfile', () => {
  it('defaults to full profile and exposes all registered tools', () => {
    assert.deepEqual([...VALID_TOOLSET_PROFILES], ['full', 'compact']);
    assert.deepEqual([...DEFAULT_COMPACT_HIDDEN_PREFIXES], ['remote_desktop_', 'pdf_', 'git_']);

    const service = createService();
    assert.equal(service.toolsetProfile, 'full');
    assert.equal(service.getStatus().details?.toolsetProfile, 'full');
    const names = service.listActiveTools().map((t) => t.name);
    assert.equal(names.length, 8);
  });

  it('hides compact-excluded prefixes, UI panel tools, and configured categories in compact profile while keeping compactIncluded tools', () => {
    const service = createService({
      toolsetProfile: 'compact',
      compactHiddenCategories: ['experimental'],
    });
    assert.equal(service.toolsetProfile, 'compact');
    assert.equal(service.getStatus().details?.toolsetProfile, 'compact');

    const names = service.listActiveTools().map((t) => t.name);
    assert.deepEqual(names, ['core_list', 'git_diff_essential']);
  });

  it('toggles profile live via setToolsetProfile() and broadcasts tools/list_changed only on change', () => {
    const service = createService();
    let notifications = 0;
    service.notifyToolsListChanged = () => {
      notifications += 1;
    };

    service.setToolsetProfile('full');
    assert.equal(notifications, 0);

    service.setToolsetProfile('compact');
    assert.equal(notifications, 1);
    assert.equal(service.toolsetProfile, 'compact');
    assert.deepEqual(
      service.listActiveTools().map((t) => t.name),
      ['core_list', 'experimental_batch', 'git_diff_essential']
    );

    service.setToolsetProfile('compact');
    assert.equal(notifications, 1);

    service.setToolsetProfile('full');
    assert.equal(notifications, 2);
    assert.equal(service.listActiveTools().length, 8);
  });

  it('throws on invalid toolsetProfile values', () => {
    const service = createService();
    assert.throws(() => {
      // @ts-expect-error testing invalid runtime value
      service.setToolsetProfile('minimal');
    }, /Invalid toolsetProfile/);
  });

  it('UI-C1: SettingsStore persists toolsetProfile for all 10 services and persists agents settings', async (t) => {
    const { SettingsStore, normalizeToolsetProfile } = await import('../../src/shared/settings-store.js');
    const { createTempDir } = await import('../helpers/test-utils.js');
    const { rm } = await import('node:fs/promises');
    assert.equal(normalizeToolsetProfile('compact'), 'compact');
    assert.equal(normalizeToolsetProfile('full'), 'full');
    assert.equal(normalizeToolsetProfile('bogus', 'compact'), 'compact');
    assert.equal(normalizeToolsetProfile('bogus'), 'full');

    const tmpDir = await createTempDir('lmcp-toolset-profile-', t);
    try {
      const store = new SettingsStore(path.join(tmpDir, 'config.json'));
      await store.load();
      const svcIds = [
        'browser',
        'folder',
        'terminal',
        'desktop',
        'download',
        'connector',
        'db',
        'automation',
        'ssh',
        'agents',
      ];
      /** @type {Record<string, Record<string, unknown>>} */
      const servicesPatch = {};
      for (const id of svcIds) {
        servicesPatch[id] = { toolsetProfile: 'compact' };
      }
      servicesPatch.agents = {
        ...servicesPatch.agents,
        enabled: true,
        readOnly: true,
        enableOpenApi: true,
        allowRepoProfiles: true,
        maxConcurrentRuns: 4,
        disabledTools: ['agent_cancel'],
      };

      await store.update(/** @type {any} */ ({ services: servicesPatch }));
      const reloadedStore = new SettingsStore(path.join(tmpDir, 'config.json'));
      const reloaded = await reloadedStore.load();
      for (const id of svcIds) {
        assert.equal(
          /** @type {any} */ (reloaded.services)[id].toolsetProfile,
          'compact',
          `expected services.${id}.toolsetProfile to persist as compact`
        );
      }
      assert.equal(reloaded.services.agents?.enabled, true);
      assert.equal(reloaded.services.agents?.readOnly, true);
      assert.equal(reloaded.services.agents?.enableOpenApi, true);
      assert.equal(reloaded.services.agents?.allowRepoProfiles, true);
      assert.equal(reloaded.services.agents?.maxConcurrentRuns, 4);
      assert.deepEqual(reloaded.services.agents?.disabledTools, ['agent_cancel']);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
