// @ts-check
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal } from '@xterm/xterm';
import { extractTerminalBufferText, formatAsciicastV2, sanitizeExportFilename } from './export-helpers.js';

export { extractTerminalBufferText, formatAsciicastV2, sanitizeExportFilename };

/** @type {Record<string, unknown>} */ (globalThis).LmcpXterm = {
  Terminal,
  FitAddon,
  SearchAddon,
  WebLinksAddon,
  WebglAddon,
  sanitizeExportFilename,
  formatAsciicastV2,
  extractTerminalBufferText,
};
