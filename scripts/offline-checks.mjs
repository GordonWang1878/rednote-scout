// Offline checks of the real ElectronDriver against local pages only (no site requests). Run after an
// Electron upgrade or a driver change: `npm run check:offline`. Prints one line per scenario and exits 1
// if any fails. Scenarios come from the November 2026 investigations (see docs/progress.md):
//   A  筛选 button appears late; two options get selected
//   B  an option is already active; it is not clicked again
//   C  the button is there but hovering only works after the page "wakes up" (3 s)
//   D  a page that never finishes loading: page lookups return their fallback within ~5 s
//   E  a dropped connection: navigate() returns null at once, not after its timeout
//   F  offscreen view in a hidden window: wheel scrolling pages an infinite list (display-off case)
// Electron Service Worker defect (docs/research/2026-11-10-sw-repro): with a registered but not running
// worker, a navigation whose connection is reset hangs (still true in 45.3.2). The driver warms the
// worker first. These must hold whether or not Electron has fixed the defect:
//   R  setup: register a worker on a local https site (www.example.test -> 127.0.0.1)
//   G  MUST: a normal driver navigation to a reset connection ends within seconds (the workaround works)
//   H  MUST: with the warm-up API missing or throwing, navigation still goes ahead (workaround fails open)
//   I  INFO only, never fails: Electron's own defect, in a plain session (no webRequest listener), as
//      the original repro: "defect present" or "fixed upstream" (see docs/spec.md for what to do then)
//   J  INFO only, never fails: the app's own session without the warm-up. Any webRequest listener (the
//      app has the http->https one) happens to route requests around the defect (2026-12-04, 2/2 runs);
//      that is an undocumented side effect, so the warm-up stays. J tells whether that still holds.
import { app, BrowserWindow } from 'electron';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The worker must survive between processes (registered in R, cold in G/I): a shared userData dir.
if (process.env.OFFLINE_DATA) app.setPath('userData', process.env.OFFLINE_DATA);
app.commandLine.appendSwitch('host-resolver-rules', 'MAP www.example.test 127.0.0.1');
const SW_ORIGIN = 'https://www.example.test:8443';
const SW_JS = `self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',e=>e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => { if (new URL(e.request.url).pathname === '/never') e.respondWith(fetch(e.request)); });`;
const { ElectronDriver } = await import(path.join(ROOT, 'dist/src/driver/electron.js'));
const sleep = ms => new Promise(r => setTimeout(r, ms));

const PANEL = (pre, hoverAfterMs, buttonAfterMs) => `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;font:14px sans-serif;height:2000px} #f{position:absolute;right:40px;top:90px;padding:8px} #panel{display:none;position:absolute;right:20px;top:130px;width:420px;background:#eee;padding:10px}
.tags{display:inline-block;margin:6px;padding:6px 12px;background:#ccc} .tags.active{background:#f55}</style></head><body><script>
const groups = [['综合','最新','最多点赞','最多评论','最多收藏'], ['不限','一天内','一周内','半年内']];
setTimeout(() => {
  const f = document.createElement('div'); f.id = 'f'; f.innerHTML = '<span>筛选</span>'; document.body.appendChild(f);
  setTimeout(() => {
    const p = document.createElement('div'); p.id = 'panel';
    p.innerHTML = '<span>排序依据</span>' + groups.map(g => '<div>' + g.map(t => '<div class="tags' + (t === ${JSON.stringify(pre)} || t === '不限' ? ' active' : '') + '"><span>' + t + '</span></div>').join('') + '</div>').join('') + '<div><span>收起</span></div>';
    document.body.appendChild(p);
    f.addEventListener('mouseenter', () => { p.style.display = 'block'; });
    p.addEventListener('click', e => { const t = e.target.closest('.tags'); if (!t) return; [...t.parentElement.children].forEach(c => c.classList.remove('active')); t.classList.add('active'); window.clicks = (window.clicks || 0) + 1; });
    p.querySelector('div:last-child span').addEventListener('click', () => { p.style.display = 'none'; });
  }, ${hoverAfterMs});
}, ${buttonAfterMs});
</script></body></html>`;

const LIST = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0} #list{display:grid;grid-template-columns:repeat(5,1fr);gap:12px;padding:12px} .card{height:300px;background:#ddd}</style></head>
<body><div id="list"></div><script>
window.stats = { pages: 0, loading: false }; let n = 0;
function add() { for (let i = 0; i < 20; i++) { const d = document.createElement('div'); d.className = 'card'; d.textContent = n++; list.appendChild(d); } }
async function more() { if (stats.loading) return; stats.loading = true; await (await fetch('/page')).text(); stats.pages++; add(); stats.loading = false; }
add(); addEventListener('scroll', () => { if (innerHeight + scrollY > document.body.scrollHeight - 400) more(); });
</script></body></html>`;

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/hang' || u.pathname === '/hang.png') return; // never answers
  if (u.pathname === '/page') return res.end('ok');
  res.setHeader('content-type', 'text/html');
  if (u.pathname === '/panel') return res.end(PANEL(u.searchParams.get('pre') ?? '综合', Number(u.searchParams.get('hover') ?? 0), Number(u.searchParams.get('button') ?? 0)));
  if (u.pathname === '/loading') return res.end('<!doctype html><body><div id="f"><span>筛选</span></div><img src="/hang.png"></body>');
  if (u.pathname === '/list') return res.end(LIST);
  res.end('<!doctype html><title>ok</title>');
});
const dropper = net.createServer(s => s.destroy());

// One scenario per process, as in the app (one driver for the life of a process): after a window with a
// driver view is destroyed, later loads in the same process fail with ERR_FAILED (seen on Electron 44 and 45).
if (!process.env.ONLY) {
  const { spawnSync, execFileSync } = await import('node:child_process');
  const os = await import('node:os');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'rednote-offline-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(data, 'k.pem'), '-out', path.join(data, 'c.pem'), '-days', '2', '-subj', '/CN=www.example.test'], { stdio: 'ignore' });
  let failed = false;
  for (const id of ['A', 'B', 'C', 'D', 'E', 'F', 'R', 'G', 'H', 'I', 'J']) {
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, ONLY: id, OFFLINE_DATA: data }, encoding: 'utf8' });
    const lines = (r.stdout || '').split('\n').filter(l => /^(PASS|FAIL|INFO|electron )/.test(l));
    if (id === 'A') console.log(lines.find(l => l.startsWith('electron ')) ?? '');
    const line = lines.find(l => /^(PASS|FAIL|INFO)/.test(l)) ?? `FAIL  ${id}  (no result; exit ${r.status ?? r.signal})`;
    console.log(line);
    if (line.startsWith('FAIL')) failed = true; // INFO never fails the run
  }
  fs.rmSync(data, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
}

app.whenReady().then(async () => {
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  await new Promise(r => dropper.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const results = [];
  const fresh = () => {
    const driver = new ElectronDriver('offline-' + process.pid + '-' + results.length, undefined, true);
    const win = new BrowserWindow({ width: 1280, height: 900, show: false });
    win.contentView.addChildView(driver.view);
    driver.view.setBounds({ x: 0, y: 52, width: 1280, height: 848 });
    return { driver, win };
  };
  const only = process.env.ONLY; // e.g. ONLY=F runs just scenario F
  const check = async (name, fn) => {
    if (only && !only.split(',').includes(name[0])) return;
    const t0 = Date.now();
    try {
      const { ok, detail, info } = await fn();
      results.push({ name, ok, detail, info, ms: Date.now() - t0 });
    } catch (e) {
      results.push({ name, ok: false, detail: String(e), ms: Date.now() - t0 });
    }
  };
  // Local https site with a Service Worker, only for R/G/H/I (needs OFFLINE_DATA from the runner).
  const swScenario = only && /[RGHIJ]/.test(only) && process.env.OFFLINE_DATA;
  if (swScenario) {
    const tls = { key: fs.readFileSync(path.join(process.env.OFFLINE_DATA, 'k.pem')), cert: fs.readFileSync(path.join(process.env.OFFLINE_DATA, 'c.pem')) };
    await new Promise(r => https.createServer(tls, (q, res) => {
      if (q.url.startsWith('/reset')) return void q.socket.destroy();
      if (q.url === '/sw.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); return void res.end(SW_JS); }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<title>home</title><script>navigator.serviceWorker.register('/sw.js',{scope:'/'})</script>`);
    }).listen(8443, '127.0.0.1', r));
  }
  // A plain session: no driver, no webRequest listener, as in the original repro.
  const plainWindow = async () => {
    const ses = (await import('electron')).session.fromPartition('persist:offline-plain');
    ses.setCertificateVerifyProc((_req, cb) => cb(0));
    await ses.setProxy({ mode: 'direct' });
    return new BrowserWindow({ show: false, webPreferences: { partition: 'persist:offline-plain' } });
  };
  const swDriver = async () => {
    const driver = new ElectronDriver('persist:offline-sw', undefined, true);
    const ses = driver.wc.session;
    ses.setCertificateVerifyProc((_req, cb) => cb(0)); // self-signed local test site
    await ses.setProxy({ mode: 'direct' });
    const win = new BrowserWindow({ width: 1280, height: 900, show: false });
    win.contentView.addChildView(driver.view);
    driver.view.setBounds({ x: 0, y: 52, width: 1280, height: 848 });
    return { driver, win, ses };
  };

  await check('A late button, two options', async () => {
    const { driver, win } = fresh();
    await driver.wc.loadURL(`${base}/panel?button=3000`);
    const r = await driver.applySearchFilters(['最多点赞', '一周内']);
    win.destroy();
    return { ok: r.missing.length === 0 && r.active.length === 2, detail: r };
  });
  await check('B option already active', async () => {
    const { driver, win } = fresh();
    await driver.wc.loadURL(`${base}/panel?pre=${encodeURIComponent('最多点赞')}`);
    const clicked = [];
    const r = await driver.applySearchFilters(['最多点赞'], l => clicked.push(l));
    win.destroy();
    return { ok: r.missing.length === 0 && clicked.length === 0, detail: { ...r, clicked } };
  });
  await check('C hover works only after 3 s', async () => {
    const { driver, win } = fresh();
    await driver.wc.loadURL(`${base}/panel?hover=3000`);
    const r = await driver.applySearchFilters(['最多点赞']);
    win.destroy();
    return { ok: r.missing.length === 0, detail: r };
  });
  await check('D page never finishes loading', async () => {
    const { driver, win } = fresh();
    driver.wc.loadURL(`${base}/loading`).catch(() => {});
    await sleep(2000);
    const t0 = Date.now();
    const v = await driver.evaluate('document.querySelector("#f") ? "found" : "none"', 'FALLBACK');
    const ms = Date.now() - t0;
    win.destroy();
    return { ok: (v === 'FALLBACK' && ms < 7000) || v === 'found', detail: { value: v, ms } };
  });
  await check('E dropped connection fails fast', async () => {
    const { driver, win } = fresh();
    const t0 = Date.now();
    const r = await driver.navigate(`http://127.0.0.1:${dropper.address().port}/search_result/`);
    const ms = Date.now() - t0;
    const err = driver.lastNavigationError;
    win.destroy();
    return { ok: r === null && ms < 5000 && Boolean(err), detail: { ms, lastNavigationError: err } };
  });
  await check('F offscreen hidden window pages a list', async () => {
    const { driver, win } = fresh();
    await driver.wc.loadURL(`${base}/list`);
    await sleep(1000);
    for (let i = 0; i < 12; i++) {
      await driver.scroll(600);
      await sleep(900);
    }
    // Page globals are invisible from the isolated world (by design); the DOM is shared: count cards.
    const cards = await driver.evaluate('document.querySelectorAll(".card").length', -1);
    win.destroy();
    return { ok: cards >= 60, detail: { cards, pagesLoaded: Math.max(0, cards / 20 - 1), offscreen: driver.offscreen } };
  });

  await check('R register a Service Worker (setup)', async () => {
    const { driver, win } = await swDriver();
    await driver.wc.loadURL(`${SW_ORIGIN}/`).catch(() => {});
    const plain = await plainWindow();
    await plain.webContents.loadURL(`${SW_ORIGIN}/`).catch(() => {});
    await sleep(2500);
    const regs = await driver.evaluate('navigator.serviceWorker.getRegistrations().then(r => r.length)', 0);
    const plainRegs = await plain.webContents.executeJavaScriptInIsolatedWorld(1999, [{ code: 'navigator.serviceWorker.getRegistrations().then(r => r.length)' }]).catch(() => 0);
    win.destroy();
    return { ok: regs >= 1 && plainRegs >= 1, detail: { appSession: regs, plainSession: plainRegs } };
  });
  await check('G cold worker + reset: driver navigation ends within seconds', async () => {
    const { driver, win } = await swDriver();
    const t0 = Date.now();
    const r = await driver.navigate(`${SW_ORIGIN}/reset/?k=1`, undefined, 20_000);
    const ms = Date.now() - t0;
    win.destroy();
    return { ok: r === null && ms < 10_000, detail: { ms, lastNavigationError: driver.lastNavigationError } };
  });
  await check('H warm-up API missing or throwing: navigation still goes ahead', async () => {
    const { driver, win } = await swDriver();
    const skipped = [];
    driver.on('navigation-sw-warm-unavailable', reason => skipped.push(reason));
    const out = {};
    for (const [label, fake] of [['missing', () => null], ['throwing', () => () => { throw new Error('boom'); }]]) {
      driver.startWorkerFn = fake; // stand-in for a future Electron without (or with a broken) startWorkerForScope
      driver.warmUnavailableReported = false;
      let threw = null;
      await driver.navigate(`${SW_ORIGIN}/?${label}`, undefined, 3000).catch(e => { threw = String(e); });
      const title = await driver.evaluate('document.title', '');
      out[label] = { threw, title };
    }
    win.destroy();
    const ok = Object.values(out).every(o => o.threw === null && o.title === 'home') && skipped.length === 2;
    return { ok, detail: { ...out, skipped } };
  });
  await check('I Electron defect canary (plain session, cold worker, reset, no warm-up)', async () => {
    const w = await plainWindow();
    w.webContents.loadURL(`${SW_ORIGIN}/reset/?k=1`).catch(() => {});
    await sleep(8000);
    const hung = w.webContents.isLoadingMainFrame();
    return { ok: true, info: true, detail: { result: hung ? 'defect present in Electron: keep the warm-up' : 'fixed upstream: the warm-up can be retired after a real-site check' } };
  });
  await check('J app session without warm-up (cold worker, reset)', async () => {
    const { driver, win } = await swDriver();
    driver.wc.loadURL(`${SW_ORIGIN}/reset/?k=1`).catch(() => {}); // raw load: deliberately no warm-up
    await sleep(8000);
    const hung = driver.wc.isLoadingMainFrame();
    win.destroy();
    return { ok: true, info: true, detail: { result: hung ? 'app session exposed without the warm-up: the warm-up is the only guard' : 'app session not exposed (webRequest side effect still holds); the warm-up stays as the documented guard' } };
  });

  console.log(`electron ${process.versions.electron} / chromium ${process.versions.chrome}`);
  for (const r of results) console.log(`${r.info ? 'INFO' : r.ok ? 'PASS' : 'FAIL'}  ${r.name}  (${r.ms} ms)  ${JSON.stringify(r.detail)}`);
  app.exit(results.every(r => r.ok) ? 0 : 1);
});
