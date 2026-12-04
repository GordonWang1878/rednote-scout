// RedNote app entry: toolbar window + sandboxed xhs view, serial job queue, scheduler, tasks window.
import { app, BrowserWindow, ipcMain, powerMonitor, powerSaveBlocker, WebContentsView } from 'electron';
import { installWarningRedaction } from './warnings.js';
// Before anything can warn: Electron's failed-load warning would print the full URL, keyword included.
installWarningRedaction();
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { ElectronDriver, uaProfile } from '../driver/electron.js';
import type { Capture } from '../core/driver-api.js';
import { Store, type TaskInput } from '../core/db.js';
import { Vault } from '../core/vault.js';
import { Exporter, intentDropRefusal } from '../core/exporter.js';
import { applyIsolation, loadSettings, settingsError } from '../core/settings.js';
import { notifyArgs } from '../core/notify.js';
import { Logger } from '../core/log.js';
import { sameDir } from '../core/paths.js';
import { creatorUrl, parseNoteUrl, parseSearchNotes, searchUrl } from '../core/parse.js';
import { validateFilters } from '../core/search-filters.js';
import { exportNoteByUrl, FlowError } from '../core/note-flow.js';
import { pythonWhisper } from '../core/transcript.js';
import { failureGuard, runTask, RiskPause, type RunnerCtx } from '../core/runner.js';
import { cleanRun, dueTasks, maybeAutoResume, nextSlotAt, parseSlot, pause, remotelyResumable, resume } from '../core/scheduler.js';
import { resolveTimeZone, systemTimeZone, type ResolvedTimeZone } from '../core/clock.js';
import { SerialQueue } from './jobs.js';
import { startApi, loadToken, HttpError } from './api.js';
import { collectList } from '../core/runner.js';
import { noteUrl } from '../core/render.js';
import type { ListItem } from '../core/types.js';
import { passes } from '../core/runner.js';

const TOOLBAR_HEIGHT = 52;
const APP_ROOT = app.getAppPath();
const PARTITION = 'persist:acct-default';
const PRELOAD = path.join(APP_ROOT, 'dist', 'src', 'main', 'preload.cjs');
const SCHEDULER_TICK_MS = 60_000;
const RUN_DUE = process.argv.includes('--run-due');
/** Exits when idle: hourly --run-due launches, and on-demand launches by the CLI/MCP in scheduled mode. */
const IDLE_EXIT = RUN_DUE || process.env.REDNOTE_LAUNCHED_BY === 'client';

app.setName('Rednote Scout');
// Acceptance/dev runs can relocate ALL app data (settings, DB, logs, token, login partitions),
// which REDNOTE_VAULT/REDNOTE_DB alone cannot do. REDNOTE_DATA_DIR is the same switch under the
// name the CLI uses, so one variable is enough for both sides.
const DEFAULT_DIR = path.join(app.getPath('appData'), 'RedNote');
const ISOLATED_DIR_ENV = process.env.REDNOTE_USER_DATA ?? process.env.REDNOTE_DATA_DIR;
// Pointing "isolation" at the everyday directory is not isolation; ignore it instead of rewriting
// the real settings file.
const ISOLATED_DIR = ISOLATED_DIR_ENV && !sameDir(ISOLATED_DIR_ENV, DEFAULT_DIR) ? path.resolve(ISOLATED_DIR_ENV) : null;
app.setPath('userData', ISOLATED_DIR ?? DEFAULT_DIR);

// One instance per profile: two processes sharing the partition and DB fight over Chromium's
// profile lock (observed: every later instance hung on exit while an older one was alive).
if (!app.requestSingleInstanceLock()) {
  console.error('Rednote Scout is already running');
  app.exit(3);
}
app.on('second-instance', (_e, argv) => {
  // A later hourly --run-due launch finds this instance alive: just check for due tasks here.
  if (argv.includes('--run-due')) {
    if (ctx) schedulerTick();
    return;
  }
  if (win && !win.isDestroyed()) {
    if (win.isMinimized()) win.restore();
    showWindow();
    win.focus();
  }
});

/** Dev convenience: reuse the login made with the M0 spike (stored under the package name). */
function migrateSpikeLogin() {
  const target = path.join(app.getPath('userData'), 'Partitions', 'acct-default');
  const legacy = path.join(app.getPath('appData'), 'rednote-crawler', 'Partitions', 'acct-default');
  // Only for the default profile: an isolated acceptance profile must start logged out.
  if (ISOLATED_DIR) return;
  if (!fs.existsSync(target) && fs.existsSync(legacy)) {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.cpSync(legacy, target, { recursive: true });
  }
}

// The app keeps running without windows; without this listener Electron starts quitting when
// the last window closes and aborts every later load.
app.on('window-all-closed', () => {
  if (process.env.REDNOTE_QUIT_ON_CLOSE) app.quit();
});

let win: BrowserWindow | null = null;
/** Run-due only: a normal view swapped in on a pause, because the offscreen driver view never paints. */
let pausePage: WebContentsView | null = null;
let tasksWin: BrowserWindow | null = null;
let pickerWin: BrowserWindow | null = null;
/** Search results the user's own browsing has loaded on the current search page (for the picker). */
let browsed: { keyword: string; items: Map<string, import('../core/types.js').ListItem> } = { keyword: '', items: new Map() };
let ctx: RunnerCtx & { driver: ElectronDriver };
const queue = new SerialQueue(() => sendState());
const logger = new Logger('');
/** Last time the user drove the browser themselves (keeps an idle-exit instance alive). */
let lastUserActivity = Date.now();
/** Note ids queued from the picker and not yet processed (no double export on repeated clicks). */
const pickerQueued = new Set<string>();

function log(msg: string, data?: unknown) {
  // Rotation, failure counting and the stderr report all live in core/log.ts so they are testable.
  // Before startup sets the directory (e.g. a very early exception) write to stderr, not the cwd.
  if (!logger.dir) return void console.error(msg, data ?? '');
  logger.log(msg, data);
}

/** Detaches the debugger and closes the DB, then exits. */
function shutdown(code = 0) {
  try { if (ctx?.driver.wc.debugger.isAttached()) ctx.driver.wc.debugger.detach(); } catch {}
  try { ctx?.store.close(); } catch {}
  app.exit(code);
}

// Why the process ends, in the log: on 11-19 a resumed instance vanished mid-run with no trace at all.
// app.exit() (shutdown, idle exits) skips before-quit and logs its own reason first.
// Electron turns SIGTERM into an ordinary quit itself, so it lands here too (checked 11-23).
app.on('before-quit', () => log('quit', { reason: 'app quit (⌘Q, menu, system or SIGTERM)' }));
app.on('render-process-gone', (_e, _wc, d) => log('render process gone', { reason: d.reason, exitCode: d.exitCode }));
app.on('child-process-gone', (_e, d) => log('child process gone', { type: d.type, reason: d.reason, exitCode: d.exitCode }));
// Logged instead of Electron's modal dialog, which nobody sees at 05:05 and which leaves the run wedged.
process.on('uncaughtException', err => log('uncaught exception', String((err as Error)?.stack ?? err).slice(0, 800)));
process.on('unhandledRejection', r => log('unhandled rejection', String((r as Error)?.stack ?? r).slice(0, 800)));

/**
 * In scheduled mode, an instance the user opened and left open would receive the next hourly run itself,
 * without offscreen rendering, so a dark display could not page. Once nobody has touched the Mac for 30
 * minutes and the app has nothing to do, quit and let launchd start a proper run-due instance.
 */
function exitWhenNobodyAround() {
  setInterval(() => {
    const busy = queue.current || queue.pending.length || ctx.store.getPause() || (pickerWin && !pickerWin.isDestroyed());
    if (busy || powerMonitor.getSystemIdleTime() < 30 * 60) return;
    log('idle exit: nobody at the Mac for 30 minutes');
    shutdown();
  }, 60_000);
}

/** Resolved once at startup; run-due launches hourly, so an "auto" zone follows the Mac within the hour. */
let timeZone: ResolvedTimeZone;

/** Tasks with their next scheduled run (task zone), for the UI and CLI. */
function tasksWithNext() {
  const now = Date.now();
  return ctx.store.listTasks().map(t => ({ ...t, next_run_at: t.enabled ? nextSlotAt(t.schedule, now, ctx.store.timeZone) : null }));
}

function status() {
  const p = ctx.store.getPause();
  return {
    timeZone,
    nextRuns: tasksWithNext().filter(t => t.next_run_at).map(t => ({ name: t.name, at: t.next_run_at })),
    running: queue.current,
    pending: queue.pending,
    paused: p,
    quota: { detail: ctx.store.quotaUsed(1, 'detail'), detailMax: ctx.settings.dailyDetailQuota, list: ctx.store.quotaUsed(1, 'list'), listMax: ctx.settings.dailyListQuota },
    // Log write failures are shown instead of being swallowed: a full disk must not look healthy.
    logFailures: logger.failures.count ? { ...logger.failures } : null,
  };
}

function sendState(extra: Record<string, unknown> = {}) {
  const st = status();
  if (win && !win.isDestroyed()) {
    const wc = ctx.driver.wc;
    const url = wc.getURL();
    win.webContents.send('state', {
      url,
      canExport: parseNoteUrl(url) !== null && !queue.current && !st.paused,
      picked: url.includes('/search_result') ? browsed.items.size : 0,
      canGoBack: wc.navigationHistory.canGoBack(),
      canGoForward: wc.navigationHistory.canGoForward(),
      busy: Boolean(queue.current),
      running: st.running,
      paused: st.paused,
      ...extra,
    });
  }
  if (tasksWin && !tasksWin.isDestroyed()) tasksWin.webContents.send('status', st);
}

function layout() {
  if (!win) return;
  const [w, h] = win.getContentSize();
  (pausePage ?? ctx.driver.view).setBounds({ x: 0, y: TOOLBAR_HEIGHT, width: w, height: Math.max(0, h - TOOLBAR_HEIGHT) });
}

/**
 * Shows the main window to a person (a pause, or a launch while this instance runs). With an offscreen
 * driver (run-due) the window would show a blank page, so a normal view on the same session (same login)
 * loads the page the driver is on, for a captcha or login to be handled by hand. The driver keeps its
 * offscreen view for any later or resumed run.
 */
function showWindow() {
  if (!win || win.isDestroyed()) return;
  // Run-due hides the Dock icon (see below); a window meant for a person brings it back.
  app.dock?.show();
  if (ctx.driver.offscreen && !pausePage) {
    pausePage = new WebContentsView({ webPreferences: { partition: ctx.driver.partition, sandbox: true, contextIsolation: true, nodeIntegration: false } });
    win.contentView.removeChildView(ctx.driver.view);
    win.contentView.addChildView(pausePage);
    layout();
    const at = ctx.driver.wc.getURL();
    void pausePage.webContents.loadURL(at.startsWith('https://www.xiaohongshu.com/') ? at : 'https://www.xiaohongshu.com/explore').catch(() => null);
  }
  win.show();
}

async function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 900,
    title: 'Rednote Scout',
    // Hourly run-due launches work in the background; the window only shows on a pause.
    show: !RUN_DUE,
    webPreferences: { preload: PRELOAD, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  lockNavigation(win);
  await win.loadFile(path.join(APP_ROOT, 'src', 'ui', 'toolbar.html'));
  win.contentView.addChildView(ctx.driver.view);
  layout();
  win.on('resize', layout);
  // Detach the shared xhs view before the window is destroyed; touching contentView in
  // 'closed' (after destruction) hung the process on exit.
  win.on('close', () => {
    if (win && !win.isDestroyed()) win.contentView.removeChildView(pausePage ?? ctx.driver.view);
  });
  win.on('closed', () => {
    win = null;
  });
  // A run-due launch goes straight to its tasks; no homefeed load at :05 every hour.
  if (!RUN_DUE && !ctx.driver.wc.getURL().startsWith('https://')) await ctx.driver.navigate('https://www.xiaohongshu.com/explore').catch(() => null);
  sendState();
}

async function openPickerWindow() {
  if (pickerWin && !pickerWin.isDestroyed()) return pickerWin.focus();
  pickerWin = new BrowserWindow({
    width: 520,
    height: 760,
    title: '勾选导出',
    webPreferences: { preload: PRELOAD, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  lockNavigation(pickerWin);
  pickerWin.on('closed', () => (pickerWin = null));
  await pickerWin.loadFile(path.join(APP_ROOT, 'src', 'ui', 'picker.html'));
}

function pickerItems() {
  return [...browsed.items.values()].map(it => ({ ...it, exported: ctx.exporter.isExported(it.noteId) }));
}

/** Tracks search results while the user (not a job) browses a search page. */
function trackBrowsing(c: import('../core/driver-api.js').Capture) {
  if (queue.current || c.kind !== 'api' || !/\/api\/sns\/web\/v2\/search\/notes/.test(c.url)) return;
  let keyword = '';
  try {
    keyword = new URL(ctx.driver.wc.getURL()).searchParams.get('keyword') ?? '';
  } catch {}
  if (keyword !== browsed.keyword) browsed = { keyword, items: new Map() };
  try {
    for (const it of parseSearchNotes(JSON.parse(c.body)).items) {
      browsed.items.set(it.noteId, it);
      if (it.xsecToken) ctx.store.rememberToken(it.noteId, it.xsecToken, 'pc_search');
    }
  } catch {
    return;
  }
  if (pickerWin && !pickerWin.isDestroyed()) pickerWin.webContents.send('picker:items', pickerItems());
  sendState();
}

async function openTasksWindow() {
  if (tasksWin && !tasksWin.isDestroyed()) return tasksWin.focus();
  tasksWin = new BrowserWindow({
    width: 900,
    height: 760,
    title: 'Rednote Scout 任务',
    webPreferences: { preload: PRELOAD, sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  lockNavigation(tasksWin);
  tasksWin.on('closed', () => (tasksWin = null));
  await tasksWin.loadFile(path.join(APP_ROOT, 'src', 'ui', 'tasks.html'));
  sendState();
}

/** Local UI windows never navigate away from their file or open popups. */
function lockNavigation(w: BrowserWindow) {
  w.webContents.on('will-navigate', e => e.preventDefault());
  w.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
}

function notifier(subject: string, body: string): Promise<boolean> {
  const tool = ctx.settings.sendEmailTool;
  if (!tool || !fs.existsSync(tool)) return Promise.resolve(false);
  const args = notifyArgs(subject, body, ctx.settings.notifyEmail);
  return new Promise(resolve => execFile(tool, args, { timeout: 120_000 }, (err, _out, errOut) => {
    // A failed notification must be visible: the pause stays, and the reason goes to the log.
    if (err) log('notify failed', { error: err.message, stderr: `${errOut ?? ''}`.slice(0, 400) });
    resolve(!err);
  }));
}

async function runTaskJob(taskId: number, slotDate?: string) {
  const task = ctx.store.getTask(taskId);
  if (!task || ctx.store.getPause()) return null;
  const blocker = powerSaveBlocker.start('prevent-app-suspension');
  // A view that is not rendering ignores scrolling, so the list never pages. Run-due uses an offscreen
  // driver that renders without a window or display; any other hidden window is shown without focus.
  if (!ctx.driver.offscreen && win && !win.isDestroyed() && !win.isVisible()) win.showInactive();
  try {
    sendState({ message: `任务运行中：${task.name}` });
    const summary = await runTask(ctx, task, { slotDate });
    cleanRun(ctx.store);
    return summary;
  } catch (e) {
    if (e instanceof RiskPause) {
      log('pause', { kind: e.kind, message: e.message });
      // Pause state is written synchronously inside pause(); the email must not hold the queue.
      void pause(ctx.store, notifier, e.kind, e.message);
      const p = ctx.store.getPause();
      // A pause the scheduler will clear by itself needs nobody: do not put a window in front of anyone.
      if (p?.autoResumeAt) log('pause will auto resume', { at: new Date(p.autoResumeAt).toISOString() });
      else showWindow();
      return null;
    }
    log('task crashed', String(e));
    throw e;
  } finally {
    powerSaveBlocker.stop(blocker);
    sendState({ message: '' });
  }
}

function enqueueTask(taskId: number, slotDate?: string) {
  const label = `task:${taskId}`;
  if (queue.has(label)) return;
  queue.enqueue(label, () => runTaskJob(taskId, slotDate), 0).catch(e => log('task job failed', String(e)));
  sendState();
}

/** Follows a change of the Mac's zone in a long-running instance (run-due launches start fresh anyway). */
function refreshTimeZone() {
  const next = resolveTimeZone(ctx.settings.timeZone, systemTimeZone());
  if (next.zone === timeZone.zone) return;
  log('time zone changed', { from: timeZone.zone, to: next.zone, mode: next.mode });
  timeZone = next;
  ctx.store.timeZone = next.zone;
  sendState();
}

function schedulerTick() {
  refreshTimeZone();
  // Network/timeout pauses clear themselves an hour later (at most AUTO_RESUME_MAX times in a row).
  const attempt = maybeAutoResume(ctx.store);
  if (attempt) {
    log('auto resumed', { attempt });
    sendState();
  }
  if (ctx.store.getPause()) return;
  for (const { task, slotDate } of dueTasks(ctx.store)) enqueueTask(task.id, slotDate);
}

/**
 * Idle exit (spec §10). Hourly --run-due launches leave about a minute after the queue drains;
 * CLI/MCP launches after 10 idle minutes. Never while paused (a human must clear the check; after
 * "恢复" the scheduler tick picks the interrupted task up again), while any job is queued or running
 * (API jobs included), while the tasks/picker window is open, or while the user is browsing.
 */
function exitWhenIdle(graceMs: number) {
  let idleSince = Date.now();
  setInterval(() => {
    const busy =
      queue.current ||
      queue.pending.length ||
      ctx.store.getPause() ||
      (tasksWin && !tasksWin.isDestroyed()) ||
      (pickerWin && !pickerWin.isDestroyed()) ||
      (win && !win.isDestroyed() && win.isFocused()) ||
      Date.now() - lastUserActivity < graceMs;
    if (busy) idleSince = Date.now();
    else if (Date.now() - idleSince > graceMs) {
      log('idle exit');
      shutdown();
    }
  }, 15_000);
}

let catchUpExitArmed = false;
/**
 * After a person resumes, the app only exists to run the catch-up: quit once that is done and the app
 * has not been used for 2 minutes, even with the main or task window left open. The
 * ordinary idle rule counts an open task window as busy, so a resumed instance stayed open for good and
 * the next morning's run went to it instead of a fresh offscreen run-due launch. An open picker window
 * still keeps the app, since that is someone choosing notes.
 */
function exitAfterCatchUp() {
  if (catchUpExitArmed) return;
  catchUpExitArmed = true;
  const quietMs = 2 * 60_000;
  let idleSince = Date.now();
  setInterval(() => {
    const busy =
      queue.current ||
      queue.pending.length ||
      ctx.store.getPause() ||
      (pickerWin && !pickerWin.isDestroyed()) ||
      Date.now() - lastUserActivity < quietMs;
    if (busy) idleSince = Date.now();
    else if (Date.now() - idleSince > 60_000) {
      log('idle exit after catch-up');
      shutdown();
    }
  }, 15_000);
}

/** Dev smoke run: export each URL in a file with spec delays, write results JSON, quit. */
async function runSmoke(file: string) {
  const urls = fs.readFileSync(file, 'utf8').split('\n').map(s => s.trim()).filter(Boolean);
  const results: unknown[] = [];
  for (const url of urls) {
    await ctx.sleep((ctx.settings.delayMinSec + Math.random() * (ctx.settings.delayMaxSec - ctx.settings.delayMinSec)) * 1000);
    const t = Date.now();
    try {
      const r = await exportNoteByUrl(ctx, url, 'smoke');
      results.push({ url, ok: true, kind: r.kind, path: r.path, transcript: r.transcript?.source ?? null, ms: Date.now() - t });
    } catch (e) {
      results.push({ url, ok: false, error: (e as Error).message, ms: Date.now() - t });
    }
  }
  fs.writeFileSync(`${file}.result.json`, JSON.stringify(results, null, 2));
  shutdown();
}

/** Dev task run: REDNOTE_TASK='{"name":..,"type":..,"target":..}' runs it once, writes the summary, quits. */
async function runTaskSmoke(spec: string, out: string) {
  const input = JSON.parse(spec) as TaskInput;
  const existing = ctx.store.listTasks().find(t => t.name === input.name);
  const task = existing ? ctx.store.updateTask(existing.id, input)! : ctx.store.createTask(input);
  let result: unknown;
  try {
    result = await runTask(ctx, task);
  } catch (e) {
    result = { error: String(e), pause: e instanceof RiskPause };
  }
  fs.writeFileSync(out, JSON.stringify({ result, quota: status().quota }, null, 2));
  if (process.env.REDNOTE_SHOT) fs.writeFileSync(process.env.REDNOTE_SHOT, (await ctx.driver.wc.capturePage()).toPNG());
  shutdown();
}

/**
 * Dev list probe: REDNOTE_LIST_PROBE=<keyword> opens the search list and scrolls until about 100 items
 * (about 5 screens), then quits. Opens no note and exports nothing; pair with --run-due for the night
 * shape and with REDNOTE_DB/REDNOTE_VAULT so no real data is touched. A risk signal is reported, not paused.
 */
async function runListProbe(keyword: string, out: string) {
  const t0 = Date.now();
  // What the page asked the site for, by path only (no query: it carries the keyword and tokens).
  const apiPaths: Record<string, number> = {};
  const onCap = (c: Capture) => {
    if (c.kind !== 'api') return;
    try {
      const k = `${new URL(c.url).pathname} ${c.status}`;
      apiPaths[k] = (apiPaths[k] ?? 0) + 1;
    } catch {}
  };
  ctx.driver.on('capture', onCap);
  let result: unknown;
  try {
    // REDNOTE_LIST_PROBE_FILTERS="sort,publish_time,search_scope", e.g. "likes,,unseen".
    const [sort, publish_time, search_scope] = (process.env.REDNOTE_LIST_PROBE_FILTERS ?? '').split(',');
    const filters = validateFilters({ sort, publish_time, search_scope });
    const want = Number(process.env.REDNOTE_LIST_PROBE_WANT) || 100;
    // REDNOTE_LIST_PROBE_SORTS="likes,comments,collects,latest": the runner's sort rotation, one search
    // per order in this instance, 5-10 s apart; reports how many notes each order adds to the ones before.
    const sorts = process.env.REDNOTE_LIST_PROBE_SORTS?.split(',').filter(Boolean);
    if (sorts?.length) {
      const seen = new Set<string>();
      const orders: unknown[] = [];
      for (const [i, sort] of sorts.entries()) {
        if (i) await new Promise(r => setTimeout(r, 5000 + Math.random() * 5000));
        const f = validateFilters({ ...filters, sort });
        const listOut: { stop?: string } = {};
        try {
          const items = await collectList(ctx, { type: 'keyword', target: keyword, ...f }, want, () => true, listOut, { moreSorts: i < sorts.length - 1 });
          const fresh = items.filter(it => !seen.has(it.noteId)).length;
          for (const it of items) seen.add(it.noteId);
          orders.push({ sort, items: items.length, newVsEarlierOrders: fresh, stop: listOut.stop });
        } catch (e) {
          orders.push({ sort, error: String(e), risk: e instanceof RiskPause ? e.kind : null });
          break;
        }
      }
      result = { filters, orders, distinct: seen.size };
    } else {
      const items = await collectList(ctx, { type: 'keyword', target: keyword, ...filters }, want, () => true);
      result = { items: items.length, filters, noteIds: items.map(i => i.noteId) };
    }
  } catch (e) {
    result = { error: String(e), risk: e instanceof RiskPause ? e.kind : null };
  }
  ctx.driver.off('capture', onCap);
  // The screenshot shows what a person would have seen: an in-page captcha or login box keeps the URL.
  const pageCheck = await ctx.driver.evaluate<unknown>(`({ title: document.title, vis: document.visibilityState, h: document.body ? document.body.scrollHeight : 0, y: Math.round(scrollY) })`, null);
  fs.writeFileSync(out, JSON.stringify({ result, ms: Date.now() - t0, offscreen: ctx.driver.offscreen, windowVisible: win?.isVisible() ?? null, apiPaths, pageCheck }, null, 2));
  try {
    fs.writeFileSync(`${out}.png`, (await ctx.driver.wc.capturePage()).toPNG());
  } catch (e) {
    log('list probe screenshot failed', String(e));
  }
  shutdown();
}

/**
 * Dev filter probe: REDNOTE_FILTER_PROBE=<keyword> opens the search page, records the elements that look
 * like sort/filter controls, opens 筛选 and picks 最多点赞 with real mouse events, and notes whether the page
 * asked for a new list. Screenshots at each step. One search page plus at most one re-sorted list request.
 */
async function runFilterProbe(keyword: string, out: string) {
  const d = ctx.driver;
  const steps: unknown[] = [];
  const listRequests: number[] = [];
  const onReq = (e: { path: string }) => {
    if (/\/search\/notes$/.test(e.path)) listRequests.push(Date.now());
  };
  d.on('api-request', onReq);
  const words = ['筛选', '综合', '最新', '最多点赞', '最多评论', '最多收藏', '排序依据', '发布时间', '不限', '一天内', '一周内', '半年内'];
  const scan = (): Promise<any[]> =>
    d.evaluate<any[]>(`(() => {
      const words = ${JSON.stringify(words)};
      const out = [];
      for (const el of document.querySelectorAll('body *')) {
        // Own text, or the full text of a leaf-ish element (options may wrap their label in one more span).
        const own = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent.trim()).join('');
        const full = el.children.length <= 2 ? (el.textContent || '').trim() : '';
        const hit = words.includes(own) ? own : words.includes(full) ? full : '';
        if (!hit) continue;
        const r = el.getBoundingClientRect();
        out.push({ text: hit, tag: el.tagName, cls: String(el.className).slice(0, 80), parentCls: String(el.parentElement && el.parentElement.className).slice(0, 80), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height), shown: r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden' });
      }
      return out;
    })()`, []);
  const click = async (x: number, y: number) => {
    d.wc.sendInputEvent({ type: 'mouseMove', x, y });
    await ctx.sleep(300 + Math.random() * 300);
    d.wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
    await ctx.sleep(60 + Math.random() * 60);
    d.wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
  };
  const shot = async (name: string) => {
    try {
      fs.writeFileSync(`${out}.${name}.png`, (await d.wc.capturePage()).toPNG());
    } catch {}
  };
  try {
    const doc = await d.navigate(searchUrl(keyword));
    steps.push({ step: 'navigate', ok: Boolean(doc) });
    await ctx.sleep(3000);
    const before = await scan();
    steps.push({ step: 'scan', found: before });
    await shot('1-page');
    const filter = before.find((e: any) => e.text === '筛选' && e.shown);
    if (filter) {
      const count = () => d.evaluate<number>('document.querySelectorAll("body *").length', 0);
      const n0 = await count();
      // A dropdown that opens on hover: move there and wait before clicking anything.
      d.wc.sendInputEvent({ type: 'mouseMove', x: filter.x - 20, y: filter.y + 30 });
      await ctx.sleep(200);
      d.wc.sendInputEvent({ type: 'mouseMove', x: filter.x, y: filter.y });
      await ctx.sleep(1200);
      const hover = await scan();
      steps.push({ step: 'hover filter', newElements: (await count()) - n0, found: hover });
      await shot('2-hover');
      let panel = hover;
      if (!hover.some((e: any) => e.text === '最多点赞' && e.shown)) {
        await click(filter.x, filter.y);
        await ctx.sleep(1500);
        panel = await scan();
        steps.push({ step: 'click filter', newElements: (await count()) - n0, found: panel });
        await shot('2-panel');
      }
      const likes = panel.find((e: any) => e.text === '最多点赞' && e.shown);
      if (likes) {
        const n = listRequests.length;
        await click(likes.x, likes.y);
        await ctx.sleep(3500);
        steps.push({ step: 'pick 最多点赞', newListRequests: listRequests.length - n, after: await scan() });
        await shot('3-sorted');
      }
    }
  } catch (e) {
    steps.push({ error: String(e) });
  }
  d.off('api-request', onReq);
  fs.writeFileSync(out, JSON.stringify({ offscreen: d.offscreen, steps }, null, 2));
  shutdown();
}

/**
 * Dev check of 搜索范围「未看过」: REDNOTE_UNSEEN_PROBE=<keyword> searches once (default order), opens one
 * note from the first page as an export would, searches again with 未看过, and reports whether that note
 * and the other first-page notes (listed, not opened) are still there. 2 searches + 1 note view.
 */
async function runUnseenProbe(keyword: string, out: string) {
  const d = ctx.driver;
  const lists: { at: number; items: ListItem[] }[] = [];
  const onCap = (c: Capture) => {
    if (c.kind !== 'api' || !/\/api\/sns\/web\/v2\/search\/notes/.test(c.url)) return;
    try {
      lists.push({ at: lists.length, items: parseSearchNotes(JSON.parse(c.body)).items });
    } catch {}
  };
  d.on('capture', onCap);
  // Every API request and failure by path, in order: tells "never asked" from "asked and failed".
  const api: string[] = [];
  const onReq = (e: { path: string }) => api.push(`req ${e.path}`);
  const onFail = (e: { path: string; status: number | null; error: string | null; ms?: number | null }) => api.push(`fail ${e.path} ${e.status ?? e.error} ${e.ms ?? ''}ms`);
  d.on('api-request', onReq);
  d.on('api-failure', onFail);
  const wait = (min: number, span: number) => ctx.sleep(min + Math.random() * span);
  const result: Record<string, unknown> = { api };
  try {
    await d.navigate(searchUrl(keyword));
    for (let i = 0; i < 40 && !lists.length; i++) await ctx.sleep(250);
    await wait(2000, 2000);
    const first = lists.flatMap(l => l.items);
    result.firstPage = first.map(i => i.noteId);
    // Open one note the way an export does (with its token); pick the 3rd so it is not just the top hit.
    const pick = first[2] ?? first[0];
    if (!pick) throw new Error('first page empty');
    result.opened = pick.noteId;
    await d.navigate(noteUrl(pick.noteId, pick.xsecToken));
    await wait(5000, 3000);
    await d.navigate(searchUrl(keyword));
    await wait(4000, 2000);
    let mark = lists.length;
    const f = await d.applySearchFilters(['未看过'], () => {
      mark = lists.length;
    });
    result.filter = f;
    await wait(3000, 1000);
    const filtered = lists.slice(mark).flatMap(l => l.items).map(i => i.noteId);
    result.filtered = filtered;
    result.openedStillListed = filtered.includes(pick.noteId);
    const firstSet = new Set(first.map(i => i.noteId));
    result.firstPageStillListed = filtered.filter(id => firstSet.has(id)).length;
    result.filteredCount = filtered.length;
  } catch (e) {
    result.error = String(e);
  }
  d.off('capture', onCap);
  d.off('api-request', onReq);
  d.off('api-failure', onFail);
  try {
    fs.writeFileSync(`${out}.png`, (await d.wc.capturePage()).toPNG());
  } catch {}
  fs.writeFileSync(out, JSON.stringify(result, null, 2));
  shutdown();
}

/**
 * Dev check of filters across consecutive searches in one instance (as a run-due with two tasks does):
 * REDNOTE_FILTER_SEQ="kw1,kw2" navigates to each search, waits for its first list, applies 最多点赞, and
 * records the result, the 筛选 button text, active options and a screenshot per step. No note is opened.
 */
async function runFilterSequence(keywords: string[], out: string) {
  const d = ctx.driver;
  const steps: unknown[] = [];
  let lists = 0;
  const onCap = (c: Capture) => {
    if (c.kind === 'api' && /\/api\/sns\/web\/v2\/search\/notes/.test(c.url)) lists++;
  };
  d.on('capture', onCap);
  const state = () =>
    d.evaluate<unknown>(`({
      button: [...document.querySelectorAll('body *')].map(e => [...e.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent.trim()).join('')).filter(t => t === '筛选' || t === '已筛选'),
      active: [...document.querySelectorAll('.tags.active')].map(e => (e.textContent || '').trim()),
      panelHeading: [...document.querySelectorAll('body *')].some(e => [...e.childNodes].some(n => n.nodeType === 3 && n.textContent.trim() === '排序依据') && e.getBoundingClientRect().height > 0),
      url: location.pathname,
    })`, { error: 'evaluate timed out' });
  for (const [i, kw] of keywords.entries()) {
    const before = lists;
    const t0 = Date.now();
    await d.navigate(searchUrl(kw));
    while (lists === before && Date.now() - t0 < 10_000) await ctx.sleep(250);
    const atLoad = await state();
    try {
      fs.writeFileSync(`${out}.${i + 1}a-loaded.png`, (await d.wc.capturePage()).toPNG());
    } catch {}
    const r = await d.applySearchFilters(['最多点赞']);
    const after = await state();
    try {
      fs.writeFileSync(`${out}.${i + 1}b-after.png`, (await d.wc.capturePage()).toPNG());
    } catch {}
    steps.push({ keyword: i + 1, firstListMs: lists > before ? Date.now() - t0 : null, atLoad, result: r, after });
    await ctx.sleep(4000 + Math.random() * 3000);
  }
  d.off('capture', onCap);
  fs.writeFileSync(out, JSON.stringify(steps, null, 2));
  shutdown();
}

function registerIpc() {
  const d = ctx.driver;
  ipcMain.handle('nav', async (e, action: unknown, url?: unknown) => {
    if (!fromLocalUi(e)) return;
    const wc = d.wc;
    if (action === 'tasks') return openTasksWindow();
    if (action === 'picker') return openPickerWindow();
    // While a job drives the browser, user navigation would steal its page.
    if (queue.current) return;
    if (action === 'back' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    else if (action === 'forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
    else if (action === 'reload') wc.reload();
    else if (action === 'go' && typeof url === 'string' && url.trim()) {
      const target = resolveAddress(url.trim());
      // Share links redirect to a different path; just load them instead of waiting for a match.
      if (target && new URL(target).hostname === 'xhslink.com') d.wc.loadURL(target).catch(() => {});
      else if (target) await d.navigate(target).catch(() => null);
    }
  });

  ipcMain.handle('export', async e => {
    if (!fromLocalUi(e)) return { ok: false, message: 'forbidden' };
    if (ctx.store.getPause()) return { ok: false, message: '已暂停：请先处理验证/登录后点「恢复」' };
    const url = d.wc.getURL();
    sendState({ message: '导出中…' });
    try {
      const r = await queue.enqueue('manual-export', () => exportNoteByUrl(ctx, url), 10);
      const verb = r.kind === 'created' ? '已导出' : '已更新数据';
      const t = r.transcript ? `（文字稿：${r.transcript.source}）` : '';
      const g = r.gitWarning ? '（git 提交失败，稍后重试）' : '';
      return { ok: true, message: `${verb}：${r.note.title || r.note.desc.slice(0, 30)}${t}${g} → ${r.path}` };
    } catch (e) {
      if (e instanceof FlowError && e.code === 'risk') await pause(ctx.store, notifier, e.detail ?? 'risk', e.message);
      const msg = e instanceof FlowError ? e.message : `导出失败：${(e as Error).message}`;
      return { ok: false, message: msg };
    } finally {
      sendState();
    }
  });

  ipcMain.handle('tasks:list', e => fromLocalUi(e) && ({ tasks: tasksWithNext(), runs: ctx.store.lastRuns(15), status: status() }));
  ipcMain.handle('tasks:save', (e, t: unknown) => {
    if (!fromLocalUi(e)) return null;
    const v = validateTask(t);
    const saved = typeof (t as any)?.id === 'number' ? ctx.store.updateTask((t as any).id, v) : ctx.store.createTask(v);
    sendState();
    return saved;
  });
  ipcMain.handle('tasks:delete', (e, id: unknown) => {
    if (fromLocalUi(e) && typeof id === 'number') ctx.store.deleteTask(id);
  });
  ipcMain.handle('tasks:run', (e, id: unknown) => {
    if (fromLocalUi(e) && typeof id === 'number') enqueueTask(id);
  });
  ipcMain.handle('picker:get', e => (fromLocalUi(e) ? pickerItems() : []));
  ipcMain.handle('picker:export', (e, ids: unknown) => {
    if (!fromLocalUi(e) || !Array.isArray(ids)) return { ok: false, message: 'forbidden' };
    if (ctx.store.getPause()) return { ok: false, message: '已暂停：请先处理验证/登录' };
    const chosen = ids
      .filter((x): x is string => typeof x === 'string' && !pickerQueued.has(x))
      .map(id => browsed.items.get(id))
      .filter(Boolean)
      .slice(0, 50) as import('../core/types.js').ListItem[];
    if (!chosen.length) return { ok: false, message: '没有新的可导出条目（已在队列中的不会重复加入）' };
    for (const it of chosen) pickerQueued.add(it.noteId);
    queue
      .enqueue('picker-export', async () => {
        const guard = failureGuard();
        try {
          for (const it of chosen) {
            if (ctx.store.getPause()) break;
            await ctx.sleep((ctx.settings.delayMinSec + Math.random() * (ctx.settings.delayMaxSec - ctx.settings.delayMinSec)) * 1000);
            try {
              await exportNoteByUrl(ctx, noteUrl(it.noteId, it.xsecToken, 'pc_search'), 'manual');
              guard.ok();
            } catch (err) {
              guard.check(err);
              log('picker export failed', { note: it.noteId, error: (err as Error).message });
            } finally {
              pickerQueued.delete(it.noteId);
            }
            if (pickerWin && !pickerWin.isDestroyed()) pickerWin.webContents.send('picker:items', pickerItems());
          }
        } catch (err) {
          if (err instanceof RiskPause) {
            log('pause', { kind: err.kind, message: err.message });
            void pause(ctx.store, notifier, err.kind, err.message);
            showWindow();
          } else if (err instanceof FlowError && err.code === 'quota') sendState({ message: err.message });
          else throw err;
        } finally {
          for (const it of chosen) pickerQueued.delete(it.noteId);
        }
      }, 8)
      .catch(err => log('picker job failed', String(err)))
      .finally(() => sendState());
    sendState();
    return { ok: true, message: `已加入队列：${chosen.length} 篇（按风控间隔逐篇导出）` };
  });

  ipcMain.handle('pause:resume', e => {
    if (!fromLocalUi(e)) return;
    resume(ctx.store);
    log('resumed');
    sendState();
    schedulerTick();
    exitAfterCatchUp();
  });
}

/** IPC is only honoured from our own local UI files, never from a page that got navigated in. */
function fromLocalUi(e: Electron.IpcMainInvokeEvent): boolean {
  const u = e.senderFrame?.url ?? '';
  return u.startsWith('file://') && u.includes('/src/ui/');
}

/** Address bar input -> xhs URL: full URLs (any case, http upgraded), xhslink share links, or a search keyword. */
export function resolveAddress(input: string): string | null {
  let s = input;
  if (/^xhslink\.com\//i.test(s) || /^(www\.)?xiaohongshu\.com\//i.test(s)) s = `https://${s}`;
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      u.protocol = 'https:';
      if (/(^|\.)xiaohongshu\.com$/.test(u.hostname) || u.hostname === 'xhslink.com') return u.toString();
      return null;
    } catch {
      return null;
    }
  }
  return searchUrl(s);
}

function validateTask(t: any): TaskInput {
  const type = t?.type;
  if (!['keyword', 'creator', 'url_list'].includes(type)) throw new Error('任务类型无效');
  const name = String(t?.name ?? '').trim();
  const target = String(t?.target ?? '').trim();
  if (!name || !target) throw new Error('名称和目标不能为空');
  const num = (v: unknown) => (v === '' || v === null || v === undefined ? null : Math.max(0, Math.floor(Number(v))));
  const schedule = parseSlot(String(t?.schedule ?? '02:00'));
  if (!schedule) throw new Error('运行时间应为 00:00–23:59 之间的一个时刻，如 02:00');
  const maxNotes = t.max_notes === undefined || t.max_notes === '' ? 20 : Number(t.max_notes);
  if (!Number.isInteger(maxNotes) || maxNotes < 1 || maxNotes > 200) throw new Error('每次最多导出应为 1–200 的整数');
  for (const k of ['min_likes', 'min_comments', 'min_collects']) {
    const v = t[k];
    if (v !== '' && v !== null && v !== undefined && !(Number.isFinite(Number(v)) && Number(v) >= 0)) throw new Error(`${k} 应为非负数`);
  }
  if (type === 'url_list') {
    const bad = target.split(/\s+/).filter(Boolean).filter(u => !parseNoteUrl(u));
    if (bad.length) throw new Error(`链接清单里有无法识别的链接（需完整的 xiaohongshu.com/explore/... 链接，暂不支持 xhslink 短链）：${bad[0].slice(0, 60)}`);
  }
  if (type === 'creator' && !creatorUrl(target)) throw new Error('博主目标应为主页链接或 24 位 user_id');
  // Search filters only mean something on a keyword search; other types keep none.
  const filters = type === 'keyword' ? validateFilters(t) : { sort: null, publish_time: null, search_scope: null };
  return {
    name,
    type,
    target,
    ...filters,
    min_likes: num(t.min_likes),
    min_comments: num(t.min_comments),
    min_collects: num(t.min_collects),
    max_notes: maxNotes,
    schedule,
    with_comments: t.with_comments ? 1 : 0,
    enabled: t.enabled === false || t.enabled === 0 ? 0 : 1,
  };
}

/** Wraps a job on the serial queue and persists its status/result for GET /jobs/:id. */
function createJob(kind: string, payload: unknown, run: () => Promise<unknown>, priority = 5): { id: number; done: Promise<unknown> } {
  const id = ctx.store.createJob(kind, payload);
  const done = queue
    .enqueue(`api:${kind}:${id}`, async () => {
      if (ctx.store.getPause()) throw new Error('paused: resolve captcha/login in the app first');
      ctx.store.updateJob(id, 'running');
      return run();
    }, priority)
    .then(r => ctx.store.updateJob(id, 'done', r))
    .catch(async e => {
      if (e instanceof FlowError && e.code === 'risk') await pause(ctx.store, notifier, e.detail ?? 'risk', e.message);
      if (e instanceof RiskPause) await pause(ctx.store, notifier, e.kind, e.message);
      ctx.store.updateJob(id, 'error', { error: (e as Error).message, code: (e as any).code ?? null });
    })
    .finally(() => sendState());
  sendState();
  return { id, done };
}

async function startLocalApi(dataDir: string) {
  const token = loadToken(dataDir);
  const port = Number(process.env.REDNOTE_API_PORT ?? ctx.settings.apiPort ?? 0);
  const api = await startApi(
    {
      status: () => ({ ...status(), settingsError: null }),
      resume: () => {
        const p = ctx.store.getPause();
        if (!p) return { resumed: false, reason: 'not paused' };
        if (!remotelyResumable(p)) throw new HttpError(403, `这类暂停（${p.kind}）需要在应用窗口里处理后点「恢复」`);
        resume(ctx.store);
        log('resumed', { by: 'api', kind: p.kind });
        sendState();
        schedulerTick();
        exitAfterCatchUp();
        return { resumed: true, kind: p.kind };
      },
      search: async body => {
        const keyword = String(body?.keyword ?? '').trim();
        if (!keyword) throw new HttpError(400, 'keyword required');
        const limit = Math.min(Math.max(Number(body?.limit ?? 20), 1), 100);
        const th = { min_likes: body?.min_likes ?? null, min_comments: body?.min_comments ?? null, min_collects: body?.min_collects ?? null };
        const items = await collectList(ctx, { type: 'keyword', target: keyword }, limit, it => passes(it.metrics, th) !== false);
        const hits = items.filter(it => passes(it.metrics, th) !== false).slice(0, limit);
        for (const it of hits) if (it.xsecToken) ctx.store.rememberToken(it.noteId, it.xsecToken, 'pc_search');
        return { keyword, count: hits.length, items: hits.map(it => ({ ...it, url: noteUrl(it.noteId, it.xsecToken, 'pc_search'), exported: ctx.exporter.isExported(it.noteId) })) };
      },
      fetch: async body => {
        const url = typeof body?.url === 'string' ? body.url : typeof body?.note_id === 'string' ? noteUrl(body.note_id, ctx.store.getNote(body.note_id)?.xsec_token ?? '', ctx.store.getNote(body.note_id)?.xsec_source ?? 'pc_search') : '';
        if (!url) throw new HttpError(400, 'url or note_id required');
        const r = await exportNoteByUrl(ctx, url, typeof body?.task === 'string' ? body.task : 'manual');
        const md = ctx.vault.read(r.path);
        return { kind: r.kind, path: path.join(ctx.vault.root, r.path), note_id: r.note.noteId, title: r.note.title, transcript: r.transcript?.source ?? null, git_warning: r.gitWarning, markdown: md };
      },
      refreshTaskExists: name => Boolean(ctx.store.getTaskByName(name)),
      refresh: async body => {
        // Resolve membership when the queued job starts, not when the request arrives.
        const ids: string[] = typeof body.task === 'string'
          ? ctx.store.exportedNoteIdsForTask(body.task)
          : [...new Set(body.note_ids as string[])];
        const out = [];
        const guard = failureGuard();
        for (const id of ids) {
          const row = ctx.store.getNote(id);
          if (!row?.path) {
            out.push({ note_id: id, error: 'not exported' });
            continue;
          }
          await ctx.sleep((ctx.settings.delayMinSec + Math.random() * (ctx.settings.delayMaxSec - ctx.settings.delayMinSec)) * 1000);
          try {
            const r = await exportNoteByUrl(ctx, noteUrl(id, row.xsec_token ?? '', row.xsec_source ?? 'pc_search'), row.first_task ?? 'manual');
            guard.ok();
            out.push({ note_id: id, kind: r.kind, likes: r.note.metrics.likes });
          } catch (e) {
            guard.check(e);
            // 300031 covers deleted, private and a stale token alike: record "unavailable", not "deleted".
            if (e instanceof FlowError && e.code === 'unavailable') ctx.exporter.markUnavailable(id, 'unavailable');
            out.push({ note_id: id, error: (e as Error).message });
          }
        }
        return { refreshed: out };
      },
      tasks: {
        list: () => ({ tasks: tasksWithNext(), runs: ctx.store.lastRuns(20), timeZone }),
        create: body => ctx.store.createTask(validateTask(body)),
        update: (id, body) => {
          const cur = ctx.store.getTask(id);
          if (!cur) throw new HttpError(404, 'no such task');
          return ctx.store.updateTask(id, validateTask({ ...cur, ...body }));
        },
        remove: id => ctx.store.deleteTask(id),
        run: id => {
          if (!ctx.store.getTask(id)) throw new HttpError(404, 'no such task');
          enqueueTask(id);
        },
      },
      jobs: { create: (kind, payload, run) => createJob(kind, payload, run), get: id => ctx.store.getJob(id) },
      intents: {
        list: () => ({ intents: ctx.store.exportIntents() }),
        drop: (noteId, force) => {
          const refusal = intentDropRefusal(ctx.store.getExportIntent(noteId), ctx.vault.findByNoteId(noteId), force);
          if (refusal) throw new HttpError(refusal === 'no pending export intent for this note' ? 404 : 409, refusal);
          ctx.store.deleteExportIntent(noteId);
        },
      },
      runs: days => ctx.store.runsReport(days),
    },
    { dataDir, port, token },
  );
  log('api listening', { port: api.port });
}

app.whenReady().then(async () => {
  // The hourly check needs no Dock icon: one that appears every hour and ignores clicks only confuses.
  // Hidden first thing so it does not flash; showWindow() brings it back when a person needs the window.
  if (RUN_DUE) app.dock?.hide();
  migrateSpikeLogin();
  const dataDir = app.getPath('userData');
  fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
  logger.dir = path.join(dataDir, 'logs');
  const settings = loadSettings(dataDir, APP_ROOT);
  if (ISOLATED_DIR) {
    Object.assign(settings, applyIsolation(settings, dataDir, APP_ROOT));
    // Persist so the UI and the next launch report the isolated vault/port, but never clobber a
    // settings file the user is mid-way editing.
    if (!settingsError) fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify(settings, null, 2));
  }
  if (process.env.REDNOTE_VAULT) settings.vaultPath = process.env.REDNOTE_VAULT;
  const vault = new Vault(settings.vaultPath);
  await vault.ensure();
  timeZone = resolveTimeZone(settings.timeZone);
  const store = new Store(process.env.REDNOTE_DB ?? path.join(dataDir, 'rednote.db'), { timeZone: timeZone.zone });
  // Run-due works at night with the display asleep, when a normal view renders nothing and the list
  // cannot page: render offscreen (verified offline; real probes failed only where the site refused the
  // next page). REDNOTE_OFFSCREEN=0 falls back to the old shown-inactive window.
  const driver = new ElectronDriver(PARTITION, uaProfile(), RUN_DUE && process.env.REDNOTE_OFFSCREEN !== '0');
  // A filter that does not take effect leaves a screenshot next to the logs.
  driver.diagDir = logger.dir || null;
  const whisper = pythonWhisper(settings.pythonPath, path.join(APP_ROOT, 'scripts', 'transcribe.py'), settings.whisperModel);
  ctx = {
    driver,
    store,
    vault,
    settings,
    exporter: new Exporter(store, vault),
    accountId: 1,
    whisper,
    sleep: ms => new Promise(r => setTimeout(r, ms)),
    random: Math.random,
    log,
    onRisk: e => { void pause(store, notifier, e.kind, e.message); },
  };

  for (const ev of ['did-navigate', 'did-navigate-in-page', 'did-finish-load'] as const)
    driver.wc.on(ev as any, () => {
      if (!queue.current) lastUserActivity = Date.now();
      sendState();
    });
  driver.on('capture', trackBrowsing);
  driver.on('navigation-timeout-diagnostic', details => log('navigation timeout diagnostic', details));
  driver.on('navigation-list-diagnostic', details => log('navigation list diagnostic', details));
  driver.on('navigation-sw-warm-timeout', () => log('service worker warm-up timed out'));
  driver.on('navigation-sw-warm-unavailable', reason => log('service worker warm-up skipped', { reason }));
  driver.on('insecure-request-upgraded', resourceType => log('insecure request upgraded to https', { resourceType }));
  driver.wc.setWindowOpenHandler(({ url }) => {
    // Keep everything in the single xhs view instead of spawning popups; never while a job drives it.
    if (!queue.current && /^https:\/\/www\.xiaohongshu\.com\//.test(url)) driver.navigate(url).catch(() => null);
    return { action: 'deny' };
  });
  registerIpc();

  await createWindow();
  await startLocalApi(dataDir);
  if (process.env.REDNOTE_SMOKE) return runSmoke(process.env.REDNOTE_SMOKE);
  if (process.env.REDNOTE_FILTER_SEQ) return runFilterSequence(process.env.REDNOTE_FILTER_SEQ.split(','), process.env.REDNOTE_FILTER_SEQ_OUT ?? 'filter-seq.json');
  if (process.env.REDNOTE_UNSEEN_PROBE) return runUnseenProbe(process.env.REDNOTE_UNSEEN_PROBE, process.env.REDNOTE_UNSEEN_PROBE_OUT ?? 'unseen-probe.json');
  if (process.env.REDNOTE_FILTER_PROBE) return runFilterProbe(process.env.REDNOTE_FILTER_PROBE, process.env.REDNOTE_FILTER_PROBE_OUT ?? 'filter-probe.json');
  if (process.env.REDNOTE_LIST_PROBE) return runListProbe(process.env.REDNOTE_LIST_PROBE, process.env.REDNOTE_LIST_PROBE_OUT ?? 'list-probe.json');
  if (process.env.REDNOTE_TASK) return runTaskSmoke(process.env.REDNOTE_TASK, process.env.REDNOTE_TASK_OUT ?? 'task-result.json');

  if (process.env.REDNOTE_PICKER_DEMO) {
    // Dev check: browse a search page as a user would, then open and screenshot the picker.
    await driver.navigate(resolveAddress(process.env.REDNOTE_PICKER_DEMO)!);
    await ctx.sleep(3000);
    await driver.scroll(600);
    await ctx.sleep(4000);
    await openPickerWindow();
    await ctx.sleep(1500);
    fs.writeFileSync(`${process.env.REDNOTE_PICKER_DEMO_OUT}`, (await pickerWin!.webContents.capturePage()).toPNG());
    return shutdown();
  }
  setInterval(schedulerTick, SCHEDULER_TICK_MS);
  if (RUN_DUE) {
    log('run-due start', { timeZone: timeZone.zone, mode: timeZone.mode, ...(timeZone.invalid ? { invalidSetting: timeZone.invalid } : {}) });
    schedulerTick();
    exitWhenIdle(60_000);
  } else {
    setTimeout(schedulerTick, 5_000);
    if (IDLE_EXIT && ctx.settings.runMode === 'scheduled') exitWhenIdle(10 * 60_000);
    else if (ctx.settings.runMode === 'scheduled') exitWhenNobodyAround();
  }
  // Clicking the Dock icon shows the window (it used to do nothing while a hidden window existed).
  app.on('activate', () => {
    if (!win) createWindow();
    else showWindow();
  });
});
