// settings.json in the app data dir; the UI and CLI are both just editors/readers of this file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface Settings {
  vaultPath: string;
  pythonPath: string;
  whisperModel: string;
  videoMaxMinutes: number;
  dailyDetailQuota: number;
  dailyListQuota: number;
  delayMinSec: number;
  delayMaxSec: number;
  autoPush: boolean;
  notifyEmail: string;
  sendEmailTool: string;
  runMode: 'resident' | 'scheduled';
  apiPort: number;
  /** Zone for task run times and quota days: "auto" follows the Mac, or an IANA name (clock.ts). */
  timeZone: string;
}

export function defaultSettings(repoRoot: string): Settings {
  return {
    vaultPath: path.join(os.homedir(), 'Obsidian', 'RedNote'),
    pythonPath: path.join(repoRoot, '.venv', 'bin', 'python'),
    whisperModel: 'mlx-community/whisper-large-v3-turbo',
    videoMaxMinutes: 30,
    dailyDetailQuota: 200,
    dailyListQuota: 300,
    delayMinSec: 3,
    delayMaxSec: 8,
    autoPush: false,
    notifyEmail: '',
    // Command that sends pause notifications (`--as <caller> [--to <addr>] <subject> <body>`); empty = none.
    sendEmailTool: '',
    runMode: 'resident',
    apiPort: 17860,
    timeZone: 'auto',
  };
}

export let settingsError: string | null = null;

/**
 * An isolated profile (REDNOTE_USER_DATA) must not silently fall back to the everyday vault or a
 * fixed API port, otherwise a "sandboxed" acceptance run writes into the real vault and fights the
 * real instance for the port. Explicit user choices other than the defaults are kept.
 */
export function applyIsolation(s: Settings, dataDir: string, repoRoot: string): Settings {
  const defaults = defaultSettings(repoRoot);
  const out = { ...s };
  if (out.vaultPath === defaults.vaultPath) out.vaultPath = path.join(dataDir, 'vault');
  if (out.apiPort === defaults.apiPort) out.apiPort = 0;
  return out;
}

export function loadSettings(dataDir: string, repoRoot: string): Settings {
  const file = path.join(dataDir, 'settings.json');
  const defaults = defaultSettings(repoRoot);
  let user: Partial<Settings> = {};
  let raw: string | null = null;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(defaults, null, 2));
  }
  if (raw !== null) {
    try {
      user = JSON.parse(raw);
    } catch (e) {
      // Never overwrite a file the user is editing; run on defaults and report.
      settingsError = `settings.json 解析失败，本次使用默认设置：${(e as Error).message}`;
    }
  }
  const merged: Settings = { ...defaults, ...user };
  // An older build wrote a tool path under ~/.claude (Claude Code's folder). If nothing lives there
  // any more, the value is a dead default rather than a deliberate choice, so move it forward.
  const legacy = path.join(os.homedir(), '.claude', 'tools', 'send_email.sh');
  if (merged.sendEmailTool === legacy && !fs.existsSync(legacy)) merged.sendEmailTool = defaults.sendEmailTool;
  return merged;
}
