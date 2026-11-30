import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { jsLiteralToJson, extractInitialState } from '../src/core/jsliteral.js';
import { parseCount, parseSearchNotes, parseUserPosted, parseNoteDetailHtml, parseComments, parseNoteUrl, searchUrl, httpsUpgrade } from '../src/core/parse.js';
import { noteFileName, renderNote, sanitizeSegment, srtToText, cleanDesc, isoShanghai } from '../src/core/render.js';

const FX = path.resolve('tests/fixtures/xhs');
const read = (f: string) => fs.readFileSync(path.join(FX, f), 'utf8');
const json = (f: string) => JSON.parse(read(f));

test('jsLiteralToJson handles undefined, Map/Set, single quotes, numbers', () => {
  const src = `{"a":undefined,"b":new Map([]),"c":new Set([["x",1]]),"d":'it\\'s "q"',"e":-1.5e3,"f":NaN,"g":-Infinity,"h":"undefined (in string)","i":[undefined,true,null]}`;
  const v = JSON.parse(jsLiteralToJson(src));
  assert.deepEqual(v, { a: null, b: { __map__: [] }, c: { __set__: [['x', 1]] }, d: `it's "q"`, e: -1500, f: null, g: null, h: 'undefined (in string)', i: [null, true, null] });
});

test('jsLiteralToJson rejects executable-looking input', () => {
  assert.throws(() => jsLiteralToJson('{"a":alert(1)}'), /unexpected identifier/);
  assert.throws(() => jsLiteralToJson('{"a":`x`}'), /template/);
  assert.throws(() => jsLiteralToJson('{"a":"x)"})'), /unbalanced/);
});

test('extractInitialState parses all detail fixtures', () => {
  for (const f of ['note_detail.normal.html', 'note_detail.video_subtitled.html', 'note_detail.video_novoice.html', 'explore.html']) {
    const s = extractInitialState(read(f)) as any;
    assert.ok(s.note, f);
  }
});

test('parseCount', () => {
  assert.equal(parseCount('1490'), 1490);
  assert.equal(parseCount('1.2万'), 12000);
  assert.equal(parseCount('10万+'), 100000);
  assert.equal(parseCount(''), 0);
  assert.equal(parseCount(undefined), 0);
});

test('parseSearchNotes gives full metrics for every item', () => {
  const { items, hasMore } = parseSearchNotes(json('search_notes.page1.json'));
  assert.ok(items.length >= 20);
  assert.equal(hasMore, true);
  for (const it of items) {
    assert.match(it.noteId, /^[0-9a-f]{24}$/);
    assert.ok(it.xsecToken);
    for (const k of ['likes', 'collects', 'comments', 'shares'] as const) assert.equal(typeof it.metrics[k], 'number', `${it.noteId} ${k}`);
  }
  assert.deepEqual(parseSearchNotes(json('search_notes.empty.json')), { items: [], hasMore: false });
});

test('parseUserPosted gives likes and cursor', () => {
  const p = parseUserPosted(json('user_posted.page1.json'));
  assert.equal(p.items.length, 30);
  assert.equal(p.hasMore, true);
  assert.ok(p.cursor);
  assert.equal(typeof p.items[0].metrics.likes, 'number');
  assert.equal(p.items[0].metrics.comments, undefined);
  assert.equal(parseUserPosted(json('user_posted.last.json')).hasMore, false);
});

test('parseNoteDetailHtml: image note', () => {
  const n = parseNoteDetailHtml(read('note_detail.normal.html'));
  assert.equal(n.noteId, '26c5d194e24b4e92722e63bb');
  assert.equal(n.type, 'normal');
  assert.equal(n.images.length, 4);
  assert.equal(n.ipLocation, '上海');
  assert.equal(n.metrics.likes, 47);
  assert.ok(n.tags.includes('上海露营'));
  assert.equal(n.video, null);
});

test('parseNoteDetailHtml: video with platform subtitles', () => {
  const n = parseNoteDetailHtml(read('note_detail.video_subtitled.html'));
  assert.equal(n.type, 'video');
  assert.ok(n.video!.url.includes('xhscdn.com'));
  assert.equal(n.video!.hasHumanVoice, true);
  assert.ok(n.video!.subtitles.some(s => s.language === 'zh-CN'));
  assert.ok(n.video!.durationSec > 100);
});

test('parseNoteDetailHtml: video without voice', () => {
  const n = parseNoteDetailHtml(read('note_detail.video_novoice.html'));
  assert.equal(n.video!.hasHumanVoice, false);
  assert.equal(n.video!.subtitles.length, 0);
});

test('parseComments', () => {
  const c = parseComments(json('comment_page.json'));
  assert.ok(c.comments.length > 0);
  assert.ok(c.comments[0].content);
});

test('parseNoteUrl', () => {
  assert.deepEqual(parseNoteUrl('https://www.xiaohongshu.com/explore/26c5d194e24b4e92722e63bb?xsec_token=AB%3D&xsec_source=pc_search'), { noteId: '26c5d194e24b4e92722e63bb', xsecToken: 'AB=', xsecSource: 'pc_search' });
  assert.equal(parseNoteUrl('https://example.com/explore/26c5d194e24b4e92722e63bb'), null);
});

test('file names are sanitized and stable', () => {
  assert.equal(sanitizeSegment('上海/周末:露营🌿#好[去处]  '), '上海_周末_露营_好_去处');
  const n = parseNoteDetailHtml(read('note_detail.normal.html'));
  assert.equal(noteFileName(n), '2026-10-11-示例标题30-26c5d194e24b4e92722e63bb.md');
  const v = parseNoteDetailHtml(read('note_detail.video_subtitled.html'));
  assert.match(noteFileName({ ...v, title: '' }), /^\d{4}-\d{2}-\d{2}-.+-3e68d42c861ecb76b80ef421\.md$/);
});

test('renderNote produces frontmatter + body', () => {
  const n = parseNoteDetailHtml(read('note_detail.normal.html'));
  const md = renderNote(n, { tasks: ['manual'], fetchedAt: Date.UTC(2026, 9, 21, 2, 0, 0) });
  assert.match(md, /^---\nsource: xiaohongshu\nnote_id: "26c5d194e24b4e92722e63bb"/);
  assert.match(md, /likes: 47/);
  assert.match(md, /tasks: \["manual"\]/);
  assert.match(md, /fetched_at: 2026-10-21T10:00:00\+08:00/);
  assert.match(md, /\n## 图片\n\n!\[\]\(http/);
  assert.ok(!md.includes('[话题]'));
});

test('helpers', () => {
  assert.equal(cleanDesc('a #露营[话题]# b [失望R]'), 'a #露营 b [失望]');
  assert.equal(isoShanghai(Date.UTC(2026, 0, 1, 16, 0, 0)), '2026-01-02T00:00:00+08:00');
  const t = srtToText(read('subtitle.zh-CN.srt'));
  assert.ok(t.startsWith('示例字幕414\n'));
  assert.ok(!t.includes('-->'));
});

test('fixtures carry no logged-in account identity', () => {
  for (const f of fs.readdirSync(FX).filter(f => f.endsWith('.html'))) {
    const s = extractInitialState(read(f)) as any;
    const u = s.user?.userInfo ?? {};
    if (u.user_id || u.userId) {
      assert.match(String(u.user_id ?? u.userId), /^0+$/, `${f} user_id`);
      assert.equal(u.nickname, 'SELF', `${f} nickname`);
      assert.match(String(u.red_id ?? '0'), /^0+$/, `${f} red_id`);
      assert.ok(!u.xsec_token || /REDACTED/.test(u.xsec_token), `${f} self token`);
    }
  }
});

test('jsLiteralToJson is linear on large input', () => {
  const big = '{"a":[' + Array.from({ length: 50000 }, () => 'true,undefined,"x"').join(',') + ']}';
  const t = Date.now();
  JSON.parse(jsLiteralToJson(big));
  assert.ok(Date.now() - t < 1500, `took ${Date.now() - t}ms`);
});

// The shared send-email tool refuses to send without --as, so a missing attribution would silently
// turn every pause notification into nothing.
test('pause notifications always name the caller', async () => {
  const { notifyArgs, NOTIFY_CALLER } = await import('../src/core/notify.js');
  assert.deepEqual(notifyArgs('主题', '正文'), ['--as', NOTIFY_CALLER, '主题', '正文']);
  assert.deepEqual(notifyArgs('主题', '正文', 'a@b.c'), ['--as', NOTIFY_CALLER, '--to', 'a@b.c', '主题', '正文']);
  // An empty recipient must not become a stray --to with an empty value.
  assert.deepEqual(notifyArgs('s', 'b', ''), ['--as', NOTIFY_CALLER, 's', 'b']);
  assert.equal(NOTIFY_CALLER, 'Rednote Scout');
});

// The tool moved out of Claude Code's folder; an old settings.json must follow the move instead of
// pointing at a path that no longer exists (which would silently disable pause notifications).
test('a settings file pointing at the retired email tool follows the move', async () => {
  const fs = await import('node:fs');
  const os2 = await import('node:os');
  const { defaultSettings, loadSettings } = await import('../src/core/settings.js');
  const dir = fs.mkdtempSync(path.join(os2.tmpdir(), 'rn-settings-'));
  try {
    const legacy = path.join(os2.homedir(), '.claude', 'tools', 'send_email.sh');
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ ...defaultSettings('/repo'), sendEmailTool: legacy }));
    const s = loadSettings(dir, '/repo');
    assert.equal(s.sendEmailTool, defaultSettings('/repo').sendEmailTool);
    assert.equal(s.sendEmailTool, ''); // no notifier unless configured
    // A deliberate custom path is never rewritten.
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ ...defaultSettings('/repo'), sendEmailTool: '/opt/mailer' }));
    assert.equal(loadSettings(dir, '/repo').sendEmailTool, '/opt/mailer');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('searchUrl: https, canonical trailing slash, keyword encoded', () => {
  const u = new URL(searchUrl('a&b 露营'));
  assert.equal(u.origin, 'https://www.xiaohongshu.com');
  assert.equal(u.pathname, '/search_result/');
  assert.equal(u.searchParams.get('keyword'), 'a&b 露营');
  assert.equal(u.searchParams.get('source'), 'web_explore_feature');
});

test('httpsUpgrade: only plain-http site URLs, path and query kept', () => {
  assert.equal(httpsUpgrade('http://www.xiaohongshu.com/search_result/?keyword=a%26b&x=1'), 'https://www.xiaohongshu.com/search_result/?keyword=a%26b&x=1');
  assert.equal(httpsUpgrade('http://xiaohongshu.com:80/explore'), 'https://xiaohongshu.com/explore');
  assert.equal(httpsUpgrade('http://edith.xiaohongshu.com:8080/api'), 'https://edith.xiaohongshu.com/api');
  assert.equal(httpsUpgrade('https://www.xiaohongshu.com/'), null);
  assert.equal(httpsUpgrade('http://xiaohongshu.com.evil.example/'), null);
  assert.equal(httpsUpgrade('http://notxiaohongshu.com/'), null);
  assert.equal(httpsUpgrade('not a url'), null);
});

test('URLs lose their query and fragment before text leaves the app', async () => {
  const { redactUrls } = await import('../src/core/redact.js');
  assert.equal(
    redactUrls("Failed to load URL: https://www.xiaohongshu.com/search_result/?keyword=FDE&source=x with error: ERR_CONNECTION_CLOSED"),
    'Failed to load URL: https://www.xiaohongshu.com/search_result/?… with error: ERR_CONNECTION_CLOSED',
  );
  assert.equal(redactUrls("loading 'https://www.xiaohongshu.com/explore/6aa7?xsec_token=AB%3D#c'"), "loading 'https://www.xiaohongshu.com/explore/6aa7?…'");
  assert.equal(redactUrls('no url here; https://example.com/path stays'), 'no url here; https://example.com/path stays');
});

test('warnings are redacted before Node prints them', async () => {
  const { installWarningRedaction } = await import('../src/main/warnings.js');
  const seen: unknown[] = [];
  const fake = { emitWarning: (w: unknown) => void seen.push(w) } as unknown as NodeJS.Process;
  installWarningRedaction(fake);
  fake.emitWarning('electron: Failed to load URL: https://x.com/a?keyword=SECRET with error: E');
  fake.emitWarning(new Error('see https://x.com/b?token=SECRET'));
  assert.equal(seen[0], 'electron: Failed to load URL: https://x.com/a?… with error: E');
  assert.equal((seen[1] as Error).message, 'see https://x.com/b?…');
  assert.doesNotMatch(JSON.stringify(seen.map(String)), /SECRET/);
});

test('the app starts from a source checkout through Electron, from a bundle through its own executable', async () => {
  const { appCommand } = await import('../src/client/app-command.js');
  assert.deepEqual(appCommand('/Users/x/GitHub/rednote-scout'), { command: '/Users/x/GitHub/rednote-scout/node_modules/.bin/electron', args: ['/Users/x/GitHub/rednote-scout'], packaged: false });
  assert.deepEqual(appCommand('/Applications/Rednote Scout.app/Contents/Resources/app'), {
    command: '/Applications/Rednote Scout.app/Contents/MacOS/Rednote Scout',
    args: [],
    packaged: true,
  });
});
