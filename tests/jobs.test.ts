import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SerialQueue } from '../src/main/jobs.js';

test('queue publishes idle only after the running job has completed', async () => {
  const states: (string | null)[] = [];
  let finish!: () => void;
  const queue = new SerialQueue(() => states.push(queue.current));
  const job = queue.enqueue('task:1', () => new Promise<void>(resolve => { finish = resolve; }));
  assert.equal(queue.current, 'task:1');
  finish();
  await job;
  assert.equal(queue.current, null);
  assert.deepEqual(states, [null]);
});
