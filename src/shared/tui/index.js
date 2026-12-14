// @ts-check
import readline from 'node:readline';
import clipboardy from 'clipboardy';
import { ALT_SCREEN_OFF, ALT_SCREEN_ON, CLEAR_HOME, CURSOR_HIDE, CURSOR_SHOW, renderTopBar } from './ansi.js';
import { TuiApiClient } from './client.js';
import { renderApprovalsView } from './views/approvals.js';
import { FolderNavigatorState } from './views/folder-navigator.js';
import { renderLogsView } from './views/logs.js';
import { renderOverviewView } from './views/overview.js';
import { renderReviewView } from './views/review.js';

/**
 * Interactive pre-start Folder Navigator (`local-mcp start --pick-folder`).
 * Allows confirming or selecting mounts before the gateway starts.
 *
 * @param {{
 *   initialMounts?: Array<{ path: string, readOnly?: boolean }>,
 *   stdin?: NodeJS.ReadStream,
 *   stdout?: NodeJS.WriteStream,
 * }} [opts]
 * @returns {Promise<Array<{ path: string, readOnly: boolean }> | null>}
 */
export async function runFolderPickerTui(opts = {}) {
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  if (!stdout.isTTY || !stdin.isTTY) {
    stdout.write('[pick-folder] Non-interactive terminal detected; skipping interactive picker.\n');
    return null;
  }

  const nav = new FolderNavigatorState({ initialMounts: opts.initialMounts ?? [] });
  readline.emitKeypressEvents(stdin);
  const wasRaw = Boolean(stdin.isRaw);
  stdin.setRawMode(true);
  stdin.resume();
  stdout.write(ALT_SCREEN_ON + CURSOR_HIDE);

  return new Promise((resolve) => {
    let done = false;
    const render = () => {
      const width = stdout.columns || 100;
      const rows = stdout.rows || 28;
      const lines = [
        'Local MCP — Pre-Start Folder Picker ([S] Confirm & Start, [Q] Cancel)',
        '─'.repeat(Math.min(width, 120)),
        ...nav.render({ width, maxRows: Math.max(8, rows - 8) }),
      ];
      stdout.write(CLEAR_HOME + lines.join('\r\n'));
    };

    /** @param {Array<{ path: string, readOnly: boolean }> | null} result */
    const finish = (result) => {
      if (done) return;
      done = true;
      stdin.off('keypress', onKeypress);
      stdout.off('resize', render);
      try {
        stdin.setRawMode(wasRaw);
      } catch {
        // Ignore.
      }
      stdin.pause();
      stdout.write(CURSOR_SHOW + ALT_SCREEN_OFF);
      resolve(result);
    };

    /** @param {string} _str @param {{ name?: string, ctrl?: boolean }} key */
    const onKeypress = (_str, key = {}) => {
      if (key.ctrl && key.name === 'c') {
        finish(null);
        return;
      }
      const name = (key.name || '').toLowerCase();
      if (name === 'q' || name === 'escape') {
        finish(null);
        return;
      }
      if (name === 's') {
        finish(nav.getMounts());
        return;
      }
      if (name === 'up') nav.moveUp();
      else if (name === 'down') nav.moveDown();
      else if (name === 'return') nav.openSelected();
      else if (name === 'backspace') nav.goParent();
      else if (name === 'space') nav.toggleSelectedMount();
      render();
    };

    stdin.on('keypress', onKeypress);
    stdout.on('resize', render);
    render();
  });
}

/**
 * Launches the full-screen Terminal UI (TUI) connected to a running `local-mcp`
 * loopback dashboard on `127.0.0.1:<port>`.
 *
 * @param {{
 *   port: number,
 *   stdin?: NodeJS.ReadStream,
 *   stdout?: NodeJS.WriteStream,
 *   clipboardWrite?: (text: string) => Promise<void>,
 *   onQuit?: () => Promise<void> | void,
 * }} opts
 * @returns {Promise<void>}
 */
export async function runTui(opts) {
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const clipboardWrite = opts.clipboardWrite ?? ((text) => clipboardy.write(text));
  const client = new TuiApiClient(opts.port);

  // Verify daemon is reachable before entering alternate screen.
  /** @type {any} */
  let status = await client.getStatus();
  let approvals = (await client.getApprovals().catch(() => ({ pending: [] }))).pending ?? [];
  let snapshots = (await client.getSnapshots().catch(() => ({ snapshots: [] }))).snapshots ?? [];
  let auditEntries = (await client.getAudit({ limit: 40 }).catch(() => ({ entries: [] }))).entries ?? [];

  if (!stdout.isTTY || !stdin.isTTY) {
    const lines = renderTopBar({
      activeTab: 'overview',
      tunnel: status.tunnel,
      proxy: status.proxy,
      pendingApprovalsCount: approvals.length,
      width: 100,
    });
    stdout.write(
      `${lines.join('\n')}\n${renderOverviewView(status, { pendingApprovalsCount: approvals.length }).join('\n')}\n`
    );
    return;
  }

  /** @type {'overview' | 'approvals' | 'review' | 'logs' | 'folder'} */
  let activeTab = 'overview';
  let urlRevealed = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let revealTimer = null;
  /** @type {string | null} */
  let statusNotice = null;
  let approvalIdx = 0;
  let reviewIdx = 0;
  let showDiff = false;
  let logsErrorsOnly = false;

  /** @type {Array<Record<string, any>>} */
  const servicesList = Array.isArray(status?.services) ? status.services : [];
  const folderSvc = servicesList.find((s) => s.id === 'folder');
  const rawMounts = Array.isArray(folderSvc?.details?.mounts)
    ? /** @type {Array<Record<string, any>>} */ (folderSvc.details.mounts)
    : [];
  const initialMounts = rawMounts.map((m) => ({
    path: String(m.rootPath || m.path || ''),
    readOnly: Boolean(m.readOnly),
  }));
  const folderNav = new FolderNavigatorState({ initialMounts });

  readline.emitKeypressEvents(stdin);
  const wasRaw = Boolean(stdin.isRaw);
  stdin.setRawMode(true);
  stdin.resume();
  stdout.write(ALT_SCREEN_ON + CURSOR_HIDE);

  await new Promise((resolve) => {
    let closed = false;

    const render = () => {
      if (closed) return;
      const width = stdout.columns || 100;
      const rows = stdout.rows || 28;
      const top = renderTopBar({
        activeTab,
        tunnel: status?.tunnel,
        proxy: status?.proxy,
        pendingApprovalsCount: approvals.length,
        urlRevealed,
        statusNotice,
        width,
      });

      /** @type {string[]} */
      let body;
      const bodyMaxRows = Math.max(8, rows - top.length - 2);
      if (activeTab === 'approvals') {
        body = renderApprovalsView(approvals, approvalIdx, { width });
      } else if (activeTab === 'review') {
        body = renderReviewView(snapshots, reviewIdx, showDiff, { width, maxLines: bodyMaxRows });
      } else if (activeTab === 'logs') {
        body = renderLogsView(auditEntries, logsErrorsOnly, { width, maxRows: bodyMaxRows });
      } else if (activeTab === 'folder') {
        body = folderNav.render({ width, maxRows: bodyMaxRows });
      } else {
        body = renderOverviewView(status, { pendingApprovalsCount: approvals.length, width });
      }

      stdout.write(CLEAR_HOME + [...top, ...body].join('\r\n'));
    };

    const unsubSse = client.subscribeEvents(
      (ev, data) => {
        if (ev === 'state' && data) {
          status = data;
          render();
        } else if (ev === 'approval_request' && data) {
          approvals = [data, ...approvals.filter((a) => a.id !== data.id)];
          render();
        } else if (ev === 'approval_decided' && data) {
          approvals = approvals.filter((a) => a.id !== data.id);
          render();
        } else if (ev === 'audit' && data) {
          auditEntries = [data, ...auditEntries].slice(0, 80);
          render();
        }
      },
      () => {
        // Ignore transient SSE disconnect; polling/keys still work.
      }
    );

    const tickTimer = setInterval(() => {
      if (activeTab === 'approvals' && approvals.length > 0) {
        render();
      }
    }, 1000);
    tickTimer.unref?.();

    const cleanup = async () => {
      if (closed) return;
      closed = true;
      clearInterval(tickTimer);
      if (revealTimer) clearTimeout(revealTimer);
      unsubSse();
      stdin.off('keypress', onKeypress);
      stdout.off('resize', render);
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
      try {
        stdin.setRawMode(wasRaw);
      } catch {
        // Ignore.
      }
      stdin.pause();
      stdout.write(CURSOR_SHOW + ALT_SCREEN_OFF);
      await opts.onQuit?.();
      resolve(undefined);
    };

    const onSignal = () => {
      void cleanup();
    };

    /** @param {string} _str @param {{ name?: string, ctrl?: boolean }} key */
    const onKeypress = async (_str, key = {}) => {
      if (key.ctrl && key.name === 'c') {
        await cleanup();
        return;
      }
      const name = (key.name || '').toLowerCase();
      statusNotice = null;

      try {
        if (name === 'q') {
          await cleanup();
          return;
        }
        if (name === '1') {
          activeTab = 'overview';
          status = await client.getStatus();
        } else if (name === '2') {
          activeTab = 'approvals';
          approvals = (await client.getApprovals()).pending ?? [];
        } else if (name === '3') {
          activeTab = 'review';
          snapshots = (await client.getSnapshots()).snapshots ?? [];
        } else if (name === '4') {
          activeTab = 'logs';
          auditEntries = (await client.getAudit({ limit: 40 })).entries ?? [];
        } else if (name === 'd') {
          activeTab = 'folder';
        } else if (name === 'u') {
          urlRevealed = true;
          if (revealTimer) clearTimeout(revealTimer);
          revealTimer = setTimeout(() => {
            urlRevealed = false;
            render();
          }, 30_000);
          revealTimer.unref?.();
          statusNotice = 'Tunnel URL revealed for 30s.';
        } else if (name === 'c') {
          const pubUrl = status?.tunnel?.publicBaseUrl || status?.urls?.sharedLocalMcp || '';
          if (pubUrl) {
            await clipboardWrite(pubUrl);
            statusNotice = 'Copied URL to clipboard.';
          } else {
            statusNotice = 'No active URL to copy.';
          }
        } else if (name === 'p') {
          const nextPaused = !status?.proxy?.paused;
          await client.setPaused(nextPaused);
          status = await client.getStatus();
          statusNotice = nextPaused ? 'Proxy PAUSED (Kill Switch ON).' : 'Proxy RESUMED.';
        } else if (name === 'r') {
          statusNotice = 'Regenerating Quick Tunnel...';
          render();
          await client.regenerateTunnel();
          status = await client.getStatus();
          statusNotice = 'Quick Tunnel regenerated.';
        } else if (activeTab === 'approvals') {
          if (name === 'up') approvalIdx = Math.max(0, approvalIdx - 1);
          else if (name === 'down') approvalIdx = Math.min(Math.max(0, approvals.length - 1), approvalIdx + 1);
          else if ((name === 'y' || name === 'n') && approvals[approvalIdx]) {
            const target = approvals[approvalIdx];
            const approved = name === 'y';
            await client.decideApproval(String(target.id), approved);
            approvals = approvals.filter((a) => a.id !== target.id);
            approvalIdx = Math.max(0, Math.min(approvalIdx, approvals.length - 1));
            statusNotice = `${approved ? 'Approved' : 'Denied'} ${target.toolName}.`;
          }
        } else if (activeTab === 'review') {
          if (name === 'up') reviewIdx = Math.max(0, reviewIdx - 1);
          else if (name === 'down') reviewIdx = Math.min(Math.max(0, snapshots.length - 1), reviewIdx + 1);
          else if (name === 'return') showDiff = !showDiff;
          else if (name === 'z' && snapshots[reviewIdx]) {
            const snap = snapshots[reviewIdx];
            await client.rollbackSnapshot(String(snap.id), false);
            snapshots = (await client.getSnapshots()).snapshots ?? [];
            statusNotice = `Rolled back ${snap.relPath}.`;
          }
        } else if (activeTab === 'logs') {
          if (name === 'e') logsErrorsOnly = true;
          else if (name === 'a') logsErrorsOnly = false;
        } else if (activeTab === 'folder') {
          if (name === 'up') folderNav.moveUp();
          else if (name === 'down') folderNav.moveDown();
          else if (name === 'return') folderNav.openSelected();
          else if (name === 'backspace') folderNav.goParent();
          else if (name === 'space') folderNav.toggleSelectedMount();
          else if (name === 's') {
            const mounts = folderNav.getMounts();
            await client.updateFolderMounts(mounts);
            status = await client.getStatus();
            statusNotice = `Saved ${mounts.length} mount(s) live.`;
          }
        }
      } catch (err) {
        statusNotice = `Error: ${err instanceof Error ? err.message : String(err)}`;
      }
      render();
    };

    stdin.on('keypress', onKeypress);
    stdout.on('resize', render);
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    render();
  });
}
