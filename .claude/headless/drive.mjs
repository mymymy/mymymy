// Drive headless Chromium over CDP, inside Claude Code's sandbox: node drive.mjs <script.json>
// Run with allowed_domains cdn.jsdelivr.net, fonts.googleapis.com, fonts.gstatic.com.
// The sandbox blocks Mach service registration, Unix sockets, local TCP and the GPU, so this uses
// Playwright's chrome-headless-shell in one process, talks over a pipe (--remote-debugging-pipe),
// serves every request itself (site files from the repo, CDN files fetched with curl and cached),
// and draws WebGL in software (SwiftShader): right for checking a render, slow for timing one.
// script: { url, setup (JS run before reload), wait (ms), checks: [{ eval, label }], shots: [{ after, file, clip }] }
import { spawn } from 'node:child_process';
import { writeFileSync, readFileSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
const ROOT = '/Users/m.watson-young/Developer/personal/mymymy', ORIGIN = 'http://127.0.0.1:4321';
const CACHE = (process.env.TMPDIR ?? '/tmp/claude/') + '/headless-cache/'; mkdirSync(CACHE, { recursive: true });
const TYPES = { html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', json: 'application/json', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', svg: 'image/svg+xml', woff2: 'font/woff2', avif: 'image/avif' };
// Serve every request ourselves: the sandbox lets Chromium reach neither localhost nor the web.
function serve(url) {
  if (url.startsWith(ORIGIN)) {
    let path = decodeURIComponent(new URL(url).pathname);
    let f = ROOT + path; if (existsSync(f) && statSync(f).isDirectory()) f += (f.endsWith('/') ? '' : '/') + 'index.html';
    if (!existsSync(f)) return { status: 404, body: Buffer.from('not found'), type: 'text/plain' };
    return { status: 200, body: readFileSync(f), type: TYPES[f.split('.').pop().toLowerCase()] ?? 'application/octet-stream' };
  }
  if (/^https:\/\/(cdn\.jsdelivr\.net|fonts\.googleapis\.com|fonts\.gstatic\.com)\//.test(url)) {
    const key = CACHE + createHash('sha1').update(url).digest('hex');
    if (!existsSync(key)) {
      const hdr = execFileSync('curl', ['-sSL', '-A', 'Mozilla/5.0 (Macintosh) Chrome/131', '-D', key + '.h', '-o', key, url]);
    }
    const h = readFileSync(key + '.h', 'utf8'); const ct = [...h.matchAll(/content-type:\s*([^\r\n]+)/gi)].pop()?.[1] ?? 'application/octet-stream';
    return { status: 200, body: readFileSync(key), type: ct };
  }
  return null;
}
const cfg = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const bin = process.env.CHROME_BIN ?? `${process.env.HOME}/Library/Caches/ms-playwright/chromium_headless_shell-1248/chrome-headless-shell-mac-arm64/chrome-headless-shell`;
const prof = '/tmp/claude/cp'; mkdirSync(prof, { recursive: true });
const port = 9333;
const ch = spawn(bin, ['--remote-debugging-pipe', `--user-data-dir=${prof}`, '--no-first-run', '--disable-crash-reporter', '--disable-breakpad', '--disable-crashpad-for-testing', '--crash-dumps-dir=/tmp/claude/crash', '--no-sandbox', '--single-process', '--no-zygote', '--no-default-browser-check',
  '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', `--window-size=${cfg.w ?? 1400},${cfg.h ?? 1000}`, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'], env: { ...process.env, TMPDIR: '/tmp/claude/chrome-tmp/', MAC_CHROMIUM_TMPDIR: '/tmp/claude/chrome-tmp' } });
let errLog = ''; ch.stderr.on('data', d => { errLog += d; }); ch.on('exit', (c, sig) => { console.log('CHROME EXIT', c, sig, errLog.slice(-3000)); });
const sleep = ms => new Promise(r => setTimeout(r, ms));
let ws, id = 0; const pending = new Map(), logs = [];
try {
  const out = ch.stdio[3], inp = ch.stdio[4]; let buf = '';
  inp.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\0')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); onMsg(m); } });
  let session = null;
  const onMsg = m => { if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } else if (m.method === 'Runtime.consoleAPICalled') logs.push(m.params.type + ': ' + m.params.args.map(a => a.value ?? a.description).join(' ')); else if (m.method === 'Runtime.exceptionThrown') logs.push('EXC: ' + JSON.stringify(m.params.exceptionDetails).slice(0, 500)); else if (m.method === 'Fetch.requestPaused') {
    const { requestId, request } = m.params; let r;
    try { r = serve(request.url); } catch (e) { logs.push('serve fail ' + request.url + ' ' + e.message); r = { status: 502, body: Buffer.from(''), type: 'text/plain' }; }
    if (r) raw('Fetch.fulfillRequest', { requestId, responseCode: r.status, responseHeaders: [{ name: 'Content-Type', value: r.type }, { name: 'Access-Control-Allow-Origin', value: '*' }, { name: 'Cache-Control', value: 'no-store' }], body: r.body.toString('base64') }, m.sessionId);
    else { logs.push('blocked ' + request.url.slice(0, 120)); raw('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, m.sessionId); }
  }
  else if (m.method === 'Log.entryAdded') logs.push('log ' + m.params.entry.level + ': ' + m.params.entry.text.slice(0, 300)); };
  const raw = (method, params = {}, sessionId) => new Promise(r => { const i = ++id; pending.set(i, r); out.write(JSON.stringify({ id: i, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0'); });
  await sleep(1500);
  const tg = await raw('Target.getTargets');
  if (!tg.result) throw new Error('no browser: ' + errLog.slice(0, 1500));
  let page = tg.result.targetInfos.find(t => t.type === 'page');
  if (!page) { const c = await raw('Target.createTarget', { url: 'about:blank' }); page = { targetId: c.result.targetId }; }
  session = (await raw('Target.attachToTarget', { targetId: page.targetId, flatten: true })).result.sessionId;
  ws = { close() {} };
  const send = (method, params = {}) => raw(method, params, session);
  const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); return r.result?.result?.value ?? r.result?.exceptionDetails?.exception?.description ?? JSON.stringify(r); };
  await send('Runtime.enable'); await send('Page.enable'); await send('Log.enable');
  await send('Fetch.enable', { patterns: [{ urlPattern: '*' }] });
  await send('Emulation.setDeviceMetricsOverride', { width: cfg.w ?? 1400, height: cfg.h ?? 1000, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: cfg.url }); await sleep(1500);
  if (cfg.setup) { console.log('setup:', await ev(cfg.setup)); await send('Page.navigate', { url: cfg.url + (cfg.url.includes('?') ? '&' : '?') + 'r=' + Date.now() }); await sleep(1500); }
  for (const step of cfg.steps ?? []) {
    if (step.wait) await sleep(step.wait);
    if (step.eval) console.log((step.label ?? 'eval') + ':', JSON.stringify(await ev(step.eval)));
    if (step.shot) {
      const params = { format: 'png' }; if (step.clip) params.clip = { scale: 1, ...step.clip };
      const r = await send('Page.captureScreenshot', params);
      writeFileSync(step.shot, Buffer.from(r.result.data, 'base64')); console.log('shot', step.shot);
    }
  }
} catch (e) { console.log('ERROR', e.message); }
console.log('--- console ---\n' + logs.slice(-40).join('\n'));
ws?.close(); ch.kill('SIGKILL');
