import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { isolationEnvFor, resolveDataDir } from '../src/client/client.js';
import { applyIsolation, defaultSettings } from '../src/core/settings.js';
import { isIsolated } from '../src/client/launchd.js';

// Acceptance isolation (docs/research/2026-10-27-m2-acceptance-plan.md): one env var must move the
// whole stack, because REDNOTE_VAULT/REDNOTE_DB alone leave the login profile, settings, token,
// logs and single-instance lock shared with the everyday app.
test('client data dir follows the isolation env and refuses conflicting switches', () => {
  const home = '/home/x';
  const fallback = path.join(home, 'Library', 'Application Support', 'RedNote');
  assert.equal(resolveDataDir({}, home), fallback);
  assert.equal(resolveDataDir({ REDNOTE_USER_DATA: '/tmp/acc' }, home), '/tmp/acc');
  assert.equal(resolveDataDir({ REDNOTE_DATA_DIR: '/tmp/explicit' }, home), '/tmp/explicit');
  assert.equal(resolveDataDir({ REDNOTE_USER_DATA: '/tmp/acc', REDNOTE_DATA_DIR: '/tmp/acc' }, home), '/tmp/acc');
  assert.throws(() => resolveDataDir({ REDNOTE_USER_DATA: '/tmp/acc', REDNOTE_DATA_DIR: '/tmp/other' }, home), /指向不同目录/);
});

test('isolated settings never point at the everyday vault or a fixed port', () => {
  const repo = '/repo';
  const dataDir = '/tmp/acc';
  const defaults = defaultSettings(repo);
  const isolated = applyIsolation(defaults, dataDir, repo);
  assert.equal(isolated.vaultPath, path.join(dataDir, 'vault'));
  assert.equal(isolated.apiPort, 0);
  // An explicit choice in the isolated profile is left alone.
  const custom = applyIsolation({ ...defaults, vaultPath: '/tmp/acc/custom', apiPort: 19999 }, dataDir, repo);
  assert.equal(custom.vaultPath, '/tmp/acc/custom');
  assert.equal(custom.apiPort, 19999);
});

test('the everyday profile is never passed to the app as an isolated one', () => {
  const home = '/home/x';
  const formal = path.join(home, 'Library', 'Application Support', 'RedNote');
  // A normal CLI launch must not flip the app into isolation mode: that would rewrite the real
  // settings so vault pointed at <formal>/vault and skip the spike login migration.
  assert.deepEqual(isolationEnvFor(formal, {}, home), {});
  assert.deepEqual(isolationEnvFor('/tmp/acc', {}, home), { REDNOTE_USER_DATA: '/tmp/acc' });
  assert.deepEqual(isolationEnvFor('/tmp/acc', { REDNOTE_API_PORT: '18000' }, home), { REDNOTE_USER_DATA: '/tmp/acc', REDNOTE_API_PORT: '18000' });
});


test('a symlink alias of the everyday data dir is not isolation', async () => {
  const fs = await import('node:fs');
  const os2 = await import('node:os');
  const home = fs.mkdtempSync(path.join(os2.tmpdir(), 'rn-alias-'));
  const formal = path.join(home, 'Library', 'Application Support', 'RedNote');
  const alias = path.join(home, 'alias');
  fs.mkdirSync(formal, { recursive: true });
  fs.symlinkSync(formal, alias);
  try {
    // A symlink to the formal dir must not flip the app into isolation (it would rewrite settings).
    assert.deepEqual(isolationEnvFor(alias, {}, home), {});
    assert.deepEqual(isolationEnvFor(formal, {}, home), {});
    // Both spellings are accepted as the same profile instead of failing closed.
    assert.equal(fs.realpathSync(resolveDataDir({ REDNOTE_USER_DATA: alias, REDNOTE_DATA_DIR: formal }, home)), fs.realpathSync(formal));
    assert.deepEqual(isolationEnvFor(path.join(home, 'other'), {}, home), { REDNOTE_USER_DATA: path.join(home, 'other') });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('sameDir sees through symlinks and case aliases, and stays exact on case-sensitive volumes', async () => {
  const fs = await import('node:fs');
  const os2 = await import('node:os');
  const { sameDir } = await import('../src/core/paths.js');
  const base = fs.mkdtempSync(path.join(os2.tmpdir(), 'rn-samedir-'));
  const real = path.join(base, 'RedNote');
  fs.mkdirSync(real);
  const link = path.join(base, 'link');
  fs.symlinkSync(real, link);
  try {
    assert.equal(sameDir(real, link), true);
    assert.equal(sameDir(real, path.join(base, 'rednote')), true); // same volume, case-insensitive
    assert.equal(sameDir(real, path.join(base, 'other')), false);
    // Not-yet-created paths under an existing ancestor still compare by identity.
    assert.equal(sameDir(path.join(real, 'a', 'b'), path.join(link, 'a', 'b')), true);
    assert.equal(sameDir(path.join(real, 'a'), path.join(real, 'A')), true);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('an isolated profile gets its own launchd labels and profile env', async () => {
  const os2 = await import('node:os');
  const { plist, labels, installed, BASE_LABELS } = await import('../src/client/launchd.js');
  const home = os2.tmpdir();
  const ordinary = { HOME: home } as NodeJS.ProcessEnv;
  const trial = { HOME: home, REDNOTE_USER_DATA: path.join(home, 'rednote-trial') } as NodeJS.ProcessEnv;
  // The everyday labels are unchanged, so existing installs keep working.
  assert.deepEqual(labels(ordinary), BASE_LABELS);
  const trialLabels = labels(trial);
  assert.notEqual(trialLabels.resident, BASE_LABELS.resident);
  assert.notEqual(trialLabels.scheduled, BASE_LABELS.scheduled);
  assert.match(trialLabels.scheduled, /^com\.rednote\.rundue\.[0-9a-f]{12}$/);
  // The plist must boot the isolated profile from a different label: same profile in the login item
  // as on the command line, and no chance of replacing the real service.
  const p = plist('scheduled', trial);
  assert.ok(p.includes(`<string>${trialLabels.scheduled}</string>`));
  assert.ok(p.includes('<key>REDNOTE_USER_DATA</key>'));
  assert.ok(p.includes(path.join(home, 'rednote-trial', 'logs', 'launchd.err.log')));
  assert.equal(/<key>Label<\/key><string>([^<]+)<\/string>/.exec(p)![1], trialLabels.scheduled);
  assert.ok(!plist('scheduled', ordinary).includes('REDNOTE_USER_DATA'));
  // Nothing is installed for either profile in this test environment; the probe stays off so the
  // test never talks to launchd.
  assert.equal(installed(trial, false), null);
});

test('canonicalDir folds symlinks and case on case-insensitive volumes', async () => {
  const fs = await import('node:fs');
  const os2 = await import('node:os');
  const { canonicalDir, sameDir } = await import('../src/core/paths.js');
  const base = fs.mkdtempSync(path.join(os2.tmpdir(), 'rn-canon-'));
  const real = path.join(base, 'RedNote');
  fs.mkdirSync(real);
  const link = path.join(base, 'link');
  fs.symlinkSync(real, link);
  try {
    assert.equal(canonicalDir(real), canonicalDir(link));
    assert.notEqual(canonicalDir(real), canonicalDir(path.join(base, 'other')));
    assert.equal(sameDir(canonicalDir(real), canonicalDir(link)), true);
    // Case folding is only expected where the volume actually ignores case (macOS default).
    fs.writeFileSync(path.join(base, 'case-probe'), '');
    const insensitive = fs.existsSync(path.join(base, 'CASE-PROBE'));
    assert.equal(canonicalDir(real) === canonicalDir(path.join(base, 'rednote')), insensitive);
    assert.equal(sameDir(real, path.join(base, 'rednote')), insensitive);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('a legacy per-profile label is recognised and cleaned up instead of left running', async () => {
  const os2 = await import('node:os');
  const crypto = await import('node:crypto');
  const { legacyLabels, allLegacyLabels, labels, installedLabels, BASE_LABELS } = await import('../src/client/launchd.js');
  const home = os2.tmpdir();
  const trial = { HOME: home, REDNOTE_USER_DATA: path.join(home, 'rednote-trial') } as NodeJS.ProcessEnv;
  const dir = path.join(home, 'rednote-trial');
  const old = `.${crypto.createHash('sha1').update(dir).digest('hex').slice(0, 8)}`;
  const older = `.${crypto.createHash('sha256').update(dir).digest('hex').slice(0, 12)}`;
  // Three historical spellings are recognised: sha1-8 of the raw path, sha256-12 of the raw path,
  // and sha256-12 of the canonical path as an earlier build hashed it (with its root-join bug).
  const sha512 = await import('node:crypto');
  const { canonicalDir } = await import('../src/core/paths.js');
  const cd = canonicalDir(dir);
  const oldCanonical = [path.parse(cd).root, ...path.relative(path.parse(cd).root, cd).split(path.sep)].join(path.sep);
  const third = `.${sha512.createHash('sha256').update(oldCanonical).digest('hex').slice(0, 12)}`;
  for (const l of [BASE_LABELS.resident + old, BASE_LABELS.resident + older, BASE_LABELS.resident + third]) {
    assert.ok(legacyLabels('resident', trial).includes(l), l);
  }
  assert.equal(allLegacyLabels(trial).filter(l => l.startsWith(BASE_LABELS.scheduled)).length, 3);
  // The everyday profile can also have been labelled by an earlier build that hashed an explicit path.
  assert.ok(legacyLabels('resident', { HOME: home } as NodeJS.ProcessEnv).length >= 2);
  // The current label scheme must not collide with an old one, or cleanup would remove the live job.
  assert.ok(!allLegacyLabels(trial).includes(labels(trial).resident));
  assert.ok(!allLegacyLabels(trial).includes(labels(trial).scheduled));
  // Nothing is installed here, so the plist-only probe reports nothing rather than inventing a
  // service (probe off: the test must never call launchctl).
  assert.deepEqual(installedLabels(trial, false), []);
});

test('canonicalDir is stable across creation and only folds provable case aliases', async () => {
  const fs = await import('node:fs');
  const os2 = await import('node:os');
  const { canonicalDir, sameDir } = await import('../src/core/paths.js');
  const base = fs.mkdtempSync(path.join(os2.tmpdir(), 'rn-vol-'));
  try {
    fs.writeFileSync(path.join(base, 'case-probe'), '');
    const insensitive = fs.existsSync(path.join(base, 'CASE-PROBE'));
    const missing = path.join(base, 'NotYet');
    const before = canonicalDir(missing);
    // A label must not change just because the directory got created later.
    fs.mkdirSync(missing);
    assert.equal(canonicalDir(missing), before);
    // Two spellings of one not-yet-created name agree exactly when the volume ignores case.
    assert.equal(sameDir(missing, path.join(base, 'notyet')), insensitive);
    // Unrelated siblings never collide.
    assert.notEqual(canonicalDir(base), canonicalDir(missing));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('legacy cleanup only touches a plist that belongs to this profile', async () => {
  const os2 = await import('node:os');
  const { plistBelongsTo, plistMentionsDir, legacyLabels, plist } = await import('../src/client/launchd.js');
  const home = os2.tmpdir();
  const trial = { HOME: home, REDNOTE_USER_DATA: path.join(home, 'rednote-trial') } as NodeJS.ProcessEnv;
  const other = { HOME: home, REDNOTE_USER_DATA: path.join(home, 'other-trial') } as NodeJS.ProcessEnv;
  // Nothing on disk: not ours, so a colliding hash can never boot out a stranger.
  assert.equal(plistBelongsTo(legacyLabels('resident', trial)[0]!, trial), false);
  const xml = plist('resident', trial);
  assert.equal(plistMentionsDir(xml, trial), true);
  assert.equal(plistMentionsDir(xml, other), false);
  // A plist from another profile (or a hand-edited one) is never claimed.
  assert.equal(plistMentionsDir('<plist><dict><key>Label</key><string>x</string></dict></plist>', trial), false);
  // The everyday profile is identified by its log paths, which sit in its own data dir.
  const everyday = { HOME: home } as NodeJS.ProcessEnv;
  assert.equal(plistMentionsDir(plist('resident', everyday), everyday), true);
  assert.equal(plistMentionsDir(plist('resident', everyday), trial), false);
});
