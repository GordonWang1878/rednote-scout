// LaunchAgents for the two run modes (spec §10). Mutually exclusive:
//  - resident:  start at login, stay up (scheduler runs inside the app)
//  - scheduled: start hourly with --run-due, exit when done
// Login items are per profile: an isolated trial gets its own label and embeds REDNOTE_USER_DATA,
// so installing or removing one never touches the everyday service and vice versa.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { canonicalDir, sameDir } from '../core/paths.js';
import { appCommand } from './app-command.js';

/** Minute past each hour the scheduled job checks for due tasks: a task set for 05:00 runs at 05:05. */
export const CHECK_MINUTE = 5;

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
/** Home from the env under test, so a test profile never reads or writes the real LaunchAgents. */
const homeOf = (env: NodeJS.ProcessEnv = process.env) => env.HOME || os.homedir();
const agentsDir = (env: NodeJS.ProcessEnv = process.env) => path.join(homeOf(env), 'Library', 'LaunchAgents');
export const BASE_LABELS = { resident: 'com.rednote.app', scheduled: 'com.rednote.rundue' } as const;
export type Mode = keyof typeof BASE_LABELS;

/** The everyday profile, i.e. what the labels historically pointed at. */
export function defaultDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(homeOf(env), 'Library', 'Application Support', 'RedNote');
}

/**
 * Isolated means "somewhere other than the everyday profile". Spelling the everyday directory
 * explicitly must not create a second service for the same data.
 */
export function isIsolated(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!(env.REDNOTE_USER_DATA ?? env.REDNOTE_DATA_DIR)) return false;
  return !sameDir(dataDirFor(env), defaultDataDir(env));
}

export function dataDirFor(env: NodeJS.ProcessEnv = process.env): string {
  return path.resolve(env.REDNOTE_USER_DATA ?? env.REDNOTE_DATA_DIR ?? defaultDataDir(env));
}

/** Label suffix identifying one profile; the everyday profile keeps the historical labels. */
function profileSuffix(env: NodeJS.ProcessEnv): string {
  if (!isIsolated(env)) return '';
  // Hash the canonical spelling: two ways of writing the same directory must not get two services,
  // and 12 hex digits keep an accidental collision out of reach.
  return `.${crypto.createHash('sha256').update(canonicalDir(dataDirFor(env))).digest('hex').slice(0, 12)}`;
}

export function labels(env: NodeJS.ProcessEnv = process.env): Record<Mode, string> {
  const suffix = profileSuffix(env);
  return { resident: BASE_LABELS.resident + suffix, scheduled: BASE_LABELS.scheduled + suffix };
}

/**
 * Labels written by earlier per-profile schemes: 8 hex of sha1 over the raw path, and 12 hex of
 * sha256 over the raw path (before case folding). Both are cleaned up, so an upgrade cannot leave a
 * stray service running the same data behind `mode`'s back. Computed even for the everyday profile:
 * an earlier build hashed it too whenever the directory was passed explicitly.
 */
export function legacyLabels(mode: Mode, env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = dataDirFor(env);
  const h = (algo: string, n: number, s = raw) => crypto.createHash(algo).update(s).digest('hex').slice(0, n);
  // The middle scheme hashed canonicalDir before its root-join bug was fixed, so a profile labelled
  // by that build is addressed by a third spelling. Keep cleaning it up rather than leaving it live.
  const cd = canonicalDir(raw);
  const older = [path.parse(cd).root, ...path.relative(path.parse(cd).root, cd).split(path.sep)].join(path.sep);
  return [...new Set([`${BASE_LABELS[mode]}.${h('sha1', 8)}`, `${BASE_LABELS[mode]}.${h('sha256', 12)}`, `${BASE_LABELS[mode]}.${h('sha256', 12, older)}`])].filter(
    l => l !== labels(env)[mode],
  );
}

const plistFor = (label: string, env: NodeJS.ProcessEnv = process.env) => path.join(agentsDir(env), `${label}.plist`);

/** Legacy labels for both modes. */
export function allLegacyLabels(env: NodeJS.ProcessEnv = process.env): string[] {
  return (Object.keys(BASE_LABELS) as Mode[]).flatMap(m => legacyLabels(m, env));
}

/**
 * Does the plist belong to the profile we are operating on? Guards a hash collision from booting out
 * somebody else's service. Read from the keys we actually write: REDNOTE_USER_DATA for an isolated
 * profile, the log paths for the everyday one. An unreadable or foreign plist is "not ours" — we
 * leave it alone rather than delete something we cannot identify.
 */
export function plistBelongsTo(label: string, env: NodeJS.ProcessEnv): boolean {
  try {
    return plistMentionsDir(fs.readFileSync(plistFor(label, env), 'utf8'), env);
  } catch {
    return false;
  }
}

/** Does this plist text describe the given profile (rather than some other directory)? */
export function plistMentionsDir(xml: string, env: NodeJS.ProcessEnv): boolean {
  const seven = /<key>([^<]+)<\/key>\s*<string>([^<]*)<\/string>/g;
  const values = new Map<string, string>();
  for (const m of xml.matchAll(seven)) values.set(m[1]!.trim(), m[2]!.trim());
  const profile = values.get('REDNOTE_USER_DATA');
  if (profile) return sameDir(profile, dataDirFor(env));
  const out = values.get('StandardOutPath');
  return Boolean(out) && sameDir(path.dirname(out!), path.join(dataDirFor(env), 'logs'));
}
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function plist(mode: Mode, env: NodeJS.ProcessEnv = process.env): string {
  const app = appCommand(REPO_ROOT);
  const args = [app.command, ...app.args, ...(mode === 'scheduled' ? ['--run-due'] : [])];
  const trigger = mode === 'resident' ? '<key>RunAtLoad</key><true/>' : `<key>StartCalendarInterval</key><dict><key>Minute</key><integer>${CHECK_MINUTE}</integer></dict>`;
  const logDir = path.join(dataDirFor(env), 'logs');
  // The service must boot the same profile the user configured, not whatever the login session has.
  const profileEnv = isIsolated(env) ? `<key>REDNOTE_USER_DATA</key><string>${esc(dataDirFor(env))}</string>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${labels(env)[mode]}</string>
  <key>ProgramArguments</key><array>${args.map(a => `<string>${esc(a)}</string>`).join('')}</array>
  ${trigger}
  <key>EnvironmentVariables</key><dict><key>PATH</key><string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>${profileEnv}</dict>
  <key>StandardOutPath</key><string>${esc(path.join(logDir, 'launchd.out.log'))}</string>
  <key>StandardErrorPath</key><string>${esc(path.join(logDir, 'launchd.err.log'))}</string>
</dict></plist>
`;
}

function launchctl(args: string[]): boolean {
  try {
    execFileSync('launchctl', args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Boots out services installed under the older label schemes (see legacyLabels). Only ones we can
 * identify as this profile: a plist we cannot parse, or one belonging to another profile, is left
 * untouched and reported instead of deleted.
 */
export function uninstallLegacy(env: NodeJS.ProcessEnv = process.env): string[] {
  const skipped: string[] = [];
  for (const label of allLegacyLabels(env)) {
    const hasPlist = fs.existsSync(plistFor(label, env));
    if (!hasPlist) {
      // Loaded but with no plist: only boot it out when launchd itself shows our data dir.
      if (loadedLabel(label) === true && mentionOf(label, dataDirFor(env))) removeLabel(label, env);
      continue;
    }
    if (!plistBelongsTo(label, env)) {
      skipped.push(`${label}（${plistFor(label, env)} 不属于当前 profile）`);
      continue;
    }
    removeLabel(label, env);
  }
  return skipped;
}

/**
 * Whether launchd has this label loaded: true/false, or null when the answer is unknowable
 * (permissions, wrong session). Null is treated as "possibly loaded" so nothing gets hidden.
 */
export function loadedLabel(label: string): boolean | null {
  try {
    execFileSync('launchctl', ['print', `gui/${process.getuid!()}/${label}`], { stdio: 'pipe' });
    return true;
  } catch (e) {
    const msg = `${(e as { stderr?: Buffer }).stderr ?? ''}` + (e as Error).message;
    if (/Could not find service|No such process|113/.test(msg)) return false;
    return null;
  }
}

export function loaded(mode: Mode, env: NodeJS.ProcessEnv = process.env): boolean | null {
  return loadedLabel(labels(env)[mode]);
}

/** Does launchd's own description of a job mention this directory (used when no plist exists)? */
function mentionOf(label: string, dir: string): boolean {
  try {
    const out = execFileSync('launchctl', ['print', `gui/${process.getuid!()}/${label}`], { stdio: 'pipe' });
    return `${out}`.includes(dir);
  } catch {
    return false;
  }
}

/** Boot one label out and drop its plist; refuses when the job cannot be confirmed gone. */
function removeLabel(label: string, env: NodeJS.ProcessEnv = process.env) {
  const file = plistFor(label, env);
  const removed = launchctl(['bootout', `gui/${process.getuid!()}`, file]);
  // Deleting the plist after a failed bootout would hide a still-running job from `mode` for good.
  const state = loadedLabel(label);
  if (!removed && state !== false) throw new Error(`无法确认 ${label} 已停止（launchctl bootout 失败）；手动处理后再试`);
  fs.rmSync(file, { force: true });
}

export function uninstall(mode: Mode, env: NodeJS.ProcessEnv = process.env) {
  removeLabel(labels(env)[mode], env);
  uninstallLegacy(env);
}

export function install(mode: Mode, env: NodeJS.ProcessEnv = process.env) {
  const other: Mode = mode === 'resident' ? 'scheduled' : 'resident';
  uninstall(other, env);
  uninstall(mode, env);
  uninstallLegacy(env);
  fs.mkdirSync(agentsDir(env), { recursive: true });
  fs.mkdirSync(path.join(dataDirFor(env), 'logs'), { recursive: true });
  fs.writeFileSync(plistFor(labels(env)[mode], env), plist(mode, env));
  // bootstrap right after bootout can fail with "5: I/O error" while the old job is still unloading.
  for (let i = 0; ; i++) {
    try {
      execFileSync('launchctl', ['bootstrap', `gui/${process.getuid!()}`, plistFor(labels(env)[mode], env)], { stdio: 'pipe' });
      return;
    } catch (e) {
      if (i >= 4) {
        // Leave no half-installed state behind: a plist without a loaded job looks installed.
        fs.rmSync(plistFor(labels(env)[mode], env), { force: true });
        throw e;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1000);
    }
  }
}

/**
 * Every mode this profile has a plist for or has loaded, with the label actually in use. Both at
 * once is a mixed state worth reporting; a leftover legacy label is reported as the same mode.
 */
export function installedLabels(env: NodeJS.ProcessEnv = process.env, probe = true): { mode: Mode; label: string; legacy: boolean }[] {
  const found: { mode: Mode; label: string; legacy: boolean }[] = [];
  for (const mode of Object.keys(BASE_LABELS) as Mode[]) {
    // `probe` off = plist files only, so tests and callers without a launchd session stay read-only.
    // An unknowable state counts as installed: better to show a service than to claim it is off.
    const live = (label: string) => fs.existsSync(plistFor(label, env)) || (probe && loadedLabel(label) !== false);
    const legacy = legacyLabels(mode, env).filter(l => fs.existsSync(plistFor(l, env)) || (probe && loadedLabel(l) !== false));
    const label = labels(env)[mode];
    if (live(label)) found.push({ mode, label, legacy: false });
    else if (legacy.length) found.push({ mode, label: legacy[0], legacy: true });
  }
  return found;
}

export function installedAll(env: NodeJS.ProcessEnv = process.env, probe = true): Mode[] {
  return installedLabels(env, probe).map(x => x.mode);
}

export function installed(env: NodeJS.ProcessEnv = process.env, probe = true): Mode | null {
  return installedAll(env, probe)[0] ?? null;
}
