import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { homedir } from 'node:os';

const args = process.argv.slice(2);
const dir = resolve('.');
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const shots = opt('--shots', null);

function findPlaywright() {
  const roots = [dir, resolve(dir, '..'), ...readdirSync(resolve(dir, '..')).map((d) => resolve(dir, '..', d))];
  for (const r of roots) {
    const p = join(r, 'node_modules', 'playwright-core');
    if (existsSync(p)) return createRequire(join(r, 'package.json'))('playwright-core');
  }
  throw new Error('playwright-core not found');
}
const { chromium } = findPlaywright();

const types = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.ts': 'text/plain',
  '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.ogg': 'audio/ogg', '.opus': 'audio/ogg', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.ttf': 'font/ttf', '.woff2': 'font/woff2' };
const server = createServer((req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^\/+/, '') || 'index.html';
  if (path === 'api/v1/time') { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ serverTime: Date.now(), serverTimeIso: new Date().toISOString() })); return; }
  const parts = path.split('/');
  if (parts.some((p) => p.startsWith('.') || p === '..') || ['tests', 'tools', 'node_modules'].includes(parts[0])) { res.writeHead(404).end(); return; }
  const file = join(dir, path);
  if (!existsSync(file) || !statSync(file).isFile()) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const url = `http://127.0.0.1:${server.address().port}/`;


const extraArgs = process.env.CHROME_EXTRA_ARGS ? JSON.parse(process.env.CHROME_EXTRA_ARGS) : [];
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, args: ['--no-sandbox', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required', ...extraArgs] });
const close = () => browser.close();
const OUT = 'out/playtest/casual'; mkdirSync(OUT, { recursive: true });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
page.on('console', (m) => { if (m.type() === 'error' || m.type()==='warning') console.log('console error:', m.text()); });
page.on('pageerror', (e) => console.log('pageerror', e.message));
await page.goto(url + '?webgl2=1', { waitUntil: 'load', timeout: 120000 });
await page.waitForFunction(() => ['running', 'error'].includes(document.documentElement.dataset.starhermit), null, { timeout: 90000 });
console.log('state', await page.evaluate(() => document.documentElement.dataset.starhermit));
await page.waitForTimeout(12000);
console.log(await page.evaluate(() => JSON.stringify({c: [...document.querySelectorAll('canvas')].map(c=>[c.width,c.height]), st: document.getElementById('starhermit-status')?.textContent, vis: document.visibilityState})));
let n = 0;
const shot = async (label) => { await page.waitForTimeout(500); await page.screenshot({ timeout: 120000, path: `${OUT}/${String(++n).padStart(2, '0')}.png` }); console.log('shot', n, label); };
const click = async (x, y, label) => { console.log('click', label, x, y); await page.mouse.move(x, y, { steps: 3 }); await page.waitForTimeout(700); await page.mouse.down(); await page.waitForTimeout(400); await page.mouse.up(); await page.waitForTimeout(3000); };
const drag = async (pts) => { await page.mouse.move(...pts[0]); await page.mouse.down(); await page.waitForTimeout(80); for (const p of pts.slice(1)) { await page.mouse.move(...p, { steps: 4 }); await page.waitForTimeout(40); } await page.mouse.up(); await page.waitForTimeout(600); };
const P = JSON.parse(process.env.PLAN || '[]');

await shot('title');
for (const [x,y] of (process.env.CLICKS||'').split(';').filter(Boolean).map(c=>c.split(',').map(Number))) { await click(x,y,'c'); await shot('after'); }
await close(); server.close(); process.exit(0);
