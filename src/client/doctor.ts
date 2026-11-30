// Offline preflight for unattended runs: every check here answers "would tonight be wasted?".
// Read-only by design — it never starts the app, never migrates the database, never writes settings.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalDir, sameDir } from '../core/paths.js';
import { resolveTimeZone, zonedDate } from '../core/clock.js';
import { applyIsolation, defaultSettings, type Settings } from '../core/settings.js';
import { dataDirFor, installedLabels, isIsolated } from './launchd.js';

export type Level = 'ok' | 'warn' | 'bad';
export interface Check {
  name: string;
  level: Level;
  detail: string;
}

/** Newest schema this build understands; a lower value only means the app has not run yet. */
export const SCHEMA_VERSION = 10;

function readSettings(dataDir: string): Partial<Settings> | string {
  const file = path.join(dataDir, 'settings.json');
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === 'ENOENT') return {};
    return `${file} 无法解析：${err.message}`;
  }
}

/**
 * Writability without side effects: a preflight must not create the vault it is inspecting. An
 * existing directory is checked directly; a missing one is judged by its nearest existing ancestor.
 */
function checkWritable(dir: string): { ok: boolean; note: string } {
  const target = path.resolve(dir);
  let cur = target;
  for (;;) {
    try {
      const st = fs.statSync(cur);
      if (cur === target && !st.isDirectory()) return { ok: false, note: `${cur} 不是目录` };
      fs.accessSync(cur, fs.constants.W_OK | fs.constants.X_OK);
      // A missing vault is normal before the first export; only its parent has to be writable.
      return { ok: true, note: cur === target ? '' : '（尚未创建，首次导出时建立）' };
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code !== 'ENOENT') return { ok: false, note: `${cur} 不可写：${err.message}` };
      const parent = path.dirname(cur);
      if (parent === cur) return { ok: false, note: `${cur} 不可写` };
      cur = parent;
    }
  }
}

/** Nearest ancestor that exists, so a not-yet-created vault still reports its volume's free space. */
function nearestExisting(dir: string): string | null {
  let cur = path.resolve(dir);
  for (;;) {
    if (fs.existsSync(cur)) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function freeGb(dir: string): number | null {
  const target = nearestExisting(dir);
  if (!target) return null;
  try {
    const s = fs.statfsSync(target);
    return Math.round(((s.bavail * s.bsize) / 1024 ** 3) * 10) / 10;
  } catch {
    return null;
  }
}

export interface DoctorDeps {
  installed?: () => { mode: string; label: string; legacy: boolean }[];
  now?: () => number;
  freeSpace?: (dir: string) => number | null;
  /** The Mac's zone, for "auto" (tests pin it). */
  systemTimeZone?: () => string;
}

/**
 * @param repoRoot used only to compute the everyday defaults, so an isolated profile's own vault is
 *   not mistaken for the real one.
 */
export function doctor(env: NodeJS.ProcessEnv = process.env, repoRoot: string, deps: DoctorDeps = {}): Check[] {
  const checks: Check[] = [];
  const dataDir = dataDirFor(env);
  const isolated = isIsolated(env);
  const settings = readSettings(dataDir);
  if (typeof settings === 'string') {
    checks.push({ name: 'settings', level: 'bad', detail: settings });
    return checks;
  }
  // Mirror what the app does on load, or a profile that has never started would be reported as
  // writing into the everyday vault when it would actually use <dataDir>/vault.
  const base: Settings = { ...defaultSettings(repoRoot), ...settings };
  const merged: Settings = isolated ? applyIsolation(base, dataDir, repoRoot) : base;
  const tz = deps.systemTimeZone ? resolveTimeZone(merged.timeZone, deps.systemTimeZone()) : resolveTimeZone(merged.timeZone);
  checks.push({
    name: 'timezone',
    level: tz.invalid ? 'warn' : 'ok',
    detail: tz.invalid
      ? `设置值「${tz.invalid}」不是有效时区，已改用自动：${tz.zone}（xhs timezone 可修改）`
      : `${tz.zone}（${tz.mode === 'auto' ? '自动，跟随系统' : '手动'}），任务时刻与每日配额按此时区`,
  });

  checks.push({
    name: 'profile',
    level: 'ok',
    detail: `${isolated ? '隔离' : '正式'} profile：${path.resolve(dataDir)}${isolated ? `（key ${canonicalDir(dataDir)}）` : ''}`,
  });

  // Vault: the single most expensive failure is a night of captures that cannot be written.
  const formal = defaultSettings(repoRoot).vaultPath;
  const vaultSameAsFormal = sameDir(merged.vaultPath, formal);
  if (isolated && vaultSameAsFormal) {
    checks.push({ name: 'vault', level: 'bad', detail: `隔离 profile 指向正式 vault：${merged.vaultPath}` });
  } else {
    const w = checkWritable(merged.vaultPath);
    checks.push({
      name: 'vault',
      level: w.ok ? 'ok' : 'bad',
      detail: `${merged.vaultPath}${isolated ? '（隔离）' : ''}${w.note}`,
    });
  }
  const free = (deps.freeSpace ?? freeGb)(merged.vaultPath);
  checks.push({
    name: 'disk',
    level: free === null ? 'warn' : free < 1 ? 'bad' : 'ok',
    detail: free === null ? '读不到剩余空间' : `vault 所在卷剩余 ${free} GB`,
  });

  // Database: absent means the app has never started for this profile.
  const dbFile = path.join(dataDir, 'rednote.db');
  if (!fs.existsSync(dbFile)) {
    checks.push({ name: 'database', level: 'warn', detail: `${dbFile} 不存在（应用还没启动过）` });
  } else {
    let db: DatabaseSync | null = null;
    try {
      db = new DatabaseSync(dbFile, { readOnly: true });
      const v = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
      checks.push({
        name: 'database',
        level: v === SCHEMA_VERSION ? 'ok' : v > SCHEMA_VERSION ? 'bad' : 'warn',
        detail:
          v === SCHEMA_VERSION
            ? `schema v${v}`
            : v > SCHEMA_VERSION
              ? `schema v${v} 比本程序新（v${SCHEMA_VERSION}），请升级程序`
              : `schema v${v}，启动应用后升级到 v${SCHEMA_VERSION}`,
      });
      const now = (deps.now ?? Date.now)();
      const today = zonedDate(now, tz.zone);
      // Quota is enforced per account, so summing accounts would report "used up" too early.
      const rows = db
        .prepare('SELECT account_id, COALESCE(SUM(detail_count), 0) AS d, COALESCE(SUM(list_count), 0) AS l FROM quota_daily WHERE date = ? GROUP BY account_id')
        .all(today) as { account_id: number; d: number; l: number }[];
      const spent = rows.length ? rows : [{ account_id: 0, d: 0, l: 0 }];
      checks.push({
        name: 'quota',
        level: spent.some(q => q.d >= merged.dailyDetailQuota || q.l >= merged.dailyListQuota) ? 'warn' : 'ok',
        detail: `今日已用 ${spent.map(q => `acct${q.account_id} 详情 ${q.d}/${merged.dailyDetailQuota}、列表 ${q.l}/${merged.dailyListQuota}`).join('；')}`,
      });
      const { n } = db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE enabled = 1').get() as { n: number };
      checks.push({ name: 'tasks', level: n ? 'ok' : 'warn', detail: n ? `${n} 个启用中的任务` : '没有启用的任务，定时模式会空跑' });
    } catch (e) {
      const msg = (e as Error).message;
      // A locked/busy file is expected while the app runs; anything else means this profile cannot
      // be read at all, and a night started on it would fail silently.
      const transient = /busy|locked|database is locked|unable to open database file: EAGAIN/i.test(msg);
      checks.push({ name: 'database', level: transient ? 'warn' : 'bad', detail: `无法读取：${msg}` });
    } finally {
      db?.close();
    }
  }

  // Logs: a failed rotation would make an unattended night undebuggable.
  const logDir = path.join(dataDir, 'logs');
  const logW = checkWritable(logDir);
  checks.push({ name: 'logs', level: logW.ok ? 'ok' : 'warn', detail: `${logDir}${logW.note}` });

  // Service: installed mode has to match settings, or the night simply never starts.
  // Tests and headless sessions can skip the launchd probe: this command must stay side-effect free
  // everywhere, and an unknown answer is reported as such rather than guessed.
  const probe = !env.REDNOTE_SKIP_LAUNCHD;
  const installed = (deps.installed ?? (() => (probe ? installedLabels(env) : [])))();
  // With no plist on disk but launchd answering "loaded" for both modes, the probe told us nothing
  // (no GUI session, permissions). Saying "two services" there would be a false alarm.
  const plistOnly = (deps.installed ?? (() => installedLabels(env, false)))();
  const unknowable = !deps.installed && (!probe || (installed.length > 1 && plistOnly.length === 0));
  const modes = installed.map(i => i.mode);
  const legacy = installed.filter(i => i.legacy);
  let level: Level = 'ok';
  let detail = installed.length ? installed.map(i => i.label).join(', ') : '未安装（手动启动）';
  if (unknowable) (level = 'warn'), (detail = !probe ? '已跳过服务探测（REDNOTE_SKIP_LAUNCHD）' : 'launchd 状态无法查询（无 GUI 会话或权限不足），未安装服务时属正常');
  else if (modes.length > 1) (level = 'bad'), (detail = `常驻和定时服务同时存在：${detail}；执行 xhs mode off 清理`);
  else if (legacy.length) (level = 'warn'), (detail = `${detail} 是旧标签，重装一次会迁移`);
  else if (installed.length && modes[0] !== merged.runMode) (level = 'warn'), (detail = `${detail}，但 settings.runMode=${merged.runMode}；以服务为准`);
  checks.push({ name: 'service', level, detail: `${detail}（settings.runMode=${merged.runMode}）` });

  return checks;
}

export function format(checks: Check[]): string {
  const mark = { ok: '✓', warn: '!', bad: '✗' } as const;
  return checks.map(c => `${mark[c.level]} ${c.name.padEnd(8)} ${c.detail}`).join('\n');
}

export function worst(checks: Check[]): Level {
  return checks.some(c => c.level === 'bad') ? 'bad' : checks.some(c => c.level === 'warn') ? 'warn' : 'ok';
}
