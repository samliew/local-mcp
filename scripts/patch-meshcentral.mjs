// @ts-check
import fs from 'node:fs';
import path from 'node:path';

const targetPath = path.resolve('node_modules/meshcentral/meshcentral.js');
if (fs.existsSync(targetPath)) {
  const source = fs.readFileSync(targetPath, 'utf8');
  const patched = source.replaceAll("'node-windows@0.1.14'", "'node-windows@1.0.0-beta.8'");
  if (patched !== source) {
    fs.writeFileSync(targetPath, patched, 'utf8');
  }
}
