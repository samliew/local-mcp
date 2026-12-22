// @ts-check
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { parseConfig } from '../../src/shared/config.js';
import { formatDoctorReport, runDoctor } from '../../src/shared/doctor.js';

/**
 * @param {string} tmpDir
 * @param {string[]} [extraArgs]
 */
function makeDoctorConfig(tmpDir, extraArgs = []) {
  return parseConfig(
    [
      'doctor',
      '--playwright-port',
      '29101',
      '--proxy-port',
      '29102',
      '--dashboard-port',
      '29103',
      '--data-dir',
      tmpDir,
      ...extraArgs,
    ],
    {}
  );
}

describe('Doctor diagnostics branch coverage', () => {
  it('covers keyring, Tailscale, ports, LLM, CDP, MeshCentral, and MDM branches', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-doc-br-'));
    try {
      // 1. Corrupt keyring + unavailable Tailscale + busy port + LLM error + invalid CDP + disabled MC/MDM
      const cfg1 = makeDoctorConfig(tmpDir);
      cfg1.browserMode = 'cdp';
      cfg1.cdpEndpoint = 'http://evil.example:9222';
      cfg1.funnelEnabled = true;
      cfg1.tunnelProvider = 'tailscale';
      cfg1.services = {
        ...cfg1.services,
        desktop: { ...cfg1.services?.desktop, enabled: false },
        download: { ...cfg1.services?.download, enabled: false },
      };
      await writeFile(cfg1.keysFile, '{broken-json');

      const res1 = await runDoctor(cfg1, {
        tailscaleManager: /** @type {any} */ ({
          getStatus: async () => ({ available: false, error: 'not installed' }),
        }),
        llmRouter: /** @type {any} */ ({
          probeAll: async () => {
            throw new Error('probe boom');
          },
        }),
        isPortOpenFn: async (p) => p === cfg1.playwrightPort,
      });

      assert.equal(res1.ok, false);
      assert.equal(res1.checks.find((c) => c.name === 'Master Keyring')?.status, 'fail');
      assert.equal(res1.checks.find((c) => c.name === 'Tailscale Funnel')?.status, 'fail');
      assert.equal(res1.checks.find((c) => c.name.startsWith('Playwright MCP port'))?.status, 'warn');
      assert.equal(res1.checks.find((c) => c.name === 'Task Agent LLM Runners')?.status, 'warn');
      assert.equal(res1.checks.find((c) => c.name === 'Browser CDP Endpoint')?.status, 'fail');
      assert.equal(
        res1.checks.find((c) => c.name === 'MeshCentral Remote Desktop')?.detail,
        'Disabled by configuration'
      );
      assert.equal(res1.checks.find((c) => c.name === 'Local Download (MDM)')?.detail, 'Disabled by configuration');

      const formattedFail = formatDoctorReport(res1);
      assert.ok(formattedFail.includes('[FAIL]'));
      assert.ok(formattedFail.includes('ISSUES FOUND'));

      // 2. Empty keyring + Tailscale conflict + runningLocally ports + LLM available + Firefox + missing MC entry
      await writeFile(cfg1.keysFile, JSON.stringify({ keys: [] }));
      const cfg2 = makeDoctorConfig(tmpDir);
      cfg2.browserEngine = 'firefox';
      cfg2.services = {
        ...cfg2.services,
        desktop: {
          ...cfg2.services?.desktop,
          enabled: true,
          meshcentral: /** @type {any} */ ({ ...cfg2.services?.desktop?.meshcentral, enabled: true, port: 29104 }),
        },
      };

      const res2 = await runDoctor(cfg2, {
        tailscaleManager: /** @type {any} */ ({
          getStatus: async () => ({ available: true, conflict: 'Port 443 conflict' }),
        }),
        llmRouter: /** @type {any} */ ({
          probeAll: async () => ({
            available: true,
            agentEnabled: true,
            activeProvider: 'ollama',
            activeModel: 'qwen3',
            localRunners: [{ name: 'ollama', online: true, enabled: true, selectedModel: 'qwen3' }],
            cloudProviders: [{ name: 'openai', configured: true, enabled: true }],
          }),
        }),
        isPortOpenFn: async () => true,
        meshcentralEntry: path.join(tmpDir, 'nonexistent-meshcentral.js'),
      });

      assert.equal(res2.checks.find((c) => c.name === 'Master Keyring')?.status, 'fail');
      assert.equal(res2.checks.find((c) => c.name === 'Tailscale Funnel')?.status, 'fail');
      assert.equal(res2.checks.find((c) => c.name.startsWith('Dashboard port'))?.status, 'pass');
      assert.ok(res2.checks.find((c) => c.name === 'Task Agent LLM Runners')?.detail.includes('ollama'));
      assert.ok(res2.checks.find((c) => c.name === 'Browser Engine (firefox)'));
      assert.equal(res2.checks.find((c) => c.name === 'MeshCentral Remote Desktop')?.status, 'fail');

      // 3. Invalid token + non-tailscale provider + LLM unavailable + reachable CDP + initialized MeshCentral
      await writeFile(cfg2.keysFile, JSON.stringify({ activeKeyId: 'k1', keys: [{ id: 'k1', secret: 'short' }] }));
      const cdpServer = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ Browser: 'Chrome/136' }));
      });
      await new Promise((resolve) => cdpServer.listen(0, '127.0.0.1', () => resolve(undefined)));
      const cdpAddr = cdpServer.address();
      assert.ok(cdpAddr && typeof cdpAddr === 'object');

      const fakeMcEntry = path.join(tmpDir, 'mc-entry.js');
      await writeFile(fakeMcEntry, '// mock\n');
      const mcDataDir = path.join(cfg2.meshcentralDir, 'meshcentral-data');
      await mkdir(mcDataDir, { recursive: true });
      await writeFile(path.join(mcDataDir, 'config.json'), JSON.stringify({ settings: {} }));
      const validHexKey = 'a'.repeat(160);
      const loginKeyPath = path.join(mcDataDir, 'mcp-loginkey.txt');
      await writeFile(loginKeyPath, validHexKey);
      if (process.platform !== 'win32') {
        await chmod(loginKeyPath, 0o644);
      }

      try {
        const cfg3 = makeDoctorConfig(tmpDir);
        cfg3.browserMode = 'cdp';
        cfg3.cdpEndpoint = `http://127.0.0.1:${cdpAddr.port}`;
        cfg3.tunnelProvider = 'none';
        cfg3.services = {
          ...cfg3.services,
          desktop: {
            ...cfg3.services?.desktop,
            enabled: true,
            meshcentral: /** @type {any} */ ({ ...cfg2.services?.desktop?.meshcentral, enabled: true, port: 29104 }),
          },
        };

        const res3 = await runDoctor(cfg3, {
          tailscaleManager: /** @type {any} */ ({
            getStatus: async () => ({ available: false, error: 'missing' }),
          }),
          llmRouter: /** @type {any} */ ({
            probeAll: async () => ({
              available: false,
              agentEnabled: true,
              localRunners: [],
              cloudProviders: [],
            }),
          }),
          isPortOpenFn: async () => false,
          meshcentralEntry: fakeMcEntry,
          findMeshAgentBinaryFn: async () => '/usr/local/bin/meshagent',
        });

        assert.equal(res3.checks.find((c) => c.name === 'Master Keyring')?.status, 'warn');
        assert.equal(res3.checks.find((c) => c.name === 'Tailscale Funnel')?.status, 'warn');
        assert.equal(res3.checks.find((c) => c.name === 'Task Agent LLM Runners')?.status, 'warn');
        assert.equal(res3.checks.find((c) => c.name === 'Browser CDP Endpoint')?.status, 'pass');
        const mcCheck = res3.checks.find((c) => c.name === 'MeshCentral Remote Desktop');
        assert.ok(
          mcCheck?.detail.includes(process.platform === 'win32' ? 'agent=installer-cached' : 'agent=installed')
        );

        // 4. MeshCentral invalid loginKey + missing agent + corrupt config.json
        await writeFile(loginKeyPath, 'bad-key');
        const res4 = await runDoctor(cfg3, {
          tailscaleManager: /** @type {any} */ ({
            getStatus: async () => ({
              available: true,
              active: true,
              dnsName: 'host.ts.net',
              httpsPort: 443,
              funnelPath: '/mcp',
              existingMounts: [{ mountPath: '/', proxyTarget: 'http://127.0.0.1:9494' }],
            }),
          }),
          llmRouter: /** @type {any} */ ({
            probeAll: async () => ({ available: false, agentEnabled: false, localRunners: [], cloudProviders: [] }),
          }),
          isPortOpenFn: async () => false,
          meshcentralEntry: fakeMcEntry,
          findMeshAgentBinaryFn: async () => null,
        });
        assert.equal(res4.checks.find((c) => c.name === 'MeshCentral Remote Desktop')?.status, 'fail');

        await writeFile(path.join(mcDataDir, 'config.json'), '[]');
        const res5 = await runDoctor(cfg3, {
          tailscaleManager: /** @type {any} */ ({
            getStatus: async () => ({
              available: true,
              active: false,
              dnsName: 'host.ts.net',
              httpsPort: 443,
              funnelPath: '/',
              existingMounts: [],
            }),
          }),
          llmRouter: /** @type {any} */ ({
            probeAll: async () => ({ available: false, agentEnabled: false, localRunners: [], cloudProviders: [] }),
          }),
          isPortOpenFn: async () => false,
          meshcentralEntry: fakeMcEntry,
        });
        assert.equal(res5.checks.find((c) => c.name === 'MeshCentral Remote Desktop')?.status, 'fail');

        const formattedPass = formatDoctorReport({
          ok: true,
          checks: [{ name: 'Demo', status: 'pass', detail: 'OK' }],
        });
        assert.ok(formattedPass.includes('Overall: READY'));
      } finally {
        await new Promise((resolve) => cdpServer.close(() => resolve(undefined)));
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
