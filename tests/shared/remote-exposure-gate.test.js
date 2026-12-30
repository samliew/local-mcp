// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { LocalAutomationService } from '../../src/local-automation/service.js';
import { LocalConnectorService } from '../../src/local-connector/service.js';
import { LocalDbService } from '../../src/local-db/service.js';
import { LocalFolderService } from '../../src/local-folder/service.js';
import { AuditLog } from '../../src/shared/audit-log.js';
import {
  isRemoteCallerContext,
  isRemoteRequest,
  isTargetAllowedForCaller,
  normalizeCallerFlags,
} from '../../src/shared/remote-exposure.js';

describe('Phase 1 — Separate Local vs Remote AI Exposure Gate', () => {
  it('classifies direct loopback vs tunneled/forwarded HTTP requests accurately', () => {
    assert.equal(
      isRemoteRequest({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:8931' },
      }),
      false
    );
    assert.equal(
      isRemoteRequest({
        socket: { remoteAddress: '::1' },
        headers: { host: 'localhost:8931' },
      }),
      false
    );
    assert.equal(
      isRemoteRequest({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:8931', 'cf-connecting-ip': '203.0.113.10' },
      }),
      true
    );
    assert.equal(
      isRemoteRequest({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:8931', 'tailscale-user-login': 'sam@example.com' },
      }),
      true
    );
    assert.equal(
      isRemoteRequest({
        socket: { remoteAddress: '127.0.0.1' },
        headers: { host: '127.0.0.1:8931', 'x-forwarded-for': '198.51.100.5' },
      }),
      true
    );
    assert.equal(
      isRemoteRequest({
        socket: { remoteAddress: '192.168.1.50' },
        headers: { host: '192.168.1.10:8931' },
      }),
      true
    );
  });

  it('evaluates caller context and target opt-in rules consistently', () => {
    assert.equal(isRemoteCallerContext(undefined), true);
    assert.equal(isRemoteCallerContext({}), true);
    assert.equal(isRemoteCallerContext({ isLocalhost: true }), false);
    assert.equal(isRemoteCallerContext({ isLocalhost: false }), true);
    assert.equal(isRemoteCallerContext({ isRemoteClient: true }), true);
    assert.equal(isRemoteCallerContext({ isRemoteClient: false, isLocalhost: false }), false);

    assert.deepEqual(normalizeCallerFlags(undefined), { isRemoteClient: false, isLocalhost: true });
    assert.deepEqual(normalizeCallerFlags({ isLocalhost: true }), { isRemoteClient: false, isLocalhost: true });
    assert.deepEqual(normalizeCallerFlags({ isLocalhost: false }), { isRemoteClient: true, isLocalhost: false });
    assert.deepEqual(normalizeCallerFlags({ isRemoteClient: true }), { isRemoteClient: true, isLocalhost: false });
    assert.deepEqual(normalizeCallerFlags({ isRemoteClient: true, isLocalhost: true }), {
      isRemoteClient: true,
      isLocalhost: false,
    });
    assert.deepEqual(normalizeCallerFlags({ isRemoteClient: false, isLocalhost: false }), {
      isRemoteClient: false,
      isLocalhost: false,
    });

    assert.equal(isTargetAllowedForCaller({ allowRemoteMcp: false }, { isRemoteClient: false }), true);
    assert.equal(isTargetAllowedForCaller({ allowRemoteMcp: false }, { isRemoteClient: true }), false);
    assert.equal(isTargetAllowedForCaller({ allowRemoteMcp: true }, { isRemoteClient: true }), true);
    assert.equal(
      isTargetAllowedForCaller(
        { allowRemoteMcp: false },
        { isRemoteClient: true },
        { enforceRemoteTargetOptIn: false }
      ),
      true
    );
  });

  it('hides local-only folder mounts from remote clients and blocks direct read_file access', async () => {
    const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lmcp-remote-folder-')));
    const pubDir = path.join(tmp, 'public-docs');
    const privDir = path.join(tmp, 'private-vault');
    const defaultDir = path.join(tmp, 'default-local');
    await fs.mkdir(pubDir, { recursive: true });
    await fs.mkdir(privDir, { recursive: true });
    await fs.mkdir(defaultDir, { recursive: true });
    await fs.writeFile(path.join(pubDir, 'hello.txt'), 'public ok', 'utf8');
    await fs.writeFile(path.join(privDir, 'secret.txt'), 'private data', 'utf8');
    await fs.writeFile(path.join(defaultDir, 'local.txt'), 'default local', 'utf8');

    try {
      const auditLog = new AuditLog({ maxEntries: 50 });
      const svc = new LocalFolderService({
        enabled: true,
        auditLog,
      });
      svc.mounts.addMount(pubDir, { readOnly: false, allowRemoteMcp: true });
      svc.mounts.addMount(privDir, { readOnly: false, allowRemoteMcp: false });
      svc.mounts.addMount(defaultDir, { readOnly: false });

      const localList = /** @type {any} */ (
        await svc.callTool('list_mounts', {}, { scopes: ['folder:read'], isLocalhost: true, isRemoteClient: false })
      );
      assert.equal(localList.mounts.length, 3);

      const remoteList = /** @type {any} */ (
        await svc.callTool('list_mounts', {}, { scopes: ['folder:read'], isLocalhost: false, isRemoteClient: true })
      );
      assert.equal(remoteList.mounts.length, 1);
      assert.equal(remoteList.mounts[0].name, 'public-docs');

      // Remote client can read public-docs
      const pubRead = /** @type {any} */ (
        await svc.callTool(
          'read_file',
          { path: 'public-docs/hello.txt' },
          { scopes: ['folder:read'], isLocalhost: false, isRemoteClient: true }
        )
      );
      assert.match(String(pubRead.content), /public ok/);

      // Remote client gets uniform denial on private-vault and unknown mount
      await assert.rejects(
        () =>
          svc.callTool(
            'read_file',
            { path: 'private-vault/secret.txt' },
            { scopes: ['folder:read'], isLocalhost: false, isRemoteClient: true }
          ),
        /not available to remote/i
      );
      await assert.rejects(
        () =>
          svc.callTool(
            'read_file',
            { path: 'nonexistent-mount/secret.txt' },
            { scopes: ['folder:read'], isLocalhost: false, isRemoteClient: true }
          ),
        /not available to remote/i
      );

      // Local client can still read private-vault
      const privRead = /** @type {any} */ (
        await svc.callTool(
          'read_file',
          { path: 'private-vault/secret.txt' },
          { scopes: ['folder:read'], isLocalhost: true, isRemoteClient: false }
        )
      );
      assert.match(String(privRead.content), /private data/);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('filters local-only DB connections from remote clients and blocks direct access', async () => {
    const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lmcp-remote-db-')));
    const dbFile1 = path.join(tmp, 'local.sqlite');
    const dbFile2 = path.join(tmp, 'remote.sqlite');
    await fs.writeFile(dbFile1, '');
    await fs.writeFile(dbFile2, '');

    try {
      const svc = new LocalDbService({
        enabled: true,
        getDbSettings: () => ({
          enabled: true,
          trayEnabled: false,
          readOnly: false,
          disabledTools: [],
          enableOpenApi: false,
          defaultMaxRows: 200,
          defaultTimeoutMs: 10_000,
          connections: [
            {
              id: 'local-only-db',
              name: 'Local Only DB',
              driver: 'sqlite',
              enabled: true,
              filePath: dbFile1,
              host: '',
              port: 0,
              database: '',
              username: '',
              ssl: false,
              allowWrites: false,
              allowRemoteMcp: false,
              allowMountedFiles: false,
              maxRows: 100,
              timeoutMs: 5000,
              blockedTables: [],
              blockedKeyPrefixes: [],
              redactedColumns: [],
              secrets: {},
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
            {
              id: 'remote-ok-db',
              name: 'Remote OK DB',
              driver: 'sqlite',
              enabled: true,
              filePath: dbFile2,
              host: '',
              port: 0,
              database: '',
              username: '',
              ssl: false,
              allowWrites: false,
              allowRemoteMcp: true,
              allowMountedFiles: false,
              maxRows: 100,
              timeoutMs: 5000,
              blockedTables: [],
              blockedKeyPrefixes: [],
              redactedColumns: [],
              secrets: {},
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
            },
          ],
        }),
      });

      const localList = /** @type {any} */ (
        await svc.callTool('db_list_connections', {}, { scopes: ['db:read'], isLocalhost: true, isRemoteClient: false })
      );
      assert.equal(localList.count, 2);

      const remoteList = /** @type {any} */ (
        await svc.callTool('db_list_connections', {}, { scopes: ['db:read'], isLocalhost: false, isRemoteClient: true })
      );
      assert.equal(remoteList.count, 1);
      assert.equal(remoteList.connections[0].id, 'remote-ok-db');

      await assert.rejects(
        () =>
          svc.callTool(
            'db_test_connection',
            { connectionId: 'local-only-db' },
            { scopes: ['db:read'], isLocalhost: false, isRemoteClient: true }
          ),
        /not available to remote/i
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('filters local-only Connector targets from remote clients', async () => {
    const svc = new LocalConnectorService({
      enabled: true,
      getConnectorSettings: () => ({
        enabled: true,
        trayEnabled: false,
        readOnly: false,
        disabledTools: [],
        enableOpenApi: false,
        maxResponseBytes: 512_000,
        timeoutMs: 15_000,
        defaultRateLimitPerMin: 60,
        taskAgent: {
          enabled: false,
          fallbackEnabled: false,
          maxSteps: 10,
          timeoutMs: 60_000,
          llmTimeoutMs: 30_000,
          visionFallback: false,
          localFallbackOrder: [],
          cloudFallbackOrder: [],
        },
        connections: [
          {
            id: 'local-api',
            name: 'Local API',
            kind: 'rest',
            enabled: true,
            baseUrl: 'https://api.example.com',
            auth: { type: 'none' },
            defaultHeaders: {},
            pathAllowlist: [],
            readOnly: true,
            allowRemoteMcp: false,
            requireApproval: 'off',
            rateLimitPerMin: 60,
            presetId: '',
            actions: [],
            secrets: {},
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 'remote-api',
            name: 'Remote API',
            kind: 'rest',
            enabled: true,
            baseUrl: 'https://api.example.org',
            auth: { type: 'none' },
            defaultHeaders: {},
            pathAllowlist: [],
            readOnly: true,
            allowRemoteMcp: true,
            requireApproval: 'off',
            rateLimitPerMin: 60,
            presetId: '',
            actions: [],
            secrets: {},
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
        ],
      }),
    });

    const localRes = /** @type {any} */ (
      await svc.callTool(
        'connections_list',
        {},
        { scopes: ['connector:read'], isLocalhost: true, isRemoteClient: false }
      )
    );
    assert.equal(localRes.count, 2);

    const remoteRes = /** @type {any} */ (
      await svc.callTool(
        'connections_list',
        {},
        { scopes: ['connector:read'], isLocalhost: false, isRemoteClient: true }
      )
    );
    assert.equal(remoteRes.count, 1);
    assert.equal(remoteRes.connections[0].id, 'remote-api');

    await assert.rejects(
      () =>
        svc.callTool(
          'connection_get',
          { id: 'local-api' },
          { scopes: ['connector:read'], isLocalhost: false, isRemoteClient: true }
        ),
      /not available to remote/i
    );
  });

  it('hides local-only automation workflows and macro_* tools from remote clients', async () => {
    const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'lmcp-remote-auto-')));
    try {
      const svc = new LocalAutomationService({
        enabled: true,
        dataDir: tmp,
      });
      svc.getWorkflowStore().upsert({
        id: 'local_macro',
        name: 'Local Only Macro',
        enabled: true,
        exposeAsTool: true,
        allowRemoteMcp: false,
        steps: [{ id: 's1', service: 'folder', tool: 'list_mounts', args: {} }],
      });
      svc.getWorkflowStore().upsert({
        id: 'remote_macro',
        name: 'Remote Allowed Macro',
        enabled: true,
        exposeAsTool: true,
        allowRemoteMcp: true,
        steps: [{ id: 's1', service: 'folder', tool: 'list_mounts', args: {} }],
      });
      svc.syncMacroTools();

      const localTools = svc.listActiveTools(['automation:read', 'automation:write'], {
        isLocalhost: true,
        isRemoteClient: false,
      });
      assert.ok(localTools.some((t) => t.name === 'macro_local_macro'));
      assert.ok(localTools.some((t) => t.name === 'macro_remote_macro'));

      const remoteTools = svc.listActiveTools(['automation:read', 'automation:write'], {
        isLocalhost: false,
        isRemoteClient: true,
      });
      assert.ok(!remoteTools.some((t) => t.name === 'macro_local_macro'));
      assert.ok(remoteTools.some((t) => t.name === 'macro_remote_macro'));

      await assert.rejects(
        () =>
          svc.callTool(
            'automation_workflow_dry_run',
            { id: 'local_macro' },
            { scopes: ['automation:read'], isLocalhost: false, isRemoteClient: true }
          ),
        /not available to remote/i
      );
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
