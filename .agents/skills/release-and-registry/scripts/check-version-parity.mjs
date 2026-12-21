// @ts-check
/**
 * Verifies version parity across package.json, package-lock.json, and server.json.
 */
import { readFileSync } from 'node:fs';

const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
const srv = JSON.parse(readFileSync('server.json', 'utf8'));

const pkgVer = pkg.version;
const lockVer = lock.version;
const lockRootVer = lock.packages?.['']?.version;
const srvVer = srv.version;
const srvPkgVer = Array.isArray(srv.packages) ? srv.packages[0]?.version : undefined;

const all = {
  'package.json': pkgVer,
  'package-lock.json': lockVer,
  'package-lock.json (packages[""])': lockRootVer,
  'server.json': srvVer,
  'server.json (packages[0])': srvPkgVer,
};
const mismatched = Object.entries(all).filter(([, v]) => v !== pkgVer);
if (mismatched.length > 0) {
  console.error('Version mismatch detected:');
  for (const [k, v] of Object.entries(all)) console.error(`  ${k}: ${v}`);
  process.exit(1);
}
console.log(`Version parity OK: ${pkgVer}`);
