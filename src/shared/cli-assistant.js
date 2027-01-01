// @ts-check
import readline from 'node:readline/promises';
import { AssistantHistoryStore } from './assistant-history-store.js';
import { LlmProviderRouter } from './llm-providers.js';
import { LlmSecretsStore } from './llm-secrets-store.js';
import { OperatorAssistant } from './operator-assistant.js';
import { SettingsStore } from './settings-store.js';

/**
 * @typedef {object} CliAssistantOptions
 * @property {string} dataDir
 * @property {number} dashboardPort
 * @property {boolean} [offline]
 * @property {boolean} [reset]
 * @property {typeof fetch} [fetchFn]
 * @property {NodeJS.ReadStream} [stdin]
 * @property {NodeJS.WriteStream} [stdout]
 * @property {NodeJS.WriteStream} [stderr]
 * @property {(() => Promise<{ ok: boolean, summary: string }>) | null} [startDaemonFn]
 */

/**
 * Probes whether the local-mcp daemon dashboard assistant endpoint is reachable.
 *
 * @param {number} port
 * @param {typeof fetch} fetchFn
 * @returns {Promise<{ reachable: boolean, info?: Record<string, any> }>}
 */
async function probeDaemonAssistant(port, fetchFn) {
  try {
    const res = await fetchFn(`http://127.0.0.1:${port}/api/assistant/info`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return { reachable: false };
    const info = await res.json().catch(() => null);
    return { reachable: Boolean(info), info: info ?? undefined };
  } catch {
    return { reachable: false };
  }
}

/**
 * Creates an in-process offline OperatorAssistant when the daemon is stopped.
 *
 * @param {CliAssistantOptions} opts
 * @returns {Promise<OperatorAssistant>}
 */
async function createOfflineAssistant(opts) {
  const settingsStore = new SettingsStore(opts.dataDir);
  await settingsStore.load().catch(() => {});
  const secretsStore = new LlmSecretsStore(opts.dataDir);
  await secretsStore.load().catch(() => {});
  const llmRouter = new LlmProviderRouter({
    getSettings: () => settingsStore.getReadOnly(),
    secretsStore,
  });
  const historyStore = new AssistantHistoryStore(opts.dataDir);
  return new OperatorAssistant({
    dataDir: opts.dataDir,
    mode: 'offline',
    llmRouter,
    settingsStore,
    historyStore,
    startDaemonFn: opts.startDaemonFn ?? null,
  });
}

/**
 * Streams a chat turn against the running daemon's SSE endpoint.
 *
 * @param {number} port
 * @param {string} message
 * @param {{ fetchFn: typeof fetch, onProgress: (label: string) => void }} opts
 * @returns {Promise<{ assistantEntry: Record<string, any>, proposals: Array<Record<string, any>> }>}
 */
async function sendDaemonChat(port, message, opts) {
  const baseUrl = `http://127.0.0.1:${port}`;
  const res = await opts.fetchFn(`${baseUrl}/api/assistant/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      Origin: baseUrl,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify({ message, stream: true }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(typeof err?.error === 'string' ? err.error : `HTTP ${res.status}`);
  }
  const contentType = String(res.headers.get('content-type') || '');
  if (!contentType.includes('text/event-stream') || !res.body) {
    const data = await res.json();
    return { assistantEntry: data.assistantEntry || {}, proposals: data.proposals || [] };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let finalData = null;
  let streamErr = null;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let evName = 'message';
      let dataStr = '';
      for (const ln of block.split('\n')) {
        if (ln.startsWith('event:')) evName = ln.slice(6).trim();
        else if (ln.startsWith('data:')) dataStr += (dataStr ? '\n' : '') + ln.slice(5).trim();
      }
      if (!dataStr) continue;
      let parsed;
      try {
        parsed = JSON.parse(dataStr);
      } catch {
        continue;
      }
      if (evName === 'progress' && parsed?.label) {
        opts.onProgress(String(parsed.label));
      } else if (evName === 'message') {
        finalData = parsed;
      } else if (evName === 'error') {
        streamErr = parsed?.error || 'Assistant error';
      }
    }
  }
  if (streamErr) throw new Error(streamErr);
  return {
    assistantEntry: finalData?.assistantEntry || {},
    proposals: Array.isArray(finalData?.proposals) ? finalData.proposals : [],
  };
}

/**
 * Confirms or cancels a proposal against the running daemon.
 *
 * @param {number} port
 * @param {string} actionId
 * @param {boolean} approved
 * @param {typeof fetch} fetchFn
 * @returns {Promise<Record<string, any>>}
 */
async function confirmDaemonAction(port, actionId, approved, fetchFn) {
  const baseUrl = `http://127.0.0.1:${port}`;
  const res = await fetchFn(`${baseUrl}/api/assistant/confirm`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: baseUrl,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify({ actionId, approved }),
    signal: AbortSignal.timeout(30_000),
  });
  return await res.json().catch(() => ({ ok: res.ok, summary: `HTTP ${res.status}` }));
}

/**
 * Prompts the user to confirm or cancel pending proposals in an interactive CLI.
 *
 * @param {Array<Record<string, any>>} proposals
 * @param {{
 *   rl?: readline.Interface | null,
 *   stdin: NodeJS.ReadStream,
 *   stdout: NodeJS.WriteStream,
 *   confirmFn: (actionId: string, approved: boolean) => Promise<Record<string, any>>,
 * }} opts
 */
async function handleCliProposals(proposals, opts) {
  if (!Array.isArray(proposals) || proposals.length === 0) return;
  const isInteractive = Boolean(opts.stdin.isTTY && opts.stdout.isTTY);
  const ownedRl =
    !opts.rl && isInteractive ? readline.createInterface({ input: opts.stdin, output: opts.stdout }) : null;
  const rl = opts.rl ?? ownedRl;
  try {
    for (const p of proposals) {
      if (p.status && p.status !== 'pending') continue;
      const riskTag = p.risk === 'high' ? '[HIGH RISK] ' : '';
      opts.stdout.write(`\n${riskTag}Proposed action: ${p.summary}\n`);
      if (!rl) {
        opts.stdout.write(
          '  (Non-interactive terminal — skipped confirmation. Run `local-mcp chat` or use the Dashboard to confirm.)\n'
        );
        continue;
      }
      const answer = (await rl.question('Confirm and execute? [y/N] ')).trim().toLowerCase();
      const approved = answer === 'y' || answer === 'yes';
      const result = await opts.confirmFn(String(p.actionId), approved);
      opts.stdout.write(`  -> ${result.summary || (approved ? 'Executed.' : 'Cancelled.')}\n`);
    }
  } finally {
    ownedRl?.close();
  }
}

/**
 * One-shot CLI command: `local-mcp ask "<question>"`.
 *
 * @param {string} question
 * @param {CliAssistantOptions} opts
 * @returns {Promise<{ ok: boolean, mode: 'daemon' | 'offline', content: string }>}
 */
export async function runCliAsk(question, opts) {
  const fetchFn = opts.fetchFn ?? fetch;
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;

  const trimmed = String(question || '').trim();
  if (!trimmed) {
    stderr.write('Usage: local-mcp ask "<question>" (or `local-mcp chat` for interactive mode)\n');
    return { ok: false, mode: 'offline', content: '' };
  }

  const probe = opts.offline ? { reachable: false } : await probeDaemonAssistant(opts.dashboardPort, fetchFn);
  if (probe.reachable) {
    const res = await sendDaemonChat(opts.dashboardPort, trimmed, {
      fetchFn,
      onProgress: (label) => stderr.write(`  • ${label}\n`),
    });
    const content = String(res.assistantEntry?.content || '');
    stdout.write(`${content}\n`);
    await handleCliProposals(res.proposals, {
      stdin,
      stdout,
      confirmFn: (actionId, approved) => confirmDaemonAction(opts.dashboardPort, actionId, approved, fetchFn),
    });
    return { ok: true, mode: 'daemon', content };
  }

  stderr.write('[offline] Local MCP daemon is not running; using in-process diagnostic mode.\n');
  const assistant = await createOfflineAssistant(opts);
  const res = await assistant.chat(trimmed, {
    onProgress: (ev) => {
      if (ev.type === 'progress' && ev.phase === 'start' && ev.label) {
        stderr.write(`  • ${ev.label}\n`);
      }
    },
  });
  const content = String(res.assistantEntry?.content || '');
  stdout.write(`${content}\n`);
  await handleCliProposals(res.proposals, {
    stdin,
    stdout,
    confirmFn: (actionId, approved) => assistant.confirmAction(actionId, approved, { canRunMaintenance: true }),
  });
  return { ok: true, mode: 'offline', content };
}

/**
 * Interactive multi-turn REPL: `local-mcp chat`.
 *
 * @param {CliAssistantOptions} opts
 * @returns {Promise<void>}
 */
export async function runCliChat(opts) {
  const fetchFn = opts.fetchFn ?? fetch;
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const stderr = opts.stderr ?? process.stderr;

  const probe = opts.offline ? { reachable: false } : await probeDaemonAssistant(opts.dashboardPort, fetchFn);
  const mode = probe.reachable ? 'daemon' : 'offline';
  const offlineAssistant = mode === 'offline' ? await createOfflineAssistant(opts) : null;

  if (opts.reset) {
    if (mode === 'daemon') {
      const baseUrl = `http://127.0.0.1:${opts.dashboardPort}`;
      await fetchFn(`${baseUrl}/api/assistant/reset`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl, 'Sec-Fetch-Site': 'same-origin' },
        body: '{}',
      }).catch(() => {});
    } else if (offlineAssistant) {
      await offlineAssistant.reset();
    }
  }

  const info = mode === 'daemon' ? probe.info : await offlineAssistant?.getInfo({ canRunMaintenance: true });
  const providerLabel = info?.available
    ? `${info.kind === 'local' ? 'Local' : 'Cloud'}: ${info.providerName || info.providerId}${info.model ? ` (${info.model})` : ''}`
    : 'Offline Slash Commands (no LLM configured)';

  stdout.write(
    `Local MCP Operator Assistant (${mode === 'daemon' ? `daemon :${opts.dashboardPort}` : 'offline mode'}) — ${providerLabel}\n`
  );
  stdout.write('Type a question, /help for commands, or /exit to quit.\n\n');

  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    while (true) {
      let line;
      try {
        line = await rl.question('you> ');
      } catch {
        break;
      }
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed === '/exit' || trimmed === '/quit' || trimmed === 'exit' || trimmed === 'quit') {
        break;
      }

      try {
        if (mode === 'daemon') {
          const res = await sendDaemonChat(opts.dashboardPort, trimmed, {
            fetchFn,
            onProgress: (label) => stderr.write(`  • ${label}\n`),
          });
          stdout.write(`\n${res.assistantEntry?.content || ''}\n\n`);
          await handleCliProposals(res.proposals, {
            rl,
            stdin,
            stdout,
            confirmFn: (actionId, approved) => confirmDaemonAction(opts.dashboardPort, actionId, approved, fetchFn),
          });
        } else if (offlineAssistant) {
          const res = await offlineAssistant.chat(trimmed, {
            onProgress: (ev) => {
              if (ev.type === 'progress' && ev.phase === 'start' && ev.label) {
                stderr.write(`  • ${ev.label}\n`);
              }
            },
          });
          stdout.write(`\n${res.assistantEntry?.content || ''}\n\n`);
          await handleCliProposals(res.proposals, {
            rl,
            stdin,
            stdout,
            confirmFn: (actionId, approved) =>
              offlineAssistant.confirmAction(actionId, approved, { canRunMaintenance: true }),
          });
        }
      } catch (err) {
        stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n\n`);
      }
    }
  } finally {
    rl.close();
  }
}
