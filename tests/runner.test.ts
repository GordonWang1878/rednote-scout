import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { Capture, Driver } from '../src/core/driver-api.js';
import { classifyLanding, isNetworkError } from '../src/core/driver-api.js';
import { filterLabels, validateFilters } from '../src/core/search-filters.js';
import { Store } from '../src/core/db.js';
import { Vault } from '../src/core/vault.js';
import { Exporter } from '../src/core/exporter.js';
import { collectList, runTask, passes, failureGuard, RiskPause, sortsAfter, type RunnerCtx } from '../src/core/runner.js';
import { parseSearchNotes } from '../src/core/parse.js';
import { defaultSettings } from '../src/core/settings.js';
import { commentCollector, FlowError } from '../src/core/note-flow.js';
import { isDue, dueSlotDate, dueTasks, parseSlot, pause, resume, maybeAutoResume, cleanRun, remotelyResumable, AUTO_RESUME_AFTER_MS, AUTO_RESUME_MAX } from '../src/core/scheduler.js';

const FX = path.resolve('tests/fixtures/xhs');
const read = (f: string) => fs.readFileSync(path.join(FX, f), 'utf8');
const DETAILS: Record<string, string> = {
  '26c5d194e24b4e92722e63bb': 'note_detail.normal.html',
  '3e68d42c861ecb76b80ef421': 'note_detail.video_subtitled.html',
  '49869bf5d422b46c9a8b5173': 'note_detail.video_novoice.html',
};

/** Replays fixtures: search page -> search_notes page1, scroll -> page2; note pages -> detail fixture or 404. */
class FakeDriver extends EventEmitter implements Driver {
  opened: string[] = [];
  scrolls = 0;
  url = 'about:blank';
  risk: string | null = null;
  /** Serve the normal-note fixture for any unknown id (for list-flow tests). */
  anyDetail = false;
  private emitAt(c: Omit<Capture, 'ts'>) {
    const cap = { ...c, ts: Date.now() };
    setTimeout(() => this.emit('capture', cap), 5);
    return cap;
  }
  async navigate(url: string): Promise<Capture | null> {
    this.opened.push(url);
    const u = new URL(url);
    if (this.risk) {
      this.url = `https://www.xiaohongshu.com/${this.risk}`;
      return { url: this.url, status: 200, kind: 'document' as const, body: '', ts: Date.now() };
    }
    if (u.pathname.startsWith('/search_result')) {
      this.url = url;
      const doc = { url, status: 200, kind: 'document' as const, body: '<html></html>', ts: Date.now() };
      this.emitAt({ url: 'https://so.xiaohongshu.com/api/sns/web/v2/search/notes', status: 200, kind: 'api', body: read('search_notes.page1.json') });
      return doc;
    }
    if (u.pathname.startsWith('/user/profile/')) {
      this.url = url;
      this.emitAt({ url: 'https://edith.xiaohongshu.com/api/sns/web/v1/user_posted?num=30', status: 200, kind: 'api', body: read('user_posted.last.json') });
      return { url, status: 200, kind: 'document' as const, body: read('creator_profile.html'), ts: Date.now() };
    }
    const id = /\/explore\/([0-9a-f]{24})/.exec(u.pathname)?.[1] ?? '';
    if (DETAILS[id] || this.anyDetail) {
      this.url = url;
      this.emitAt({ url: `https://edith.xiaohongshu.com/api/sns/web/v2/comment/page?note_id=${id}&cursor=`, status: 200, kind: 'api', body: read('comment_page.json').replaceAll('26c5d194e24b4e92722e63bb', id) });
      return { url, status: 200, kind: 'document' as const, body: read(DETAILS[id] ?? 'note_detail.normal.html'), ts: Date.now() };
    }
    this.url = `https://www.xiaohongshu.com/404/sec_x?redirectPath=x&error_code=300031`;
    return { url: this.url, status: 200, kind: 'document' as const, body: '', ts: Date.now() };
  }
  /** Labels the fake panel refuses to activate (a redesigned page). */
  filterFail: string[] = [];
  /** Fail every label on the first call only (a page still waking up on a slow network). */
  filterFailFirst = false;
  /** Fail every label on this many first calls (a panel that opens empty until the page is reloaded). */
  filterFailCalls = 0;
  filterCalls = 0;
  async applySearchFilters(labels: string[], beforeClick?: (label: string) => void) {
    this.filterCalls++;
    if (this.filterFailFirst && this.filterCalls === 1) return { active: [], missing: [...labels] };
    if (this.filterCalls <= this.filterFailCalls) return { active: [], missing: [...labels] };
    // The default first page lands before anyone hovers the panel (about a second on the real site).
    await new Promise(r => setTimeout(r, 30));
    for (const label of labels) {
      if (this.filterFail.includes(label)) continue;
      beforeClick?.(label);
      // Each click re-sorts: the site sends a list for the order now in force.
      this.emit('capture', { url: 'https://so.xiaohongshu.com/api/sns/web/v2/search/notes', status: 200, kind: 'api', body: read('search_notes.page2.json'), ts: Date.now() });
    }
    const active = labels.filter(l => !this.filterFail.includes(l));
    return { active, missing: labels.filter(l => !active.includes(l)) };
  }
  async scroll() {
    this.scrolls++;
    if (this.scrolls === 3) this.emitAt({ url: 'https://so.xiaohongshu.com/api/sns/web/v2/search/notes', status: 200, kind: 'api', body: read('search_notes.page2.json') });
  }
  documentFor() {
    return undefined;
  }
  currentUrl() {
    return this.url;
  }
  async fetchMedia(u: string) {
    return u.includes('.srt') ? Buffer.from(read('subtitle.zh-CN.srt')) : Buffer.from('');
  }
}

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rednote-run-'));
  const vault = new Vault(path.join(dir, 'vault'));
  await vault.ensure();
  const store = new Store(path.join(dir, 'app.db'));
  const settings = { ...defaultSettings(dir), delayMinSec: 0, delayMaxSec: 0 };
  const driver = new FakeDriver();
  const logs: unknown[] = [];
  const ctx: RunnerCtx = {
    driver,
    store,
    vault,
    settings,
    exporter: new Exporter(store, vault),
    accountId: 1,
    whisper: async () => 'whisper text',
    sleep: ms => new Promise(r => setTimeout(r, Math.min(ms, 5))),
    random: () => 0.5,
    log: (m, d) => logs.push([m, d]),
    listWaitMs: 60,
  };
  return { ctx, store, driver, vault, logs };
}

test('passes: list-stage thresholds with partial metrics', () => {
  const t = { min_likes: 100, min_comments: 10, min_collects: null };
  assert.equal(passes({ likes: 50, comments: 99 }, t), false);
  assert.equal(passes({ likes: 150, comments: 20 }, t), true);
  assert.equal(passes({ likes: 150 }, t), 'unknown');
  assert.equal(passes({}, { min_likes: null, min_comments: null, min_collects: null }), true);
});

test('keyword task: list-stage filtering never opens filtered notes and respects max_notes', async () => {
  const { ctx, store, driver } = await setup();
  driver.anyDetail = true;
  const task = store.createTask({ name: '露营', type: 'keyword', target: '露营', min_likes: 40, max_notes: 2 });
  const s = await runTask(ctx, task, { slotDate: '2026-10-21' });
  const detailOpens = driver.opened.filter(u => u.includes('/explore/'));
  // Every opened note must have passed the list threshold (>=40 likes in page1).
  const page1 = JSON.parse(fs.readFileSync(path.join(FX, 'search_notes.page1.json'), 'utf8')).data.items;
  const likes = new Map<string, number>(page1.filter((i: any) => i.note_card).map((i: any) => [i.id, Number(i.note_card.interact_info.liked_count)]));
  for (const u of detailOpens) {
    const id = /explore\/([0-9a-f]{24})/.exec(u)![1];
    if (likes.has(id)) assert.ok(likes.get(id)! >= 40, `${id} opened with ${likes.get(id)} likes`);
  }
  assert.ok(s.exported <= 2);
  assert.equal(s.status, 'ok');
  assert.equal(store.getTask(task.id)!.last_run_date, '2026-10-21');
  assert.equal(store.quotaUsed(1, 'detail'), detailOpens.length);
});

test('keyword task: known notes are tagged, not reopened', async () => {
  const { ctx, store, driver, vault } = await setup();
  const t1 = store.createTask({ name: 'a', type: 'url_list', target: 'https://www.xiaohongshu.com/explore/26c5d194e24b4e92722e63bb?xsec_token=AB%3D&xsec_source=pc_search' });
  assert.equal((await runTask(ctx, t1)).exported, 1);
  const before = driver.opened.length;
  const t2 = store.createTask({ name: 'b', type: 'keyword', target: '露营', max_notes: 1, min_likes: 1000000 });
  const s = await runTask(ctx, t2);
  assert.ok(!driver.opened.slice(before).some(u => u.includes('26c5d194e24b4e92722e63bb')));
  assert.equal(s.skipped >= 1, true);
  const md = vault.read(store.getNote('26c5d194e24b4e92722e63bb')!.path!)!;
  assert.match(md, /tasks: \["a", "b"\]/);
});

test('a note page that times out once is retried at the end of the run, not failed', async () => {
  const { ctx, store, driver, logs } = await setup();
  const waits: number[] = [];
  ctx.sleep = async ms => { waits.push(ms); };
  const id = '26c5d194e24b4e92722e63bb';
  const orig = driver.navigate.bind(driver);
  let tries = 0;
  driver.navigate = async (url: string) => (url.includes(id) && ++tries === 1 ? (driver.opened.push(url), null) : orig(url));
  const task = store.createTask({ name: 'retry-note', type: 'url_list', target: `https://www.xiaohongshu.com/explore/${id}?xsec_token=AB%3D` });
  const s = await runTask(ctx, task);
  assert.deepEqual([s.exported, s.failed], [1, 0]);
  assert.equal(tries, 2);
  const r = (logs.find(l => (l as any[])[0] === 'retrying timed-out notes') as any[])[1];
  assert.ok(r.waitMs >= 30_000 && r.waitMs <= 60_000);
  // No URL (it carries the account's token) in what was logged about the note.
  assert.doesNotMatch(JSON.stringify(logs.filter(l => /note/.test((l as any[])[0]))), /xsec_token/);
});

test('a note that times out twice fails this run but is tried again next run (not marked processed)', async () => {
  const { ctx, store, driver } = await setup();
  ctx.sleep = async () => {};
  const id = '26c5d194e24b4e92722e63bb';
  const orig = driver.navigate.bind(driver);
  driver.navigate = async (url: string) => (url.includes(id) ? (driver.opened.push(url), null) : orig(url));
  const task = store.createTask({ name: 'retry-note2', type: 'url_list', target: `https://www.xiaohongshu.com/explore/${id}?xsec_token=AB%3D` });
  const s = await runTask(ctx, task);
  assert.deepEqual([s.exported, s.failed], [0, 1]);
  const marked = store.db.prepare('SELECT COUNT(*) AS n FROM processed WHERE note_id = ?').get(id) as { n: number };
  assert.equal(marked.n, 0);
});

test('url_list task: detail thresholds, unavailable notes and video transcript', async () => {
  const { ctx, store, vault } = await setup();
  const urls = [
    'https://www.xiaohongshu.com/explore/26c5d194e24b4e92722e63bb?xsec_token=AB%3D',
    'https://www.xiaohongshu.com/explore/3e68d42c861ecb76b80ef421?xsec_token=AB%3D',
    'https://www.xiaohongshu.com/explore/aaaaaaaaaaaaaaaaaaaaaaaa?xsec_token=AB%3D',
  ].join('\n');
  const task = store.createTask({ name: 'list', type: 'url_list', target: urls, min_likes: 100 });
  const s = await runTask(ctx, task);
  assert.deepEqual([s.exported, s.filtered, s.failed], [1, 1, 1]); // normal note has 47 likes -> filtered
  const md = vault.read(store.getNote('3e68d42c861ecb76b80ef421')!.path!)!;
  assert.match(md, /transcript: platform_subtitle/);
  assert.match(md, /## 视频文字稿\n\n示例字幕414/);
});

test('failed export is not marked processed and can be retried', async () => {
  const { ctx, store, driver } = await setup();
  const url = 'https://www.xiaohongshu.com/explore/26c5d194e24b4e92722e63bb?xsec_token=AB%3D';
  const task = store.createTask({ name: 'retry', type: 'url_list', target: url });
  const original = ctx.exporter.export.bind(ctx.exporter);
  ctx.exporter.export = () => { throw new Error('disk error'); };
  const first = await runTask(ctx, task);
  assert.equal(first.failed, 1);
  assert.equal((store.db.prepare('SELECT count(*) AS n FROM processed').get() as { n: number }).n, 0);
  ctx.exporter.export = original;
  const second = await runTask(ctx, task);
  assert.equal(second.exported, 1);
  assert.equal(driver.opened.filter(u => u.includes('/explore/')).length, 2);
});

test('slot is not marked served before run finalization', async () => {
  const { ctx, store } = await setup();
  const task = store.createTask({ name: 'finalize', type: 'url_list', target: 'invalid' });
  const original = store.finishRun.bind(store);
  store.finishRun = () => { throw new Error('database failure'); };
  await assert.rejects(runTask(ctx, task, { slotDate: '2026-10-21' }), /database failure/);
  assert.equal(store.getTask(task.id)!.last_run_date, null);
  store.finishRun = original;
});

test('creator task: SSR list + user_posted, likes-only list stage', async () => {
  const { ctx, store, driver } = await setup();
  const task = store.createTask({ name: 'c', type: 'creator', target: 'f2eb728e2531680626f3c25f', max_notes: 3 });
  const s = await runTask(ctx, task);
  assert.equal(s.status, 'ok');
  assert.ok(driver.opened[0].includes('/user/profile/f2eb728e2531680626f3c25f'));
  // Only 6acb9116 (this creator's) has a detail fixture; the rest are unavailable. Opens are capped at max_notes*2+5.
  assert.equal(driver.opened.filter(u => u.includes('/explore/')).length, 11);
  assert.deepEqual([s.exported, s.failed], [1, 10]);
});

test('risk signal pauses: run marked paused, task not marked as ran', async () => {
  const { ctx, store, driver } = await setup();
  driver.risk = 'website-login/captcha?redirectPath=x';
  const task = store.createTask({ name: 'r', type: 'keyword', target: '露营' });
  await assert.rejects(runTask(ctx, task, { slotDate: '2026-10-21' }), RiskPause);
  assert.equal(store.getTask(task.id)!.last_run_date, null);
  const run = store.lastRuns(1)[0] as any;
  assert.equal(run.status, 'paused');
});

test('quota exhaustion stops the run and defers', async () => {
  const { ctx, store } = await setup();
  ctx.settings.dailyDetailQuota = 1;
  const urls = ['26c5d194e24b4e92722e63bb', '3e68d42c861ecb76b80ef421'].map(id => `https://www.xiaohongshu.com/explore/${id}?xsec_token=AB%3D`).join('\n');
  const task = store.createTask({ name: 'q', type: 'url_list', target: urls });
  const s = await runTask(ctx, task, { slotDate: '2026-10-21' });
  assert.equal(s.status, 'quota');
  assert.equal(s.exported, 1);
  assert.equal(store.getTask(task.id)!.last_run_date, '2026-10-21');
});

test('dueSlotDate: one slot per day, catches up a missed slot once (also across midnight)', () => {
  const at = (h: number, m = 0, day = 21) => Date.UTC(2026, 9, day, h - 8, m); // Shanghai hh:mm
  const t = { enabled: 1, schedule: '02:00', last_run_date: '2026-10-20' as string | null };
  assert.equal(dueSlotDate(t, at(1, 59)), null);
  assert.equal(dueSlotDate(t, at(2, 0)), '2026-10-21');
  assert.equal(dueSlotDate(t, at(9, 30)), '2026-10-21'); // woke up late: catch up once
  assert.equal(dueSlotDate({ ...t, last_run_date: '2026-10-21' }, at(9, 30)), null);
  assert.equal(dueSlotDate({ ...t, enabled: 0 }, at(9, 30)), null);
  const night = { enabled: 1, schedule: '23:00', last_run_date: '2026-10-20' };
  assert.equal(dueSlotDate(night, at(0, 5, 22)), '2026-10-21'); // slept through 23:00, caught up after midnight
  assert.equal(dueSlotDate({ ...night, last_run_date: '2026-10-21' }, at(0, 5, 22)), null);
  assert.equal(dueSlotDate({ ...night, last_run_date: '2026-10-21' }, at(23, 0, 22)), '2026-10-22');
  assert.equal(isDue({ ...t, last_run_date: null }, at(3)), true);
  assert.equal(parseSlot('99:99'), null);
  assert.equal(parseSlot('7:05'), '07:05');
  assert.equal(parseSlot('08:00,20:00'), null);
});

test('pause notifies once per pause event', async () => {
  const { store } = await setup();
  let sent = 0;
  const notify = async () => (sent++, true);
  await pause(store, notify, 'captcha', 'x');
  await pause(store, notify, 'captcha', 'y');
  assert.equal(sent, 1);
  assert.equal(store.getPause()!.notified, true);
});

test('a timeout pause needs nobody: no email, cleared an hour later, at most 3 times in a row', async () => {
  const { store } = await setup();
  const mails: string[] = [];
  const notify = async (_s: string, body: string) => (mails.push(body), true);
  let t = 1_000_000;
  for (let i = 1; i <= AUTO_RESUME_MAX; i++) {
    const p = await pause(store, notify, 'timeout', '打开列表页超时', t);
    assert.equal(p.autoResumeAt, t + AUTO_RESUME_AFTER_MS);
    assert.equal(maybeAutoResume(store, t + AUTO_RESUME_AFTER_MS - 1), null, 'not before the hour is up');
    assert.equal(maybeAutoResume(store, t + AUTO_RESUME_AFTER_MS), i);
    assert.equal(store.getPause(), null);
    t += 2 * AUTO_RESUME_AFTER_MS;
  }
  assert.equal(mails.length, 0);
  // The retries are spent: this one waits for a person, and says so.
  const p = await pause(store, notify, 'timeout', '打开列表页超时', t);
  assert.equal(p.autoResumeAt, undefined);
  assert.equal(mails.length, 1);
  assert.match(mails[0], /已自动重试 3 次/);
  assert.equal(maybeAutoResume(store, t + 10 * AUTO_RESUME_AFTER_MS), null);
  // A person resuming restores the budget.
  resume(store);
  assert.ok((await pause(store, notify, 'timeout', 'x', t)).autoResumeAt);
});

test('a filter pause clears itself like a timeout (the page or this code, not a risk signal)', async () => {
  const { store } = await setup();
  let mails = 0;
  const p = await pause(store, async () => (mails++, true), 'filter', '搜索筛选没有生效：最多点赞', 0);
  assert.equal(p.autoResumeAt, AUTO_RESUME_AFTER_MS);
  assert.equal(mails, 0);
  assert.equal(maybeAutoResume(store, AUTO_RESUME_AFTER_MS), 1);
});

test('only pauses that need nobody may be resumed from the CLI or API', () => {
  for (const kind of ['timeout', 'filter', 'refused']) assert.equal(remotelyResumable({ kind, reason: 'x', at: 0, notified: false }), true, kind);
  for (const kind of ['captcha', 'login', 'blocked', 'ratelimit', 'unavailable', 'parse', 'storage']) assert.equal(remotelyResumable({ kind, reason: 'x', at: 0, notified: false }), false, kind);
  assert.equal(remotelyResumable(null), false);
});

test('risk pauses never clear themselves', async () => {
  const { store } = await setup();
  for (const kind of ['captcha', 'login', 'blocked', 'ratelimit', 'unavailable', 'parse', 'storage']) {
    const p = await pause(store, async () => true, kind, 'x', 0);
    assert.equal(p.autoResumeAt, undefined, kind);
    assert.equal(maybeAutoResume(store, 10 * AUTO_RESUME_AFTER_MS), null, kind);
    resume(store);
  }
});

test('a clean run restores the retry budget; a pre-upgrade timeout pause still clears itself', async () => {
  const { store } = await setup();
  store.setAutoResumes(2);
  cleanRun(store);
  assert.equal(store.getAutoResumes(), 0);
  // Written by the old code: no autoResumeAt.
  store.setPause({ kind: 'timeout', reason: '打开列表页超时（已重试 1 次）', at: 5_000, notified: true });
  assert.equal(maybeAutoResume(store, 5_000 + AUTO_RESUME_AFTER_MS - 1), null);
  assert.equal(maybeAutoResume(store, 5_000 + AUTO_RESUME_AFTER_MS), 1);
  assert.equal(store.getPause(), null);
});

test('resuming while notification is pending does not reinstate the pause', async () => {
  const { store } = await setup();
  let finish!: (value: boolean) => void;
  const pending = pause(store, () => new Promise(resolve => { finish = resolve; }), 'captcha', 'x');
  assert.ok(store.getPause());
  resume(store);
  finish(true);
  await pending;
  assert.equal(store.getPause(), null);
});

test('risk is persisted before git cleanup begins', async () => {
  const { ctx, store, driver, vault } = await setup();
  driver.risk = 'website-login/captcha';
  const task = store.createTask({ name: 'risk-first', type: 'url_list', target: 'https://www.xiaohongshu.com/explore/26c5d194e24b4e92722e63bb?xsec_token=AB%3D' });
  ctx.onRisk = risk => { void pause(store, async () => true, risk.kind, risk.message); };
  let observed = false;
  vault.commitRaw = async () => { observed = Boolean(store.getPause()); return false; };
  await assert.rejects(runTask(ctx, task, { slotDate: '2026-10-21' }), RiskPause);
  assert.equal(observed, true);
});

test('list quota counts each captured list page and stops scrolling once spent', async () => {
  const { ctx, store, driver } = await setup();
  ctx.settings.dailyListQuota = 1;
  driver.anyDetail = true;
  const task = store.createTask({ name: 'lq', type: 'keyword', target: '露营', max_notes: 5 });
  await runTask(ctx, task);
  assert.equal(store.quotaUsed(1, 'list'), 1);
  assert.equal((driver as FakeDriver).scrolls, 0);
  const again = await runTask(ctx, task);
  assert.equal(again.status, 'quota');
  assert.equal(store.quotaUsed(1, 'list'), 1);
});

test('classifyLanding', () => {
  assert.equal(classifyLanding('https://www.xiaohongshu.com/website-login/captcha?redirectPath=x').kind, 'captcha');
  assert.equal(classifyLanding('https://www.xiaohongshu.com/login?redirectPath=x').kind, 'login');
  assert.deepEqual(classifyLanding('https://www.xiaohongshu.com/404/sec_x?redirectPath=a&error_code=300031'), { kind: 'blocked', errorCode: '300031' });
  assert.equal(classifyLanding('https://www.xiaohongshu.com/explore/abc').kind, 'ok');
});

test('deleting a task that has runs keeps history', async () => {
  const { ctx, store } = await setup();
  const task = store.createTask({ name: 'd', type: 'url_list', target: 'https://www.xiaohongshu.com/explore/26c5d194e24b4e92722e63bb?xsec_token=AB%3D' });
  await runTask(ctx, task);
  store.deleteTask(task.id);
  assert.equal(store.getTask(task.id), undefined);
  assert.equal((store.lastRuns(1)[0] as any).task_id, null);
});

test('list API refusal (success:false) pauses instead of finishing ok', async () => {
  const { ctx, store, driver } = await setup();
  const orig = driver.navigate.bind(driver);
  driver.navigate = async (url: string) => {
    if (url.includes('/search_result')) {
      driver.url = url;
      setTimeout(() => driver.emit('capture', { url: 'https://so.xiaohongshu.com/api/sns/web/v2/search/notes', status: 200, kind: 'api', body: '{"code":300011,"success":false,"msg":"当前账号存在异常"}', ts: Date.now() }), 5);
      return { url, status: 200, kind: 'document' as const, body: '', ts: Date.now() };
    }
    return orig(url);
  };
  const task = store.createTask({ name: 'rl', type: 'keyword', target: '露营' });
  await assert.rejects(runTask(ctx, task), (e: any) => e instanceof RiskPause && e.kind === 'ratelimit');
});

test('a streak of unavailable notes pauses; bad/unknown error codes pause immediately', async () => {
  const { ctx, store, driver } = await setup();
  const ids = Array.from({ length: 10 }, (_, i) => `b${String(i).padStart(23, '0')}`);
  const task = store.createTask({ name: 'u', type: 'url_list', target: ids.map(id => `https://www.xiaohongshu.com/explore/${id}?xsec_token=AB%3D`).join('\n'), max_notes: 20 });
  await assert.rejects(runTask(ctx, task), (e: any) => e instanceof RiskPause && e.kind === 'unavailable');
  assert.equal(driver.opened.length, 8);
  const { ctx: ctx2, store: store2, driver: d2 } = await setup();
  const orig = d2.navigate.bind(d2);
  d2.navigate = async (url: string) => {
    const r = await orig(url);
    return r && r.url.includes('/404') ? { ...r, url: r.url.replace('300031', '300013') } : r;
  };
  const t2 = store2.createTask({ name: 'u2', type: 'url_list', target: `https://www.xiaohongshu.com/explore/${ids[0]}?xsec_token=AB%3D` });
  await assert.rejects(runTask(ctx2, t2), (e: any) => e instanceof RiskPause && e.kind === 'blocked');
});

test('input problems never pause: unparseable urls are counted as failed', async () => {
  const { ctx, store } = await setup();
  const task = store.createTask({ name: 'bad', type: 'url_list', target: Array.from({ length: 6 }, (_, i) => `https://xhslink.com/a/x${i}`).join('\n') });
  const s = await runTask(ctx, task);
  assert.deepEqual([s.status, s.failed], ['ok', 6]);
});

test('resume after pause continues today\'s count and does not reopen processed notes', async () => {
  const { ctx, store, driver } = await setup();
  const urls = ['26c5d194e24b4e92722e63bb', '3e68d42c861ecb76b80ef421', '49869bf5d422b46c9a8b5173'].map(id => `https://www.xiaohongshu.com/explore/${id}?xsec_token=AB%3D`);
  const task = store.createTask({ name: 'res', type: 'url_list', target: urls.join('\n'), max_notes: 2 });
  // First run pauses after the first export.
  let calls = 0;
  const orig = driver.navigate.bind(driver);
  driver.navigate = async (url: string) => (++calls === 2 ? (driver.risk = 'website-login/captcha', orig(url)) : orig(url));
  await assert.rejects(runTask(ctx, task), RiskPause);
  driver.risk = null;
  driver.navigate = orig;
  const before = driver.opened.length;
  const s = await runTask(ctx, task);
  assert.equal(s.exported, 1); // 1 from the paused run + 1 now = max_notes 2
  assert.ok(!driver.opened.slice(before).some(u => u.includes('26c5d194e24b4e92722e63bb')));
});

test('scheduled pause resumes original slot across midnight and retains its export budget', async () => {
  const { ctx, store, driver } = await setup();
  const urls = ['26c5d194e24b4e92722e63bb', '3e68d42c861ecb76b80ef421', '49869bf5d422b46c9a8b5173'].map(id => `https://www.xiaohongshu.com/explore/${id}?xsec_token=AB%3D`);
  const task = store.createTask({ name: 'midnight', type: 'url_list', target: urls.join('\n'), max_notes: 2, schedule: '02:00' });
  let calls = 0;
  const orig = driver.navigate.bind(driver);
  driver.navigate = async url => (++calls === 2 ? (driver.risk = 'website-login/captcha', orig(url)) : orig(url));
  await assert.rejects(runTask(ctx, task, { slotDate: '2026-10-21' }), RiskPause);
  const run = store.lastRuns(1)[0] as any;
  store.db.prepare('UPDATE task_runs SET started_at = ? WHERE id = ?').run(Date.UTC(2026, 9, 21, 15, 55), run.id);
  assert.equal(dueTasks(store, Date.UTC(2026, 9, 22, 5))[0].slotDate, '2026-10-21');
  driver.risk = null;
  driver.navigate = orig;
  const result = await runTask(ctx, task); // manual run must also resume the scheduled slot
  assert.equal(result.exported, 1);
  assert.equal(store.getTask(task.id)!.last_run_date, '2026-10-21');
  assert.equal(store.pendingSlot(task.id), null);
});

test('interrupted run retains per-note export budget and resumes its original slot', async () => {
  const { ctx, store, driver } = await setup();
  const ids = ['26c5d194e24b4e92722e63bb', '3e68d42c861ecb76b80ef421', '49869bf5d422b46c9a8b5173'];
  const urls = ids.map(id => `https://www.xiaohongshu.com/explore/${id}?xsec_token=AB%3D`);
  const task = store.createTask({ name: 'crash', type: 'url_list', target: urls.join('\n'), max_notes: 2 });
  const interrupted = store.startRun(task.id, '2026-10-21');
  const { parseNoteDetailHtml } = await import('../src/core/parse.js');
  ctx.exporter.export(parseNoteDetailHtml(read('note_detail.normal.html')), task.name, { runId: interrupted });
  assert.equal((store.lastRuns(1)[0] as any).exported, 1);
  assert.equal(dueTasks(store, Date.UTC(2026, 9, 23, 5))[0].slotDate, '2026-10-21');
  const result = await runTask(ctx, task, { slotDate: '2026-10-21' });
  assert.equal(result.exported, 1);
  assert.equal(driver.opened.filter(u => u.includes('/explore/')).length, 1);
  assert.equal(store.getTask(task.id)!.last_run_date, '2026-10-21');
});

test('per-note database record, processed marker and counter roll back together', async () => {
  const { ctx, store } = await setup();
  const task = store.createTask({ name: 'rollback', type: 'url_list', target: 'invalid' });
  const run = store.startRun(task.id, '2026-10-21');
  store.db.exec("CREATE TRIGGER fail_count BEFORE UPDATE OF exported ON task_runs BEGIN SELECT RAISE(ABORT, 'count failure'); END");
  const { parseNoteDetailHtml } = await import('../src/core/parse.js');
  const note = parseNoteDetailHtml(read('note_detail.normal.html'));
  assert.throws(() => ctx.exporter.export(note, task.name, { runId: run }), /count failure/);
  assert.equal(store.getNote(note.noteId)?.path ?? null, null);
  assert.equal((store.db.prepare('SELECT count(*) AS n FROM processed').get() as { n: number }).n, 0);
  assert.equal((store.lastRuns(1)[0] as any).exported, 0);
  store.db.exec('DROP TRIGGER fail_count');
  ctx.exporter.export(note, task.name, { runId: run });
  assert.equal((store.lastRuns(1)[0] as any).exported, 1);
});

test('export intent reconciles file written before database commit and preserves budget', async () => {
  const { ctx, store, driver } = await setup();
  const ids = ['26c5d194e24b4e92722e63bb', '3e68d42c861ecb76b80ef421'];
  const task = store.createTask({ name: 'intent', type: 'url_list', target: ids.map(id => `https://www.xiaohongshu.com/explore/${id}?xsec_token=AB%3D`).join('\n'), max_notes: 1 });
  const run = store.startRun(task.id, '2026-10-21');
  const { parseNoteDetailHtml } = await import('../src/core/parse.js');
  const original = store.recordExport.bind(store);
  store.recordExport = () => { throw new Error('crash before database commit'); };
  assert.throws(() => ctx.exporter.export(parseNoteDetailHtml(read('note_detail.normal.html')), task.name, { runId: run }));
  assert.equal(store.exportIntents().length, 1);
  store.recordExport = original;
  const result = await runTask(ctx, task, { slotDate: '2026-10-21' });
  assert.equal(result.exported, 0);
  assert.equal(driver.opened.length, 0);
  assert.equal(store.exportIntents().length, 0);
  assert.equal((store.db.prepare('SELECT exported FROM task_runs WHERE id = ?').get(run) as { exported: number }).exported, 1);
});

test('export intent refuses to overwrite a modified recovery file', async () => {
  const { ctx, store, vault } = await setup();
  const task = store.createTask({ name: 'conflict', type: 'url_list', target: 'invalid' });
  const run = store.startRun(task.id, '2026-10-21');
  const { parseNoteDetailHtml } = await import('../src/core/parse.js');
  const original = store.recordExport.bind(store);
  store.recordExport = () => { throw new Error('crash'); };
  assert.throws(() => ctx.exporter.export(parseNoteDetailHtml(read('note_detail.normal.html')), task.name, { runId: run }));
  store.recordExport = original;
  const intent = store.exportIntents()[0];
  vault.write(intent.path, 'user edited this file');
  assert.throws(() => ctx.exporter.reconcileIntents(), /recovery conflict/);
  assert.equal(vault.read(intent.path), 'user edited this file');
  assert.equal(store.exportIntents().length, 1);
});

test('missing export intent file stops the run and is resolvable by dropping it', async () => {
  const { ctx, store } = await setup();
  const task = store.createTask({ name: 'missing', type: 'url_list', target: 'invalid' });
  const run = store.startRun(task.id, '2026-10-21');
  store.beginExportIntent({ note_id: 'a'.repeat(24), run_id: run, path: 'raw/xhs/missing/file.md', task: task.name, content_hash: 'x', file_hash: 'y', fetched_at: 1, written: 0 });
  // Ambiguous: the file may never have been written, or may have been moved after the write.
  // Guessing either way could duplicate the note or lose its counter, so stop and offer the escape
  // hatch an operator can run after checking the vault.
  assert.throws(() => ctx.exporter.reconcileIntents(), /intents --drop/);
  assert.equal(store.exportIntents().length, 1);
  store.deleteExportIntent('a'.repeat(24));
  ctx.exporter.reconcileIntents();
  assert.equal(store.exportIntents().length, 0);
});

test('manual task: repeated pause/resume never double counts or exceeds max_notes', async () => {
  const { ctx, store, driver } = await setup();
  const ids = ['26c5d194e24b4e92722e63bb', '3e68d42c861ecb76b80ef421', '49869bf5d422b46c9a8b5173'];
  const urls = ids.map(id => `https://www.xiaohongshu.com/explore/${id}?xsec_token=AB%3D`);
  const task = store.createTask({ name: 'manual-resume', type: 'url_list', target: urls.join('\n'), max_notes: 2 });
  let calls = 0;
  const orig = driver.navigate.bind(driver);
  driver.navigate = async url => (++calls === 2 ? (driver.risk = 'website-login/captcha', orig(url)) : orig(url));
  await assert.rejects(runTask(ctx, task), RiskPause);
  driver.risk = null;
  driver.navigate = orig;
  const second = await runTask(ctx, task); // resumes the batch with one of two slots already used
  assert.equal(second.exported, 1);
  const paused = store.lastRuns(10).filter((r: any) => r.status === 'superseded');
  assert.equal(paused.length, 1);
  assert.equal((paused[0] as any).exported + second.exported, 2);
  const third = await runTask(ctx, task); // new batch: budget restarts, no double counting
  assert.equal(third.exported, 1);
  assert.equal((store.lastRuns(1)[0] as any).exported, 1);
});

test('legacy suspended runs are counted conservatively, then closed after a run', async () => {
  const { ctx, store } = await setup();
  const task = store.createTask({ name: 'legacy', type: 'url_list', target: 'https://www.xiaohongshu.com/explore/26c5d194e24b4e92722e63bb?xsec_token=AB%3D', max_notes: 1 });
  const old = store.startRun(task.id);
  store.db.prepare("UPDATE task_runs SET status = 'paused', exported = 1, legacy = 1 WHERE id = ?").run(old);
  assert.equal(store.pendingSlot(task.id), null);
  const s = await runTask(ctx, task);
  assert.equal(s.exported, 0); // legacy export already used the only slot
  assert.equal(store.legacyPending(task.id).runs, 0);
  assert.equal((store.lastRuns(10).find((r: any) => r.id === old) as any).status, 'abandoned');
});

test('batch opening is atomic: a failed insert keeps the old run and its slot', async () => {
  const { store } = await setup();
  const task = store.createTask({ name: 'atomic', type: 'url_list', target: 'x', max_notes: 3 });
  const old = store.startRun(task.id, '2026-10-20');
  store.finishRun(old, { status: 'paused', exported: 2, skipped: 0, filtered: 0, failed: 0 });
  const broken = Object.create(store) as typeof store;
  broken.startRun = () => { throw new Error('disk full'); };
  assert.throws(() => broken.beginBatch(task.id), /disk full/);
  const row = store.lastRuns(5).find((r: any) => r.id === old) as any;
  assert.equal(row.status, 'paused');
  assert.equal(row.exported, 2);
  assert.equal(store.pendingSlot(task.id), '2026-10-20');
  // Retrying works and carries the spend exactly once.
  const batch = store.beginBatch(task.id);
  assert.equal(batch.slotDate, '2026-10-20');
  assert.equal(batch.baseline, 2);
});

test('legacy spend is transferred once even across repeated crashes', async () => {
  const { store } = await setup();
  const task = store.createTask({ name: 'legacy-crash', type: 'url_list', target: 'x', max_notes: 3 });
  const old = store.startRun(task.id);
  store.db.prepare("UPDATE task_runs SET status = 'paused', exported = 1, legacy = 1 WHERE id = ?").run(old);
  const first = store.beginBatch(task.id);
  assert.equal(first.baseline, 1);
  // Crash before the run is finalized: the next batch must not add the legacy export again.
  const second = store.beginBatch(task.id);
  assert.equal(second.baseline, 1);
  const third = store.beginBatch(task.id);
  assert.equal(third.baseline, 1);
  assert.equal(store.legacyPending(task.id).exported, 0);
  const statuses = store.lastRuns(10).filter((r: any) => r.id === old || r.id === first.runId).map((r: any) => r.status);
  assert.deepEqual(statuses.reverse(), ['abandoned', 'superseded']);
});

test('a crashed pre-upgrade run counts as a fully spent batch, not zero', async () => {
  const { store } = await setup();
  const task = store.createTask({ name: 'legacy-running', type: 'url_list', target: 'x', max_notes: 4 });
  // Old builds only wrote `exported` at the end, so a crashed row proves nothing about its spend.
  const crashed = store.startRun(task.id);
  store.db.prepare("UPDATE task_runs SET status = 'running', exported = 0, legacy = 1 WHERE id = ?").run(crashed);
  const batch = store.beginBatch(task.id);
  assert.equal(batch.baseline, 4); // assume the worst: this batch is already used up
  // Next batch starts clean and is not held back forever.
  assert.equal(store.beginBatch(task.id).baseline, 4);
  const fresh = store.createTask({ name: 'legacy-running-2', type: 'url_list', target: 'x', max_notes: 4 });
  assert.equal(store.beginBatch(fresh.id).baseline, 0);
});

test('scheduled finalization rolls back both run and slot on database error', async () => {
  const { store } = await setup();
  const task = store.createTask({ name: 'atomic', type: 'url_list', target: 'invalid' });
  const run = store.startRun(task.id, '2026-10-21');
  store.db.exec("CREATE TRIGGER fail_slot BEFORE UPDATE OF last_run_date ON tasks BEGIN SELECT RAISE(ABORT, 'slot failure'); END");
  assert.throws(() => store.finishScheduledRun(run, task.id, '2026-10-21', { status: 'ok', exported: 0, skipped: 0, filtered: 0, failed: 0 }), /slot failure/);
  assert.equal((store.lastRuns(1)[0] as any).status, 'running');
  assert.equal(store.getTask(task.id)!.last_run_date, null);
});

test('with_comments: first-page comments are rendered into the note', async () => {
  const { ctx, store, vault } = await setup();
  const task = store.createTask({ name: 'cm', type: 'url_list', target: 'https://www.xiaohongshu.com/explore/26c5d194e24b4e92722e63bb?xsec_token=AB%3D', with_comments: 1 });
  const s = await runTask(ctx, task);
  assert.equal(s.exported, 1);
  const md = vault.read(store.getNote('26c5d194e24b4e92722e63bb')!.path!)!;
  assert.match(md, /\n## 评论\n\n- \*\*.+\*\*（👍 \d+）：/);
});

test('with_comments: a note that fails the threshold is not scrolled for comments', async () => {
  const { ctx, store, driver } = await setup();
  const task = store.createTask({ name: 'cm2', type: 'url_list', target: 'https://www.xiaohongshu.com/explore/26c5d194e24b4e92722e63bb?xsec_token=AB%3D', with_comments: 1, min_likes: 10_000_000 });
  const s = await runTask(ctx, task);
  assert.equal(s.filtered, 1);
  assert.equal((driver as FakeDriver).scrolls, 0);
  assert.equal((driver as FakeDriver).listenerCount('capture'), 0);
});

test('commentCollector: finish is shared across calls; dispose detaches without scrolling', async () => {
  const { ctx, driver } = await setup();
  const d = driver as FakeDriver;
  const a = commentCollector(ctx, '26c5d194e24b4e92722e63bb', 5);
  await d.navigate('https://www.xiaohongshu.com/explore/26c5d194e24b4e92722e63bb?xsec_token=AB%3D');
  const p1 = a.finish();
  assert.equal(a.finish(), p1);
  const got = await p1;
  assert.ok(got.length > 0 && got.length <= 5);
  assert.equal(new Set(got.map(c => c.id)).size, got.length);
  assert.equal(d.listenerCount('capture'), 0);
  const b = commentCollector(ctx, 'x');
  b.dispose();
  assert.equal(d.listenerCount('capture'), 0);
  assert.equal(b.pages, 0);
});

test('failureGuard: same pause rules as tasks for refresh/picker loops', () => {
  const g = failureGuard();
  for (let i = 0; i < 7; i++) g.check(new FlowError('x', 'unavailable', '300031'));
  assert.throws(() => g.check(new FlowError('x', 'unavailable', '300031')), (e: unknown) => e instanceof RiskPause && e.kind === 'unavailable');
  const g2 = failureGuard();
  assert.throws(() => g2.check(new FlowError('x', 'unavailable', '461')), (e: unknown) => e instanceof RiskPause && e.kind === 'blocked');
  assert.throws(() => g2.check(new FlowError('x', 'risk', 'captcha')), (e: unknown) => e instanceof RiskPause && e.kind === 'captcha');
  assert.throws(() => g2.check(new FlowError('x', 'quota')), (e: unknown) => e instanceof FlowError && e.code === 'quota');
  const g3 = failureGuard();
  g3.check(new FlowError('x', 'timeout'));
  g3.check(new FlowError('x', 'timeout'));
  g3.ok();
  g3.check(new FlowError('x', 'timeout'));
  g3.check(new FlowError('x', 'timeout'));
  assert.throws(() => g3.check(new FlowError('x', 'timeout')), RiskPause);
  g3.check(new Error('parse')); // non-flow errors are per-note failures
});

test('runs report groups runs with the quota spent on each day', async () => {
  const { store } = await setup();
  const task = store.createTask({ name: '露营', type: 'keyword', target: '露营' });
  const run = store.startRun(task.id, '2026-10-21');
  store.recordExport({ noteId: 'a'.repeat(24), path: 'raw/xhs/a.md', task: '露营', contentHash: 'x', fetchedAt: Date.UTC(2026, 9, 21, 2), runId: run });
  store.recordExport({ noteId: 'b'.repeat(24), path: 'raw/xhs/b.md', task: '露营', contentHash: 'x', fetchedAt: Date.UTC(2026, 9, 21, 3), runId: run });
  store.finishRun(run, { exported: 2, skipped: 0, filtered: 1, failed: 0, status: 'ok' });
  store.bumpQuota(1, 'detail', Date.UTC(2026, 9, 22, 4));
  store.bumpQuota(1, 'list', Date.UTC(2026, 9, 22, 4));
  // Slot dates are Shanghai days, so the window is anchored on the run's own day.
  const now = Date.UTC(2026, 9, 23, 6, 0, 0);
  const report = store.runsReport(7, now);
  assert.equal(report.from, '2026-10-17');
  assert.equal(report.to, '2026-10-23');
  assert.equal(report.runs[0].task_name, '露营');
  assert.equal(report.runs[0].status, 'ok');
  assert.equal(report.runs[0].exported, 2);
  assert.equal(report.quota[0].date, '2026-10-22');
  assert.equal(report.quota[0].detail_count, 1);
  // Real per-day exports come from the append-only log, not from a re-exported note row.
  assert.equal(report.exports[0].date, '2026-10-21');
  assert.equal(report.exports[0].confirmed, 2);
  assert.equal(report.exports[0].estimated, 0);
  assert.equal(report.truncated, false);
  store.recordExport({ noteId: 'a'.repeat(24), path: 'raw/xhs/a.md', task: '露营', contentHash: 'y', fetchedAt: Date.UTC(2026, 9, 22, 2) });
  const again = store.runsReport(7, now);
  assert.equal(again.exports.length, 2);
  assert.equal(again.exports.find((e: any) => e.date === '2026-10-22')!.confirmed, 1);
  // Far enough in the future, the same run is outside the window instead of silently reported.
  // (Runs started here carry the real clock: 40 days after 10-23 reached the real date on 2026-11-26.)
  assert.equal(store.runsReport(7, Date.now() + 400 * 86_400_000).runs.length, 0);
  // A run started long ago but slotted inside the window is still included.
  const late = store.startRun(task.id, '2026-10-22');
  store.finishRun(late, { exported: 0, skipped: 0, filtered: 0, failed: 0, status: 'ok' });
  assert.ok(store.runsReport(7, now).runs.some((r: any) => r.id === late));
});

test('list page timeout: one retry 30-45 s later, then the run continues', async () => {
  const { ctx, store, driver, logs } = await setup();
  driver.anyDetail = true;
  const waits: number[] = [];
  ctx.sleep = async ms => { waits.push(ms); };
  const orig = driver.navigate.bind(driver);
  let listCalls = 0;
  driver.navigate = async (url: string) => (url.includes('/search_result') && ++listCalls === 1 ? (driver.opened.push(url), null) : orig(url));
  const task = store.createTask({ name: 'retry', type: 'keyword', target: '露营', max_notes: 1 });
  const s = await runTask(ctx, task, { slotDate: '2026-10-21' });
  assert.equal(s.status, 'ok');
  assert.equal(listCalls, 2);
  assert.ok(waits[0] >= 30_000 && waits[0] <= 45_000, `retry wait ${waits[0]}`);
  assert.ok(logs.some(l => (l as any[])[0] === 'list navigation retry'));
  assert.deepEqual((logs.find(l => (l as any[])[0] === 'list navigation retry result') as any[])[1], { attempt: 2, ok: true });
  assert.equal(store.getTask(task.id)!.last_run_date, '2026-10-21');
});

test('list collection logs why it stopped: scrolling that loads nothing ends as no_new_page', async () => {
  const { ctx, store, driver, logs } = await setup();
  driver.anyDetail = true;
  driver.scroll = async () => { driver.scrolls++; }; // the page ignores scrolling: only the first screen ever arrives
  const task = store.createTask({ name: 'stall', type: 'keyword', target: '露营', max_notes: 100 });
  await runTask(ctx, task, { slotDate: '2026-10-21' });
  const end = (logs.find(l => (l as any[])[0] === 'list collection end') as any[])[1];
  assert.equal(end.stop, 'no_new_page');
  assert.equal(end.pages, 1);
  assert.equal(end.lastHasMore, true);
  assert.equal(end.scrolls, 6);
  assert.equal(end.screens, 3);
  assert.equal(end.listRequests, 0); // never asked: the page was not rendering
  assert.deepEqual(end.listFailures, {});
  assert.doesNotMatch(JSON.stringify(end), /露营|http|[0-9a-f]{24}/);
});

test('list collection tells a refused next page apart from a page that never asked', async () => {
  const { ctx, store, driver, logs } = await setup();
  driver.anyDetail = true;
  // The page asks for the next list page on scrolling, and the site drops the connection.
  driver.scroll = async () => {
    driver.scrolls++;
    if (driver.scrolls === 3) {
      driver.emit('api-request', { path: '/api/sns/web/v2/search/notes' });
      driver.emit('api-failure', { path: '/api/sns/web/v2/search/notes', status: null, error: 'net::ERR_CONNECTION_RESET', ms: 15000 });
      driver.emit('api-failure', { path: '/api/sns/web/unread_count', status: 500, error: null });
    }
  };
  const task = store.createTask({ name: 'refused', type: 'keyword', target: '露营', max_notes: 100 });
  // Short of its batch because the site refused: pause so the slot is retried an hour later.
  await assert.rejects(runTask(ctx, task, { slotDate: '2026-10-21' }), (e: any) => e instanceof RiskPause && e.kind === 'refused');
  const end = (logs.find(l => (l as any[])[0] === 'list collection end') as any[])[1];
  assert.equal(end.stop, 'site_refused');
  assert.equal(end.listRequests, 1);
  // Only list-page failures count; other API calls are not the list's business.
  assert.deepEqual(end.listFailures, { 'net::ERR_CONNECTION_RESET': 1 });
  assert.deepEqual(end.listFailureMs, [15000]);
  assert.equal(end.backoffs, 1); // one refused page earns one slow-down
  // ...and since the last list request was the refused one, the list ended refused, not finished.
});

test('list collection ends as exhausted after 5 pages in a row with nothing new', async () => {
  const { ctx, store, driver, logs } = await setup();
  driver.anyDetail = true;
  // Every screen brings a page, but always the same notes: nothing new after the first page.
  driver.scroll = async () => {
    driver.scrolls++;
    if (driver.scrolls % 3 === 0) driver.emit('capture', { url: 'https://so.xiaohongshu.com/api/sns/web/v2/search/notes', status: 200, kind: 'api', body: read('search_notes.page1.json'), ts: Date.now() });
  };
  const task = store.createTask({ name: 'exhausted', type: 'keyword', target: '露营', max_notes: 100 });
  await runTask(ctx, task, { slotDate: '2026-10-21' });
  const end = (logs.find(l => (l as any[])[0] === 'list collection end') as any[])[1];
  assert.equal(end.stop, 'exhausted');
  assert.equal(end.emptyPages, 5);
  assert.equal(end.pages, 6);
  assert.equal(end.backoffs, 0);
});

test('list pages the site keeps timing out: back off 30-60 s up to 3 times, then end as site_refused', async () => {
  const { ctx, store, driver, logs } = await setup();
  driver.anyDetail = true;
  driver.scroll = async () => {
    driver.scrolls++;
    driver.emit('api-request', { path: '/api/sns/web/v2/search/notes' });
    driver.emit('api-failure', { path: '/api/sns/web/v2/search/notes', status: null, error: 'net::ERR_ABORTED', ms: 6030 });
  };
  const task = store.createTask({ name: 'refused2', type: 'keyword', target: '露营', max_notes: 100 });
  // What was found is exported first; then the run pauses (refused, auto-resumed) instead of ending short.
  await assert.rejects(runTask(ctx, task, { slotDate: '2026-10-21' }), (e: any) => e instanceof RiskPause && e.kind === 'refused');
  assert.ok(store.getPause() === null, 'runTask itself does not set the pause; the caller does (onRisk/pause)');
  const backoffLogs = logs.filter(l => (l as any[])[0] === 'list backoff').map(l => (l as any[])[1]);
  assert.equal(backoffLogs.length, 3);
  for (const b of backoffLogs) assert.ok(b.waitMs >= 30_000 && b.waitMs <= 60_000, `wait ${b.waitMs}`);
  const end = (logs.find(l => (l as any[])[0] === 'list collection end') as any[])[1];
  assert.equal(end.stop, 'site_refused');
  assert.equal(end.backoffs, 3);
  assert.equal(end.pages, 1);
});

test('search filters: only lists that arrived after the last click are used', async () => {
  const { ctx, driver, logs } = await setup();
  driver.scroll = async () => {}; // no more pages: the filtered first page is all there is
  const items = await collectList(ctx, { type: 'keyword', target: '露营', sort: 'likes', publish_time: null, search_scope: 'unseen' }, 1000, () => false);
  const ids = (f: string) => new Set(parseSearchNotes(JSON.parse(read(f))).items.map(i => i.noteId));
  const page1 = ids('search_notes.page1.json');
  const page2 = ids('search_notes.page2.json');
  assert.deepEqual(new Set(items.map(i => i.noteId)), page2);
  assert.ok([...page1].some(id => !page2.has(id)), 'fixtures must differ for this test to mean anything');
  const f = (logs.find(l => (l as any[])[0] === 'search filters') as any[])[1];
  assert.deepEqual(f, { wanted: ['最多点赞', '未看过'], active: ['最多点赞', '未看过'], missing: [], filterApi: { requests: 0, ok: 0, failed: 0 } });
});

test('search filters that fail once are tried again before pausing', async () => {
  const { ctx, store, driver, logs } = await setup();
  driver.anyDetail = true;
  driver.filterFailFirst = true;
  const task = store.createTask({ name: 'f-retry', type: 'keyword', target: '露营', sort: 'likes', max_notes: 1 });
  const s = await runTask(ctx, task, { slotDate: '2026-10-21' });
  assert.equal(s.status, 'ok');
  assert.equal(driver.filterCalls, 2);
  assert.deepEqual((logs.find(l => (l as any[])[0] === 'search filters retry') as any[])[1].missing, []);
});

test('a filter panel that stays empty gets one fresh load of the search page before pausing', async () => {
  const { ctx, store, driver, logs } = await setup();
  driver.anyDetail = true;
  driver.filterFailCalls = 2; // hovering twice on the same load fails, as on 11-25 (#48)
  const task = store.createTask({ name: 'f-reload', type: 'keyword', target: '露营', sort: 'likes', max_notes: 1 });
  const s = await runTask(ctx, task, { slotDate: '2026-10-21' });
  assert.equal(s.status, 'ok');
  assert.equal(driver.filterCalls, 3);
  assert.equal(driver.opened.filter(u => u.includes('/search_result')).length, 2);
  const r = (logs.find(l => (l as any[])[0] === 'search filters after reload') as any[])[1];
  assert.equal(r.reloaded, true);
  assert.deepEqual(r.missing, []);
  assert.ok('filterApi' in r);
});

test('search filters that do not take effect pause instead of falling back to the default order', async () => {
  const { ctx, store, driver } = await setup();
  driver.filterFail = ['未看过'];
  const task = store.createTask({ name: 'f-fail', type: 'keyword', target: '露营', sort: 'likes', search_scope: 'unseen' });
  await assert.rejects(runTask(ctx, task, { slotDate: '2026-10-21' }), (e: any) => e instanceof RiskPause && e.kind === 'filter' && /未看过/.test(e.message));
});

test('no search filters set: the panel is never touched', async () => {
  const { ctx, store, driver } = await setup();
  driver.anyDetail = true;
  const task = store.createTask({ name: 'f-none', type: 'keyword', target: '露营', max_notes: 1 });
  await runTask(ctx, task, { slotDate: '2026-10-21' });
  assert.equal(driver.filterCalls, 0);
});

test('filter values: defaults mean none, unknown values are refused, labels follow panel order', () => {
  assert.deepEqual(validateFilters({ sort: 'general', publish_time: 'any', search_scope: '' }), { sort: null, publish_time: null, search_scope: null });
  assert.deepEqual(validateFilters({ sort: 'collects', publish_time: 'week', search_scope: 'unseen' }), { sort: 'collects', publish_time: 'week', search_scope: 'unseen' });
  assert.throws(() => validateFilters({ sort: 'followers' }), /排序无效/);
  assert.deepEqual(filterLabels({ sort: 'likes', publish_time: 'half_year', search_scope: 'unseen' }), ['最多点赞', '半年内', '未看过']);
  assert.deepEqual(filterLabels({ sort: null, publish_time: null, search_scope: null }), []);
});

/** Five fresh pages arrive (one per screen), then every further list request times out like the real site. */
function deepFailingScroll(driver: FakeDriver) {
  let served = 1; // the first page comes with the search page itself
  driver.scroll = async () => {
    driver.scrolls++;
    if (driver.scrolls % 3 !== 0) return;
    driver.emit('api-request', { path: '/api/sns/web/v2/search/notes' });
    if (served < 5) {
      served++;
      const body = JSON.parse(read('search_notes.page1.json'));
      // Fresh ids per page so nothing looks used up.
      for (const it of body.data.items) it.id = it.id.slice(0, -2) + String(served).padStart(2, '0');
      driver.emit('capture', { url: 'https://so.xiaohongshu.com/api/sns/web/v2/search/notes', status: 200, kind: 'api', body: JSON.stringify(body), ts: Date.now() });
    } else driver.emit('api-failure', { path: '/api/sns/web/v2/search/notes', status: null, error: 'net::ERR_ABORTED', ms: 6040 });
  };
}

test('a deep list that keeps failing with no other order left backs off first, then ends at the search limit', async () => {
  const { ctx, driver, logs } = await setup();
  deepFailingScroll(driver);
  await collectList(ctx, { type: 'keyword', target: '露营' }, 200, () => true);
  const end = (logs.find(l => (l as any[])[0] === 'list collection end') as any[])[1];
  assert.equal(end.pages, 5);
  assert.equal(end.stop, 'search_limit');
  // #39 got a 6th page: a failure this deep may be passing, so it earns the usual slow-downs first.
  assert.equal(end.backoffs, 3);
  assert.equal(logs.filter(l => (l as any[])[0] === 'list backoff').length, 3);
});

test('a deep list that fails twice in a row ends at once when another order is waiting, and the run moves on to it', async () => {
  const { ctx, store, driver, logs } = await setup();
  driver.anyDetail = true;
  deepFailingScroll(driver);
  const task = store.createTask({ name: 'cap', type: 'keyword', target: '露营', sort: 'likes', max_notes: 200 });
  // This fake site keeps failing under the next order too, so that one ends refused and the slot is
  // retried an hour later, as before rotation existed.
  await assert.rejects(runTask(ctx, task, { slotDate: '2026-10-21' }), (e: any) => e instanceof RiskPause && e.kind === 'refused');
  const ends = logs.filter(l => (l as any[])[0] === 'list collection end').map(l => (l as any[])[1]);
  assert.equal(ends[0].pages, 5);
  assert.equal(ends[0].stop, 'search_limit');
  assert.equal(ends[0].backoffs, 0); // no minutes spent waiting on a search that is done
  assert.equal(ends[0].deepFails, 2);
  const firstEnd = logs.findIndex(l => (l as any[])[0] === 'list collection end');
  assert.equal(logs.slice(0, firstEnd).filter(l => (l as any[])[0] === 'list backoff').length, 0);
  const rot = logs.filter(l => (l as any[])[0] === 'sort rotation').map(l => (l as any[])[1]);
  assert.deepEqual(rot[0], { from: 'likes', to: 'comments', after: 'search_limit', want: rot[0].want });
  assert.doesNotMatch(JSON.stringify(rot), /露营/);
});

test('sort rotation: a used-up keyword tries the next orders in the same run, each note handled once', async () => {
  const { ctx, store, driver, logs } = await setup();
  driver.anyDetail = true;
  // Every order serves the same few notes and nothing new after them: each order is used up in turn.
  driver.scroll = async () => {
    driver.scrolls++;
    if (driver.scrolls % 3 === 0) driver.emit('capture', { url: 'https://so.xiaohongshu.com/api/sns/web/v2/search/notes', status: 200, kind: 'api', body: read('search_notes.page1.json'), ts: Date.now() });
  };
  const task = store.createTask({ name: 'rot', type: 'keyword', target: '露营', sort: 'likes', max_notes: 100 });
  const s = await runTask(ctx, task, { slotDate: '2026-10-21' });
  assert.equal(s.status, 'ok');
  const rot = logs.filter(l => (l as any[])[0] === 'sort rotation').map(l => (l as any[])[1]);
  assert.deepEqual(rot.map(r => [r.from, r.to, r.after]), [
    ['likes', 'comments', 'exhausted'],
    ['comments', 'collects', 'exhausted'],
    ['collects', 'latest', 'exhausted'],
  ]);
  // Each order clicks its own label on a fresh search page.
  assert.equal(driver.opened.filter(u => u.includes('/search_result')).length, 4);
  // Notes seen under an earlier order are neither opened nor counted again.
  const notes = driver.opened.filter(u => u.includes('/explore/'));
  assert.equal(new Set(notes).size, notes.length);
  const all = new Set([...parseSearchNotes(JSON.parse(read('search_notes.page1.json'))).items, ...parseSearchNotes(JSON.parse(read('search_notes.page2.json'))).items].map(i => i.noteId));
  assert.equal(s.exported + s.skipped + s.filtered + s.failed, all.size);
});

test('sort rotation does not start when the list was long enough or the site refused', async () => {
  {
    const { ctx, store, driver, logs } = await setup();
    driver.anyDetail = true;
    const task = store.createTask({ name: 'enough2', type: 'keyword', target: '露营', sort: 'likes', max_notes: 1 });
    await runTask(ctx, task, { slotDate: '2026-10-21' });
    assert.equal(logs.filter(l => (l as any[])[0] === 'sort rotation').length, 0);
  }
  {
    const { ctx, store, driver, logs } = await setup();
    driver.anyDetail = true;
    driver.scroll = async () => {
      driver.scrolls++;
      driver.emit('api-request', { path: '/api/sns/web/v2/search/notes' });
      driver.emit('api-failure', { path: '/api/sns/web/v2/search/notes', status: null, error: 'net::ERR_ABORTED', ms: 6030 });
    };
    const task = store.createTask({ name: 'refused3', type: 'keyword', target: '露营', sort: 'likes', max_notes: 100 });
    await assert.rejects(runTask(ctx, task, { slotDate: '2026-10-21' }), (e: any) => e instanceof RiskPause && e.kind === 'refused');
    assert.equal(logs.filter(l => (l as any[])[0] === 'sort rotation').length, 0);
  }
});

test('sort rotation that the filter panel refuses ends the run normally with what it has', async () => {
  const { ctx, store, driver, logs } = await setup();
  driver.anyDetail = true;
  driver.filterFail = ['最多评论'];
  driver.scroll = async () => {
    driver.scrolls++;
    if (driver.scrolls % 3 === 0) driver.emit('capture', { url: 'https://so.xiaohongshu.com/api/sns/web/v2/search/notes', status: 200, kind: 'api', body: read('search_notes.page1.json'), ts: Date.now() });
  };
  const task = store.createTask({ name: 'rot-f', type: 'keyword', target: '露营', sort: 'likes', max_notes: 100 });
  const s = await runTask(ctx, task, { slotDate: '2026-10-21' });
  assert.equal(s.status, 'ok');
  assert.ok(s.exported > 0);
  assert.deepEqual((logs.find(l => (l as any[])[0] === 'sort rotation stopped') as any[])[1], { to: 'comments', reason: 'filter' });
  assert.equal(store.getPause(), null);
});

test('sortsAfter: the task\'s own order first, then the rest in rotation order', () => {
  assert.deepEqual(sortsAfter('likes'), ['comments', 'collects', 'latest']);
  assert.deepEqual(sortsAfter('latest'), ['likes', 'comments', 'collects']);
  assert.deepEqual(sortsAfter(null), ['likes', 'comments', 'collects', 'latest']);
});

test('list collection logs enough when the first screen already covers max_notes', async () => {
  const { ctx, store, driver, logs } = await setup();
  driver.anyDetail = true;
  const task = store.createTask({ name: 'enough', type: 'keyword', target: '露营', max_notes: 1 });
  await runTask(ctx, task, { slotDate: '2026-10-21' });
  const end = (logs.find(l => (l as any[])[0] === 'list collection end') as any[])[1];
  assert.equal(end.stop, 'enough');
  assert.equal(end.scrolls, 0);
});

test('list page timeout twice pauses with kind timeout and no third attempt', async () => {
  const { ctx, store, driver } = await setup();
  ctx.sleep = async () => {};
  let listCalls = 0;
  driver.navigate = async (url: string) => { if (url.includes('/search_result')) listCalls++; return null; };
  const task = store.createTask({ name: 'retry2', type: 'keyword', target: '露营' });
  await assert.rejects(runTask(ctx, task, { slotDate: '2026-10-21' }), (e: any) => e instanceof RiskPause && e.kind === 'timeout' && /已重试/.test(e.message));
  assert.equal(listCalls, 2);
});

test('a list page lost to the network says so in the pause reason', async () => {
  const { ctx, store, driver } = await setup();
  ctx.sleep = async () => {};
  driver.navigate = async (url: string) => {
    if (url.includes('/search_result')) (driver as any).lastNavigationError = 'ERR_CONNECTION_CLOSED';
    return null;
  };
  const task = store.createTask({ name: 'net', type: 'keyword', target: '露营' });
  await assert.rejects(runTask(ctx, task, { slotDate: '2026-10-21' }), (e: any) => e instanceof RiskPause && e.kind === 'timeout' && /网络连接问题（ERR_CONNECTION_CLOSED，已重试 1 次）/.test(e.message));
});

test('network error names are told apart from plain timeouts', () => {
  for (const n of ['ERR_CONNECTION_CLOSED', 'net::ERR_CONNECTION_RESET', 'ERR_NAME_NOT_RESOLVED', 'ERR_INTERNET_DISCONNECTED', 'ERR_SSL_PROTOCOL_ERROR', 'ERR_PROXY_CONNECTION_FAILED', 'ERR_TUNNEL_CONNECTION_FAILED', 'ERR_EMPTY_RESPONSE', 'ERR_TIMED_OUT'])
    assert.equal(isNetworkError(n), true, n);
  for (const n of [null, undefined, '', 'ERR_ABORTED', 'ERR_FAILED', 'ERR_BLOCKED_BY_CLIENT']) assert.equal(isNetworkError(n as any), false, String(n));
});

test('keyword task opens the canonical /search_result/ URL, never the bare form whose cached 301 hangs cold starts', async () => {
  const { ctx, store, driver } = await setup();
  driver.anyDetail = true;
  const task = store.createTask({ name: 'slash', type: 'keyword', target: '露营 FDE', max_notes: 1 });
  await runTask(ctx, task, { slotDate: '2026-10-21' });
  const lists = driver.opened.filter(u => u.includes('/search_result'));
  assert.ok(lists.length >= 1);
  for (const u of lists) {
    const p = new URL(u);
    assert.equal(p.protocol, 'https:');
    assert.equal(p.pathname, '/search_result/');
    assert.equal(p.searchParams.get('keyword'), '露营 FDE');
  }
});
