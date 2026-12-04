// Runs one batch task (spec §4.2): collect candidates from lists, filter at the list stage,
// skip/tag known notes, open details within quota, export, stop on risk.
import type { ApiFailure, ApiRequest, Capture } from './driver-api.js';
import { filterLabels, type TaskFilters } from './search-filters.js';
import { classifyLanding, isNetworkError } from './driver-api.js';
import type { TaskRow } from './db.js';
import { commentCollector, FlowError, openNote, transcriptFor, type FlowCtx } from './note-flow.js';
import { ApiRefusedError, creatorUrl, searchUrl, parseCreatorSsr, parseNoteUrl, parseSearchNotes, parseUserPosted } from './parse.js';
import { noteUrl } from './render.js';
import type { Comment, ListItem, Metrics, Transcript } from './types.js';

export interface RunnerCtx extends FlowCtx {
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  log: (msg: string, data?: unknown) => void;
  /** Persist a global pause before any asynchronous cleanup after a risk signal. */
  onRisk?: (risk: RiskPause) => void;
  /** Max time to wait for a list page after scrolling; tests shorten it. */
  listWaitMs?: number;
}

export interface RunSummary {
  runId: number;
  status: 'ok' | 'quota' | 'paused' | 'error';
  exported: number;
  skipped: number;
  filtered: number;
  failed: number;
  error?: string;
}

export interface RunOptions {
  /** Date of the schedule slot being served; recorded as last_run_date. Manual runs pass none. */
  slotDate?: string;
}

/** Thrown when the account hit a risk signal; the caller must pause the whole queue. */
export class RiskPause extends Error {
  constructor(readonly kind: string, message: string) {
    super(message);
  }
}

const MAX_SCREENS = 15;
/** This many list pages in a row with no new acceptable note: the keyword is used up for now. */
const EXHAUSTED_PAGES = 5;
/**
 * When the site lets list-page requests time out (the page gives up after ~6 s and shows
 * 薯队长遇到了点小麻烦), wait 30–60 s and scroll again, at most this many times, before ending
 * the list as refused by the site. Not a pause: what was found is still exported.
 */
const LIST_BACKOFFS = 3;
/**
 * Deep in a search the site often stops answering (#17, #20-#22 all stalled after 5 pages), yet #39
 * (2026-11-22) got a 6th page, so it is no hard limit. A list that still fails after the backoffs, this
 * deep, ended at the search's practical limit: a normal end, not an environment problem.
 */
const SEARCH_PAGE_CAP = 5;
/**
 * When the run can still change the sort (see SORT_ROTATION), a search this deep that fails twice in a
 * row ends at once as search_limit: the backoffs (up to 3 min) are better spent on the next order, whose
 * first pages the site answers readily. With no order left, the usual backoffs apply (#39, #46 were
 * rescued by them).
 */
const DEEP_FAIL_STOP = 2;
/**
 * Orders tried in turn when a keyword is used up under the task's own sort (12-02: a most-likes task exported 8 of 20,
 * most-likes pool dry). Each is a fresh "top ~100" of the same keyword; publish time and scope stay.
 */
export const SORT_ROTATION = ['likes', 'comments', 'collects', 'latest'] as const;
/** List ends that mean "this order has nothing more to give", as opposed to the site refusing. */
const ROTATE_ON = new Set(['exhausted', 'search_limit']);

/** The orders to try after the task's own, in SORT_ROTATION order. */
export function sortsAfter(sort: string | null | undefined): string[] {
  return SORT_ROTATION.filter(x => x !== sort);
}
const LIST_BACKOFF_MIN_MS = 30_000;
const LIST_BACKOFF_SPAN_MS = 30_000;
const PARSE_FAIL_PAUSE = 5;
const UNAVAILABLE_STREAK_PAUSE = 8;
const TIMEOUT_STREAK_PAUSE = 3;
/**
 * A list page that fails to open gets one fresh navigation, 30-45 s later, before the run pauses (and
 * the pause clears itself an hour later). Kept after acceptance: on 11-14 a connection reset was
 * rescued this way. The wait used to outlast a 60 s post-timeout observation, removed 11-28.
 */
const LIST_RETRY_WAIT_MIN_MS = 30_000;
const LIST_RETRY_WAIT_SPAN_MS = 15_000;
/** "当前笔记暂时无法浏览": deleted/private/token. Any other error_code on a note page is treated as risk. */
const BENIGN_BLOCK_CODES = new Set<string | undefined>(['300031', undefined]);

/**
 * Same pause rules as batch tasks for one-off loops (refresh, picker): risk/quota rethrown, any
 * non-benign block code pauses at once, and runs of unavailable/timeout notes pause the queue.
 */
export function failureGuard() {
  const streak = { unavailable: 0, timeout: 0 };
  return {
    ok() {
      streak.unavailable = streak.timeout = 0;
    },
    /** Throws RiskPause / quota FlowError when the loop must stop; returns for an ordinary per-note failure. */
    check(e: unknown) {
      if (!(e instanceof FlowError)) return;
      if (e.code === 'risk') throw new RiskPause(e.detail ?? 'risk', e.message);
      if (e.code === 'quota') throw e;
      if (e.code === 'unavailable') {
        if (!BENIGN_BLOCK_CODES.has(e.detail)) throw new RiskPause('blocked', e.message);
        if (++streak.unavailable >= UNAVAILABLE_STREAK_PAUSE) throw new RiskPause('unavailable', `连续 ${streak.unavailable} 篇无法浏览，账号可能被限制`);
      }
      if (e.code === 'timeout' && ++streak.timeout >= TIMEOUT_STREAK_PAUSE) throw new RiskPause('timeout', `连续 ${streak.timeout} 次打开超时`);
    },
  };
}

export function passes(m: Partial<Metrics>, t: Pick<TaskRow, 'min_likes' | 'min_comments' | 'min_collects'>): boolean | 'unknown' {
  const checks: [number | null, number | undefined][] = [
    [t.min_likes, m.likes],
    [t.min_comments, m.comments],
    [t.min_collects, m.collects],
  ];
  let unknown = false;
  for (const [min, v] of checks) {
    if (min === null || min === undefined) continue;
    if (v === undefined) unknown = true;
    else if (v < min) return false;
  }
  return unknown ? 'unknown' : true;
}

function delay(ctx: RunnerCtx) {
  const { delayMinSec: a, delayMaxSec: b } = ctx.settings;
  return ctx.sleep((a + ctx.random() * (b - a)) * 1000);
}

/** Collects list items from a search or creator page by scrolling, within the list quota (1 unit per list page). */
export async function collectList(
  ctx: RunnerCtx,
  task: Pick<TaskRow, 'type' | 'target'> & Partial<TaskFilters>,
  want: number,
  accept: (it: ListItem) => boolean,
  /** Receives why the list ended (the same `stop` that is logged). */
  out?: { stop?: string },
  /** Another sort will be tried if this one runs dry: end a failing deep search without backing off. */
  opts: { moreSorts?: boolean } = {},
): Promise<ListItem[]> {
  const isSearch = task.type === 'keyword';
  // `gen` counts filter clicks: a list page belongs to the order in force when it arrived.
  let gen = 0;
  const pages: { items: ListItem[]; hasMore: boolean; gen: number }[] = [];
  let refused: ApiRefusedError | null = null;
  const onCap = (c: Capture) => {
    if (c.kind !== 'api') return;
    if (c.status >= 200 && c.status < 300 && /\/api\/sns\/web\/v1\/search\/filter(\?|$)/.test(c.url)) filterApi.ok++;
    const isList = isSearch ? /\/api\/sns\/web\/v2\/search\/notes/.test(c.url) : /\/api\/sns\/web\/v1\/user_posted/.test(c.url);
    if (!isList) return;
    try {
      const body = JSON.parse(c.body);
      pages.push({ ...(isSearch ? parseSearchNotes(body) : parseUserPosted(body)), gen });
      lastList = 'ok';
      ctx.store.bumpQuota(ctx.accountId, 'list');
    } catch (e) {
      if (e instanceof ApiRefusedError) refused = e;
      else ctx.log('list parse error', { url: c.url.slice(0, 100), error: String(e) });
    }
  };
  const refusal = () => refused as ApiRefusedError | null;
  const listPath = isSearch ? /\/api\/sns\/web\/v2\/search\/notes$/ : /\/api\/sns\/web\/v1\/user_posted$/;
  // Requests the page sent for list pages, and those the site did not answer: tells "the page never
  // asked" (not rendering) apart from "the site refused" (e.g. the 薯队长遇到了点小麻烦 toast).
  let listRequests = 0;
  const listFailures: Record<string, number> = {};
  /** Request-to-failure times of failed list pages, in order (first 20). */
  const listFailureMs: (number | null)[] = [];
  let listFailCount = 0;
  /** How the most recent list request ended: a run that stops right after a refusal was refused, not finished. */
  let lastList: 'ok' | 'failed' | null = null;
  // The 筛选 panel's options come from this endpoint; on 11-25 (#48) the panel opened empty twice.
  const filterApiPath = /\/api\/sns\/web\/v1\/search\/filter$/;
  const filterApi = { requests: 0, ok: 0, failed: 0 };
  const onReq = (e: ApiRequest) => {
    if (listPath.test(e.path)) listRequests++;
    if (filterApiPath.test(e.path)) filterApi.requests++;
  };
  const onFail = (e: ApiFailure) => {
    if (filterApiPath.test(e.path)) filterApi.failed++;
    if (!listPath.test(e.path)) return;
    const k = e.status === null ? (e.error ?? 'other') : `status ${e.status}`;
    listFailures[k] = (listFailures[k] ?? 0) + 1;
    listFailCount++;
    lastList = 'failed';
    if (listFailureMs.length < 20) listFailureMs.push(e.ms ?? null);
  };
  ctx.driver.on('capture', onCap);
  ctx.driver.on('api-request', onReq);
  ctx.driver.on('api-failure', onFail);
  try {
    const url = isSearch
      ? searchUrl(task.target)
      : creatorUrl(task.target);
    if (!url) throw new FlowError(`无效的博主目标：${task.target}`, 'not_note');
    if (ctx.store.quotaUsed(ctx.accountId, 'list') >= ctx.settings.dailyListQuota) throw new FlowError('今日列表配额已用完', 'quota');
    let doc = await ctx.driver.navigate(url);
    if (!doc) {
      const waitMs = Math.round(LIST_RETRY_WAIT_MIN_MS + ctx.random() * LIST_RETRY_WAIT_SPAN_MS);
      ctx.log('list navigation retry', { attempt: 2, waitMs });
      await ctx.sleep(waitMs);
      doc = await ctx.driver.navigate(url);
      ctx.log('list navigation retry result', { attempt: 2, ok: Boolean(doc) });
      if (!doc) {
        // Say whether it was the network: on a bad night that is what the user needs to know first.
        const err = ctx.driver.lastNavigationError ?? null;
        throw new RiskPause('timeout', isNetworkError(err) ? `打开列表页失败：网络连接问题（${err}，已重试 1 次）` : '打开列表页超时（已重试 1 次）');
      }
    }
    const where = classifyLanding(doc.url);
    if (where.kind === 'login' || where.kind === 'captcha') throw new RiskPause(where.kind, `列表页触发${where.kind}`);
    if (where.kind === 'blocked') throw new RiskPause('blocked', `列表页被拦截（error_code=${where.errorCode ?? '?'}）`);
    if (!isSearch) {
      try {
        pages.push({ items: parseCreatorSsr(doc.body), hasMore: true, gen });
        ctx.store.bumpQuota(ctx.accountId, 'list');
      } catch (e) {
        ctx.log('creator ssr parse error', String(e));
      }
    }

    const labels = isSearch ? filterLabels(task) : [];
    if (labels.length) {
      // The first list request is the page's scripts at work: before that, its 筛选 panel does not respond.
      // On a slow network it took 31 s (11-23), so wait up to 30 s.
      for (const t0 = Date.now(); !pages.length && !refusal() && Date.now() - t0 < 30_000; ) await ctx.sleep(250);
      let res = await ctx.driver.applySearchFilters(labels, () => {
        gen++;
      });
      // Option names only (排序/发布时间/搜索范围 labels), never the keyword.
      ctx.log('search filters', { wanted: labels, active: res.active, missing: res.missing, filterApi: { ...filterApi }, ...(res.diag ? { diag: res.diag } : {}) });
      if (res.missing.length) {
        // On a slow network the page may still be waking up (11-23: first list after 11-31 s, beyond the
        // 10 s wait): give it a moment and try the panel once more before giving up on the run.
        await ctx.sleep(3000 + ctx.random() * 2000);
        res = await ctx.driver.applySearchFilters(labels, () => {
          gen++;
        });
        ctx.log('search filters retry', { wanted: labels, active: res.active, missing: res.missing, filterApi: { ...filterApi }, ...(res.diag ? { diag: res.diag } : {}) });
      }
      if (res.missing.length) {
        // A loaded page whose panel opens empty (11-25 #48) does not recover by hovering again: load the
        // search page afresh so it asks for the panel's options again, then try once more.
        await ctx.sleep(5000 + ctx.random() * 5000);
        gen++; // nothing from the previous load belongs to the new order
        const before = pages.length;
        const again = await ctx.driver.navigate(url);
        if (again) {
          const w = classifyLanding(again.url);
          if (w.kind === 'login' || w.kind === 'captcha') throw new RiskPause(w.kind, `列表页触发${w.kind}`);
          if (w.kind === 'blocked') throw new RiskPause('blocked', `列表页被拦截（error_code=${w.errorCode ?? '?'}）`);
          for (const t0 = Date.now(); pages.length === before && !refusal() && Date.now() - t0 < 30_000; ) await ctx.sleep(250);
          res = await ctx.driver.applySearchFilters(labels, () => {
            gen++;
          });
        }
        ctx.log('search filters after reload', { reloaded: Boolean(again), wanted: labels, active: res.active, missing: res.missing, filterApi: { ...filterApi }, ...(res.diag ? { diag: res.diag } : {}) });
      }
      // Never fall back to the default order silently: the task asked for a specific list.
      if (res.missing.length) throw new RiskPause('filter', `搜索筛选没有生效：${res.missing.join('、')}（页面可能改版）`);
      // Only pages that arrived after the last click are in the chosen order.
      const kept = pages.filter(p => p.gen === gen);
      pages.length = 0;
      pages.push(...kept);
    }

    const all = new Map<string, ListItem>();
    let accepted = 0;
    let consumed = 0;
    let stale = 0;
    let screens = 0;
    let scrolls = 0;
    // Why the loop ended, logged once below: a short list is otherwise indistinguishable from a site that stopped loading.
    let stop: 'enough' | 'no_more' | 'exhausted' | 'search_limit' | 'site_refused' | 'quota' | 'no_new_page' | 'max_screens' = 'max_screens';
    let emptyPages = 0;
    let backoffs = 0;
    let deepFails = 0;
    // List failures counted before the last scrolls: a timeout from those scrolls can land while
    // they are still running (the page gives up after ~6 s), not only during the wait below.
    let failsMark = listFailCount;
    const waitMs = ctx.listWaitMs ?? 8000;
    // Screens spent backing off do not count against MAX_SCREENS.
    for (let screen = 0; screen < MAX_SCREENS + backoffs; screen++) {
      screens = screen + 1;
      const t0 = Date.now();
      while (pages.length === consumed && !refusal() && Date.now() - t0 < waitMs) await ctx.sleep(250);
      const r = refusal();
      if (r) throw new RiskPause('ratelimit', r.message);
      if (pages.length === consumed) {
        if (listFailCount > failsMark && opts.moreSorts && isSearch && pages.length >= SEARCH_PAGE_CAP) {
          // Deep, and another order is waiting: scroll once more right away, then leave it to that order.
          if (++deepFails >= DEEP_FAIL_STOP) {
            stop = 'search_limit';
            break;
          }
          stale = 0;
        } else if (listFailCount > failsMark) {
          // The page asked and the site did not answer: slow down rather than call the list finished.
          if (backoffs >= LIST_BACKOFFS) {
            stop = isSearch && pages.length >= SEARCH_PAGE_CAP ? 'search_limit' : 'site_refused';
            break;
          }
          backoffs++;
          const ms = Math.round(LIST_BACKOFF_MIN_MS + ctx.random() * LIST_BACKOFF_SPAN_MS);
          ctx.log('list backoff', { attempt: backoffs, waitMs: ms });
          await ctx.sleep(ms);
          stale = 0;
        } else if (++stale >= 2) {
          stop = lastList !== 'failed' ? 'no_new_page' : isSearch && pages.length >= SEARCH_PAGE_CAP ? 'search_limit' : 'site_refused';
          break;
        }
      } else stale = deepFails = 0;
      let exhausted = false;
      for (; consumed < pages.length; consumed++) {
        let fresh = 0;
        for (const it of pages[consumed].items) {
          if (all.has(it.noteId)) continue;
          all.set(it.noteId, it);
          if (accept(it)) {
            accepted++;
            fresh++;
          }
        }
        emptyPages = fresh ? 0 : emptyPages + 1;
        if (emptyPages >= EXHAUSTED_PAGES) exhausted = true;
      }
      const last = pages.at(-1);
      if (accepted >= want) {
        stop = 'enough';
        break;
      }
      if (last && !last.hasMore) {
        stop = 'no_more';
        break;
      }
      if (exhausted) {
        stop = 'exhausted';
        break;
      }
      if (ctx.store.quotaUsed(ctx.accountId, 'list') >= ctx.settings.dailyListQuota) {
        stop = 'quota';
        break;
      }
      failsMark = listFailCount;
      for (let k = 0; k < 3; k++) {
        await ctx.driver.scroll(500 + ctx.random() * 300);
        scrolls++;
        await ctx.sleep(1200 + ctx.random() * 1300);
      }
    }
    const r = refusal();
    if (r) throw new RiskPause('ratelimit', r.message);
    // Counts only: no keyword, URL or note ids.
    if (out) out.stop = stop;
    ctx.log('list collection end', { stop, screens, pages: pages.length, items: all.size, accepted, want, lastHasMore: pages.at(-1)?.hasMore ?? null, scrolls, listRequests, listFailures, listFailureMs, emptyPages, backoffs, deepFails });
    return [...all.values()];
  } finally {
    ctx.driver.off('capture', onCap);
    ctx.driver.off('api-request', onReq);
    ctx.driver.off('api-failure', onFail);
  }
}

export async function runTask(ctx: RunnerCtx, task: TaskRow, opts: RunOptions = {}): Promise<RunSummary> {
  try {
    ctx.exporter.reconcileIntents();
  } catch (e) {
    const risk = new RiskPause('storage', `导出恢复失败：${(e as Error).message}`);
    ctx.onRisk?.(risk);
    throw risk;
  }
  const today = ctx.store.today();
  // One transaction decides the batch: resumed slot, closed previous runs and carried spend.
  const batch = ctx.store.beginBatch(task.id, { slotDate: opts.slotDate });
  const { runId, slotDate, baseline } = batch;
  const progress = ctx.store.taskProgress(task.id, today);
  const s: RunSummary = { runId, status: 'ok', exported: 0, skipped: 0, filtered: 0, failed: 0 };
  ctx.log('task start', { task: task.name, type: task.type, resumedExports: baseline, knownProcessed: progress.processed.size });
  const source = task.type === 'keyword' ? 'pc_search' : 'pc_user';
  /** Exported in this batch, including earlier suspended attempts. */
  const batchExported = () => baseline + s.exported;

  // A run resumed after a pause continues today's count instead of starting over.
  const exportedSoFar = batchExported;
  // Bound detail opens per run so a list of unavailable notes cannot burn the daily quota.
  const maxOpens = task.max_notes * 2 + 5;
  let opens = 0;
  const budgetLeft = () => exportedSoFar() < task.max_notes && opens < maxOpens;
  const streak = { parse: 0, unavailable: 0, timeout: 0 };
  const exportedMemo = new Map<string, boolean>();
  const isExported = (id: string) => {
    if (!exportedMemo.has(id)) exportedMemo.set(id, ctx.exporter.isExported(id));
    return exportedMemo.get(id)!;
  };

  /**
   * Notes whose page timed out once: tried again at the end of this run, after a pause, instead of
   * counting as failed and being skipped for 7 days. On 11-18 a passing network fault failed 8 notes.
   */
  const retryLater: { url: string; id: string }[] = [];
  const listOut: { stop?: string } = {};
  const handleItem = async (url: string, id: string, isRetry = false) => {
    if (isExported(id)) {
      ctx.exporter.tagTask(id, task.name);
      s.skipped++;
      ctx.store.markProcessed(runId, id);
      return;
    }
    if (progress.processed.has(id)) {
      // Opened by this task in the last 7 days and not exported (filtered/unavailable): don't spend quota again.
      s.skipped++;
      return;
    }
    await delay(ctx);
    opens++;
    const collector = task.with_comments ? commentCollector(ctx, id) : null;
    try {
      const note = await openNote(ctx, url);
      streak.parse = streak.unavailable = streak.timeout = 0;
      if (passes(note.metrics, task) !== true) {
        // Filtered notes are not worth scrolling the comment panel for.
        collector?.dispose();
        ctx.store.markProcessed(runId, note.noteId);
        s.filtered++;
        return;
      }
      const comments: Comment[] | null = collector ? await collector.finish() : null;
      if (collector && collector.pages === 0) ctx.log('comments skipped: page served from cache or no comment request', { note: note.noteId });
      let transcript: Transcript | null = null;
      try {
        transcript = await transcriptFor(ctx, note);
      } catch (e) {
        // Transcription trouble is not a page problem; export now, transcript stays "pending".
        ctx.log('transcript failed', { note: note.noteId, error: (e as Error).message });
      }
      ctx.exporter.export(note, task.name, { transcript, comments, runId });
      exportedMemo.set(note.noteId, true);
      s.exported++;
    } catch (e) {
      collector?.dispose();
      if (ctx.store.exportIntents().some(i => i.run_id === runId)) throw new RiskPause('storage', `导出未完成，需要恢复：${(e as Error).message}`);
      if (e instanceof FlowError && e.code === 'risk') throw new RiskPause(e.detail ?? 'risk', e.message);
      if (e instanceof FlowError && e.code === 'quota') throw e;
      if (e instanceof FlowError && e.code === 'timeout' && !isRetry) {
        if (++streak.timeout >= TIMEOUT_STREAK_PAUSE) throw new RiskPause('timeout', `连续 ${streak.timeout} 次打开超时`);
        retryLater.push({ url, id });
        ctx.log('note timeout, retry later', { note: id });
        return;
      }
      s.failed++;
      // The note id only: the URL carries the account's xsec_token.
      ctx.log('note failed', { note: id, error: (e as Error).message });
      if (e instanceof FlowError) {
        if (e.code === 'not_note' || e.code === 'no_token') return; // input problem, not the site
        // A timeout is the network, not the note: leave it for the next run instead of skipping it for 7 days.
        if (e.code !== 'timeout') ctx.store.markProcessed(runId, id);
        if (e.code === 'unavailable') {
          if (!BENIGN_BLOCK_CODES.has(e.detail)) throw new RiskPause('blocked', e.message);
          if (++streak.unavailable >= UNAVAILABLE_STREAK_PAUSE) throw new RiskPause('unavailable', `连续 ${streak.unavailable} 篇无法浏览，账号可能被限制`);
          return;
        }
        if (e.code === 'timeout' && ++streak.timeout >= TIMEOUT_STREAK_PAUSE) throw new RiskPause('timeout', `连续 ${streak.timeout} 次打开超时`);
        return;
      }
      // Unexpected failures can be storage/export failures; do not suppress retry for seven days.
      if (++streak.parse >= PARSE_FAIL_PAUSE) throw new RiskPause('parse', `连续 ${streak.parse} 篇解析失败，页面结构可能变了`);
    }
  };

  try {
    if (task.type === 'url_list') {
      for (const u of task.target.split(/\s+/).filter(Boolean)) {
        if (!budgetLeft()) break;
        const id = parseNoteUrl(u)?.noteId;
        if (!id) {
          s.failed++;
          ctx.log('bad url in list', u.slice(0, 120));
          continue;
        }
        await handleItem(u, id);
      }
    } else {
      const listStage = (it: ListItem) => passes(it.metrics, task) !== false;
      // Notes already handled in this run (also those waiting in retryLater) are not candidates again.
      const handled = new Set<string>();
      const isSearch = task.type === 'keyword';
      const rotation = isSearch ? sortsAfter(task.sort) : [];
      const orders: (string | null)[] = [task.sort ?? null, ...rotation];
      for (let i = 0; i < orders.length; i++) {
        const want = Math.max(0, task.max_notes - batchExported());
        if (!want || !budgetLeft()) break;
        if (i > 0) {
          if (!ROTATE_ON.has(listOut.stop ?? '')) break;
          if (ctx.store.quotaUsed(ctx.accountId, 'list') >= ctx.settings.dailyListQuota) break;
          // Option names only, never the keyword.
          ctx.log('sort rotation', { from: orders[i - 1] ?? 'general', to: orders[i], after: listOut.stop, want });
          await ctx.sleep(5000 + ctx.random() * 5000);
        }
        let items: ListItem[];
        try {
          items = await collectList(
            ctx,
            { ...task, sort: orders[i] },
            want,
            it => !handled.has(it.noteId) && !isExported(it.noteId) && !progress.processed.has(it.noteId) && listStage(it),
            listOut,
            { moreSorts: i < orders.length - 1 },
          );
        } catch (e) {
          // A rotation is a bonus: if the panel will not take the extra order, keep what the run has.
          if (i > 0 && e instanceof RiskPause && e.kind === 'filter') {
            ctx.log('sort rotation stopped', { to: orders[i], reason: 'filter' });
            listOut.stop = 'filter';
            break;
          }
          throw e;
        }
        for (const it of items) if (it.xsecToken) ctx.store.rememberToken(it.noteId, it.xsecToken, source);
        for (const it of items) {
          if (!budgetLeft()) break;
          if (handled.has(it.noteId)) continue;
          handled.add(it.noteId);
          if (!isExported(it.noteId) && !listStage(it)) {
            s.filtered++;
            continue;
          }
          if (!it.xsecToken && !isExported(it.noteId)) {
            s.failed++;
            continue;
          }
          await handleItem(noteUrl(it.noteId, it.xsecToken, source), it.noteId);
        }
      }
    }
    // The site stopped answering before the list was long enough (AI落地 #47, 11-25: 0 pages, 0 exports,
    // and the run simply ended). After exporting what was found, pause so the slot is retried an hour
    // later like a network timeout, instead of losing the day.
    const refusedShort = () => listOut.stop === 'site_refused' && budgetLeft();
    if (retryLater.length && budgetLeft()) {
      const waitMs = Math.round(30_000 + ctx.random() * 30_000);
      ctx.log('retrying timed-out notes', { count: retryLater.length, waitMs });
      await ctx.sleep(waitMs);
      for (const r of retryLater.splice(0)) {
        if (!budgetLeft()) break;
        await handleItem(r.url, r.id, true);
      }
    }
    if (refusedShort()) throw new RiskPause('refused', '小红书没有返回足够的列表（翻页请求超时），1 小时后自动重试');
  } catch (e) {
    if (e instanceof RiskPause) {
      s.status = 'paused';
      s.error = `${e.kind}: ${e.message}`;
    } else if (e instanceof FlowError && e.code === 'quota') {
      s.status = 'quota';
      s.error = e.message;
    } else {
      s.status = 'error';
      s.error = (e as Error).message;
    }
    if (e instanceof RiskPause) {
      ctx.onRisk?.(e);
      ctx.store.finishRun(runId, { ...s, exported: batchExported() });
      await commit(ctx, task, s);
      throw e;
    }
    await commit(ctx, task, s);
    if (slotDate) ctx.store.finishScheduledRun(runId, task.id, slotDate, { ...s, exported: batchExported() });
    else ctx.store.finishRun(runId, { ...s, exported: batchExported() });
    // Quota/errors still serve the slot; paused runs resume later.
    ctx.log('task end', s);
    return s;
  }
  await commit(ctx, task, s);
  if (slotDate) ctx.store.finishScheduledRun(runId, task.id, slotDate, { ...s, exported: batchExported() });
  else ctx.store.finishRun(runId, { ...s, exported: batchExported() });
  ctx.log('task end', s);
  return s;
}

async function commit(ctx: RunnerCtx, task: TaskRow, s: RunSummary) {
  try {
    await ctx.vault.commitRaw(`task ${task.name}: +${s.exported} exported, ${s.skipped} tagged/skipped, ${s.filtered} filtered, ${s.failed} failed`);
  } catch (e) {
    ctx.log('git commit failed', String(e));
  }
}
