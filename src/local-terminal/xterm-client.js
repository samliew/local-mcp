// @ts-check
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';

/** @type {Record<string, unknown>} */ (globalThis).LmcpXterm = {
  Terminal,
  FitAddon,
};
