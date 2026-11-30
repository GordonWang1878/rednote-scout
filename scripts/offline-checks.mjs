// Offline checks of the real ElectronDriver against local pages only (no site requests). Run after an
// Electron upgrade or a driver change: `npm run check:offline`. Prints one line per scenario and exits 1
// if any fails. Scenarios come from the November 2026 investigations (see docs/progress.md):
//   A  筛选 button appears late; two options get selected
//   B  an option is already active; it is not clicked again
//   C  the button is there but hovering only works after the page "wakes up" (3 s)
//   D  a page that never finishes loading: page lookups return their fallback within ~5 s
//   E  a dropped connection: navigate() returns null at once, not after its timeout
//   F  offscreen view in a hidden window: wheel scrolling pages an infinite list (display-off case)
import { app, BrowserWindow } from 'electron';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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
  const { spawnSync } = await import('node:child_process');
  let failed = false;
  for (const id of ['A', 'B', 'C', 'D', 'E', 'F']) {
    const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], { env: { ...process.env, ONLY: id }, encoding: 'utf8' });
    const lines = (r.stdout || '').split('\n').filter(l => /^(PASS|FAIL|electron )/.test(l));
    if (id === 'A') console.log(lines.find(l => l.startsWith('electron ')) ?? '');
    const line = lines.find(l => /^(PASS|FAIL)/.test(l)) ?? `FAIL  ${id}  (no result; exit ${r.status ?? r.signal})`;
    console.log(line);
    if (!line.startsWith('PASS')) failed = true;
  }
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
      const { ok, detail } = await fn();
      results.push({ name, ok, detail, ms: Date.now() - t0 });
    } catch (e) {
      results.push({ name, ok: false, detail: String(e), ms: Date.now() - t0 });
    }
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

  console.log(`electron ${process.versions.electron} / chromium ${process.versions.chrome}`);
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}  (${r.ms} ms)  ${JSON.stringify(r.detail)}`);
  app.exit(results.every(r => r.ok) ? 0 : 1);
});
