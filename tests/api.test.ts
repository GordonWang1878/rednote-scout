import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { startApi, loadToken, HttpError } from '../src/main/api.js';

function req(port: number, opts: { method?: string; path: string; headers?: Record<string, string>; body?: unknown }) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method: opts.method ?? 'GET', path: opts.path, headers: { 'content-type': 'application/json', ...opts.headers } }, res => {
      let d = '';
      res.on('data', c => (d += c));
      res.on('end', () => resolve({ status: res.statusCode!, body: d ? JSON.parse(d) : null }));
    });
    r.on('error', reject);
    if (opts.body !== undefined) r.write(JSON.stringify(opts.body));
    r.end();
  });
}

test('api: token, host and origin checks; job flow', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rednote-api-'));
  const token = loadToken(dir);
  assert.equal((fs.statSync(path.join(dir, 'token')).mode & 0o777), 0o600);
  assert.equal(loadToken(dir), token);
  const jobs = new Map<number, any>();
  const dropped = new Set<string>();
  let n = 0;
  let refreshBody: any;
  let pauseKind = 'timeout';
  const { server, port } = await startApi(
    {
      status: () => ({ ok: true }),
      search: async b => ({ keyword: b.keyword }),
      fetch: async () => ({ fetched: true }),
      refreshTaskExists: name => name === '露营',
      refresh: async body => (refreshBody = body, { refreshed: [] }),
      tasks: { list: () => [], create: b => b, update: (id, b) => ({ id, ...b }), remove: () => {}, run: () => {} },
      jobs: {
        create: (kind, _p, run) => {
          const id = ++n;
          jobs.set(id, { id, kind, status: 'queued' });
          const done = run().then(r => void jobs.set(id, { id, kind, status: 'done', result: r }));
          return { id, done };
        },
        get: id => jobs.get(id),
      },
      intents: {
        list: () => ({ intents: [...dropped].map(id => ({ note_id: id, path: `raw/xhs/manual/${id}.md`, run_id: 1, written: 0 })) }),
        drop: (id: string) => void dropped.add(id),
      },
      runs: days => ({ runs: [{ id: 1, task_name: '露营', slot_date: '2026-10-21', status: 'ok', exported: 2, skipped: 0, filtered: 0, failed: 0 }], quota: [{ date: '2026-10-21', detail_count: 3, list_count: 1 }], days }),
      resume: () => {
        if (pauseKind === 'captcha') throw new HttpError(403, 'needs a person');
        return { resumed: true, kind: pauseKind };
      },
    },
    { dataDir: dir, port: 0, token },
  );
  const auth = { authorization: `Bearer ${token}` };
  assert.equal(Number(fs.readFileSync(path.join(dir, 'port'), 'utf8')), port);
  assert.equal((await req(port, { path: '/status' })).status, 401);
  assert.equal((await req(port, { path: '/status', headers: { authorization: 'Bearer nope' } })).status, 401);
  assert.equal((await req(port, { path: '/status', headers: { ...auth, host: 'evil.example:80' } })).status, 421);
  assert.equal((await req(port, { path: '/status', headers: { ...auth, origin: 'https://evil.example' } })).status, 403);
  assert.deepEqual((await req(port, { path: '/status', headers: auth })).body, { ok: true });
  // Remote resume: allowed for the kinds that need nobody, refused (403) for the ones that need a person.
  assert.deepEqual((await req(port, { method: 'POST', path: '/resume', headers: auth })).body, { resumed: true, kind: 'timeout' });
  pauseKind = 'captcha';
  assert.equal((await req(port, { method: 'POST', path: '/resume', headers: auth })).status, 403);
  assert.equal((await req(port, { method: 'POST', path: '/resume' })).status, 401);
  const queued = await req(port, { method: 'POST', path: '/search', headers: auth, body: { keyword: '露营' } });
  assert.equal(queued.status, 202);
  await new Promise(r => setTimeout(r, 20));
  assert.deepEqual((await req(port, { path: `/jobs/${queued.body.job_id}`, headers: auth })).body.result, { keyword: '露营' });
  const waited = await req(port, { method: 'POST', path: '/fetch?wait=true&timeout=5', headers: auth, body: { url: 'x' } });
  assert.deepEqual(waited.body.result, { fetched: true });
  // Bad input fails before a job is queued; a junk timeout falls back to the default instead of NaN.
  const before = n;
  assert.equal((await req(port, { method: 'POST', path: '/search', headers: auth, body: {} })).status, 400);
  assert.equal((await req(port, { method: 'POST', path: '/fetch', headers: auth, body: {} })).status, 400);
  assert.equal((await req(port, { method: 'POST', path: '/refresh', headers: auth, body: { note_ids: [] } })).status, 400);
  assert.equal((await req(port, { method: 'POST', path: '/refresh', headers: auth, body: { task: 'missing' } })).status, 404);
  assert.equal((await req(port, { method: 'POST', path: '/refresh', headers: auth, body: { task: '露营', note_ids: ['a'.repeat(24)] } })).status, 400);
  assert.equal((await req(port, { method: 'POST', path: '/refresh', headers: auth, body: { note_ids: ['invalid'] } })).status, 400);
  assert.equal((await req(port, { method: 'POST', path: '/refresh', headers: auth, body: { note_ids: Array(51).fill('a'.repeat(24)) } })).status, 400);
  assert.equal(n, before);
  const taskRefresh = await req(port, { method: 'POST', path: '/refresh?wait=true', headers: auth, body: { task: '露营' } });
  assert.equal(taskRefresh.body.status, 'done');
  assert.deepEqual(refreshBody, { task: '露营' });
  const idsRefresh = await req(port, { method: 'POST', path: '/refresh?wait=true', headers: auth, body: { note_ids: ['a'.repeat(24)] } });
  assert.equal(idsRefresh.body.status, 'done');
  assert.deepEqual(refreshBody, { note_ids: ['a'.repeat(24)] });
  const junk = await req(port, { method: 'POST', path: '/fetch?wait=true&timeout=abc', headers: auth, body: { url: 'x' } });
  assert.equal(junk.body.status, 'done');
  assert.equal((await req(port, { path: '/nope', headers: auth })).status, 404);
  // Crash-recovery intents are readable and can be dropped explicitly by an operator.
  const noteId = 'b'.repeat(24);
  assert.deepEqual((await req(port, { path: '/intents', headers: auth })).body, { intents: [] });
  assert.equal((await req(port, { method: 'POST', path: '/intents/drop', headers: auth, body: {} })).status, 400);
  assert.equal((await req(port, { method: 'POST', path: '/intents/drop', headers: auth, body: { note_id: 'junk' } })).status, 400);
  assert.deepEqual((await req(port, { method: 'POST', path: '/intents/drop', headers: auth, body: { note_id: noteId } })).body, { dropped: noteId });
  assert.equal((await req(port, { path: '/intents', headers: auth })).body.intents[0].note_id, noteId);
  // Acceptance evidence: recent runs with the quota spent on each day.
  const runs = await req(port, { path: '/runs?days=3', headers: auth });
  assert.equal(runs.body.days, 3);
  assert.equal(runs.body.runs[0].status, 'ok');
  assert.equal(runs.body.quota[0].detail_count, 3);
  assert.equal((await req(port, { path: '/runs?days=0', headers: auth })).status, 400);
  assert.equal((await req(port, { path: '/runs?days=365', headers: auth })).status, 400);
  server.close();
});
