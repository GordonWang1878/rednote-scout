// Decides which tasks are due and runs them one at a time; owns the pause state (spec §8, §10).
import type { PauseState, Store, TaskRow } from './db.js';
import { LEGACY_TIME_ZONE, nextDate, previousDate, zonedDate, zonedInstant } from './clock.js';

export function parseSlot(schedule: string): string | null {
  const m = /^\s*(\d{1,2}):(\d{2})\s*$/.exec(schedule);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) return null;
  return `${m[1].padStart(2, '0')}:${m[2]}`;
}

/** The most recent occurrence of the daily slot at or before `now`: its date and instant. */
export function lastSlotOccurrence(slot: string, now: number, zone: string): { slotDate: string; at: number } {
  const today = zonedDate(now, zone);
  const at = zonedInstant(today, slot, zone);
  if (now >= at) return { slotDate: today, at };
  const prev = previousDate(today);
  return { slotDate: prev, at: zonedInstant(prev, slot, zone) };
}

/** The next occurrence of the daily slot after `now` (for display). */
export function nextSlotAt(schedule: string, now: number, zone: string): number | null {
  const slot = parseSlot(schedule);
  if (!slot) return null;
  const today = zonedDate(now, zone);
  const at = zonedInstant(today, slot, zone);
  return at > now ? at : zonedInstant(nextDate(today), slot, zone);
}

/**
 * One daily slot "HH:MM" in the task zone. Returns the date the most recent slot occurrence
 * belongs to if that occurrence has not been run yet, else null. A slot missed while asleep
 * (e.g. 23:00 slept through until 00:05) still catches up once, attributed to its own date.
 *
 * `doneAt` is when the run that completed `last_run_date` started. Stored dates belong to whatever
 * zone was in effect then, so after a zone change a date can look done although that run happened
 * before this zone's slot; the instant decides. Without it the date alone is trusted.
 */
export function dueSlotDate(
  task: Pick<TaskRow, 'enabled' | 'schedule' | 'last_run_date'>,
  now = Date.now(),
  zone = LEGACY_TIME_ZONE,
  doneAt: number | null = null,
): string | null {
  if (!task.enabled) return null;
  const slot = parseSlot(task.schedule);
  if (!slot) return null;
  const { slotDate, at } = lastSlotOccurrence(slot, now, zone);
  if (task.last_run_date && task.last_run_date >= slotDate && (doneAt === null || doneAt >= at)) return null;
  return slotDate;
}

export function isDue(task: Pick<TaskRow, 'enabled' | 'schedule' | 'last_run_date'>, now = Date.now(), zone = LEGACY_TIME_ZONE, doneAt: number | null = null): boolean {
  return dueSlotDate(task, now, zone, doneAt) !== null;
}

export function dueTasks(store: Store, now = Date.now()): { task: TaskRow; slotDate: string }[] {
  return store.listTasks().flatMap(task => {
    if (!task.enabled) return [];
    const doneAt = task.last_run_date ? store.slotDoneAt(task.id, task.last_run_date) : null;
    const slotDate = store.pendingSlot(task.id) ?? dueSlotDate(task, now, store.timeZone, doneAt);
    return slotDate ? [{ task, slotDate }] : [];
  });
}

export type Notifier = (subject: string, body: string) => Promise<boolean>;

/**
 * Pause kinds that need nobody: the page or network did not answer in time. A person adds nothing,
 * so the scheduler clears them after AUTO_RESUME_AFTER_MS and retries the unfinished slot. Risk kinds
 * (captcha, login, blocked, ratelimit, unavailable) and broken-page kinds (parse, filter, storage)
 * still wait for a person. Decided 2026-11-22 after one network pause blocked two whole days.
 */
// 'filter' joined 2026-11-23: a filter that did not take effect is the page or this code, not a risk
// signal; a retry costs one search, and a real redesign still ends in an email after AUTO_RESUME_MAX.
// 'refused' joined 2026-11-25: the site stopped answering list requests before a run had its batch.
export const AUTO_RESUME_KINDS: ReadonlySet<string> = new Set(['timeout', 'filter', 'refused']);
export const AUTO_RESUME_AFTER_MS = 60 * 60_000;
/** Automatic resumes in a row (no clean run between) before waiting for a person after all. */
export const AUTO_RESUME_MAX = 3;

/** Enters the paused state once and notifies once per pause event, unless the scheduler will clear it by itself. */
export async function pause(store: Store, notify: Notifier, kind: string, reason: string, now = Date.now()): Promise<PauseState> {
  const existing = store.getPause();
  if (existing) return existing;
  const p: PauseState = { kind, reason, at: now, notified: false };
  const used = store.getAutoResumes();
  if (AUTO_RESUME_KINDS.has(kind) && used < AUTO_RESUME_MAX) {
    // No email: a retry an hour later usually succeeds; the user hears only if the retries run out.
    p.autoResumeAt = now + AUTO_RESUME_AFTER_MS;
    store.setPause(p);
    return p;
  }
  store.setPause(p);
  const gaveUp = AUTO_RESUME_KINDS.has(kind) ? `\n已自动重试 ${used} 次（每次间隔 1 小时）仍然失败，需要人工确认网络后恢复。` : '';
  p.notified = await notify(
    'RedNote paused: action needed',
    `RedNote 已暂停所有任务。\n原因：${reason}（${kind}）${gaveUp}\n请打开 RedNote 应用，在窗口里完成验证或重新登录，然后点「恢复」。暂停期间应用不会退出。`,
  ).catch(() => false);
  // A user may have resumed while the notification was in flight; never restore a cleared pause.
  const current = store.getPause();
  if (current?.at === p.at && current.kind === p.kind && current.reason === p.reason) store.setPause(p);
  return p;
}

/**
 * Whether a pause may be cleared from the CLI or local API (that is, by Claude) instead of the app
 * window: exactly the kinds that need nobody. A captcha, login, block, rate limit, unavailable streak,
 * parse failure or storage fault still waits for a person in the app window.
 */
export function remotelyResumable(p: PauseState | null): boolean {
  return Boolean(p && AUTO_RESUME_KINDS.has(p.kind));
}

/** A person resumed: the retry budget starts over. */
export function resume(store: Store) {
  store.setPause(null);
  store.setAutoResumes(0);
}

/**
 * Clears a pause the scheduler may clear by itself once its time has come. Returns the attempt number
 * (1..AUTO_RESUME_MAX) when it resumed, else null. The unfinished slot then runs again as usual.
 */
export function maybeAutoResume(store: Store, now = Date.now()): number | null {
  const p = store.getPause();
  if (!p) return null;
  const used = store.getAutoResumes();
  // A pause written before auto-resume existed has no autoResumeAt: an auto kind with retries left
  // still qualifies an hour after it began. A pause that gave up (retries spent) never does.
  const at = p.autoResumeAt ?? (AUTO_RESUME_KINDS.has(p.kind) && used < AUTO_RESUME_MAX ? p.at + AUTO_RESUME_AFTER_MS : undefined);
  if (at === undefined || now < at) return null;
  const attempt = used + 1;
  store.setAutoResumes(attempt);
  store.setPause(null);
  return attempt;
}

/** A run finished without pausing: later network trouble gets the full retry budget again. */
export function cleanRun(store: Store) {
  store.setAutoResumes(0);
}
