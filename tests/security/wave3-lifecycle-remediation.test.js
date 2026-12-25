// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { WorkflowStore } from '../../src/local-automation/workflow-store.js';
import { AuditStore, inferService } from '../../src/shared/audit-store.js';
import { defaultProfileDirForEngine, parseConfig } from '../../src/shared/config.js';
import { resolveGcloudBinaryWin32 } from '../../src/shared/llm-providers.js';

describe('Wave 3 audit remediation — orchestrator lifecycle, audit store, config & gcloud', () => {
  it('WorkflowStore resolves auditStore lazily via getAuditStore after construction', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-w3-wf-'));
    try {
      /** @type {AuditStore | null} */
      let lateStore = null;
      const wfStore = new WorkflowStore({
        dataDir: tmpDir,
        getAuditStore: () => lateStore,
      });

      lateStore = new AuditStore(path.join(tmpDir, 'audit.db'));

      wfStore.recordRun({
        runId: 'run-lazy-1',
        workflowId: 'wf-lazy',
        workflowName: 'Lazy Test',
        trigger: 'manual',
        status: 'completed',
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 12,
        steps: {},
        error: null,
      });

      const runs = wfStore.listRuns({ workflowId: 'wf-lazy', limit: 5 });
      assert.equal(runs.length, 1);
      assert.equal(runs[0].runId, 'run-lazy-1');
      lateStore.close();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('AuditStore escapes LIKE wildcards in filter.tool and inferService recognizes unprefixed folder tools', async () => {
    assert.equal(inferService('read_file', '/mcp'), 'folder');
    assert.equal(inferService('git_status', '/mcp'), 'folder');
    assert.equal(inferService('batch_edit', '/mcp'), 'folder');
    assert.equal(inferService('semantic_search', '/mcp'), 'folder');
    assert.equal(inferService('pdf_fill_form', '/mcp'), 'folder');

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-w3-audit-'));
    try {
      const store = new AuditStore(path.join(tmpDir, 'audit.db'));
      store.insert({
        id: 1,
        timestamp: new Date().toISOString(),
        clientIp: '127.0.0.1',
        transport: 'streamable-http',
        httpMethod: 'POST',
        path: '/mcp',
        statusCode: 200,
        outcome: 'allowed',
        rpcMethod: 'tools/call',
        toolName: 'read_file',
        argsSummary: '',
        note: '',
        durationMs: 5,
      });
      store.insert({
        id: 2,
        timestamp: new Date().toISOString(),
        clientIp: '127.0.0.1',
        transport: 'streamable-http',
        httpMethod: 'POST',
        path: '/mcp',
        statusCode: 200,
        outcome: 'allowed',
        rpcMethod: 'tools/call',
        toolName: 'readXfile',
        argsSummary: '',
        note: '',
        durationMs: 5,
      });
      // Underscore in filter.tool must be treated literally, not as a single-char wildcard
      const res = store.query({ tool: 'read_file' });
      assert.equal(res.entries.length, 1);
      assert.equal(res.entries[0].toolName, 'read_file');
      assert.equal(res.entries[0].service, 'folder');

      // Percent sign must not match arbitrary tool names
      const pctRes = store.query({ tool: '%' });
      assert.equal(pctRes.entries.length, 0);
      store.close();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('parseConfig --data-dir preserves browserEngine profile directory naming', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-w3-cfg-'));
    try {
      await writeFile(path.join(tmpDir, 'config.json'), JSON.stringify({ browserEngine: 'msedge' }), 'utf8');
      const cfg = parseConfig(['--data-dir', tmpDir], {});
      assert.equal(cfg.profileDir, defaultProfileDirForEngine(tmpDir, 'msedge'));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('resolveGcloudBinaryWin32 skips relative/empty PATH entries and returns null when absent', () => {
    assert.equal(resolveGcloudBinaryWin32('.;relative\\dir;;'), null);
    assert.equal(resolveGcloudBinaryWin32('C:\\DefinitelyMissingGcloudDir_12345'), null);
  });
});
