// Local HTTP API (spec §9): 127.0.0.1 only, bearer token, Host check against DNS rebinding,
// no CORS and any request carrying Origin rejected. Long work runs as jobs on the serial queue.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';

export interface ApiHandlers {
  search(body: any): Promise<unknown>;
  fetch(body: any): Promise<unknown>;
  refresh(body: any): Promise<unknown>;
  refreshTaskExists(name: string): boolean;
  status(): unknown;
  tasks: {
    list(): unknown;
    create(body: any): unknown;
    update(id: number, body: any): unknown;
    remove(id: number): void;
    run(id: number): void;
  };
  jobs: {
    /** Queues a job; `done` settles after its final status is persisted. */
    create(kind: string, payload: unknown, run: () => Promise<unknown>): { id: number; done: Promise<unknown> };
    get(id: number): unknown;
  };
  /** Pending crash-recovery export intents; `drop` is the explicit operator override. */
  intents: {
    list(): unknown;
    drop(noteId: string, force: boolean): void;
  };
  /** Recent runs plus per-day quota usage: the evidence an unattended night is judged by. */
  runs(days: number): unknown;
  /** Clears a network/timeout-type pause (403 for kinds that need a person in the app window). */
  resume(): unknown;
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

/** Reads or creates the API token (0600) and returns it. */
export function loadToken(dataDir: string): string {
  const file = path.join(dataDir, 'token');
  try {
    const t = fs.readFileSync(file, 'utf8').trim();
    if (t.length >= 32) return t;
  } catch {}
  const t = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, t, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return t;
}

function readBody(req: http.IncomingMessage, limit = 1024 * 1024): Promise<any> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new HttpError(413, 'body too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new HttpError(400, 'invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

export async function startApi(h: ApiHandlers, opts: { dataDir: string; port: number; token: string }) {
  const tokenBuf = Buffer.from(opts.token);
  let boundPort = 0;

  const server = http.createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.headers.host !== `127.0.0.1:${boundPort}` && req.headers.host !== `localhost:${boundPort}`) throw new HttpError(421, 'bad host');
      if (req.headers.origin !== undefined) throw new HttpError(403, 'browser origins are not allowed');
      const auth = Buffer.from(String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, ''));
      if (auth.length !== tokenBuf.length || !crypto.timingSafeEqual(auth, tokenBuf)) throw new HttpError(401, 'unauthorized');

      const url = new URL(req.url ?? '/', 'http://x');
      const parts = url.pathname.split('/').filter(Boolean);
      const m = req.method ?? 'GET';
      const body = m === 'GET' || m === 'DELETE' ? {} : await readBody(req);
      const wait = url.searchParams.get('wait') === 'true' || body?.wait === true;
      const timeoutSec = Number(url.searchParams.get('timeout') ?? body?.timeout ?? 120);
      const timeoutMs = Math.min((Number.isFinite(timeoutSec) && timeoutSec > 0 ? timeoutSec : 120) * 1000, 30 * 60_000);

      const asJob = async (kind: string, run: () => Promise<unknown>) => {
        const { id, done } = h.jobs.create(kind, body, run);
        if (!wait) return send(202, { job_id: id, status: 'queued' });
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([done, new Promise(r => (timer = setTimeout(r, timeoutMs)))]);
        clearTimeout(timer);
        return send(200, h.jobs.get(id));
      };

      if (m === 'GET' && url.pathname === '/status') return send(200, h.status());
      if (m === 'GET' && url.pathname === '/intents') return send(200, h.intents.list());
      if (m === 'GET' && url.pathname === '/runs') {
        const days = Number(url.searchParams.get('days') ?? 7);
        if (!Number.isInteger(days) || days < 1 || days > 90) throw new HttpError(400, 'days must be 1–90');
        return send(200, h.runs(days));
      }
      if (m === 'POST' && url.pathname === '/intents/drop') {
        const noteId = String(body?.note_id ?? '');
        if (!/^[0-9a-f]{24}$/.test(noteId)) throw new HttpError(400, 'note_id required');
        h.intents.drop(noteId, body?.force === true);
        return send(200, { dropped: noteId });
      }
      // Reject bad input up front instead of queueing a job that can only fail.
      if (m === 'POST' && url.pathname === '/search' && !String(body?.keyword ?? '').trim()) throw new HttpError(400, 'keyword required');
      if (m === 'POST' && url.pathname === '/fetch' && typeof body?.url !== 'string' && typeof body?.note_id !== 'string') throw new HttpError(400, 'url or note_id required');
      if (m === 'POST' && url.pathname === '/refresh') {
        const ids = body?.note_ids;
        const task = body?.task;
        const byIds = Array.isArray(ids) && ids.length >= 1 && ids.length <= 50 && ids.every((id: unknown) => typeof id === 'string' && /^[0-9a-f]{24}$/.test(id));
        const byTask = typeof task === 'string' && task.trim().length > 0;
        if (byIds === byTask || (ids !== undefined && !byIds) || (task !== undefined && !byTask))
          throw new HttpError(400, 'provide either 1–50 note_ids or a task name');
        if (byTask && !h.refreshTaskExists(task)) throw new HttpError(404, 'no such task');
      }
      if (m === 'POST' && url.pathname === '/resume') return send(200, h.resume());
      if (m === 'POST' && url.pathname === '/search') return asJob('search', () => h.search(body));
      if (m === 'POST' && url.pathname === '/fetch') return asJob('fetch', () => h.fetch(body));
      if (m === 'POST' && url.pathname === '/refresh') return asJob('refresh', () => h.refresh(body));
      if (parts[0] === 'jobs' && parts.length === 2 && m === 'GET') {
        const j = h.jobs.get(Number(parts[1]));
        return j ? send(200, j) : send(404, { error: 'no such job' });
      }
      if (parts[0] === 'tasks') {
        const id = parts[1] !== undefined ? Number(parts[1]) : undefined;
        if (parts.length === 1 && m === 'GET') return send(200, h.tasks.list());
        if (parts.length === 1 && m === 'POST') return send(201, h.tasks.create(body));
        if (parts.length === 2 && m === 'PATCH') return send(200, h.tasks.update(id!, body));
        if (parts.length === 2 && m === 'DELETE') return (h.tasks.remove(id!), send(204, {}));
        if (parts.length === 3 && parts[2] === 'run' && m === 'POST') return (h.tasks.run(id!), send(202, { queued: true }));
      }
      throw new HttpError(404, 'not found');
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 400;
      send(status, { error: (e as Error).message });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, '127.0.0.1', () => resolve());
  });
  boundPort = (server.address() as AddressInfo).port;
  fs.writeFileSync(path.join(opts.dataDir, 'port'), String(boundPort), { mode: 0o600 });
  return { server, port: boundPort };
}
