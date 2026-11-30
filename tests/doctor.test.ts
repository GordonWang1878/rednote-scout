// Preflight (xhs doctor) must answer "would tonight be wasted?" without touching anything: no app
// start, no schema migration, no vault creation.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { doctor, format, worst, SCHEMA_VERSION } from '../src/client/doctor.js';
import { Store } from '../src/core/db.js';
import { defaultSettings } from '../src/core/settings.js';

const REPO = '/repo';

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-doctor-'));
  const dataDir = path.join(base, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const vault = path.join(base, 'vault');
  const env = { REDNOTE_USER_DATA: dataDir } as NodeJS.ProcessEnv;
  const writeSettings = (extra: Record<string, unknown> = {}) =>
    fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ ...defaultSettings(REPO), vaultPath: vault, ...extra }));
  return { base, dataDir, vault, env, writeSettings, cleanup: () => fs.rmSync(base, { recursive: true, force: true }) };
}

const find = (checks: ReturnType<typeof doctor>, name: string) => checks.find(c => c.name === name)!;
// Injected so the tests never depend on the machine's actual free space.
const roomy = { installed: () => [] as { mode: string; label: string; legacy: boolean }[], freeSpace: () => 50 };

// A profile that has never started has no settings.json: the app would apply isolation, so the
// preflight must judge the same paths instead of crying about the everyday vault.
test('a never-started isolated profile is not reported as writing the everyday vault', () => {
  const { dataDir, env, cleanup } = setup();
  try {
    const checks = doctor(env, REPO, { installed: () => [], freeSpace: () => 50 });
    assert.equal(find(checks, 'vault').level, 'ok');
    assert.ok(find(checks, 'vault').detail.startsWith(path.join(dataDir, 'vault')));
    // Free space is read from the nearest existing ancestor, so this must not be a warning either.
    assert.equal(find(checks, 'disk').level, 'ok');
  } finally {
    cleanup();
  }
});

test('doctor does not create the vault or migrate the database', () => {
  const { vault, env, writeSettings, cleanup } = setup();
  try {
    writeSettings();
    const checks = doctor(env, REPO, roomy);
    // Missing vault is normal before the first export; its parent is writable.
    assert.equal(find(checks, 'vault').level, 'ok');
    assert.equal(fs.existsSync(vault), false);
    // No database yet: the check says so instead of creating one.
    assert.equal(find(checks, 'database').level, 'warn');
    assert.equal(fs.existsSync(path.join(path.dirname(vault), 'data', 'rednote.db')), false);
  } finally {
    cleanup();
  }
});

test('a fresh database passes, an older one asks for the app, a newer one refuses', async () => {
  const { dataDir, env, writeSettings, cleanup } = setup();
  try {
    writeSettings();
    const s = new Store(path.join(dataDir, 'rednote.db'));
    s.close();
    assert.equal(find(doctor(env, REPO, roomy), 'database').level, 'ok');

    const raw = new Store(path.join(dataDir, 'rednote.db'));
    raw.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION - 1}`);
    raw.close();
    assert.equal(find(doctor(env, REPO, roomy), 'database').level, 'warn');

    const ahead = new Store(path.join(dataDir, 'rednote.db'));
    ahead.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    ahead.close();
    assert.equal(find(doctor(env, REPO, roomy), 'database').level, 'bad');
  } finally {
    cleanup();
  }
});

test('doctor refuses a vault that belongs to the everyday profile, and a broken service pair', () => {
  const { env, writeSettings, cleanup } = setup();
  try {
    // The default value is rewritten by isolation, but a different spelling of the same directory
    // (trailing separator, symlink, case alias) survives and would mix trial data into the real vault.
    writeSettings({ vaultPath: defaultSettings(REPO).vaultPath + path.sep });
    const checks = doctor(env, REPO, roomy);
    assert.equal(find(checks, 'vault').level, 'bad');
    assert.equal(worst(checks), 'bad');

    writeSettings();
    const mixed = doctor(env, REPO, { installed: () => [{ mode: 'resident', label: 'com.rednote.app.x', legacy: false }, { mode: 'scheduled', label: 'com.rednote.rundue.x', legacy: false }] });
    assert.equal(find(mixed, 'service').level, 'bad');

    const legacy = doctor(env, REPO, { installed: () => [{ mode: 'resident', label: 'com.rednote.app.old', legacy: true }] });
    assert.equal(find(legacy, 'service').level, 'warn');
    // A service whose mode disagrees with settings is a warning, not a silent night off.
    const mismatch = doctor(env, REPO, { installed: () => [{ mode: 'scheduled', label: 'com.rednote.rundue.x', legacy: false }] });
    assert.equal(find(mismatch, 'service').level, 'warn');
  } finally {
    cleanup();
  }
});

test('doctor reports today’s quota per account against the configured limits', () => {
  const { dataDir, env, writeSettings, cleanup } = setup();
  const now = Date.UTC(2026, 9, 21, 4); // 12:00 in Shanghai, nowhere near a day boundary
  try {
    writeSettings({ dailyDetailQuota: 2, dailyListQuota: 3, timeZone: 'Asia/Shanghai' });
    const s = new Store(path.join(dataDir, 'rednote.db'));
    s.bumpQuota(1, 'detail', now);
    s.close();
    const checks = doctor(env, REPO, { installed: () => [], now: () => now });
    assert.equal(find(checks, 'quota').level, 'ok');
    assert.match(find(checks, 'quota').detail, /详情 1\/2/);

    const s2 = new Store(path.join(dataDir, 'rednote.db'));
    s2.bumpQuota(1, 'detail', now);
    s2.close();
    assert.equal(find(doctor(env, REPO, { installed: () => [], now: () => now }), 'quota').level, 'warn');
  } finally {
    cleanup();
  }
});

test('format marks each level so a log or email shows what needs attention', () => {
  const text = format([
    { name: 'vault', level: 'ok', detail: '/v' },
    { name: 'logs', level: 'warn', detail: '/l' },
    { name: 'database', level: 'bad', detail: 'v0' },
  ]);
  assert.match(text, /^✓ vault/m);
  assert.match(text, /^! logs/m);
  assert.match(text, /^✗ database/m);
  assert.equal(worst([{ name: 'a', level: 'ok', detail: '' }]), 'ok');
  assert.equal(worst([{ name: 'a', level: 'warn', detail: '' }]), 'warn');
});

// A gate is only useful if it fails loudly: the script must see a non-zero exit even with --json.
test('xhs doctor exits 1 when something must be fixed, with and without --json', async () => {
  const { execFileSync } = await import('node:child_process');
  const { base, dataDir, writeSettings, cleanup } = setup();
  try {
    // A vault path whose parent is a regular file can never be created.
    const blocker = path.join(base, 'blocker');
    fs.writeFileSync(blocker, '');
    writeSettings({ vaultPath: path.join(blocker, 'vault') });
    const dist = path.resolve(import.meta.dirname, '..', 'src', 'client', 'cli.js');
    for (const args of [[], ['--json']]) {
      // REDNOTE_SKIP_LAUNCHD keeps the subprocess from probing (or touching) the real launchd.
      const run = () => execFileSync(process.execPath, [dist, 'doctor', ...args], { env: { ...process.env, REDNOTE_USER_DATA: dataDir, REDNOTE_SKIP_LAUNCHD: '1' }, encoding: 'utf8' });
      assert.throws(run, (e: any) => e.status === 1, `doctor ${args.join(' ')} must exit 1`);
    }
  } finally {
    cleanup();
  }
});

test('doctor reports the task time zone: auto follows the system, manual is kept, invalid falls back', () => {
  const { env, writeSettings, cleanup } = setup();
  const deps = { installed: () => [], systemTimeZone: () => 'America/Los_Angeles' };
  try {
    writeSettings({});
    assert.match(find(doctor(env, REPO, deps), 'timezone').detail, /America\/Los_Angeles（自动/);
    writeSettings({ timeZone: 'Asia/Taipei' });
    assert.match(find(doctor(env, REPO, deps), 'timezone').detail, /Asia\/Taipei（手动/);
    writeSettings({ timeZone: 'Mars/Olympus' });
    const bad = find(doctor(env, REPO, deps), 'timezone');
    assert.equal(bad.level, 'warn');
    assert.match(bad.detail, /Mars\/Olympus.*America\/Los_Angeles/);
  } finally {
    cleanup();
  }
});

test('doctor counts today’s quota on the task-zone day', () => {
  const { dataDir, env, writeSettings, cleanup } = setup();
  // 2026-10-21 06:00 UTC: already the 21st in Taipei (14:00), still the 20th in Los Angeles (23:00).
  const now = Date.UTC(2026, 9, 21, 6);
  try {
    writeSettings({ dailyDetailQuota: 5, timeZone: 'America/Los_Angeles' });
    const s = new Store(path.join(dataDir, 'rednote.db'), { timeZone: 'America/Los_Angeles' });
    s.bumpQuota(1, 'detail', now);
    s.close();
    assert.match(find(doctor(env, REPO, { installed: () => [], now: () => now }), 'quota').detail, /详情 1\/5/);
    writeSettings({ dailyDetailQuota: 5, timeZone: 'Asia/Taipei' });
    assert.match(find(doctor(env, REPO, { installed: () => [], now: () => now }), 'quota').detail, /详情 0\/5/);
  } finally {
    cleanup();
  }
});
