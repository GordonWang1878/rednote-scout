// The time zone that decides when tasks run and when the daily quota resets (spec §16).
// `settings.timeZone` is "auto" (follow the Mac) or an IANA name such as "America/Los_Angeles".
// Note dates written into the vault are a separate matter and stay on Asia/Shanghai (render.ts).

import fs from 'node:fs';

export const AUTO_TIME_ZONE = 'auto';

/** The zone tests and pre-setting data assume; the app itself always passes a resolved zone. */
export const LEGACY_TIME_ZONE = 'Asia/Shanghai';

export interface ResolvedTimeZone {
  zone: string;
  mode: 'auto' | 'manual';
  /** Set when a manual value was not a valid zone and auto was used instead. */
  invalid?: string;
}

/**
 * The Mac's current zone. Intl's default zone is fixed when the process starts, so a long-running
 * instance would keep the old zone after the user changes it (e.g. travelling); /etc/localtime is the
 * symlink macOS updates at once, so read that first. `readLink` is injectable for tests.
 */
export function systemTimeZone(readLink: () => string = defaultReadLink): string {
  try {
    const zone = zoneFromLocaltimeLink(readLink());
    if (zone) return zone;
  } catch {}
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

function defaultReadLink(): string {
  return fs.readlinkSync('/etc/localtime');
}

/** "/var/db/timezone/zoneinfo/America/Los_Angeles" -> "America/Los_Angeles"; null if not a valid zone. */
export function zoneFromLocaltimeLink(link: string): string | null {
  const m = /zoneinfo\/(.+)$/.exec(link);
  return m && isValidTimeZone(m[1]) ? m[1] : null;
}

export function isValidTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function resolveTimeZone(setting: unknown, system = systemTimeZone()): ResolvedTimeZone {
  const value = typeof setting === 'string' ? setting.trim() : '';
  if (!value || value.toLowerCase() === AUTO_TIME_ZONE) return { zone: system, mode: 'auto' };
  if (isValidTimeZone(value)) return { zone: value, mode: 'manual' };
  return { zone: system, mode: 'auto', invalid: value };
}

function parts(ms: number, zone: string) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(ms)
      .map(x => [x.type, x.value]),
  );
  return { y: +p.year, mo: +p.month, d: +p.day, h: +p.hour, mi: +p.minute, s: +p.second };
}

/** YYYY-MM-DD of the instant in the zone. */
export function zonedDate(ms: number, zone: string): string {
  const { y, mo, d } = parts(ms, zone);
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** HH:MM (24 h) of the instant in the zone. */
export function zonedTime(ms: number, zone: string): string {
  const { h, mi } = parts(ms, zone);
  return `${String(h).padStart(2, '0')}:${String(mi).padStart(2, '0')}`;
}

function offsetMs(ms: number, zone: string): number {
  const { y, mo, d, h, mi, s } = parts(ms, zone);
  return Date.UTC(y, mo - 1, d, h, mi, s) - Math.floor(ms / 1000) * 1000;
}

/**
 * The instant at which wall-clock `date` + `time` occurs in the zone. A time skipped by a DST jump
 * resolves to the instant just after the jump, so a slot is never lost.
 */
export function zonedInstant(date: string, time: string, zone: string): number {
  const [y, mo, d] = date.split('-').map(Number);
  const [h, mi] = time.split(':').map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  let t = wall - offsetMs(wall, zone);
  const second = wall - offsetMs(t, zone);
  if (second !== t && zonedTime(second, zone) === time) t = second;
  return t;
}

/** The date one calendar day before `date` (YYYY-MM-DD). */
export function previousDate(date: string): string {
  const [y, mo, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d - 1)).toISOString().slice(0, 10);
}

/** The date one calendar day after `date` (YYYY-MM-DD). */
export function nextDate(date: string): string {
  const [y, mo, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, mo - 1, d + 1)).toISOString().slice(0, 10);
}
