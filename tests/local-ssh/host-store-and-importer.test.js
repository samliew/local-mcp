// @ts-check
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';
import { parseAnsibleInventory, parseSshConfig } from '../../src/local-ssh/config-importer.js';
import { SshHostStore } from '../../src/local-ssh/host-store.js';
import { computeHostKeyFingerprint, ManagedSshClient } from '../../src/local-ssh/ssh-client.js';
import { createSshTools } from '../../src/local-ssh/tools.js';
import { AuthCooldownTracker } from '../../src/shared/auth-cooldown.js';

function createMemorySettingsStore() {
  let state = { services: { ssh: {} }, sshSecrets: {} };
  return /** @type {any} */ ({
    get: () => state,
    update: async (/** @type {any} */ patch) => {
      if (patch.services?.ssh) {
        state = { ...state, services: { ...state.services, ssh: { ...state.services.ssh, ...patch.services.ssh } } };
      }
      if (patch.sshSecrets) {
        state = { ...state, sshSecrets: patch.sshSecrets };
      }
    },
  });
}

describe('Phase 5 — Local SSH host store, importers, TOFU pinning & MCP tools', () => {
  it('parses ~/.ssh/config with Include, ProxyJump, UNC rejection, and ProxyCommand approval gating', async () => {
    const mainCfg = `
Include extra.conf
Host *
  ServerAliveInterval 60
Host pq-vps
  HostName 203.0.113.10
  User sam
  Port 2222
  IdentityFile ~/.ssh/id_ed25519
Host bad-unc
  HostName 198.51.100.5
  IdentityFile \\\\fileserver\\share\\id_rsa
Host jump-target
  HostName 10.0.0.5
  ProxyJump pq-vps
  ProxyCommand ssh -W %h:%p bastion
`;
    const extraCfg = `
Host homelab
  HostName 192.168.1.50
  User admin
`;
    const parsed = await parseSshConfig(mainCfg, {
      baseDir: '/tmp/ssh-test',
      readInclude: async (fp) => (fp.endsWith('extra.conf') ? extraCfg : null),
    });
    assert.equal(parsed.hosts.length, 4);
    const pq = parsed.hosts.find((h) => h.name === 'pq-vps');
    assert.equal(pq?.hostname, '203.0.113.10');
    assert.equal(pq?.port, 2222);
    assert.equal(pq?.username, 'sam');
    const badUnc = parsed.hosts.find((h) => h.name === 'bad-unc');
    assert.equal(badUnc?.identityFile, undefined);
    const jump = parsed.hosts.find((h) => h.name === 'jump-target');
    assert.equal(jump?.proxyCommandApproved, false);
    assert.ok(parsed.warnings.some((w) => w.includes('UNC')));
    assert.ok(parsed.warnings.some((w) => w.includes('ProxyCommand')));
  });

  it('parses Ansible INI inventories, ignores plaintext passwords, and merges group defaults idempotently', async () => {
    const ini = `
[web]
web01 ansible_host=10.1.0.10 ansible_password=supersecret
web02 ansible_host=10.1.0.11 ansible_ssh_private_key_file=\\\\bad\\unc\\key

[web:vars]
ansible_user=deploy
ansible_port=2200
`;
    const parsed = parseAnsibleInventory(ini);
    assert.equal(parsed.hosts.length, 2);
    assert.equal(parsed.groups.web.username, 'deploy');
    assert.equal(parsed.groups.web.port, 2200);
    assert.ok(parsed.warnings.some((w) => w.includes('plaintext password')));
    assert.ok(parsed.warnings.some((w) => w.includes('UNC')));

    const store = new SshHostStore({ settingsStore: createMemorySettingsStore() });
    const first = await store.importHosts(parsed.hosts, parsed.groups);
    assert.equal(first.added, 2);
    const web01 = store.resolveHost('web01');
    assert.equal(web01?.username, 'deploy');
    assert.equal(web01?.port, 2200);

    // Enable AI commands and verify re-import does not clobber operator permission flags.
    await store.upsertHost({ ...web01, allowAiCommands: true, notes: 'operator secret note' });
    const second = await store.importHosts(parsed.hosts, parsed.groups);
    assert.equal(second.updated, 2);
    assert.equal(store.resolveHost('web01')?.allowAiCommands, true);
    assert.equal(store.resolveHost('web01')?.notes, 'operator secret note');

    // AI listing strips operator notes.
    const aiHosts = store.listHosts({ forAi: true });
    assert.equal('notes' in aiHosts[0], false);
  });

  it('enforces TOFU host-key pinning, auth cooldown, dual opt-in, and remote exposure gates', async () => {
    const settingsStore = createMemorySettingsStore();
    const store = new SshHostStore({ settingsStore });
    const host = await store.upsertHost({
      name: 'prod-box',
      hostname: '10.9.0.1',
      port: 22,
      username: 'ops',
      allowAiCommands: true,
      allowAiFiles: false,
      allowRemoteMcp: false,
    });
    await store._updateSshSettings({ allowAiCommands: true, allowAiFiles: false });

    const serverKey = Buffer.from('mock-ed25519-host-key-v1');
    const serverKeyV2 = Buffer.from('mock-ed25519-host-key-v2');
    let currentKey = serverKey;
    let authShouldFail = false;

    const fakeClientFactory = () => {
      const ee = new EventEmitter();
      /** @type {any} */ (ee).connect = (/** @type {any} */ cfg) => {
        setImmediate(() => {
          const ok = cfg.hostVerifier(currentKey);
          if (!ok) {
            ee.emit('error', new Error('Host verification failed'));
            return;
          }
          if (authShouldFail) {
            ee.emit('error', new Error('All configured authentication methods failed'));
            return;
          }
          ee.emit('ready');
        });
      };
      /** @type {any} */ (ee).exec = (/** @type {any} */ cmd, /** @type {any} */ cb) => {
        const stream = new EventEmitter();
        /** @type {any} */ (stream).stderr = new EventEmitter();
        cb(null, stream);
        setImmediate(() => {
          stream.emit('data', Buffer.from(`ran:${cmd}`));
          stream.emit('close', 0);
        });
      };
      /** @type {any} */ (ee).end = () => {};
      return ee;
    };

    const cooldown = new AuthCooldownTracker({ cooldownMs: 60_000 });
    const client = new ManagedSshClient({ hostStore: store, authCooldown: cooldown, clientFactory: fakeClientFactory });

    // 1. AI call refuses unpinned host key.
    await assert.rejects(() => client.execCommand(host, 'uname -a'), /not pinned/i);

    // 2. Operator test without pinHostKey reports needsPin + fingerprint.
    const probe = await client.testConnection(host, { pinHostKey: false });
    assert.equal(probe.ok, false);
    assert.equal(probe.needsPin, true);
    assert.equal(probe.fingerprint, computeHostKeyFingerprint(serverKey));

    // 3. Operator test with pinHostKey pins and succeeds.
    const pinned = await client.testConnection(host, { pinHostKey: true });
    assert.equal(pinned.ok, true);

    // 4. AI exec now succeeds on pinned key.
    const execRes = await client.execCommand(host, 'uptime');
    assert.equal(execRes.exitCode, 0);
    assert.equal(execRes.stdout, 'ran:uptime');

    // 5. Changed host key is strictly rejected even during operator test.
    currentKey = serverKeyV2;
    const mismatch = await client.testConnection(host, { pinHostKey: true });
    assert.equal(mismatch.ok, false);
    assert.equal(mismatch.code, 'SSH_HOST_KEY_MISMATCH');
    currentKey = serverKey;

    // 6. Auth failure trips cooldown breaker.
    authShouldFail = true;
    await assert.rejects(() => client.execCommand(host, 'id'), /authentication methods failed/i);
    await assert.rejects(() => client.execCommand(host, 'id'), /paused for|account lockout/i);
    cooldown.clearTarget('ssh', host.id);
    authShouldFail = false;

    // 7. MCP tools enforce remote exposure gate and allowAiFiles isolation.
    const tools = createSshTools({
      getHostStore: () => store,
      getClient: () => client,
      getReadOnly: () => false,
      isEnforceRemoteTargetOptIn: () => true,
    });
    const listTool = tools.find((t) => t.name === 'ssh_list_hosts');
    const execTool = tools.find((t) => t.name === 'ssh_exec');
    assert.ok(listTool && execTool);
    const remoteList = /** @type {{ hosts: unknown[] }} */ (
      await listTool.handler({}, /** @type {any} */ ({ isRemoteClient: true }))
    );
    assert.equal(remoteList.hosts.length, 0);
    await assert.rejects(
      () =>
        execTool.handler(
          { host: 'prod-box', command: 'whoami' },
          /** @type {any} */ ({ isRemoteClient: true, requireApproval: async () => {} })
        ),
      /not enabled for Remote MCP/i
    );
  });
});
