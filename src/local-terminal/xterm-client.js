// @ts-check
import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon } from '@xterm/addon-search';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal } from '@xterm/xterm';

/** @type {Record<string, unknown>} */ (globalThis).LmcpXterm = {
  Terminal,
  FitAddon,
  SearchAddon,
  WebLinksAddon,
  WebglAddon,
};
