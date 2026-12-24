// @ts-check
import path from 'node:path';

const SENSITIVE_EXTENSIONS = new Set(['.pem', '.key', '.pfx', '.p12', '.kdbx', '.jks', '.ppk', '.p8', '.ovpn', '.der']);
const SENSITIVE_BASENAMES = new Set([
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.git-credentials',
  '.envrc',
  '.htpasswd',
  'mcp-loginkey.txt',
  'ipc.json',
  'aria2-secret',
  'webhook-secrets.json',
  'oauth.json',
  'keyring.json',
  'elevated-bootstrap.json',
  'worker-policy.json',
  'secrets.json',
  'credentials.json',
]);
const SAFE_ENV_SUFFIXES = ['.example', '.sample', '.template', '.dist'];

/**
 * Checks whether a mount-relative path refers to a sensitive secret file
 * that must be blocked by the Secret Guard.
 *
 * @param {string} relPath - Slash-normalized path relative to the mount root.
 * @param {{ isWrite?: boolean, shellEnabled?: boolean, enabled?: boolean }} [options]
 * @returns {{ blocked: boolean, reason?: string }}
 */
export function checkSecretGuard(relPath, options = {}) {
  const normLower = String(relPath || '')
    .replace(/\\/g, '/')
    .toLowerCase();
  if (/(?:^|\/)profiles\/(?:chrome|chromium|msedge|firefox|webkit)\/states\/[^/]+\.json$/.test(normLower)) {
    return {
      blocked: true,
      reason: 'Browser storageState.json session file is protected by Secret Guard.',
    };
  }
  if (options.enabled === false) return { blocked: false };
  const norm = String(relPath || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '');
  if (!norm) return { blocked: false };

  const segments = norm.split('/').filter(Boolean);
  const lowerSegments = segments.map((s) => s.replace(/[. ]+$/, '').toLowerCase());
  const base = lowerSegments[lowerSegments.length - 1] || '';

  // Block writes into .git/ when shell is disabled
  if (options.isWrite && !options.shellEnabled && lowerSegments.includes('.git')) {
    return { blocked: true, reason: 'Secret Guard: writing inside .git/ is blocked while shell access is disabled.' };
  }

  // Block .ssh/*, .gnupg/*, .kube/config, .docker/config.json, .aws/credentials, and MeshCentral runtime data/files directories
  if (lowerSegments.includes('.ssh') || lowerSegments.includes('.gnupg')) {
    return { blocked: true, reason: `Secret Guard: access to key/keyring path "${norm}" is blocked.` };
  }
  if (lowerSegments.includes('.kube') && base === 'config') {
    return { blocked: true, reason: `Secret Guard: access to kubeconfig "${norm}" is blocked.` };
  }
  if (lowerSegments.includes('.docker') && base === 'config.json') {
    return { blocked: true, reason: `Secret Guard: access to Docker config "${norm}" is blocked.` };
  }
  if (lowerSegments.includes('.aws') && (base === 'credentials' || base === 'config')) {
    return { blocked: true, reason: `Secret Guard: access to AWS credentials "${norm}" is blocked.` };
  }
  if (
    lowerSegments.includes('meshcentral-data') ||
    lowerSegments.includes('meshcentral-files') ||
    lowerSegments.includes('meshcentral-backups')
  ) {
    return { blocked: true, reason: `Secret Guard: access to MeshCentral runtime path "${norm}" is blocked.` };
  }

  // Block .env* except .env.example / .env.sample / .env.template / .env.dist
  if (base === '.env' || base.startsWith('.env.')) {
    const isSafeTemplate = SAFE_ENV_SUFFIXES.some((sfx) => base.endsWith(sfx));
    if (!isSafeTemplate) {
      return { blocked: true, reason: `Secret Guard: access to environment file "${norm}" is blocked.` };
    }
  }

  if (SENSITIVE_BASENAMES.has(base)) {
    return { blocked: true, reason: `Secret Guard: access to sensitive file "${norm}" is blocked.` };
  }

  const ext = path.extname(base);
  if (SENSITIVE_EXTENSIONS.has(ext)) {
    return { blocked: true, reason: `Secret Guard: access to private key/keystore "${norm}" is blocked.` };
  }

  return { blocked: false };
}
