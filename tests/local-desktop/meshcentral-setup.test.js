// @ts-check
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildMeshCentralConfig,
  DEFAULT_DEVICE_GROUP_CONSENT,
  DEFAULT_DEVICE_GROUP_DESC,
  DEFAULT_DEVICE_GROUP_NAME,
  ensureDefaultDeviceGroup,
  ensureMeshCentralBootstrapped,
  extractLoginTokenKey,
  hasInternalMeshCentralCerts,
  inspectMeshCentralWebCert,
  provisionTailscaleMeshCentralCert,
  resolveDefaultMeshCentralBaseDir,
  resolveMeshCentralPaths,
  syncMeshCentralConfigFile,
} from '../../scripts/setup-meshcentral.mjs';
import { checkSecretGuard } from '../../src/local-folder/secret-guard.js';
import { parseConfig } from '../../src/shared/config.js';
import {
  DEFAULT_MESHCENTRAL_SETTINGS,
  mergeMeshCentralSettings,
  SettingsStore,
} from '../../src/shared/settings-store.js';

describe('MeshCentral Phase 1: settings, bootstrap, and Secret Guard', () => {
  it('applies required MeshCentral defaults and enforces strict validation ranges', async () => {
    assert.deepEqual(DEFAULT_MESHCENTRAL_SETTINGS, {
      enabled: true,
      port: 4430,
      lanOnly: true,
      externalHost: '',
      defaultNodeId: '',
      defaultDurationMinutes: 60,
      interactiveControl: true,
      allowFileSharing: true,
      consentMode: 'notify',
      loginUser: 'admin',
      allowPowerActions: false,
      allowDestructivePower: false,
    });

    const merged = mergeMeshCentralSettings({
      enabled: false,
      port: 4443,
      lanOnly: false,
      externalHost: 'https://desktop.example.test/',
      defaultNodeId: 'node//abc123',
      defaultDurationMinutes: 9999,
      interactiveControl: false,
      allowFileSharing: false,
      consentMode: /** @type {any} */ ('PROMPT'),
      loginUser: 'operator.admin',
    });
    assert.equal(merged.enabled, false);
    assert.equal(merged.port, 4443);
    assert.equal(merged.lanOnly, false);
    assert.equal(merged.externalHost, 'desktop.example.test');
    assert.equal(merged.defaultNodeId, 'node//abc123');
    assert.equal(merged.defaultDurationMinutes, 480);
    assert.equal(merged.interactiveControl, false);
    assert.equal(merged.allowFileSharing, false);
    assert.equal(merged.consentMode, 'prompt');
    assert.equal(merged.loginUser, 'operator.admin');

    // Out-of-range port (<1024 / >65535), consentMode 'none', duration <5, and invalid values are rejected/clamped
    const invalid = mergeMeshCentralSettings({
      port: 443,
      defaultDurationMinutes: 1,
      externalHost: 'bad host\nwith spaces',
      consentMode: /** @type {any} */ ('none'),
      loginUser: 'bad user; rm -rf',
    });
    assert.equal(invalid.port, 4430);
    assert.equal(invalid.defaultDurationMinutes, 5);
    assert.equal(invalid.externalHost, '');
    assert.equal(invalid.consentMode, 'notify');
    assert.equal(invalid.loginUser, 'admin');
    assert.equal(invalid.allowPowerActions, false);
    assert.equal(invalid.allowDestructivePower, false);

    // allowDestructivePower is forced false whenever allowPowerActions is false
    const powerLocked = mergeMeshCentralSettings({ allowDestructivePower: true });
    assert.equal(powerLocked.allowPowerActions, false);
    assert.equal(powerLocked.allowDestructivePower, false);

    const powerEnabled = mergeMeshCentralSettings({ allowPowerActions: true, allowDestructivePower: true });
    assert.equal(powerEnabled.allowPowerActions, true);
    assert.equal(powerEnabled.allowDestructivePower, true);

    const powerDisabled = mergeMeshCentralSettings({ allowPowerActions: false }, powerEnabled);
    assert.equal(powerDisabled.allowPowerActions, false);
    assert.equal(powerDisabled.allowDestructivePower, false);

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mc-settings-'));
    try {
      const configFile = path.join(tmpDir, 'config.json');
      const store = new SettingsStore(configFile);
      await store.update({
        services: {
          desktop: {
            meshcentral: {
              port: 4435,
              defaultDurationMinutes: 45,
              consentMode: 'prompt',
            },
          },
        },
      });
      const reloaded = await new SettingsStore(configFile).load();
      assert.equal(reloaded.services.desktop.meshcentral.port, 4435);
      assert.equal(reloaded.services.desktop.meshcentral.defaultDurationMinutes, 45);
      assert.equal(reloaded.services.desktop.meshcentral.consentMode, 'prompt');
      assert.equal(reloaded.services.desktop.meshcentral.allowFileSharing, true);

      const cfgDefault = parseConfig(['--data-dir', tmpDir], {});
      assert.equal(cfgDefault.meshcentralDir, path.join(path.resolve(tmpDir), 'meshcentral'));
      assert.equal(cfgDefault.services.desktop.meshcentral.port, 4435);

      const customMcDir = path.join(tmpDir, 'custom-mc');
      const cfgCustom = parseConfig(['--data-dir', tmpDir], { LOCAL_MCP_MESHCENTRAL_DIR: customMcDir });
      assert.equal(cfgCustom.meshcentralDir, path.resolve(customMcDir));
      assert.equal(
        resolveDefaultMeshCentralBaseDir({ LOCAL_MCP_MESHCENTRAL_DIR: customMcDir }),
        path.resolve(customMcDir)
      );
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('builds hardened config.json with SelfUpdate:false and preserves SessionKey & unmanaged keys on merge', async () => {
    const first = buildMeshCentralConfig({ port: 4430, lanOnly: true }, { filesDir: '/tmp/mc/meshcentral-files' });
    const s1 = /** @type {Record<string, unknown>} */ (first.settings);
    const d1 = /** @type {Record<string, Record<string, unknown>>} */ (first.domains);
    assert.equal(s1.Port, 4430);
    assert.equal(s1.RedirPort, 0);
    assert.equal(s1.MpsPort, 0);
    assert.equal(s1.ExactPorts, true);
    assert.equal(s1.AllowLoginToken, true);
    assert.equal(s1.LanOnly, true);
    assert.equal(s1.SelfUpdate, false);
    assert.equal(s1.filespath, '/tmp/mc/meshcentral-files');
    assert.deepEqual(s1.autoBackup, {
      backupPath: path.join('/tmp/mc', 'meshcentral-backups'),
      keepLastDaysBackup: 3,
    });
    assert.match(String(s1.SessionKey), /^[0-9a-f]{128}$/);
    assert.equal(d1[''].newAccounts, false);
    assert.equal(d1[''].allowFraming, false);

    // Preserves explicit autoBackup: false opt-out
    const disabledBackup = buildMeshCentralConfig(
      { port: 4430 },
      { filesDir: '/tmp/mc/meshcentral-files', existingConfig: { settings: { autoBackup: false } } }
    );
    assert.equal(/** @type {Record<string, unknown>} */ (disabledBackup.settings).autoBackup, false);

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mc-merge-'));
    try {
      const paths = resolveMeshCentralPaths(tmpDir);
      const created = await syncMeshCentralConfigFile(paths, { port: 4430, lanOnly: true });
      assert.equal(created.created, true);
      assert.equal(created.updated, false);
      assert.equal(existsSync(paths.backupsDir), true);

      // Add an unmanaged custom key and autoBackup option, then verify sync preserves both SessionKey, custom keys, and redirects backupPath
      const raw = JSON.parse(await readFile(paths.configFile, 'utf8'));
      const originalSessionKey = raw.settings.SessionKey;
      raw.settings.CustomOperatorFlag = 'keep-me';
      raw.settings.autoBackup = { keepLastDaysBackup: 5 };
      await writeFile(paths.configFile, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');

      const merged = await syncMeshCentralConfigFile(paths, {
        port: 4444,
        lanOnly: false,
        externalHost: 'host.lan',
      });
      assert.equal(merged.created, false);
      assert.equal(merged.updated, true);

      const saved = JSON.parse(await readFile(paths.configFile, 'utf8'));
      assert.equal(saved.settings.SessionKey, originalSessionKey);
      assert.equal(saved.settings.CustomOperatorFlag, 'keep-me');
      assert.equal(saved.settings.Port, 4444);
      assert.equal(saved.settings.LanOnly, false);
      assert.equal(saved.settings.SelfUpdate, false);
      assert.equal(saved.settings.Cert, 'host.lan');
      assert.deepEqual(saved.settings.autoBackup, {
        keepLastDaysBackup: 5,
        backupPath: paths.backupsDir,
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('extracts hexadecimal login token key from noisy stdout and rejects invalid output', () => {
    const fakeKey = 'ab'.repeat(80);
    const extracted = extractLoginTokenKey(`MeshCentral starting...\n${fakeKey}\n`);
    assert.equal(extracted, fakeKey);
    assert.throws(() => extractLoginTokenKey('no key here'), /valid hexadecimal login token key/);
  });

  it('bootstraps config.json, admin account, and mcp-loginkey.txt idempotently with isolated cwd', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mc-boot-'));
    try {
      const fakeKey = 'cd'.repeat(80);
      /** @type {Array<{ file: string, args: string[], cwd?: string }>} */
      const calls = [];
      const paths = resolveMeshCentralPaths(tmpDir);

      const mockExec = async (
        /** @type {string} */ file,
        /** @type {string[]} */ args,
        /** @type {{ cwd?: string }} */ opts
      ) => {
        calls.push({ file, args, cwd: opts.cwd });
        if (args.includes('--createaccount')) {
          await writeFile(paths.dbFile, '{"_id":"user//admin"}\n', 'utf8');
          return { stdout: 'Done.\n', stderr: '' };
        }
        if (args.includes('--adminaccount')) {
          return { stdout: 'Done.\n', stderr: '' };
        }
        if (args.includes('--logintokenkey')) {
          return { stdout: `${fakeKey}\n`, stderr: '' };
        }
        return { stdout: '', stderr: '' };
      };

      const first = await ensureMeshCentralBootstrapped({
        baseDir: tmpDir,
        execFileFn: mockExec,
      });
      assert.equal(first.createdConfig, true);
      assert.equal(first.updatedConfig, false);
      assert.equal(first.createdAccount, true);
      assert.equal(first.createdLoginKey, true);
      assert.equal(first.skipped, false);
      assert.equal(existsSync(paths.configFile), true);
      assert.equal(existsSync(paths.loginKeyFile), true);
      assert.equal((await readFile(paths.loginKeyFile, 'utf8')).trim(), fakeKey);

      if (process.platform !== 'win32') {
        const st = await stat(paths.loginKeyFile);
        assert.equal(st.mode & 0o777, 0o600);
      }

      assert.equal(calls.length, 3);
      for (const c of calls) {
        assert.equal(c.cwd, paths.baseDir);
        assert.ok(c.args.includes('--datapath'));
        assert.ok(c.args.includes('--filespath'));
      }
      assert.ok(calls[0].args.includes('--createaccount'));
      assert.ok(calls[0].args.includes('--pass'));
      assert.ok(calls[1].args.includes('--adminaccount'));
      assert.ok(calls[2].args.includes('--logintokenkey'));

      // Second run is strictly idempotent and performs zero subprocess calls
      const second = await ensureMeshCentralBootstrapped({
        baseDir: tmpDir,
        execFileFn: mockExec,
      });
      assert.equal(second.createdConfig, false);
      assert.equal(second.updatedConfig, false);
      assert.equal(second.createdAccount, false);
      assert.equal(second.createdLoginKey, false);
      assert.equal(calls.length, 3);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('ensures the default "Local MCP" device group with consent 69 via meshctrl.js', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mc-grp-'));
    try {
      let groups = /** @type {Array<{ _id: string, name: string }>} */ ([]);
      /** @type {string[][]} */
      const invocations = [];
      const mockExec = async (/** @type {string} */ _file, /** @type {string[]} */ args) => {
        invocations.push(args);
        if (args.includes('ListDeviceGroups')) {
          return { stdout: JSON.stringify(groups), stderr: '' };
        }
        if (args.includes('AddDeviceGroup')) {
          groups = [{ _id: 'mesh//localmcp', name: DEFAULT_DEVICE_GROUP_NAME }];
          return { stdout: 'Done.\n', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      };

      const created = await ensureDefaultDeviceGroup({ baseDir: tmpDir, execFileFn: mockExec });
      assert.equal(created.created, true);
      assert.equal(created.groupName, DEFAULT_DEVICE_GROUP_NAME);
      assert.equal(created.meshId, 'mesh//localmcp');
      assert.equal(invocations.length, 3);
      assert.ok(invocations[1].includes('AddDeviceGroup'));
      assert.ok(invocations[1].includes(DEFAULT_DEVICE_GROUP_DESC));
      assert.ok(invocations[1].includes(String(DEFAULT_DEVICE_GROUP_CONSENT)));

      const existing = await ensureDefaultDeviceGroup({ baseDir: tmpDir, execFileFn: mockExec });
      assert.equal(existing.created, false);
      assert.equal(existing.meshId, 'mesh//localmcp');
      assert.equal(invocations.length, 4);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('blocks MeshCentral runtime directories and mcp-loginkey.txt in Secret Guard', () => {
    assert.equal(checkSecretGuard('mcp-loginkey.txt').blocked, true);
    assert.equal(checkSecretGuard('nested/mcp-loginkey.txt').blocked, true);
    assert.equal(checkSecretGuard('meshcentral-data/config.json').blocked, true);
    assert.equal(checkSecretGuard('meshcentral-data/meshcentral.db').blocked, true);
    assert.equal(checkSecretGuard('meshcentral-files/shared/secret.bin').blocked, true);
    assert.equal(checkSecretGuard('meshcentral-backups/meshcentral-autobackup-2026-12-15.zip').blocked, true);
    assert.equal(checkSecretGuard('scripts/setup-meshcentral.mjs').blocked, false);
  });

  it('provisions trusted Tailscale TLS certs atomically with KeepCerts:true once internal certs exist', async () => {
    const req = createRequire(import.meta.url);
    const mcReq = createRequire(req.resolve('meshcentral/package.json'));
    const forge = mcReq('node-forge');

    /**
     * Generates a synthetic X.509 cert + private key pair offline via node-forge.
     *
     * @param {{ cn: string, issuerOrg: string, issuerCn: string, daysValid: number }} opts
     * @returns {{ certPem: string, keyPem: string }}
     */
    const makeTestCert = ({ cn, issuerOrg, issuerCn, daysValid }) => {
      const keys = forge.pki.rsa.generateKeyPair(1024);
      const cert = forge.pki.createCertificate();
      cert.publicKey = keys.publicKey;
      cert.serialNumber = '01';
      cert.validity.notBefore = new Date(Date.now() - 60_000);
      cert.validity.notAfter = new Date(Date.now() + daysValid * 86_400_000);
      cert.setSubject([{ name: 'commonName', value: cn }]);
      cert.setIssuer([
        { name: 'organizationName', value: issuerOrg },
        { name: 'commonName', value: issuerCn },
      ]);
      cert.setExtensions([{ name: 'subjectAltName', altNames: [{ type: 2, value: cn }] }]);
      cert.sign(keys.privateKey, forge.md.sha256.create());
      return {
        certPem: forge.pki.certificateToPem(cert),
        keyPem: forge.pki.privateKeyToPem(keys.privateKey),
      };
    };

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lmcp-mc-tscert-'));
    try {
      const paths = resolveMeshCentralPaths(tmpDir);
      await mkdir(paths.dataDir, { recursive: true });
      await syncMeshCentralConfigFile(paths, { port: 4430 });

      // 1. Fresh dir without MeshCentral's 4 internal RSA cert pairs defers cleanly
      assert.equal(hasInternalMeshCentralCerts(paths), false);
      const deferred = await provisionTailscaleMeshCentralCert({
        paths,
        execFileFn: async () => {
          throw new Error('should not be called before internal certs exist');
        },
      });
      assert.equal(deferred.provisioned, false);
      assert.equal(deferred.skipped, true);
      assert.equal(deferred.reason, 'internal_certs_missing');

      // Seed the 4 internal RSA cert pairs
      for (const name of [
        'root-cert-public.crt',
        'root-cert-private.key',
        'mpsserver-cert-public.crt',
        'mpsserver-cert-private.key',
        'agentserver-cert-public.crt',
        'agentserver-cert-private.key',
        'codesign-cert-public.crt',
        'codesign-cert-private.key',
      ]) {
        await writeFile(path.join(paths.dataDir, name), 'stub\n', 'utf8');
      }
      assert.equal(hasInternalMeshCentralCerts(paths), true);

      // 2. Tailscale unavailable -> graceful skip
      const unavailable = await provisionTailscaleMeshCentralCert({
        paths,
        execFileFn: async () => {
          throw new Error('ENOENT tailscale');
        },
      });
      assert.equal(unavailable.provisioned, false);
      assert.equal(unavailable.skipped, true);
      assert.equal(unavailable.reason, 'tailscale_unavailable');

      // 3. Successful Tailscale cert provisioning writes cert+key atomically and enables KeepCerts:true
      const { certPem, keyPem } = makeTestCert({
        cn: 'sam-pc.tail.ts.net',
        issuerOrg: "Let's Encrypt",
        issuerCn: 'YE2',
        daysValid: 80,
      });
      /** @type {string[][]} */
      const tsCalls = [];
      const mockTailscaleExec = async (/** @type {string} */ _file, /** @type {string[]} */ args) => {
        tsCalls.push(args);
        if (args[0] === 'status') {
          return { stdout: JSON.stringify({ Self: { DNSName: 'sam-pc.tail.ts.net.' } }), stderr: '' };
        }
        if (args[0] === 'cert') {
          const cf = args[args.indexOf('--cert-file') + 1];
          const kf = args[args.indexOf('--key-file') + 1];
          await writeFile(cf, certPem, 'utf8');
          await writeFile(kf, keyPem, 'utf8');
          return { stdout: '', stderr: '' };
        }
        return { stdout: '', stderr: '' };
      };

      const res1 = await provisionTailscaleMeshCentralCert({
        paths,
        execFileFn: mockTailscaleExec,
      });
      assert.equal(res1.provisioned, true);
      assert.equal(res1.updated, true);
      assert.equal(res1.dnsName, 'sam-pc.tail.ts.net');
      assert.equal(res1.reason, 'provisioned');
      assert.equal(res1.certInfo?.isTailscale, true);
      assert.equal(res1.certInfo?.trusted, true);
      assert.equal(res1.certInfo?.commonName, 'sam-pc.tail.ts.net');
      assert.match(String(res1.certInfo?.issuer), /Let's Encrypt/);

      const savedCfg = JSON.parse(await readFile(paths.configFile, 'utf8'));
      assert.equal(savedCfg.settings.KeepCerts, true);
      if (process.platform !== 'win32') {
        const keyStat = await stat(paths.webKeyFile);
        assert.equal(keyStat.mode & 0o777, 0o600);
      }

      // 4. Subsequent call skips `tailscale cert` while cert still has >30 days remaining
      const callsBefore = tsCalls.length;
      const res2 = await provisionTailscaleMeshCentralCert({
        paths,
        execFileFn: mockTailscaleExec,
      });
      assert.equal(res2.provisioned, true);
      assert.equal(res2.updated, false);
      assert.equal(res2.reason, 'already_valid');
      assert.equal(tsCalls.length, callsBefore + 1); // Only `status --json`, no `cert` call

      // 5. ensureMeshCentralBootstrapped also invokes Tailscale cert provisioning when internal certs exist
      await writeFile(paths.dbFile, '{"_id":"user//admin"}\n', 'utf8');
      await writeFile(paths.loginKeyFile, `${'ef'.repeat(80)}\n`, 'utf8');
      const bootRes = await ensureMeshCentralBootstrapped({
        baseDir: tmpDir,
        execFileFn: async () => ({ stdout: '', stderr: '' }),
        tailscaleExecFileFn: mockTailscaleExec,
      });
      assert.equal(bootRes.tailscaleCert?.provisioned, true);
      assert.equal(bootRes.tailscaleCert?.dnsName, 'sam-pc.tail.ts.net');

      // 6. inspectMeshCentralWebCert identifies self-signed MeshCentralRoot certs as untrusted
      const selfSigned = makeTestCert({
        cn: 'un-configured',
        issuerOrg: 'unknown',
        issuerCn: 'MeshCentralRoot-c09660',
        daysValid: 365,
      });
      await writeFile(paths.webCertFile, selfSigned.certPem, 'utf8');
      const selfInfo = inspectMeshCentralWebCert(paths);
      assert.equal(selfInfo.exists, true);
      assert.equal(selfInfo.trusted, false);
      assert.equal(selfInfo.isTailscale, false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
