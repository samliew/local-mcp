// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildLanBaseUrl,
  extractHostnameFromHeader,
  isLocalHostDevice,
  MeshCtrlClient,
  normalizeGroupMeshId,
  parseCreateShareOutput,
  parseDeviceSharesList,
  resolveOsAgentType,
  rewriteShareUrl,
} from '../../src/local-desktop/meshctrl-client.js';
import { createRemoteDesktopTools } from '../../src/local-desktop/remote-desktop-tools.js';

describe('meshctrl-client.js and remote-desktop-tools.js unit coverage', () => {
  it('isLocalHostDevice, extractHostnameFromHeader, and buildLanBaseUrl handle hostnames and URLs', () => {
    assert.equal(isLocalHostDevice('MYHOST', '', 'myhost'), true);
    assert.equal(isLocalHostDevice('other', 'myhost.local', 'myhost'), true);
    assert.equal(isLocalHostDevice('other', 'remote', 'myhost'), false);

    assert.equal(extractHostnameFromHeader('example.com:8443'), 'example.com');
    assert.equal(extractHostnameFromHeader('[::1]:8443'), '::1');
    assert.equal(extractHostnameFromHeader(''), '');

    const base = buildLanBaseUrl('myhost.ts.net', 4430, '192.168.1.10');
    assert.ok(base.includes('4430'));
  });

  it('rewriteShareUrl and resolveOsAgentType handle share URLs and OS/arch mapping', () => {
    const rewritten = rewriteShareUrl('https://127.0.0.1:4430/device?c=abc', {
      externalHost: 'myhost.ts.net',
      port: 4430,
    });
    assert.ok(rewritten.includes('myhost.ts.net'));

    assert.ok(resolveOsAgentType('win32', 'x64') > 0);
    assert.ok(resolveOsAgentType('linux', 'x64') > 0);
    assert.ok(resolveOsAgentType('darwin', 'arm64') > 0);
  });

  it('parseDeviceSharesList, parseCreateShareOutput, and normalizeGroupMeshId parse MeshCtrl outputs', () => {
    const shares = parseDeviceSharesList('Share ID: s1\nShare ID: s2\n');
    assert.ok(Array.isArray(shares));

    const created = parseCreateShareOutput('https://127.0.0.1:4430/device?c=xyz\n');
    assert.ok(created && typeof created === 'object');

    assert.equal(normalizeGroupMeshId('mesh//abc'), 'mesh//abc');
    assert.equal(normalizeGroupMeshId('abc'), 'mesh//abc');
  });

  it('MeshCtrlClient and createRemoteDesktopTools initialize cleanly', () => {
    const client = new MeshCtrlClient({
      meshctrlPath: '/mc/meshctrl.js',
      url: 'wss://127.0.0.1:4430',
      loginKey: 'deadbeef',
    });
    assert.ok(client);

    const tools = createRemoteDesktopTools(/** @type {any} */ ({}));
    assert.ok(Array.isArray(tools));
    assert.ok(tools.some((t) => t.name === 'remote_desktop_status'));
    assert.ok(tools.some((t) => t.name === 'remote_desktop_revoke_all'));
  });
});
