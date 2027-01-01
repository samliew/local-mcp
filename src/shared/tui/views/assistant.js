// @ts-check
import { ANSI, fitLine } from '../ansi.js';

/**
 * Word-wraps a single line to `maxWidth` columns.
 *
 * @param {string} text
 * @param {number} maxWidth
 * @returns {string[]}
 */
function wrapLine(text, maxWidth) {
  const safeWidth = Math.max(20, maxWidth);
  const rawLines = String(text || '')
    .replace(/\r\n/g, '\n')
    .split('\n');
  /** @type {string[]} */
  const out = [];
  for (const raw of rawLines) {
    if (raw.length <= safeWidth) {
      out.push(raw);
      continue;
    }
    let rest = raw;
    while (rest.length > safeWidth) {
      let cut = rest.lastIndexOf(' ', safeWidth);
      if (cut < Math.floor(safeWidth * 0.4)) cut = safeWidth;
      out.push(rest.slice(0, cut));
      rest = rest.slice(cut).trimStart();
    }
    if (rest) out.push(rest);
  }
  return out;
}

/**
 * Renders the `[6] Assistant` TUI tab.
 *
 * @param {{
 *   info?: Record<string, any> | null,
 *   entries: Array<Record<string, any>>,
 *   pendingProposals: Array<Record<string, any>>,
 *   inputBuffer: string,
 *   inputFocused: boolean,
 *   inFlight: boolean,
 *   progressLabel: string | null,
 *   scrollOffset: number,
 * }} state
 * @param {{ width?: number, maxRows?: number }} [opts]
 * @returns {string[]}
 */
export function renderAssistantView(state, opts = {}) {
  const width = opts.width ?? 100;
  const maxRows = Math.max(8, opts.maxRows ?? 18);

  const info = state.info;
  const providerBadge = info?.available
    ? `${info.kind === 'local' ? ANSI.green : ANSI.yellow}${info.kind === 'local' ? 'Local' : 'Cloud'}: ${info.providerName || info.providerId}${info.model ? ` (${info.model})` : ''}${ANSI.reset}`
    : `${ANSI.dim}Offline Slash Commands (/status, /doctor, /setup, /version, /repair, /help)${ANSI.reset}`;

  const header = fitLine(`${ANSI.bold}Operator Assistant${ANSI.reset}  ${providerBadge}`, width);

  /** @type {string[]} */
  const transcriptLines = [];
  if (!state.entries || state.entries.length === 0) {
    transcriptLines.push(
      `${ANSI.dim}No messages yet. Press [I] or [Enter] to type a prompt (e.g. "/status" or "How do I connect Cursor?").${ANSI.reset}`
    );
  } else {
    for (const entry of state.entries) {
      const prefix =
        entry.role === 'user'
          ? `${ANSI.cyan}${ANSI.bold}You:${ANSI.reset} `
          : `${ANSI.green}${ANSI.bold}Assistant:${ANSI.reset} `;
      const wrapped = wrapLine(String(entry.content || ''), width - 6);
      wrapped.forEach((ln, idx) => {
        transcriptLines.push(fitLine(idx === 0 ? `${prefix}${ln}` : `  ${ln}`, width));
      });
      transcriptLines.push('');
    }
  }

  const pending = (state.pendingProposals || []).filter((p) => !p.status || p.status === 'pending');
  const proposalLines = [];
  if (pending.length > 0) {
    const first = pending[0];
    const color = first.risk === 'high' ? ANSI.red : ANSI.yellow;
    proposalLines.push(
      fitLine(
        `${color}${ANSI.bold}${first.risk === 'high' ? '[HIGH RISK] ' : ''}Pending Action:${ANSI.reset} ${first.summary || first.tool}`,
        width
      )
    );
    proposalLines.push(
      fitLine(
        `${ANSI.dim}Press [Y] to Confirm & Execute, or [N] to Cancel (${pending.length} pending).${ANSI.reset}`,
        width
      )
    );
  }

  const progressLine = state.inFlight
    ? [fitLine(`${ANSI.cyan}Working: ${state.progressLabel || 'Thinking…'}${ANSI.reset}`, width)]
    : [];

  const reserved = 3 + proposalLines.length + progressLine.length;
  const viewRows = Math.max(4, maxRows - reserved);
  const maxScroll = Math.max(0, transcriptLines.length - viewRows);
  const clampedScroll = Math.max(0, Math.min(state.scrollOffset || 0, maxScroll));
  const endIdx = transcriptLines.length - clampedScroll;
  const startIdx = Math.max(0, endIdx - viewRows);
  const visible = transcriptLines.slice(startIdx, endIdx);
  while (visible.length < viewRows) visible.push('');

  const inputPrompt = state.inputFocused
    ? `${ANSI.bold}${ANSI.cyan}> ${ANSI.reset}${state.inputBuffer}▌`
    : `${ANSI.dim}> ${state.inputBuffer || '(Press [I] or [Enter] to type, [Up]/[Down] scroll, [X] clear)'}${ANSI.reset}`;

  return [
    header,
    ...visible,
    ...progressLine,
    ...proposalLines,
    '─'.repeat(Math.min(width, 120)),
    fitLine(inputPrompt, width),
  ];
}
