// SQLite store (node:sqlite, no native module). Schema per spec §6.1; migrations via user_version.
import { DatabaseSync } from 'node:sqlite';
import type { Metrics } from './types.js';
import { LEGACY_TIME_ZONE, nextDate, previousDate, zonedDate, zonedInstant } from './clock.js';

type Migration = string | ((db: DatabaseSync) => void);

const MIGRATIONS: Migration[] = [
  `
  CREATE TABLE accounts (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    partition TEXT NOT NULL,
    proxy TEXT,
    status TEXT NOT NULL DEFAULT 'ok'
  );
  INSERT INTO accounts (name, partition) VALUES ('default', 'persist:acct-default');

  CREATE TABLE tasks (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL CHECK (type IN ('keyword','creator','url_list')),
    target TEXT NOT NULL,
    sort TEXT,
    min_likes INTEGER, min_comments INTEGER, min_collects INTEGER,
    max_notes INTEGER NOT NULL DEFAULT 20,
    schedule TEXT NOT NULL DEFAULT '02:00',
    with_comments INTEGER NOT NULL DEFAULT 0,
    account_id INTEGER NOT NULL DEFAULT 1 REFERENCES accounts(id),
    enabled INTEGER NOT NULL DEFAULT 1,
    last_run_date TEXT
  );

  CREATE TABLE task_runs (
    id INTEGER PRIMARY KEY,
    task_id INTEGER REFERENCES tasks(id),
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    status TEXT NOT NULL DEFAULT 'running',
    exported INTEGER NOT NULL DEFAULT 0,
    skipped INTEGER NOT NULL DEFAULT 0,
    filtered INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    error TEXT
  );

  CREATE TABLE processed (
    task_run_id INTEGER NOT NULL REFERENCES task_runs(id),
    note_id TEXT NOT NULL,
    PRIMARY KEY (task_run_id, note_id)
  );

  CREATE TABLE notes (
    note_id TEXT PRIMARY KEY,
    xsec_token TEXT,
    xsec_source TEXT,
    token_at INTEGER,
    path TEXT,
    first_task TEXT,
    tasks TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'ok',
    content_hash TEXT,
    fetched_at INTEGER
  );

  CREATE TABLE metrics_snapshots (
    note_id TEXT NOT NULL,
    ts INTEGER NOT NULL,
    likes INTEGER, collects INTEGER, comments INTEGER, shares INTEGER
  );
  CREATE INDEX metrics_snapshots_note ON metrics_snapshots(note_id, ts);

  CREATE TABLE quota_daily (
    account_id INTEGER NOT NULL,
    date TEXT NOT NULL,
    detail_count INTEGER NOT NULL DEFAULT 0,
    list_count INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, date)
  );

  CREATE TABLE jobs (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    result TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER
  );

  CREATE TABLE transcribe_jobs (
    note_id TEXT PRIMARY KEY,
    video_url TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    attempts INTEGER NOT NULL DEFAULT 0,
    payload TEXT
  );
  `,
  `
  CREATE TABLE state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  `,
  `
  ALTER TABLE task_runs ADD COLUMN slot_date TEXT;
  CREATE INDEX task_runs_slot ON task_runs(task_id, slot_date, status);
  `,
  `
  CREATE TABLE export_intents (
    note_id TEXT PRIMARY KEY, run_id INTEGER NOT NULL REFERENCES task_runs(id),
    path TEXT NOT NULL, task TEXT NOT NULL, content_hash TEXT NOT NULL,
    file_hash TEXT NOT NULL, fetched_at INTEGER NOT NULL
  );
  `,
  `
  -- Runs suspended or interrupted before slot tracking existed. Their slot cannot be proven,
  -- so they are flagged and counted conservatively against the next resume instead of guessed.
  -- Rows that already carry a slot date are NOT legacy: they can be resumed faithfully.
  ALTER TABLE task_runs ADD COLUMN legacy INTEGER NOT NULL DEFAULT 0;
  UPDATE task_runs SET legacy = 1 WHERE status IN ('paused', 'running') AND slot_date IS NULL;
  `,
  `
  -- Repair databases migrated by an earlier build that flagged every suspended row, including
  -- ones with a known slot (that wrongly dropped them from cross-midnight resume).
  UPDATE task_runs SET legacy = 0 WHERE legacy = 1 AND slot_date IS NOT NULL;
  `,
  `
  -- An export intent is persisted before the file is written, so a crash can leave one whose file
  -- never appeared. This flag records the observed phase; recovery itself stays conservative and
  -- treats a missing file as a conflict to resolve by hand either way.
  ALTER TABLE export_intents ADD COLUMN written INTEGER NOT NULL DEFAULT 0;
  `,
  `
  -- One row per completed export. notes.fetched_at is overwritten when a note is exported again, so
  -- it cannot answer "how many notes landed on night N"; this append-only log can.
  CREATE TABLE export_events (
    id INTEGER PRIMARY KEY,
    note_id TEXT NOT NULL,
    run_id INTEGER,
    task TEXT,
    path TEXT NOT NULL,
    at INTEGER NOT NULL,
    estimated INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX export_events_at ON export_events(at);
  -- Backfill the exports the notes table already knows about, so an upgrade does not erase the
  -- history the report is meant to show. Marked estimated: notes keeps one row per note, so a note
  -- exported twice before this migration is counted once.
  INSERT INTO export_events (note_id, run_id, task, path, at, estimated)
    SELECT note_id, NULL, first_task, path, fetched_at, 1 FROM notes WHERE fetched_at IS NOT NULL;
  `,
  // A build between migrations 8 and 9 created export_events without `estimated` (and without the
  // backfill). Those databases are already at user_version 8, so the fix cannot live in migration 8.
  (db) => {
    const cols = db.prepare('PRAGMA table_info(export_events)').all() as { name: string }[];
    if (!cols.some(c => c.name === 'estimated')) {
      db.exec('ALTER TABLE export_events ADD COLUMN estimated INTEGER NOT NULL DEFAULT 0');
    }
    const { n } = db.prepare('SELECT COUNT(*) AS n FROM export_events').get() as { n: number };
    if (n === 0) {
      db.exec(`INSERT INTO export_events (note_id, run_id, task, path, at, estimated)
        SELECT note_id, NULL, first_task, path, fetched_at, 1 FROM notes WHERE fetched_at IS NOT NULL`);
    }
  },
  // Search filters a keyword task applies in the site's 筛选 panel (sort already existed, unused).
  // Idempotent: a database re-migrated from an older user_version may already have the columns.
  (db) => {
    const cols = db.prepare('PRAGMA table_info(tasks)').all() as { name: string }[];
    for (const c of ['publish_time', 'search_scope']) {
      if (!cols.some(x => x.name === c)) db.exec(`ALTER TABLE tasks ADD COLUMN ${c} TEXT`);
    }
  },
];

export interface TaskRow {
  id: number;
  name: string;
  type: 'keyword' | 'creator' | 'url_list';
  target: string;
  /** Search sort key (search-filters.ts SORTS); null = 综合. */
  sort: string | null;
  /** null = 不限. */
  publish_time: string | null;
  /** null = 不限. */
  search_scope: string | null;
  min_likes: number | null;
  min_comments: number | null;
  min_collects: number | null;
  max_notes: number;
  schedule: string;
  with_comments: number;
  account_id: number;
  enabled: number;
  last_run_date: string | null;
}

export type TaskInput = Omit<TaskRow, 'id' | 'last_run_date' | 'account_id' | 'enabled' | 'sort' | 'publish_time' | 'search_scope' | 'with_comments' | 'min_likes' | 'min_comments' | 'min_collects' | 'max_notes' | 'schedule'> &
  Partial<Pick<TaskRow, 'sort' | 'publish_time' | 'search_scope' | 'with_comments' | 'min_likes' | 'min_comments' | 'min_collects' | 'max_notes' | 'schedule' | 'enabled'>>;

export interface PauseState {
  reason: string;
  kind: string;
  at: number;
  notified: boolean;
  /** Set when the scheduler will clear this pause by itself (network/timeout kinds, retries left). */
  autoResumeAt?: number;
}

export interface NoteRow {
  note_id: string;
  xsec_token: string | null;
  xsec_source: string | null;
  token_at: number | null;
  path: string | null;
  first_task: string | null;
  tasks: string;
  status: string;
  content_hash: string | null;
  fetched_at: number | null;
}

export interface ExportIntent {
  note_id: string;
  run_id: number;
  path: string;
  task: string;
  content_hash: string;
  file_hash: string;
  fetched_at: number;
  written: number;
}

export class Store {
  readonly db: DatabaseSync;
  /** Zone for task days and quota days (resolved `settings.timeZone`; see clock.ts). */
  timeZone: string;

  constructor(file: string, opts: { timeZone?: string } = {}) {
    this.timeZone = opts.timeZone ?? LEGACY_TIME_ZONE;
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  private migrate() {
    const { user_version } = this.db.prepare('PRAGMA user_version').get() as { user_version: number };
    for (let v = user_version; v < MIGRATIONS.length; v++) {
      this.db.exec('BEGIN');
      try {
        const step = MIGRATIONS[v];
        if (typeof step === 'string') this.db.exec(step);
        else step(this.db);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
        this.db.exec('COMMIT');
      } catch (e) {
        this.db.exec('ROLLBACK');
        throw e;
      }
    }
  }

  getNote(noteId: string): NoteRow | undefined {
    return this.db.prepare('SELECT * FROM notes WHERE note_id = ?').get(noteId) as NoteRow | undefined;
  }

  /** Remembers the freshest xsec_token seen for a note (from lists or details). */
  rememberToken(noteId: string, token: string, source: string | null, at = Date.now()) {
    if (!token) return;
    this.db
      .prepare(
        `INSERT INTO notes (note_id, xsec_token, xsec_source, token_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(note_id) DO UPDATE SET xsec_token = excluded.xsec_token,
           xsec_source = COALESCE(excluded.xsec_source, notes.xsec_source), token_at = excluded.token_at`,
      )
      .run(noteId, token, source, at);
  }

  setPath(noteId: string, path: string) {
    this.db.prepare('UPDATE notes SET path = ? WHERE note_id = ?').run(path, noteId);
  }

  recordExport(r: { noteId: string; path: string; task: string; contentHash: string; fetchedAt: number; runId?: number }) {
    if (r.runId !== undefined) this.db.exec('BEGIN');
    try {
      this.db
      .prepare(
        `INSERT INTO notes (note_id, path, first_task, tasks, content_hash, fetched_at, status) VALUES (?, ?, ?, ?, ?, ?, 'ok')
         ON CONFLICT(note_id) DO UPDATE SET path = excluded.path, first_task = COALESCE(notes.first_task, excluded.first_task),
           tasks = CASE WHEN notes.tasks = '[]' THEN excluded.tasks ELSE notes.tasks END,
           content_hash = excluded.content_hash, fetched_at = excluded.fetched_at, status = 'ok'`,
      )
      .run(r.noteId, r.path, r.task, JSON.stringify([r.task]), r.contentHash, r.fetchedAt);
      this.db.prepare('INSERT INTO export_events (note_id, run_id, task, path, at) VALUES (?, ?, ?, ?, ?)').run(r.noteId, r.runId ?? null, r.task, r.path, r.fetchedAt);
      if (r.runId !== undefined) {
        this.markProcessed(r.runId, r.noteId);
        const updated = this.db.prepare("UPDATE task_runs SET exported = exported + 1 WHERE id = ? AND status IN ('running', 'paused')").run(r.runId);
        if (updated.changes !== 1) throw new Error('cannot record export for finalized run');
        this.db.prepare('DELETE FROM export_intents WHERE note_id = ? AND run_id = ?').run(r.noteId, r.runId);
        this.db.exec('COMMIT');
      }
    } catch (e) {
      if (r.runId !== undefined) this.db.exec('ROLLBACK');
      throw e;
    }
  }

  beginExportIntent(i: ExportIntent) {
    this.db.prepare('INSERT INTO export_intents (note_id, run_id, path, task, content_hash, file_hash, fetched_at, written) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(i.note_id, i.run_id, i.path, i.task, i.content_hash, i.file_hash, i.fetched_at, i.written ?? 0);
  }

  /** Records that the file reached the disk; shown by `xhs intents` to help an operator decide. */
  markIntentWritten(noteId: string) {
    this.db.prepare('UPDATE export_intents SET written = 1 WHERE note_id = ?').run(noteId);
  }

  exportIntents(): ExportIntent[] {
    return this.db.prepare('SELECT * FROM export_intents ORDER BY run_id, note_id').all() as unknown as ExportIntent[];
  }

  getExportIntent(noteId: string): ExportIntent | undefined {
    return this.db.prepare('SELECT * FROM export_intents WHERE note_id = ?').get(noteId) as unknown as ExportIntent | undefined;
  }

  deleteExportIntent(noteId: string): number {
    return Number(this.db.prepare('DELETE FROM export_intents WHERE note_id = ?').run(noteId).changes);
  }

  addTask(noteId: string, task: string): string[] {
    const row = this.getNote(noteId);
    const tasks: string[] = row ? JSON.parse(row.tasks) : [];
    if (!tasks.includes(task)) tasks.push(task);
    this.db.prepare('UPDATE notes SET tasks = ? WHERE note_id = ?').run(JSON.stringify(tasks), noteId);
    return tasks;
  }

  setStatus(noteId: string, status: string) {
    this.db.prepare('UPDATE notes SET status = ? WHERE note_id = ?').run(status, noteId);
  }

  snapshot(noteId: string, m: Metrics, ts = Date.now()) {
    this.db
      .prepare('INSERT INTO metrics_snapshots (note_id, ts, likes, collects, comments, shares) VALUES (?, ?, ?, ?, ?, ?)')
      .run(noteId, ts, m.likes, m.collects, m.comments, m.shares);
  }

  /** Today's date in the task zone. */
  today(now = Date.now()): string {
    return zonedDate(now, this.timeZone);
  }

  quotaUsed(accountId: number, kind: 'detail' | 'list', now = Date.now()): number {
    const date = this.today(now);
    const col = kind === 'detail' ? 'detail_count' : 'list_count';
    const r = this.db.prepare(`SELECT ${col} AS n FROM quota_daily WHERE account_id = ? AND date = ?`).get(accountId, date) as { n: number } | undefined;
    return r?.n ?? 0;
  }

  /** Increments today's quota counter (task zone) and returns the new value. */
  bumpQuota(accountId: number, kind: 'detail' | 'list', now = Date.now()): number {
    const date = this.today(now);
    const col = kind === 'detail' ? 'detail_count' : 'list_count';
    this.db.prepare(`INSERT INTO quota_daily (account_id, date, ${col}) VALUES (?, ?, 1)
      ON CONFLICT(account_id, date) DO UPDATE SET ${col} = ${col} + 1`).run(accountId, date);
    return (this.db.prepare(`SELECT ${col} AS n FROM quota_daily WHERE account_id = ? AND date = ?`).get(accountId, date) as { n: number }).n;
  }

  // ---- tasks ----
  listTasks(): TaskRow[] {
    return this.db.prepare('SELECT * FROM tasks ORDER BY id').all() as unknown as TaskRow[];
  }

  getTask(id: number): TaskRow | undefined {
    return this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as TaskRow | undefined;
  }

  getTaskByName(name: string): TaskRow | undefined {
    return this.db.prepare('SELECT * FROM tasks WHERE name = ?').get(name) as TaskRow | undefined;
  }

  /** Only exported notes tagged with this task, including notes first exported elsewhere. */
  exportedNoteIdsForTask(name: string): string[] {
    const rows = this.db.prepare(`SELECT n.note_id FROM notes n
      WHERE n.path IS NOT NULL AND EXISTS (SELECT 1 FROM json_each(n.tasks) WHERE value = ?)
      ORDER BY n.note_id`).all(name) as { note_id: string }[];
    return rows.map(r => r.note_id);
  }

  createTask(t: TaskInput): TaskRow {
    const r = this.db
      .prepare(
        `INSERT INTO tasks (name, type, target, sort, publish_time, search_scope, min_likes, min_comments, min_collects, max_notes, schedule, with_comments, enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(t.name, t.type, t.target, t.sort ?? null, t.publish_time ?? null, t.search_scope ?? null, t.min_likes ?? null, t.min_comments ?? null, t.min_collects ?? null, t.max_notes ?? 20, t.schedule ?? '02:00', t.with_comments ?? 0, t.enabled ?? 1);
    return this.getTask(Number(r.lastInsertRowid))!;
  }

  updateTask(id: number, patch: Partial<TaskInput>): TaskRow | undefined {
    const allowed = ['name', 'type', 'target', 'sort', 'publish_time', 'search_scope', 'min_likes', 'min_comments', 'min_collects', 'max_notes', 'schedule', 'with_comments', 'enabled'];
    const keys = Object.keys(patch).filter(k => allowed.includes(k));
    if (keys.length) {
      this.db.prepare(`UPDATE tasks SET ${keys.map(k => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map(k => (patch as any)[k] ?? null), id);
    }
    return this.getTask(id);
  }

  /** Deletes a task; its run history is kept but detached (task_runs.task_id references tasks). */
  deleteTask(id: number) {
    this.db.exec('BEGIN');
    try {
      this.db.prepare('UPDATE task_runs SET task_id = NULL WHERE task_id = ?').run(id);
      this.db.prepare('DELETE FROM tasks WHERE id = ?').run(id);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /**
   * What this task already did recently: notes it processed (to skip re-opening) within `days`,
   * and how many it exported today in paused runs (to resume instead of starting over).
   */
  taskProgress(taskId: number, today: string, days = 7): { processed: Set<string>; exportedToday: number } {
    const since = Date.now() - days * 86_400_000;
    const rows = this.db
      .prepare('SELECT p.note_id FROM processed p JOIN task_runs r ON r.id = p.task_run_id WHERE r.task_id = ? AND r.started_at >= ?')
      .all(taskId, since) as { note_id: string }[];
    // Suspended batches are claimed (superseded) before a new run starts; only unprovable legacy
    // rows remain here, and counting them can only reduce this run's budget, never overspend.
    const legacy = this.legacyPending(taskId);
    return { processed: new Set(rows.map(r => r.note_id)), exportedToday: legacy.exported };
  }

  /**
   * When the run that completed `slotDate` for the task started, or null if none is recorded.
   * Slot dates are zone-relative, so after a time-zone change this instant is what proves a slot done.
   */
  slotDoneAt(taskId: number, slotDate: string): number | null {
    const r = this.db
      .prepare("SELECT MAX(started_at) AS t FROM task_runs WHERE task_id = ? AND slot_date = ? AND status NOT IN ('paused', 'running', 'superseded', 'abandoned')")
      .get(taskId, slotDate) as { t: number | null };
    return r.t ?? null;
  }

  markTaskRan(id: number, date: string) {
    this.db.prepare('UPDATE tasks SET last_run_date = ? WHERE id = ?').run(date, id);
  }

  /** Paused or interrupted runs from before slot tracking; counted but never trusted for a slot. */
  legacyPending(taskId: number): { exported: number; runs: number } {
    const r = this.db.prepare("SELECT COALESCE(SUM(exported), 0) AS exported, COUNT(*) AS runs FROM task_runs WHERE task_id = ? AND legacy = 1 AND status IN ('paused', 'running')").get(taskId) as { exported: number; runs: number };
    return r;
  }

  /**
   * Opens one batch for a task in a single transaction: resume the suspended slot if any, close the
   * previous suspended runs, transfer every already-spent export into the new run's counter, and
   * insert the run. Doing all of it atomically means a crash cannot lose the slot or the budget.
   */
  beginBatch(taskId: number, opts: { slotDate?: string } = {}): { runId: number; slotDate?: string; baseline: number } {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const slotDate = opts.slotDate ?? this.pendingSlot(taskId) ?? undefined;
      const endedAt = Date.now();
      const sum = (legacy: number) => (this.db.prepare("SELECT COALESCE(SUM(exported), 0) AS n FROM task_runs WHERE task_id = ? AND legacy = ? AND status IN ('paused', 'running')").get(taskId, legacy) as { n: number }).n;
      // A crashed pre-upgrade run never wrote its counter, so its spend is unknown. Count it as a
      // fully spent batch (max_notes) instead of guessing zero: that can only make one batch
      // smaller, never push the task over max_notes. Legacy paused rows did persist their count.
      const unknown = (this.db.prepare("SELECT COALESCE(SUM(t.max_notes), 0) AS n FROM task_runs r JOIN tasks t ON t.id = r.task_id WHERE r.task_id = ? AND r.legacy = 1 AND r.status = 'running'").get(taskId) as { n: number }).n;
      const baseline = sum(0) + sum(1) + unknown;
      this.db.prepare("UPDATE task_runs SET status = 'superseded', ended_at = COALESCE(ended_at, ?) WHERE task_id = ? AND legacy = 0 AND status IN ('paused', 'running')").run(endedAt, taskId);
      // Legacy rows have no provable slot, so they are closed here rather than resumed; their spend
      // is carried into the new run exactly once, which can only reduce this batch's budget.
      this.db.prepare("UPDATE task_runs SET status = 'abandoned', ended_at = COALESCE(ended_at, ?) WHERE task_id = ? AND legacy = 1 AND status IN ('paused', 'running')").run(endedAt, taskId);
      const runId = this.startRun(taskId, slotDate, baseline);
      this.db.exec('COMMIT');
      return { runId, slotDate, baseline };
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /** Legacy rows stop costing budget once the task finishes a run under the new bookkeeping. */
  private closeLegacy(taskId: number) {
    this.db.prepare("UPDATE task_runs SET status = 'abandoned', ended_at = COALESCE(ended_at, ?) WHERE task_id = ? AND legacy = 1 AND status IN ('paused', 'running')").run(Date.now(), taskId);
  }

  /** An unfinished scheduled pause keeps its original slot, even after midnight. */
  pendingSlot(taskId: number): string | null {
    const row = this.db.prepare(`SELECT r.slot_date FROM task_runs r JOIN tasks t ON t.id = r.task_id
      WHERE r.task_id = ? AND r.status IN ('paused', 'running') AND r.legacy = 0 AND r.slot_date IS NOT NULL
        AND (t.last_run_date IS NULL OR r.slot_date > t.last_run_date)
      ORDER BY r.id DESC LIMIT 1`).get(taskId) as { slot_date: string } | undefined;
    return row?.slot_date ?? null;
  }

  // ---- runs ----
  startRun(taskId: number | null, slotDate?: string, carried = 0): number {
    return Number(this.db.prepare('INSERT INTO task_runs (task_id, started_at, slot_date, exported) VALUES (?, ?, ?, ?)').run(taskId, Date.now(), slotDate ?? null, carried).lastInsertRowid);
  }

  finishRun(id: number, r: { status: string; exported: number; skipped: number; filtered: number; failed: number; error?: string }) {
    const row = this.db.prepare('SELECT task_id FROM task_runs WHERE id = ?').get(id) as { task_id: number | null } | undefined;
    this.db
      .prepare('UPDATE task_runs SET ended_at = ?, status = ?, exported = ?, skipped = ?, filtered = ?, failed = ?, error = ? WHERE id = ?')
      .run(Date.now(), r.status, r.exported, r.skipped, r.filtered, r.failed, r.error ?? null, id);
    if (row?.task_id != null) this.closeLegacy(row.task_id);
  }

  /** Finalize and mark a scheduled slot together; a failure rolls back both. */
  finishScheduledRun(id: number, taskId: number, slotDate: string, r: { status: string; exported: number; skipped: number; filtered: number; failed: number; error?: string }) {
    this.db.exec('BEGIN');
    try {
      this.finishRun(id, r);
      this.markTaskRan(taskId, slotDate);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  markProcessed(runId: number, noteId: string) {
    this.db.prepare('INSERT OR IGNORE INTO processed (task_run_id, note_id) VALUES (?, ?)').run(runId, noteId);
  }

  lastRuns(limit = 20) {
    return this.db.prepare('SELECT r.*, t.name AS task_name FROM task_runs r LEFT JOIN tasks t ON t.id = r.task_id ORDER BY r.id DESC LIMIT ?').all(limit);
  }

  /**
   * Per-night evidence: runs whose slot or start falls in the last `days` task-zone days, the exports
   * that actually landed each day, and the quota spent per day.
   * `exported` on a run is a batch counter that carries earlier batches forward, so it is reported
   * with `legacy`/`inferred` flags and the real per-day export count is taken from `notes` instead.
   */
  runsReport(days = 7, now = Date.now()) {
    const to = this.today(now);
    let from = to;
    for (let i = 1; i < days; i++) from = previousDate(from);
    const fromAt = zonedInstant(from, '00:00', this.timeZone);
    const untilAt = zonedInstant(nextDate(to), '00:00', this.timeZone);
    const runs = this.db
      .prepare(
        `SELECT r.*, t.name AS task_name FROM task_runs r LEFT JOIN tasks t ON t.id = r.task_id
         WHERE (r.slot_date >= ? AND r.slot_date <= ?)
            OR (r.started_at >= ? AND r.started_at < ?)
         ORDER BY r.id DESC LIMIT 2001`,
      )
      .all(from, to, fromAt, untilAt) as any[];
    // Append-only export log: real per-day counts, independent of batch counters and re-exports.
    // Days are bucketed in the task zone here (SQLite only knows fixed offsets, not DST).
    const byDay = new Map<string, { date: string; confirmed: number; estimated: number; ids: Set<string> }>();
    for (const e of this.db.prepare('SELECT at, estimated, note_id FROM export_events WHERE at >= ? AND at < ?').all(fromAt, untilAt) as { at: number; estimated: number; note_id: string }[]) {
      const date = zonedDate(e.at, this.timeZone);
      const day = byDay.get(date) ?? { date, confirmed: 0, estimated: 0, ids: new Set<string>() };
      if (e.estimated) day.estimated++;
      else {
        day.confirmed++;
        day.ids.add(e.note_id);
      }
      byDay.set(date, day);
    }
    const exports = [...byDay.values()].sort((a, b) => b.date.localeCompare(a.date)).map(({ ids, ...d }) => ({ ...d, notes: ids.size }));
    const quota = this.db.prepare('SELECT * FROM quota_daily WHERE date BETWEEN ? AND ? ORDER BY date DESC, account_id').all(from, to) as any[];
    const truncated = runs.length > 2000;
    return { from, to, runs: runs.slice(0, 2000), exports, quota, truncated };
  }

  // ---- jobs (API) ----
  createJob(kind: string, payload: unknown): number {
    return Number(this.db.prepare('INSERT INTO jobs (kind, payload, created_at) VALUES (?, ?, ?)').run(kind, JSON.stringify(payload), Date.now()).lastInsertRowid);
  }

  updateJob(id: number, status: 'running' | 'done' | 'error', result?: unknown) {
    this.db.prepare('UPDATE jobs SET status = ?, result = ?, updated_at = ? WHERE id = ?').run(status, result === undefined ? null : JSON.stringify(result), Date.now(), id);
  }

  getJob(id: number): { id: number; kind: string; status: string; result: unknown; created_at: number } | undefined {
    const r = this.db.prepare('SELECT id, kind, status, result, created_at FROM jobs WHERE id = ?').get(id) as any;
    return r ? { ...r, result: r.result ? JSON.parse(r.result) : null } : undefined;
  }

  // ---- pause state ----
  getPause(): PauseState | null {
    const r = this.db.prepare("SELECT value FROM state WHERE key = 'pause'").get() as { value: string } | undefined;
    return r ? (JSON.parse(r.value) as PauseState) : null;
  }

  setPause(p: PauseState | null) {
    if (p) this.db.prepare("INSERT INTO state (key, value) VALUES ('pause', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(p));
    else this.db.prepare("DELETE FROM state WHERE key = 'pause'").run();
  }

  /** Automatic resumes since the last run that finished without a pause (or a manual resume). */
  getAutoResumes(): number {
    const r = this.db.prepare("SELECT value FROM state WHERE key = 'auto_resumes'").get() as { value: string } | undefined;
    return r ? Number(r.value) || 0 : 0;
  }

  setAutoResumes(n: number) {
    if (n > 0) this.db.prepare("INSERT INTO state (key, value) VALUES ('auto_resumes', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(n));
    else this.db.prepare("DELETE FROM state WHERE key = 'auto_resumes'").run();
  }

  close() {
    this.db.close();
  }
}
