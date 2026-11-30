import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveTimeZone, zonedDate, zonedInstant, zonedTime } from '../src/core/clock.js';
import { dueSlotDate, dueTasks, nextSlotAt } from '../src/core/scheduler.js';
import { Store } from '../src/core/db.js';

const LA = 'America/Los_Angeles';
const SH = 'Asia/Shanghai';

test('resolveTimeZone: auto follows the system, manual is kept, invalid falls back to auto', () => {
  assert.deepEqual(resolveTimeZone(undefined, LA), { zone: LA, mode: 'auto' });
  assert.deepEqual(resolveTimeZone('auto', LA), { zone: LA, mode: 'auto' });
  assert.deepEqual(resolveTimeZone(' AUTO ', LA), { zone: LA, mode: 'auto' });
  assert.deepEqual(resolveTimeZone('Asia/Taipei', LA), { zone: 'Asia/Taipei', mode: 'manual' });
  assert.deepEqual(resolveTimeZone('Mars/Olympus', LA), { zone: LA, mode: 'auto', invalid: 'Mars/Olympus' });
  assert.deepEqual(resolveTimeZone(42, LA), { zone: LA, mode: 'auto' });
});

test('zoned date/time/instant round-trip, including DST transitions', () => {
  const t = Date.UTC(2026, 10, 10, 10, 5); // 02:05 PST on Nov 10 = 18:05 in Shanghai
  assert.equal(zonedDate(t, LA), '2026-11-10');
  assert.equal(zonedTime(t, LA), '02:05');
  assert.equal(zonedDate(t, SH), '2026-11-10');
  assert.equal(zonedTime(t, SH), '18:05');
  assert.equal(zonedInstant('2026-11-10', '02:05', LA), t);
  assert.equal(zonedInstant('2026-11-10', '18:05', SH), t);
  // Summer offset (PDT, UTC-7).
  assert.equal(zonedInstant('2026-07-01', '02:00', LA), Date.UTC(2026, 6, 1, 9));
  // 02:30 does not exist on 2026-03-08 in LA: resolves just after the jump, never lost.
  const gap = zonedInstant('2026-03-08', '02:30', LA);
  assert.equal(zonedDate(gap, LA), '2026-03-08');
  assert.equal(zonedTime(gap, LA), '03:30');
  // 01:30 happens twice on 2026-11-01 in LA: either occurrence reads back as 01:30.
  assert.equal(zonedTime(zonedInstant('2026-11-01', '01:30', LA), LA), '01:30');
});

test('daily slot follows the task zone', () => {
  const task = { enabled: 1, schedule: '02:00', last_run_date: '2026-11-09' } as any;
  assert.equal(dueSlotDate(task, Date.UTC(2026, 10, 10, 9, 59), LA), null); // 01:59 PST
  assert.equal(dueSlotDate(task, Date.UTC(2026, 10, 10, 10, 5), LA), '2026-11-10'); // 02:05 PST
  // The same instant is 18:05 in Shanghai: its 02:00 slot for the 10th had passed long before.
  assert.equal(dueSlotDate(task, Date.UTC(2026, 10, 10, 10, 5), SH), '2026-11-10');
  assert.equal(nextSlotAt('02:00', Date.UTC(2026, 10, 10, 3), LA), Date.UTC(2026, 10, 10, 10)); // 19:00 PST Nov 9 → 02:00 PST Nov 10
  assert.equal(nextSlotAt('02:00', Date.UTC(2026, 10, 10, 11), LA), Date.UTC(2026, 10, 11, 10));
  assert.equal(nextSlotAt('bad', Date.UTC(2026, 10, 10, 11), LA), null);
});

test('switching Shanghai → Los Angeles: a date that looks done is still due if its run predates this zone’s slot', () => {
  // The Nov 10 Shanghai slot was served by a run that started 19:25 PST on Nov 9.
  const task = { enabled: 1, schedule: '02:00', last_run_date: '2026-11-10' } as any;
  const doneAt = Date.UTC(2026, 10, 10, 3, 25);
  // 02:05 PST on Nov 10: the LA slot for Nov 10 has not been served by any run → due.
  assert.equal(dueSlotDate(task, Date.UTC(2026, 10, 10, 10, 5), LA, doneAt), '2026-11-10');
  // 20:00 PST on Nov 9 (right after the switch): the LA slot for Nov 9 was 02:00 that morning,
  // before doneAt → already covered, no duplicate run.
  assert.equal(dueSlotDate(task, Date.UTC(2026, 10, 10, 4), LA, doneAt), null);
  // Once tonight's run (02:05 PST) completes the slot, it is not due again the same day.
  assert.equal(dueSlotDate(task, Date.UTC(2026, 10, 10, 20), LA, Date.UTC(2026, 10, 10, 10, 5)), null);
  // Without a recorded run time the stored date alone is trusted (pre-existing behaviour).
  assert.equal(dueSlotDate(task, Date.UTC(2026, 10, 10, 10, 5), LA, null), null);
});

test('dueTasks uses the Store zone and the start time of the run that completed the slot', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rednote-clock-'));
  try {
    const store = new Store(path.join(dir, 'app.db'), { timeZone: LA });
    const task = store.createTask({ name: 'FDE', type: 'keyword', target: 'FDE', schedule: '02:00' });
    const run = store.startRun(task.id, '2026-11-10');
    store.finishScheduledRun(run, task.id, '2026-11-10', { status: 'ok', exported: 0, skipped: 20, filtered: 0, failed: 0 });
    store.db.prepare('UPDATE task_runs SET started_at = ? WHERE id = ?').run(Date.UTC(2026, 10, 10, 3, 25), run);
    assert.equal(store.slotDoneAt(task.id, '2026-11-10'), Date.UTC(2026, 10, 10, 3, 25));
    assert.deepEqual(dueTasks(store, Date.UTC(2026, 10, 10, 4)).map(d => d.slotDate), []);
    assert.deepEqual(dueTasks(store, Date.UTC(2026, 10, 10, 10, 5)).map(d => d.slotDate), ['2026-11-10']);
    // Superseded or paused attempts never count as having served a slot.
    store.db.prepare("UPDATE task_runs SET status = 'superseded' WHERE id = ?").run(run);
    assert.equal(store.slotDoneAt(task.id, '2026-11-10'), null);
    // Quota days follow the zone too: 06:00 UTC on Oct 21 is still Oct 20 in LA.
    store.bumpQuota(1, 'detail', Date.UTC(2026, 9, 21, 6));
    assert.equal(store.quotaUsed(1, 'detail', Date.UTC(2026, 9, 21, 6)), 1);
    assert.equal((store.db.prepare('SELECT date FROM quota_daily').get() as { date: string }).date, '2026-10-20');
    store.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the Mac zone comes from /etc/localtime, so a long-running instance sees a change at once', async () => {
  const { systemTimeZone, zoneFromLocaltimeLink } = await import('../src/core/clock.js');
  assert.equal(zoneFromLocaltimeLink('/var/db/timezone/zoneinfo/America/Los_Angeles'), 'America/Los_Angeles');
  assert.equal(zoneFromLocaltimeLink('/usr/share/zoneinfo/Asia/Taipei'), 'Asia/Taipei');
  assert.equal(zoneFromLocaltimeLink('/etc/nothing'), null);
  assert.equal(zoneFromLocaltimeLink('/var/db/timezone/zoneinfo/Not/AZone'), null);
  assert.equal(systemTimeZone(() => '/var/db/timezone/zoneinfo/Asia/Tokyo'), 'Asia/Tokyo');
  // Unreadable or odd link: fall back to the process default instead of failing.
  assert.equal(systemTimeZone(() => { throw new Error('EACCES'); }), Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
});
