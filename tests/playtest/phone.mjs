import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync, statSync, mkdirSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve } from 'node:path';
import { homedir } from 'node:os';

const args = process.argv.slice(2);
const dir = resolve('.');
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const shots = 'out/playtest/phone';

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

const gpuChrome = existsSync(join(dir, '..', 'tools', 'gpu-chrome.mjs')) ? join(dir, '..', 'tools', 'gpu-chrome.mjs') : join(homedir(), 'games/tools/gpu-chrome.mjs');
const { launchChrome } = await import(gpuChrome);
const extra = process.env.CHROME_EXTRA_ARGS ? JSON.parse(process.env.CHROME_EXTRA_ARGS) : [];
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage', '--ignore-gpu-blocklist', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--autoplay-policy=no-user-gesture-required', ...extra] });
const gpu = 'swiftshader-gl'; const close = () => browser.close();
console.log(`# chrome on ${gpu}`);

const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 });
const page = await ctx.newPage();
const errs = [];
page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text()); });
page.on('pageerror', (e) => console.log('pageerror', e.message));

await page.goto(url + '?webgl2=1', { waitUntil: 'domcontentloaded' });
mkdirSync(shots, { recursive: true });
const cdp = await ctx.newCDPSession(page);
let n = 0;
const acc = () => page.locator('#starhermit-access').innerText().catch(() => '');
const shot = async (label) => { await page.waitForTimeout(600); const f = String(++n).padStart(2, '0'); try { await page.screenshot({ timeout: 150000, path: join(shots, `${f}.png`) }); } catch (e) { console.log('shotfail', e.message.slice(0,80)); } console.log('[shot]', f, label, '| ACC:', (await acc()).replace(/\s+/g, ' ').slice(0, 300)); };
const touch = async (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y], i) => ({ x, y, id: i + 1 })) });
const tp = async (x, y) => { await touch('touchStart', [[x, y]]); await page.waitForTimeout(80); await touch('touchEnd', []); await page.waitForTimeout(700); };
const drag = async (pts) => {
  await touch('touchStart', [pts[0]]); await page.waitForTimeout(60);
  for (const p of pts.slice(1)) { await touch('touchMove', [p]); await page.waitForTimeout(25); }
  await touch('touchEnd', []); await page.waitForTimeout(500);
};
const line = (x1, y1, x2, y2, k = 16) => Array.from({ length: k + 1 }, (_, i) => [x1 + ((x2 - x1) * i) / k, y1 + ((y2 - y1) * i) / k]);
// tap a control found by its accessible name (the same control a player sees)
const btn = async (re, t = 4000) => {
  const loc = page.getByRole('button', { name: re }).first();
  try { await loc.waitFor({ state: 'attached', timeout: t }); const b = await loc.boundingBox(); if (!b) return false; await tp(b.x + b.width / 2, b.y + b.height / 2); return true; } catch { return false; }
};
await page.waitForFunction(() => ['running', 'error'].includes(document.documentElement.dataset.starhermit), null, { timeout: 120000 }).catch(() => {});
await page.waitForTimeout(3000);
try {
  await page.waitForTimeout(8000);
  await shot('title');
  const steps = JSON.parse(process.env.FLOW || '[]');
  for (const st of (await import('./flow.mjs')).default) {
    if (st[0] === 'tap') await tp(st[1], st[2]);
    else if (st[0] === 'drag') await drag(line(st[1], st[2], st[3], st[4]));
    else if (st[0] === 'path') await drag(st[1]);
    else if (st[0] === 'wait') await page.waitForTimeout(st[1]);
    else if (st[0] === 'shot') await shot(st[1] || '');
  }
} catch (e) { console.log('FAIL', e.message); await shot('fail'); }
console.log('ERRORS', errs.slice(0, 5));
await close(); server.close();
