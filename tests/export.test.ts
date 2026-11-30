import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Store } from '../src/core/db.js';
import { Vault, patchFrontmatter } from '../src/core/vault.js';
import { Exporter, intentDropRefusal } from '../src/core/exporter.js';
import { parseNoteDetailHtml } from '../src/core/parse.js';

const FX = path.resolve('tests/fixtures/xhs');
const note = () => parseNoteDetailHtml(fs.readFileSync(path.join(FX, 'note_detail.normal.html'), 'utf8'));

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rednote-test-'));
  const vault = new Vault(path.join(dir, 'vault'));
  await vault.ensure();
  const store = new Store(path.join(dir, 'app.db'));
  let t = Date.UTC(2026, 9, 21, 2, 0, 0);
  const exporter = new Exporter(store, vault, () => (t += 60_000));
  return { dir, vault, store, exporter };
}

test('first export creates a file in the task folder and records it', async () => {
  const { vault, store, exporter } = await setup();
  const r = exporter.export(note(), '露营/装备');
  assert.equal(r.kind, 'created');
  assert.ok(r.path.startsWith('raw/xhs/露营_装备/'));
  const md = vault.read(r.path)!;
  assert.match(md, /tasks: \["露营\/装备"\]/);
  assert.equal(store.getNote('26c5d194e24b4e92722e63bb')!.path, r.path);
});

test('second export from another task refreshes frontmatter only and keeps the file in place', async () => {
  const { vault, store, exporter } = await setup();
  const first = exporter.export(note(), 'manual');
  const n2 = note();
  n2.metrics.likes = 999;
  const r = exporter.export(n2, '露营');
  assert.equal(r.kind, 'refreshed');
  assert.equal(r.path, first.path);
  const md = vault.read(r.path)!;
  assert.match(md, /likes: 999/);
  assert.match(md, /tasks: \["manual", "露营"\]/);
  assert.ok(md.includes('# 示例标题30'));
  assert.ok(!md.includes('content_changed'));
  const snaps = store.db.prepare('SELECT COUNT(*) c FROM metrics_snapshots').get() as { c: number };
  assert.equal(snaps.c, 2);
});

test('refresh task selection includes tagged exports, not token-only rows or similar task names', async () => {
  const { store, exporter } = await setup();
  const task = store.createTask({ name: '露营', type: 'keyword', target: '露营' });
  assert.equal(store.getTaskByName('露营')?.id, task.id);
  exporter.export(note(), 'manual');
  const id = note().noteId;
  store.addTask(id, '露营');
  store.rememberToken('b'.repeat(24), 'token', 'pc_search');
  store.addTask('b'.repeat(24), '露营');
  store.recordExport({ noteId: 'c'.repeat(24), path: 'raw/xhs/other/c.md', task: '露营装备', contentHash: 'x', fetchedAt: 1 });
  store.recordExport({ noteId: 'd'.repeat(24), path: 'raw/xhs/other/d.md', task: '露营', contentHash: 'x', fetchedAt: 1 });
  assert.deepEqual(store.exportedNoteIdsForTask('露营'), [id, 'd'.repeat(24)].sort());
  assert.deepEqual(store.exportedNoteIdsForTask('露营装备'), ['c'.repeat(24)]);
});

test('new export refuses to overwrite an occupied target', async () => {
  const { vault, exporter } = await setup();
  const { noteFileName } = await import('../src/core/render.js');
  const rel = vault.relFor('manual', noteFileName(note()));
  vault.write(rel, 'user data');
  assert.throws(() => exporter.export(note(), 'manual'), /EEXIST/);
  assert.equal(vault.read(rel), 'user data');
});

test('stored path with another note id is never overwritten', async () => {
  const { vault, exporter } = await setup();
  const r = exporter.export(note(), 'manual');
  vault.write(r.path, '---\nnote_id: "aaaaaaaaaaaaaaaaaaaaaaaa"\n---\nuser data\n');
  assert.throws(() => exporter.export(note(), 'manual'), /identity conflict/);
  assert.match(vault.read(r.path)!, /user data/);
});

test('changed content is flagged but body is not rewritten', async () => {
  const { vault, exporter } = await setup();
  const first = exporter.export(note(), 'manual');
  const n2 = note();
  n2.desc = 'edited by author';
  exporter.export(n2, 'manual');
  const md = vault.read(first.path)!;
  assert.match(md, /content_changed: true/);
  assert.ok(!md.includes('edited by author'));
});

test('markUnavailable sets status without touching body', async () => {
  const { vault, exporter, store } = await setup();
  const r = exporter.export(note(), 'manual');
  exporter.markUnavailable('26c5d194e24b4e92722e63bb', 'deleted');
  const md = vault.read(r.path)!;
  assert.match(md, /status: deleted/);
  assert.match(md, /status_checked_at: /);
  assert.equal(store.getNote('26c5d194e24b4e92722e63bb')!.status, 'deleted');
});

test('commitRaw commits raw/ only, leaving staged wiki/ edits alone', async () => {
  const { vault, exporter } = await setup();
  exporter.export(note(), 'manual');
  fs.writeFileSync(vault.abs('wiki/page.md'), 'llm edit');
  execFileSync('git', ['add', 'wiki/page.md'], { cwd: vault.root });
  assert.equal(await vault.commitRaw('export'), true);
  const files = execFileSync('git', ['show', '--name-only', '--format=', 'HEAD'], { cwd: vault.root, encoding: 'utf8' });
  assert.ok(files.includes('raw/xhs/manual/'));
  assert.ok(!files.includes('wiki/page.md'));
  const staged = execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: vault.root, encoding: 'utf8' });
  assert.ok(staged.includes('wiki/page.md'));
  assert.equal(await vault.commitRaw('noop'), false);
});

test('patchFrontmatter replaces and appends keys', () => {
  const md = '---\na: 1\nb: 2\n---\nbody\n';
  assert.equal(patchFrontmatter(md, { b: '3', c: '4' }), '---\na: 1\nb: 3\nc: 4\n---\nbody\n');
});

test('store migrations are idempotent', async () => {
  const { dir } = await setup();
  const s1 = new Store(path.join(dir, 'x.db'));
  s1.close();
  const s2 = new Store(path.join(dir, 'x.db'));
  const v = s2.db.prepare('PRAGMA user_version').get() as { user_version: number };
  assert.equal(v.user_version, 10);
});

// A database left at user_version 4 by an older build: suspended rows already had slot_date,
// so the legacy flag must not swallow them (they can still resume their original slot).
test('migration keeps suspended rows that already carry a slot date out of legacy', async () => {
  const { dir } = await setup();
  const file = path.join(dir, 'v4.db');
  const seed = new Store(file);
  const t = seed.createTask({ name: 'old', type: 'url_list', target: 'x' });
  const run = seed.startRun(t.id, '2026-10-20');
  const bare = seed.startRun(t.id);
  seed.db.prepare("UPDATE task_runs SET status = 'paused', exported = 2 WHERE id = ?").run(run);
  seed.db.prepare("UPDATE task_runs SET status = 'paused', exported = 1 WHERE id = ?").run(bare);
  seed.db.prepare('ALTER TABLE task_runs DROP COLUMN legacy').run();
  seed.db.prepare('ALTER TABLE export_intents DROP COLUMN written').run();
  seed.db.prepare('DROP TABLE export_events').run();
  seed.db.prepare('PRAGMA user_version = 4').run();
  seed.close();

  const fresh = new Store(file);
  const rows = (fresh.db.prepare('SELECT id, legacy FROM task_runs ORDER BY id').all() as { id: number; legacy: number }[]).map(r => ({ ...r }));
  assert.deepEqual(rows, [{ id: run, legacy: 0 }, { id: bare, legacy: 1 }]);
  assert.equal(fresh.pendingSlot(t.id), '2026-10-20');
  // The repair pass fixes databases where an earlier build flagged everything.
  fresh.db.prepare('UPDATE task_runs SET legacy = 1 WHERE id = ?').run(run);
  fresh.db.prepare('ALTER TABLE export_intents DROP COLUMN written').run();
  fresh.db.prepare('DROP TABLE export_events').run();
  fresh.db.prepare('PRAGMA user_version = 5').run();
  fresh.close();
  const repaired = new Store(file);
  assert.equal((repaired.db.prepare('SELECT legacy FROM task_runs WHERE id = ?').get(run) as { legacy: number }).legacy, 0);
  repaired.close();
});

import { makeTranscript, looksLikeNoSpeech } from '../src/core/transcript.js';

test('transcript prefers platform subtitles, then no_speech, then length cap, then whisper', async () => {
  const srt = fs.readFileSync(path.join(FX, 'subtitle.zh-CN.srt'));
  const calls: string[] = [];
  const deps = {
    fetchMedia: async (u: string) => { calls.push(u); return u.endsWith('.srt') ? srt : Buffer.from('mp4'); },
    whisper: async () => '大家好，今天我们去露营，带了很多装备。',
    maxMinutes: 30,
    whisperModel: 'mlx-community/whisper-large-v3-turbo',
  };
  const base = { url: 'https://v/x.mp4', durationSec: 60, hasHumanVoice: true, subtitles: [] as { language: string; url: string }[] };
  const sub = await makeTranscript({ ...base, subtitles: [{ language: 'en-US', url: 'https://s/en.srt' }, { language: 'zh-CN', url: 'https://s/zh.srt' }] }, deps);
  assert.equal(sub.source, 'platform_subtitle');
  assert.ok(sub.text.startsWith('示例字幕414'));
  assert.equal(calls.at(-1), 'https://s/zh.srt');
  assert.equal((await makeTranscript({ ...base, hasHumanVoice: false }, deps)).source, 'no_speech');
  assert.equal((await makeTranscript({ ...base, durationSec: 3600 }, deps)).source, 'skipped_too_long');
  const w = await makeTranscript(base, deps);
  assert.deepEqual([w.source, w.model], ['whisper', 'whisper-large-v3-turbo']);
});

test('looksLikeNoSpeech', () => {
  assert.equal(looksLikeNoSpeech('', 30), true);
  assert.equal(looksLikeNoSpeech('谢谢观看', 60), true);
  assert.equal(looksLikeNoSpeech('啊。啊。啊。啊。啊。啊。啊。啊。', 60), true);
  assert.equal(looksLikeNoSpeech('今天带大家看看这个露营地，环境非常好。', 60), false);
});

test('review fixes: moved file is found again, not duplicated; tasks history kept', async () => {
  const { vault, store, exporter } = await setup();
  const r = exporter.export(note(), 'a');
  const moved = 'raw/xhs/elsewhere/renamed-26c5d194e24b4e92722e63bb.md';
  fs.mkdirSync(path.dirname(vault.abs(moved)), { recursive: true });
  fs.renameSync(vault.abs(r.path), vault.abs(moved));
  const r2 = exporter.export(note(), 'b');
  assert.equal(r2.kind, 'refreshed');
  assert.equal(r2.path, moved);
  assert.equal(store.getNote('26c5d194e24b4e92722e63bb')!.path, moved);
  assert.match(vault.read(moved)!, /tasks: \["a", "b"\]/);
});

test('review fixes: patchFrontmatter drops Obsidian block-list continuation lines', () => {
  const md = '---\ntasks:\n  - a\n  - b\nlikes: 1\n---\nbody\n';
  assert.equal(patchFrontmatter(md, { tasks: '["a", "b", "c"]' }), '---\ntasks: ["a", "b", "c"]\nlikes: 1\n---\nbody\n');
});

test('review fixes: control characters are escaped in YAML and stripped from file names', async () => {
  const { renderNote, noteFileName } = await import('../src/core/render.js');
  const n = note();
  n.title = 'a\u0085b c\u007f\u0000d';
  const md = renderNote(n, { tasks: ['t'], fetchedAt: 0 });
  assert.match(md, /title: "a\\u0085b\\u2028c\\u007f\\u0000d"/);
  assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(noteFileName(n)));
  n.title = '🌿🌿';
  assert.ok(noteFileName(n).includes('示例正文212'));
});

test('review fixes: extractInitialState tolerates a following statement', async () => {
  const { extractInitialState } = await import('../src/core/jsliteral.js');
  const html = '<script>var x = window.__INITIAL_STATE__ && 1;</script><script>window.__INITIAL_STATE__={"a":{"b":"}"}};window.Y=1</script>';
  assert.deepEqual(extractInitialState(html), { a: { b: '}' } });
});

test('recovery finds a file the user renamed or moved to another folder', async () => {
  const { dir, vault, store, exporter } = await setup();
  const n = note();
  const created = exporter.export(n, '露营');
  const rel = 'raw/xhs/camping/renamed-me.md';
  fs.mkdirSync(path.join(dir, 'vault', path.dirname(rel)), { recursive: true });
  fs.renameSync(path.join(dir, 'vault', created.path), path.join(dir, 'vault', rel));
  // Same file name, different folder: found by the id in the name.
  assert.equal(vault.findByNoteId(n.noteId), rel);
  // Renamed without the id: found by the note_id in its frontmatter instead.
  const moved = path.join('raw', 'xhs', 'notes-archive', 'anything.md');
  fs.mkdirSync(path.join(dir, 'vault', path.dirname(moved)), { recursive: true });
  fs.renameSync(path.join(dir, 'vault', rel), path.join(dir, 'vault', moved));
  assert.equal(vault.findByNoteId(n.noteId), moved);
  // A wiki page mentioning the id is never mistaken for the crawler's own file.
  fs.writeFileSync(path.join(dir, 'vault', 'wiki', 'page.md'), `---\nnote_id: ${n.noteId}\n---\n`);
  fs.rmSync(path.join(dir, 'vault', moved));
  assert.equal(vault.findByNoteId(n.noteId), null);
  void store;
});

test('dropping a pending export intent is refused when it would hide a real export', () => {
  assert.match(intentDropRefusal(undefined, null, false)!, /no pending/);
  assert.match(intentDropRefusal({ written: 0 }, 'raw/xhs/a.md', false)!, /仍能找到/);
  assert.match(intentDropRefusal({ written: 1 }, null, false)!, /--force/);
  assert.equal(intentDropRefusal({ written: 1 }, null, true), null);
  assert.equal(intentDropRefusal({ written: 0 }, null, false), null);
});

// A database from a build between migrations 8 and 9: export_events exists but has no `estimated`
// column and was never backfilled. The report must not lose exports the notes table knows about;
// those rows are marked estimated because one note row cannot count repeated exports.
test('migration backfills past exports and marks them estimated', async () => {
  const { dir } = await setup();
  const file = path.join(dir, 'v7.db');
  const s1 = new Store(file);
  s1.recordExport({ noteId: 'c'.repeat(24), path: 'raw/xhs/c.md', task: '露营', contentHash: 'h', fetchedAt: Date.UTC(2026, 9, 20, 2) });
  // A v8-era row must keep counting as a real export; an empty one gets backfilled as estimated.
  s1.db.exec('ALTER TABLE export_events DROP COLUMN estimated; PRAGMA user_version = 8;');
  s1.db.exec('DELETE FROM export_events;');
  s1.close();
  const s2 = new Store(file);
  const report = s2.runsReport(7, Date.UTC(2026, 9, 22, 4));
  assert.equal(report.exports.length, 1);
  assert.equal(report.exports[0].date, '2026-10-20');
  assert.equal(report.exports[0].confirmed, 0);
  assert.equal(report.exports[0].estimated, 1);
  // A future-dated row is outside the window instead of inflating the report.
  assert.equal(s2.runsReport(7, Date.UTC(2026, 8, 1)).exports.length, 0);
  s2.close();
});

// A v8-era row is a real export: the added column defaults to 0, and the backfill must not run once
// the table already has rows, or every past export would be counted twice.
test('migration keeps existing export rows and does not backfill over them', async () => {
  const { dir } = await setup();
  const file = path.join(dir, 'v8b.db');
  const s1 = new Store(file);
  s1.recordExport({ noteId: 'd'.repeat(24), path: 'raw/xhs/d.md', task: '露营', contentHash: 'h', fetchedAt: Date.UTC(2026, 9, 21, 2) });
  s1.db.exec('ALTER TABLE export_events DROP COLUMN estimated; PRAGMA user_version = 8;');
  s1.close();
  const s2 = new Store(file);
  const report = s2.runsReport(7, Date.UTC(2026, 9, 22, 4));
  assert.equal(report.exports.length, 1);
  assert.equal(report.exports[0].confirmed, 1);
  assert.equal(report.exports[0].estimated, 0);
  s2.close();
});
