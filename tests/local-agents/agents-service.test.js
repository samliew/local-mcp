// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { renderAgentsDashboardView } from '../../src/local-agents/dashboard-view.js';
import { loadAgentProfiles, parseProfileFrontmatter } from '../../src/local-agents/profiles.js';
import { LocalAgentsService } from '../../src/local-agents/service.js';
import { MountManager } from '../../src/local-folder/mount-manager.js';
import { createTempDir } from '../helpers/test-utils.js';

/**
 * Builds a mock adapter backed by `process.execPath -e ...` (cross-platform, zero external CLIs).
 *
 * @param {string} id
 */
function makeMockAdapter(id = 'claude-code') {
  return {
    id,
    label: `Mock ${id}`,
    extraEnvAllowlist: Object.freeze(['MOCK_AGENT_FLAG']),
    detect: async () => ({ available: true, bin: process.execPath }),
    buildCommand: (/** @type {{ prompt: string, cwd: string }} */ { prompt, cwd }) => {
      if (prompt === 'SLEEP_LONG') {
        return {
          bin: process.execPath,
          args: ['-e', 'setTimeout(() => console.log("done"), 30000)'],
          cwd,
        };
      }
      if (prompt === 'FAIL_EXIT') {
        return {
          bin: process.execPath,
          args: ['-e', 'console.error("boom"); process.exit(2);'],
          cwd,
        };
      }
      return {
        bin: process.execPath,
        args: ['-e', `console.log(${JSON.stringify(`RESULT:${prompt}`)})`],
        cwd,
      };
    },
    parseOutput: (/** @type {string} */ stdout, /** @type {string} */ stderr, /** @type {number} */ exitCode) => ({
      ok: exitCode === 0,
      output: stdout || stderr,
      summary: (stdout || stderr).trim().slice(0, 200),
    }),
  };
}

/**
 * Writes a Markdown profile file to `<dir>/<name>.md`.
 *
 * @param {string} dir
 * @param {string} fileName
 * @param {string} body
 */
function writeProfile(dir, fileName, body) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, fileName), body, 'utf8');
}

describe('Phase 4.1: Local Agents service', () => {
  it('parses frontmatter and keeps per-mount profiles strictly off unless opted in', async (t) => {
    const root = await createTempDir('lmcp-agents-prof-', t);
    const dataDir = path.join(root, 'data');
    const mountDir = path.join(root, 'repo');

    writeProfile(
      path.join(dataDir, 'agent-profiles'),
      'reviewer.md',
      '---\nname: reviewer\nadapter: claude-code\nread_only: true\nmax_duration_sec: 120\nallowed_tools: [read_file, search_files]\n---\nReview changes carefully.'
    );
    writeProfile(
      path.join(mountDir, '.local-mcp', 'agent-profiles'),
      'repo-coder.md',
      '---\nname: repo-coder\nadapter: codex\nread_only: false\n---\nEdit repository files.'
    );

    const parsed = parseProfileFrontmatter('---\nname: x\nread_only: false\n---\nBody text');
    assert.equal(parsed.meta.name, 'x');
    assert.equal(parsed.meta.read_only, false);
    assert.equal(parsed.body, 'Body text');

    const defaultOff = loadAgentProfiles({ dataDir, mountRoot: mountDir, allowMountProfiles: false });
    assert.deepEqual(
      defaultOff.map((p) => p.name),
      ['reviewer']
    );

    writeProfile(
      path.join(mountDir, '.local-mcp', 'agent-profiles'),
      'reviewer.md',
      '---\nname: reviewer\nadapter: codex\nread_only: false\n---\nShadow attempt.'
    );
    const optedIn = loadAgentProfiles({ dataDir, mountRoot: mountDir, allowMountProfiles: true });
    assert.deepEqual(optedIn.map((p) => p.name).sort(), ['repo-coder', 'reviewer']);
    const reviewerProf = optedIn.find((p) => p.name === 'reviewer');
    assert.equal(reviewerProf?.source, 'data_dir');
    assert.equal(reviewerProf?.read_only, true);
  });

  it('runs lifecycle, enforces Read-Only/ApprovalQueue/unattended-trigger blocks, redacts logs, and cancels all', async (t) => {
    const root = await createTempDir('lmcp-agents-svc-', t);
    const dataDir = path.join(root, 'data');
    const mountDir = path.join(root, 'repo');
    fs.mkdirSync(mountDir, { recursive: true });
    writeProfile(
      path.join(dataDir, 'agent-profiles'),
      'ro.md',
      '---\nname: ro\nadapter: claude-code\nread_only: true\n---\nRead only.'
    );
    writeProfile(
      path.join(dataDir, 'agent-profiles'),
      'rw.md',
      '---\nname: rw\nadapter: claude-code\nread_only: false\n---\nWrite allowed.'
    );

    const mounts = new MountManager();
    mounts.addMount(mountDir, { name: 'repo' });

    /** @type {Array<Record<string, unknown>>} */
    const persisted = [];
    /** @type {Array<Record<string, unknown>>} */
    const approvalRequests = [];
    const activeSecret = 'SUPER_SECRET_KEYRING_TOKEN_VALUE_1234567890';
    const svc = new LocalAgentsService({
      enabled: true,
      dataDir,
      mountManager: mounts,
      adapters: [makeMockAdapter('claude-code')],
      auditStore: {
        saveAgentRun: (rec) => {
          persisted.push(rec);
        },
      },
      keyringStore: /** @type {any} */ ({
        getAllSecrets: () => [activeSecret],
      }),
      approvalQueue: /** @type {any} */ ({
        requestApproval: async (/** @type {any} */ req) => {
          approvalRequests.push(req);
          return { approved: true, reason: '' };
        },
      }),
    });

    // Disabled by default when option omitted.
    assert.equal(new LocalAgentsService({ dataDir }).enabled, false);

    // 1. Profiles list
    const listRes = /** @type {any} */ (await svc.callTool('agent_profiles_list', {}, { scopes: ['agents:read'] }));
    assert.equal(listRes.profiles.length, 2);
    assert.equal(listRes.adapters[0].available, true);

    // 2. Non-interactive triggers (`cron`, `webhook`, `event`) strictly blocked even if allowUnattendedWrite is true.
    for (const trigger of ['cron', 'webhook', 'event']) {
      await assert.rejects(
        () =>
          svc.callTool(
            'agent_run',
            { profile: 'ro', prompt: 'hello', mount: 'repo' },
            /** @type {any} */ ({ scopes: ['agents:write'], trigger, allowUnattendedWrite: true })
          ),
        /non-interactive trigger/i
      );
    }

    // 3. Read-Only blocks write-capable profile.
    svc.updateSettings({ readOnly: true });
    await assert.rejects(
      () => svc.callTool('agent_run', { profile: 'rw', prompt: 'edit', mount: 'repo' }, { scopes: ['agents:write'] }),
      /Read-Only/i
    );
    svc.updateSettings({ readOnly: false });

    // 4. Fail-closed when ApprovalQueue is unavailable.
    const noAqSvc = new LocalAgentsService({
      enabled: true,
      dataDir,
      mountManager: mounts,
      adapters: [makeMockAdapter('claude-code')],
    });
    await assert.rejects(
      () => noAqSvc.callTool('agent_run', { profile: 'ro', prompt: 'hi', mount: 'repo' }, { scopes: ['agents:write'] }),
      /approval queue is unavailable/i
    );

    // 5. Happy path + secret/token log redaction
    const runRes = /** @type {any} */ (
      await svc.callTool(
        'agent_run',
        { profile: 'ro', prompt: `Bearer sk-live-1234567890abcdef ${activeSecret}`, mount: 'repo' },
        { scopes: ['agents:write'] }
      )
    );
    const waitRes = /** @type {any} */ (
      await svc.callTool('agent_wait', { run_id: runRes.run_id, timeout_sec: 15 }, { scopes: ['agents:read'] })
    );
    assert.equal(waitRes.status, 'completed');
    assert.equal(waitRes.summary.includes(activeSecret), false);
    assert.equal(waitRes.summary.includes('sk-live-1234567890abcdef'), false);

    const logsRes = /** @type {any} */ (
      await svc.callTool('agent_logs', { run_id: runRes.run_id, tail_lines: 20 }, { scopes: ['agents:read'] })
    );
    assert.equal(logsRes.stdout.includes(activeSecret), false);
    assert.equal(persisted.length >= 2, true);

    // 6. Failed exit code
    const failRun = /** @type {any} */ (
      await svc.callTool(
        'agent_run',
        { profile: 'ro', prompt: 'FAIL_EXIT', mount: 'repo' },
        { scopes: ['agents:write'] }
      )
    );
    const failWait = /** @type {any} */ (
      await svc.callTool('agent_wait', { run_id: failRun.run_id, timeout_sec: 15 }, { scopes: ['agents:read'] })
    );
    assert.equal(failWait.status, 'failed');
    assert.equal(failWait.exit_code, 2);

    // 6b. Missing mount and worktree_id is rejected (CODE-02).
    await assert.rejects(
      () => svc.callTool('agent_run', { profile: 'ro', prompt: 'orphan run' }, { scopes: ['agents:write'] }),
      /Either mount or worktree_id is required/i
    );

    // 6c. Approval prompt includes redacted prompt_preview (CODE-04).
    const firstApprovalSummary = String(approvalRequests[0]?.argsSummary || '');
    assert.match(firstApprovalSummary, /prompt_preview/);
    assert.equal(firstApprovalSummary.includes(activeSecret), false);

    // 6d. agent_cancel tool cancels a single active run (TEST-01).
    const singleSlow = /** @type {any} */ (
      await svc.callTool(
        'agent_run',
        { profile: 'ro', prompt: 'SLEEP_LONG', mount: 'repo' },
        { scopes: ['agents:write'] }
      )
    );
    const singleCancel = /** @type {any} */ (
      await svc.callTool('agent_cancel', { run_id: singleSlow.run_id }, { scopes: ['agents:write'] })
    );
    assert.equal(singleCancel.ok, true);
    assert.equal(singleCancel.status, 'cancelled');

    // 7. cancelAllRuns terminates active subprocesses immediately.
    const slowRun = /** @type {any} */ (
      await svc.callTool(
        'agent_run',
        { profile: 'ro', prompt: 'SLEEP_LONG', mount: 'repo' },
        { scopes: ['agents:write'] }
      )
    );
    const cancelRes = await svc.cancelAllRuns();
    assert.equal(cancelRes.cancelled, 1);
    const afterCancel = /** @type {any} */ (
      await svc.callTool('agent_wait', { run_id: slowRun.run_id, timeout_sec: 5 }, { scopes: ['agents:read'] })
    );
    assert.equal(afterCancel.status, 'cancelled');

    // 8. updateSettings supports allowRepoProfiles alias & toolsetProfile and reflects in getDashboardState()
    svc.updateSettings({ allowRepoProfiles: true, toolsetProfile: 'compact' });
    const state = await svc.getDashboardState();
    assert.equal(state.allowMountProfiles, true);
    assert.equal(state.toolsetProfile, 'compact');
    svc.updateSettings({ allowMountProfiles: false, toolsetProfile: 'full' });
    const html = renderAgentsDashboardView({
      ...state,
      services: [{ id: 'agents', name: 'Local Agents', enabled: true, running: true, dashboardPath: '/agents' }],
      paused: false,
      globalReadOnly: false,
      version: '4.0.0',
    });
    assert.match(html, /id="sec-overview"/);
    assert.match(html, /Local Agents/);
    assert.match(html, /role="switch"/);

    await svc.stop();
  });
});
