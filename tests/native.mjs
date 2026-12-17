// Native client checks on the StarHermit engine: the TypeScript type check,
// `starhermit check .` (manifest, package, browser module linking, 120
// headless frames; any warning fails), then every tests/native/*.play script
// as a signed-out offscreen run (--render-check) that drives the real UI.
// Also checks that the committed web index (starhermit-files.json) matches
// the files, i.e. that `npm run package` ran after the last change. STARHERMIT
// names the runtime (default: the published 1.71.0 Linux runtime under
// ~/sh/runtime); TSC the TypeScript compiler (default ~/sh/runtime/ts).
import { execFileSync, execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const fallback = join(homedir(), 'sh/runtime/1.71.0/starhermit-1.71.0-linux-x86_64/starhermit');
const exe = process.env.STARHERMIT || (existsSync(fallback) ? fallback : null);
const tsc = process.env.TSC || join(homedir(), 'sh/runtime/ts/node_modules/.bin/tsc');
let failed = 0;
const fail = (name, e) => { failed++; console.log(`not ok - ${name}\n${String(e.stderr || e.stdout || e.message || e).trim()}`); };

const { files: index, excluded = [] } = JSON.parse(readFileSync(join(root, 'starhermit-files.json'), 'utf8'));
const left = (f) => excluded.some((e) => (e.endsWith('/') ? f.startsWith(e) : f === e));
const tracked = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '--deduplicate'], { cwd: root, encoding: 'utf8' })
  .split('\n').filter((f) => f && f !== 'starhermit-files.json' && !left(f) && !f.split('/').some((p) => p.startsWith('.')));
const stale = tracked.filter((f) => {
  let data; try { data = readFileSync(join(root, f)); } catch { return false; }
  return !index[f] || index[f].sha256 !== createHash('sha256').update(data).digest('hex');
}).concat(Object.keys(index).filter((f) => !tracked.includes(f)));
if (stale.length) fail('web index is up to date', `stale (run npm run package): ${stale.join(', ')}`);
else console.log('ok - web index matches the files');

// .starhermit/starhermit.d.ts is generated and gitignored. Refresh it from
// this runtime before tsc so a stale copy cannot hide the pinned API.
if (exe) {
  try { execFileSync(exe, ['types', '.'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); console.log('ok - starhermit types'); }
  catch (e) { fail('starhermit types', e); }
}
if (existsSync(tsc)) {
  try { execFileSync(tsc, ['-p', '.'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }); console.log('ok - tsc'); }
  catch (e) { fail('tsc', e); }
} else console.log('SKIP tsc: set TSC to a TypeScript 5 compiler');

if (!exe) {
  console.log('SKIP engine checks: set STARHERMIT to the engine runtime');
  process.exit(failed ? 1 : 0);
}
try {
  const out = execFileSync(exe, ['check', '.', '--quiet', '--no-motion-blur'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const warnings = out.split('\n').filter((l) => /^warning/i.test(l));
  if (warnings.length) fail('starhermit check', warnings.join('\n'));
  else console.log('ok - starhermit check');
} catch (e) { fail('starhermit check', e); }
const [shard, shards] = (process.env.PLAY_SHARD || '0/1').split('/').map(Number);
const scripts = readdirSync(join(root, 'tests', 'native')).filter((n) => n.endsWith('.play')).sort().filter((_, i) => i % shards === shard);
// The scripts are independent: run a few at once so the whole set fits a CI job.
const results = new Map();
let nextScript = 0;
async function worker() {
  while (nextScript < scripts.length) {
    const f = scripts[nextScript++];
    const began = Date.now();
    try {
      await execFileAsync(exe, ['.', '--render-check', '--no-motion-blur', '--guest', '--watchdog-seconds', '60', '--script', `tests/native/${f}`], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
      results.set(f, null);
      console.log(`  (${f}: ${Math.round((Date.now() - began) / 1000)} s)`);
    } catch (e) { results.set(f, e); }
  }
}
await Promise.all(Array.from({ length: Math.min(Number(process.env.PLAY_JOBS) || 2, scripts.length) }, worker));
for (const f of scripts) {
  const e = results.get(f);
  if (e) fail(f, e); else console.log(`ok - ${f}`);
}
console.log(failed ? `NATIVE FAIL — ${failed} failed` : 'NATIVE PASS');
process.exit(failed ? 1 : 0);
