import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Logger } from '../src/core/log.js';

test('logs rotate per UTC day and keep the directory across restarts', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rednote-log-'));
  let t = Date.UTC(2026, 9, 21, 23, 59, 0);
  const logger = new Logger(dir, () => t);
  logger.log('before midnight', { n: 1 });
  t = Date.UTC(2026, 9, 22, 0, 1, 0);
  logger.log('after midnight', { n: 2 });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['2026-10-21.jsonl', '2026-10-22.jsonl']);
  const line = JSON.parse(fs.readFileSync(path.join(dir, '2026-10-22.jsonl'), 'utf8').trim());
  assert.equal(line.msg, 'after midnight');
  assert.match(line.ts, /^2026-10-22T00:01/);
  // A day later the same directory gets a third file instead of one growing blob.
  t = Date.UTC(2026, 9, 23, 8, 0, 0);
  logger.log('third day');
  assert.equal(fs.readdirSync(dir).length, 3);
  assert.equal(logger.failures.count, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a log write failure is counted, reported and never throws', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rednote-log-'));
  const bad = path.join(dir, 'file-not-dir');
  fs.writeFileSync(bad, '');
  const errors: string[] = [];
  const logger = new Logger(bad, () => Date.UTC(2026, 9, 21), m => errors.push(m));
  logger.log('cannot be written'); // must not throw
  assert.equal(logger.failures.count, 1);
  assert.ok(logger.failures.lastError.length > 0);
  assert.equal(errors.length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a deleted log directory is recreated instead of failing until the next day', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rednote-log-'));
  const logs = path.join(dir, 'logs');
  const logger = new Logger(logs, () => Date.UTC(2026, 9, 21, 5));
  logger.log('first');
  fs.rmSync(logs, { recursive: true, force: true });
  logger.log('second');
  assert.equal(logger.failures.count, 0);
  assert.deepEqual(fs.readdirSync(logs), ['2026-10-21.jsonl']);
  assert.equal(fs.readFileSync(path.join(logs, '2026-10-21.jsonl'), 'utf8').trim().split('\n').length, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('unserializable log data is counted, not thrown', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rednote-log-'));
  const logger = new Logger(dir, () => Date.UTC(2026, 9, 21));
  const circular: any = {};
  circular.self = circular;
  logger.log('circular', circular);
  assert.equal(logger.failures.count, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});
