// @ts-check
/**
 * Prints the next 5-digit sequential commit prefix derived from the latest 20 commits.
 */
import { execFileSync } from 'node:child_process';

const log = execFileSync('git', ['log', '-n', '20', '--format=%s'], { encoding: 'utf8' });
let max = 0;
for (const line of log.split(/\r?\n/)) {
  const m = line.match(/^(\d{5})\s+/);
  if (m) max = Math.max(max, Number(m[1]));
}
console.log(String(max + 1).padStart(5, '0'));
