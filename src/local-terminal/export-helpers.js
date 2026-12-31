// @ts-check
/**
 * Pure transcript export helpers shared between `xterm-client.js` (browser bundle)
 * and Node.js unit tests.
 */

/**
 * Sanitizes a terminal session ID and extension into a safe download filename.
 *
 * @param {string} sessionId
 * @param {'txt' | 'cast'} ext
 * @returns {string}
 */
export function sanitizeExportFilename(sessionId, ext) {
  const safeExt = ext === 'cast' ? 'cast' : 'txt';
  const safeId = String(sessionId ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return `terminal-${safeId || 'session'}.${safeExt}`;
}

/**
 * Formats terminal scrollback text as an asciicast v2 JSONL document.
 *
 * @param {string} output
 * @param {{ sessionId?: string, width?: number, height?: number, timestamp?: number }} [meta]
 * @returns {string}
 */
export function formatAsciicastV2(output, meta = {}) {
  const width = Number.isInteger(meta.width) && /** @type {number} */ (meta.width) > 0 ? meta.width : 120;
  const height = Number.isInteger(meta.height) && /** @type {number} */ (meta.height) > 0 ? meta.height : 30;
  const timestamp =
    typeof meta.timestamp === 'number' && Number.isFinite(meta.timestamp)
      ? Math.floor(meta.timestamp)
      : Math.floor(Date.now() / 1000);
  const title = `local-terminal:${String(meta.sessionId || 'session')}`;
  const header = JSON.stringify({ version: 2, width, height, timestamp, title });
  const event = JSON.stringify([0.0, 'o', String(output ?? '')]);
  return `${header}\n${event}\n`;
}

/**
 * Extracts text lines from an xterm.js `buffer.active` instance if available.
 *
 * @param {{ buffer?: { active?: { length?: number, getLine?: (i: number) => { translateToString: (trimRight?: boolean) => string } | undefined } } } | null | undefined} term
 * @returns {string}
 */
export function extractTerminalBufferText(term) {
  const buf = term?.buffer?.active;
  if (!buf || typeof buf.getLine !== 'function' || typeof buf.length !== 'number') {
    return '';
  }
  const lines = [];
  for (let i = 0; i < buf.length; i += 1) {
    const line = buf.getLine(i);
    if (line && typeof line.translateToString === 'function') {
      lines.push(line.translateToString(true));
    }
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines.join('\n');
}
