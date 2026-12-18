// @ts-check
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { SettingsStore } from '../../src/shared/settings-store.js';
import {
  checkLoopbackPort,
  getCloudflaredInstallInstructions,
  runTunnelSetup,
  validatePublicHostname,
  validateTunnelToken,
} from '../../src/shared/tunnel-setup.js';

test('validateTunnelToken validates empty, whitespace, length, and valid tokens', () => {
  assert.equal(validateTunnelToken('').valid, false);
  assert.equal(validateTunnelToken('   ').valid, false);
  assert.match(validateTunnelToken('abc def 123456789012345').reason ?? '', /whitespace/);
  assert.match(validateTunnelToken('short-token').reason ?? '', /too short/);
  const ok = validateTunnelToken('  eyJhIjoiMTIzNDU2Nzg5MDEyMzQ1Njc4OTAifQ==  ');
  assert.equal(ok.valid, true);
  assert.equal(ok.token, 'eyJhIjoiMTIzNDU2Nzg5MDEyMzQ1Njc4OTAifQ==');
});

test('validatePublicHostname normalizes and validates hostnames', () => {
  assert.equal(validatePublicHostname('').valid, false);
  assert.equal(validatePublicHostname('not_a_host').valid, false);
  const ok = validatePublicHostname('  HTTPS://MCP.Example.COM/foo/bar  ');
  assert.equal(ok.valid, true);
  assert.equal(ok.hostname, 'mcp.example.com');
});

test('getCloudflaredInstallInstructions returns platform-specific guidance', () => {
  assert.match(getCloudflaredInstallInstructions('win32'), /winget/);
  assert.match(getCloudflaredInstallInstructions('darwin'), /brew install/);
  assert.match(getCloudflaredInstallInstructions('linux'), /curl -fsSL/);
});

test('checkLoopbackPort detects listening and closed loopback ports', async () => {
  const srv = net.createServer();
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {net.AddressInfo} */ (srv.address());
  try {
    assert.equal(await checkLoopbackPort(addr.port, 500), true);
  } finally {
    await new Promise((resolve) => srv.close(() => resolve(undefined)));
  }
  assert.equal(await checkLoopbackPort(addr.port, 300), false);
});

test('runTunnelSetup validates inputs, checks port, and persists settings', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-tsetup-'));
  try {
    const config = /** @type {any} */ ({
      proxyPort: 8932,
      binDir: path.join(tempDir, 'bin'),
      configFile: path.join(tempDir, 'config.json'),
    });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let outText = '';
    stdout.on('data', (chunk) => {
      outText += String(chunk);
    });

    const validToken = 'eyJhIjoiMTIzNDU2Nzg5MDEyMzQ1Njc4OTAifQ==';
    const setupPromise = runTunnelSetup({
      config,
      stdin,
      stdout,
      checkPortFn: async () => true,
    });

    // Feed invalid token, then valid token, then invalid host, then valid host
    stdin.write('short\n');
    await new Promise((r) => setTimeout(r, 20));
    stdin.write(`${validToken}\n`);
    await new Promise((r) => setTimeout(r, 20));
    stdin.write('invalid_host\n');
    await new Promise((r) => setTimeout(r, 20));
    stdin.write('https://mcp.example.com/\n');

    const result = await setupPromise;
    assert.equal(result.configured, true);
    assert.equal(result.hostname, 'mcp.example.com');
    assert.match(outText, /127\.0\.0\.1:\d+ is currently listening/);
    assert.match(outText, /eyJh…fQ== \(redacted\)/);

    const store = new SettingsStore(config.configFile);
    await store.load();
    const saved = store.get();
    assert.equal(saved.funnelEnabled, true);
    assert.equal(saved.tunnelProvider, 'cloudflare-named');
    assert.equal(saved.cloudflareHostname, 'mcp.example.com');
    assert.equal(saved.tunnelSecrets?.cloudflareToken, validToken);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('runTunnelSetup handles TTY masked input and Ctrl+C cancellation', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-tsetup-tty-'));
  try {
    const config = /** @type {any} */ ({
      proxyPort: 8932,
      binDir: path.join(tempDir, 'bin'),
      configFile: path.join(tempDir, 'config.json'),
    });
    const stdin = /** @type {any} */ (new PassThrough());
    stdin.isTTY = true;
    stdin.isRaw = false;
    stdin.setRawMode = () => {};
    const stdout = new PassThrough();

    const setupPromise = runTunnelSetup({
      config,
      stdin,
      stdout,
      checkPortFn: async () => false,
    });

    await new Promise((r) => setTimeout(r, 20));
    stdin.write(Buffer.from('ab\u007f\u0003'));
    await assert.rejects(() => setupPromise, /Setup cancelled by user/);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});
