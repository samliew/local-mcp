// @ts-check
import stripAnsi from 'strip-ansi';

export const ALT_SCREEN_ON = '\x1b[?1049h';
export const ALT_SCREEN_OFF = '\x1b[?1049l';
export const CURSOR_HIDE = '\x1b[?25l';
export const CURSOR_SHOW = '\x1b[?25h';
export const CLEAR_HOME = '\x1b[2J\x1b[H';

export const ANSI = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  bgBlue: '\x1b[44m',
};

/**
 * Masks a public tunnel URL unless `revealed` is true.
 *
 * @param {string | null | undefined} url
 * @param {boolean} revealed
 * @returns {string}
 */
export function maskTunnelUrl(url, revealed) {
  if (!url) return 'Local-only';
  if (revealed) return url;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname;
    const parts = host.split('.');
    if (parts.length >= 2) {
      const sub = parts[0];
      const maskedSub = sub.length > 4 ? `${sub.slice(0, 3)}***${sub.slice(-1)}` : '***';
      return `${parsed.protocol}//${maskedSub}.${parts.slice(1).join('.')}${parsed.port ? `:${parsed.port}` : ''}`;
    }
    return `${parsed.protocol}//***`;
  } catch {
    return '***';
  }
}

/**
 * Truncates or pads a string to `width` visible columns (ANSI-aware).
 *
 * @param {string} text
 * @param {number} width
 * @returns {string}
 */
export function fitLine(text, width) {
  const safeWidth = Math.max(10, width);
  const plain = stripAnsi(text);
  if (plain.length <= safeWidth) {
    return text + ' '.repeat(safeWidth - plain.length);
  }
  return `${plain.slice(0, Math.max(1, safeWidth - 1))}…`;
}

/**
 * Renders the top status bar and tab navigation line.
 *
 * @param {{
 *   activeTab: 'overview' | 'approvals' | 'review' | 'logs' | 'folder' | 'assistant',
 *   tunnel?: { provider?: string, active?: boolean, publicBaseUrl?: string | null, details?: { health?: { state?: string } | null } } | null,
 *   proxy?: { paused?: boolean } | null,
 *   pendingApprovalsCount?: number,
 *   urlRevealed?: boolean,
 *   statusNotice?: string | null,
 *   width?: number,
 * }} ctx
 * @returns {string[]}
 */
export function renderTopBar(ctx) {
  const width = ctx.width ?? 100;
  const paused = Boolean(ctx.proxy?.paused);
  const tunnel = ctx.tunnel ?? {};
  const provider = tunnel.provider ?? 'none';
  const tunnelUrl = maskTunnelUrl(tunnel.publicBaseUrl, Boolean(ctx.urlRevealed));
  const healthState = tunnel.details?.health?.state;
  const healthSuffix = provider === 'cloudflare-quick' && healthState ? ` (${healthState})` : '';
  const pausedBadge = paused ? `${ANSI.red}[PAUSED]${ANSI.reset}` : `${ANSI.green}[LIVE]${ANSI.reset}`;

  const line1 = fitLine(
    `${ANSI.bold}${ANSI.cyan}local-mcp TUI${ANSI.reset} ${pausedBadge}  Tunnel: ${ANSI.bold}${provider}${ANSI.reset}${healthSuffix} -> ${tunnelUrl}`,
    width
  );

  const pending = ctx.pendingApprovalsCount ?? 0;
  const tabs = [
    { id: 'overview', label: '[1] Overview' },
    { id: 'approvals', label: `[2] Approvals${pending > 0 ? ` (${pending})` : ''}` },
    { id: 'review', label: '[3] Review & Undo' },
    { id: 'logs', label: '[4] Logs' },
    { id: 'folder', label: '[D] Folder Nav' },
    { id: 'assistant', label: '[6] Assistant' },
  ];
  const tabStr = tabs
    .map((t) =>
      t.id === ctx.activeTab
        ? `${ANSI.bold}${ANSI.bgBlue}${ANSI.white} ${t.label} ${ANSI.reset}`
        : `${ANSI.dim}${t.label}${ANSI.reset}`
    )
    .join('  ');

  const actions = `${ANSI.dim}[U] Reveal  [C] Copy URL  [P] Pause  [R] Regen Tunnel  [Q] Quit${ANSI.reset}`;
  const noticeLine = ctx.statusNotice ? `${ANSI.yellow}> ${ctx.statusNotice}${ANSI.reset}` : '';

  return [
    line1,
    fitLine(tabStr, width),
    fitLine(actions, width),
    ...(noticeLine ? [fitLine(noticeLine, width)] : []),
    '─'.repeat(Math.min(width, 120)),
  ];
}
