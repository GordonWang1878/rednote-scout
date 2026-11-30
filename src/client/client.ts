// Client for the local RedNote API, shared by the CLI and the MCP server.
// Reads port/token from the app data dir and launches the app on demand (spec §9).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { sameDir } from '../core/paths.js';
import { appCommand } from './app-command.js';

export function defaultDataDir(home = os.homedir()): string {
  return path.join(home, 'Library', 'Application Support', 'RedNote');
}

export function resolveDataDir(env: NodeJS.ProcessEnv, home = os.homedir()): string {
  // Both switches are supported, but they must agree: silently preferring one would send commands to
  // a different profile than the one the app was told to use.
  if (env.REDNOTE_USER_DATA && env.REDNOTE_DATA_DIR && !sameDir(env.REDNOTE_USER_DATA, env.REDNOTE_DATA_DIR)) {
    throw new Error(`REDNOTE_USER_DATA 与 REDNOTE_DATA_DIR 指向不同目录：${env.REDNOTE_USER_DATA} / ${env.REDNOTE_DATA_DIR}`);
  }
  return env.REDNOTE_DATA_DIR ?? env.REDNOTE_USER_DATA ?? defaultDataDir(home);
}

// Isolated acceptance runs must move the whole stack (app data dir + client port/token) together.
export const DATA_DIR = resolveDataDir(process.env);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function readCreds(): { port: number; token: string } | null {
  try {
    const port = Number(fs.readFileSync(path.join(DATA_DIR, 'port'), 'utf8').trim());
    const token = fs.readFileSync(path.join(DATA_DIR, 'token'), 'utf8').trim();
    return port && token ? { port, token } : null;
  } catch {
    return null;
  }
}

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function raw(method: string, p: string, body: unknown, creds: { port: number; token: string }, timeoutMs: number) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port: creds.port, method, path: p, timeout: timeoutMs, headers: { authorization: `Bearer ${creds.token}`, 'content-type': 'application/json' } },
      res => {
        let d = '';
        res.setEncoding('utf8');
        res.on('data', c => (d += c));
        res.on('end', () => {
          let parsed: any = null;
          try {
            parsed = d ? JSON.parse(d) : null;
          } catch {
            parsed = { error: d };
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

async function alive(): Promise<boolean> {
  const c = readCreds();
  if (!c) return false;
  try {
    return (await raw('GET', '/status', undefined, c, 3000)).status === 200;
  } catch {
    return false;
  }
}

/**
 * Environment for a spawned app instance. Isolation is only passed on when the profile really is
 * elsewhere: exporting the formal directory as "isolated" would make the app rewrite the real
 * settings (vault/port) and skip the legacy login migration.
 */
export function isolationEnvFor(dir: string, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): Record<string, string> {
  const out: Record<string, string> = {};
  if (!sameDir(dir, defaultDataDir(home))) out.REDNOTE_USER_DATA = dir;
  if (env.REDNOTE_API_PORT !== undefined) out.REDNOTE_API_PORT = env.REDNOTE_API_PORT;
  return out;
}

/** Starts the Electron app detached if it is not answering, then waits for the API. */
export async function ensureRunning(timeoutMs = 60_000): Promise<void> {
  if (await alive()) return;
  const app = appCommand(REPO_ROOT);
  if (!fs.existsSync(app.command)) throw new Error(`Rednote Scout is not running and could not be found at ${app.command}`);
  // Only a minimal env: an inherited ELECTRON_RUN_AS_NODE would run the app as plain Node, and dev
  // variables (REDNOTE_SMOKE, REDNOTE_VAULT, ...) would turn it into a smoke run or a temp vault.
  const env: NodeJS.ProcessEnv = { REDNOTE_LAUNCHED_BY: 'client' };
  for (const k of ['HOME', 'USER', 'LOGNAME', 'PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'SHELL']) if (process.env[k] !== undefined) env[k] = process.env[k];
  // Only pass isolation on when the profile really is somewhere else: exporting the formal dir as
  // "isolated" would make the app rewrite the real settings (vault/port) and skip the spike login.
  Object.assign(env, isolationEnvFor(DATA_DIR));
  const child = spawn(app.command, app.args, { detached: true, stdio: 'ignore', env });
  child.unref();
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    await new Promise(r => setTimeout(r, 1000));
    if (await alive()) return;
  }
  throw new Error('RedNote app did not start within 60s');
}

export async function call(method: string, p: string, body?: unknown, timeoutMs = 35 * 60_000): Promise<any> {
  await ensureRunning();
  return send(method, p, body, timeoutMs);
}

/**
 * Read-only query: never boots the app. A `xhs status` that silently started an instance could run
 * due tasks and spend quota, which a read-only command must not cause.
 */
export async function callRead(p: string, timeoutMs = 10_000): Promise<any> {
  if (!(await alive())) throw new Error('RedNote 应用未运行；先启动它（npm start 或 xhs mode）再查');
  return send('GET', p, undefined, timeoutMs);
}

async function send(method: string, p: string, body: unknown, timeoutMs: number): Promise<any> {
  const creds = readCreds();
  if (!creds) throw new Error('RedNote 应用未运行（找不到 token/port）');
  const r = await raw(method, p, body, creds, timeoutMs);
  if (r.status >= 400) throw new ApiError(r.status, r.body?.error ?? `HTTP ${r.status}`);
  return r.body;
}

export class JobPending extends Error {
  constructor(readonly jobId: number, readonly status: string) {
    super(`job ${jobId} still ${status}`);
  }
}

/** Runs a job endpoint and waits up to waitSec for its result; throws JobPending if it is still queued/running. */
export async function runJob(p: string, body: unknown, waitSec = 1800): Promise<any> {
  const r = await call('POST', `${p}?wait=true&timeout=${waitSec}`, body);
  return jobResult(r);
}

function jobResult(r: any) {
  if (r?.status === 'error') throw new ApiError(500, r.result?.error ?? 'job failed');
  if (r?.status !== 'done') throw new JobPending(r?.id, r?.status);
  return r.result;
}

/** Polls a job for up to waitSec. */
export async function waitJob(id: number, waitSec = 50): Promise<any> {
  const t0 = Date.now();
  for (;;) {
    // Polling an already-queued job must not boot the app and let the scheduler fire due tasks.
    const r = await callRead(`/jobs/${id}`);
    if (r?.status === 'done' || r?.status === 'error' || Date.now() - t0 > waitSec * 1000) return jobResult(r);
    await new Promise(res => setTimeout(res, 2000));
  }
}
