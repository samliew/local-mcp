#!/usr/bin/env node
// @ts-check
import { readFile } from 'node:fs/promises';
import { formatHelpText, parseConfig } from '../src/config.js';
import { LocalBrowserMcpOrchestrator } from '../src/orchestrator.js';
import { TailscaleManager } from '../src/tailscale-manager.js';
import { TokenStore } from '../src/token-store.js';

/**
 * Reads runtime state metadata if an instance is running.
 *
 * @param {string} stateFile
 * @returns {Promise<{ dashboardPort?: number, funnelHttpsPort?: 443 | 8443 | 10000, funnelPath?: string, proxyPort?: number } | null>}
 */
async function readStateFile(stateFile) {
  try {
    const raw = await readFile(stateFile, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

/**
 * Calls the running local loopback dashboard API.
 *
 * @param {number} port
 * @param {string} apiPath
 * @param {'GET' | 'POST'} method
 * @param {Record<string, unknown>} [body]
 * @returns {Promise<Record<string, unknown> | null>}
 */
async function callDashboardApi(port, apiPath, method, body) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${apiPath}`, {
      method,
      headers: method === 'POST' ? { 'content-type': 'application/json' } : undefined,
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
    });
    if (!res.ok) return null;
    return /** @type {Record<string, unknown>} */ (await res.json());
  } catch {
    return null;
  }
}

/**
 * Main CLI entrypoint.
 *
 * @returns {Promise<void>}
 */
async function main() {
  const config = parseConfig(process.argv.slice(2), process.env);

  if (config.command === 'help') {
    console.log(formatHelpText());
    return;
  }

  if (config.command === 'token') {
    const store = new TokenStore(config.tokenFile);
    const { token } = await store.ensure();
    console.log(token);
    return;
  }

  if (config.command === 'rotate-token') {
    const state = await readStateFile(config.stateFile);
    const dashPort = state?.dashboardPort ?? config.dashboardPort;
    const live = await callDashboardApi(dashPort, '/api/token/rotate', 'POST');
    if (live) {
      const store = new TokenStore(config.tokenFile);
      const { token } = await store.ensure();
      console.log('Secret token rotated live on running instance:');
      console.log(token);
      return;
    }
    const store = new TokenStore(config.tokenFile);
    const token = await store.rotate();
    console.log('Secret token rotated on disk:');
    console.log(token);
    return;
  }

  if (config.command === 'status') {
    const state = await readStateFile(config.stateFile);
    const dashPort = state?.dashboardPort ?? config.dashboardPort;
    const live = await callDashboardApi(dashPort, '/api/status', 'GET');
    if (live) {
      const urls = /** @type {Record<string, string | null>} */ (live.urls ?? {});
      const ts = /** @type {Record<string, unknown>} */ (live.tailscale ?? {});
      const proxy = /** @type {Record<string, unknown>} */ (live.proxy ?? {});
      const pw = /** @type {Record<string, unknown>} */ (live.playwright ?? {});
      console.log('Local Browser MCP: RUNNING');
      console.log(`  Playwright MCP : ${pw.status} (127.0.0.1:${pw.port}, mode=${pw.browserMode})`);
      console.log(`  Auth Proxy     : ${proxy.paused ? 'PAUSED' : 'LISTENING'} (127.0.0.1:${proxy.port}, forwarded=${proxy.totalForwarded})`);
      console.log(`  Dashboard      : ${urls.dashboard}`);
      console.log(`  Tailscale      : ${ts.active ? 'PUBLIC (ON)' : 'OFF'} (:${ts.httpsPort}${ts.funnelPath || '/'})`);
      if (urls.publicMcp) {
        console.log(`  Public MCP URL : ${urls.publicMcp}`);
      }
      return;
    }

    const ts = new TailscaleManager({
      tailscaleBin: config.tailscaleBin,
      httpsPort: config.funnelHttpsPort,
      funnelPath: config.funnelPath,
      proxyPort: config.proxyPort,
    });
    const tsSnap = await ts.getStatus();
    console.log('Local Browser MCP: STOPPED');
    console.log(
      `  Tailscale Funnel (:${tsSnap.httpsPort}${tsSnap.funnelPath || '/'}) : ${tsSnap.active ? 'ACTIVE (orphaned mount)' : 'OFF'}`
    );
    if (tsSnap.existingMounts.length > 0) {
      console.log('  Other active Tailscale mounts:');
      for (const m of tsSnap.existingMounts) {
        console.log(`    - https://${m.hostPort}${m.mountPath} -> ${m.proxyTarget}`);
      }
    }
    return;
  }

  if (config.command === 'stop') {
    const state = await readStateFile(config.stateFile);
    const dashPort = state?.dashboardPort ?? config.dashboardPort;
    const stopped = await callDashboardApi(dashPort, '/api/shutdown', 'POST');
    if (stopped) {
      console.log('Shutdown signal delivered to running Local Browser MCP instance.');
      return;
    }

    const ts = new TailscaleManager({
      tailscaleBin: config.tailscaleBin,
      httpsPort: state?.funnelHttpsPort ?? config.funnelHttpsPort,
      funnelPath: state?.funnelPath ?? config.funnelPath,
      proxyPort: state?.proxyPort ?? config.proxyPort,
    });
    await ts.disable();
    console.log('No running instance found; ensured our Tailscale Funnel mount is OFF.');
    return;
  }

  // Default: start
  const orchestrator = new LocalBrowserMcpOrchestrator({ config });

  let exiting = false;
  /**
   * @param {string} signal
   */
  const handleSignal = (signal) => {
    if (exiting) return;
    exiting = true;
    console.log(`\nReceived ${signal} — shutting down cleanly...`);
    void orchestrator.stop().finally(() => process.exit(0));
  };

  process.on('SIGINT', () => handleSignal('SIGINT'));
  process.on('SIGTERM', () => handleSignal('SIGTERM'));

  const snap = await orchestrator.start();
  const urls = /** @type {Record<string, string | null>} */ (snap.urls ?? {});

  console.log('');
  console.log('==============================================================');
  console.log(' Local Browser MCP is READY');
  console.log('==============================================================');
  console.log(` Local Dashboard  : ${urls.dashboard}`);
  console.log(` Local MCP URL    : ${urls.localMcp}`);
  if (urls.publicMcp) {
    console.log(` Public MCP URL   : ${urls.publicMcp}`);
    console.log(` Public SSE URL   : ${urls.publicSse}`);
  }
  console.log('--------------------------------------------------------------');
  console.log(' Press Ctrl+C to stop and disable the Tailscale Funnel mount.');
  console.log('==============================================================');
  console.log('');
}

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
