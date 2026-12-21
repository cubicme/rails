import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLocks } from './locks';

test('what waits for a holder runs once it is done and before the next holder of the key is let in', async () => {
  const withLock = createLocks();
  const seen: string[] = [];
  let open!: () => void;
  const first = withLock('run', async () => {
    seen.push('first in');
    withLock.afterRelease('run', () => seen.push('after first'));
    await new Promise<void>((resolve) => { open = resolve; });
    seen.push('first out');
  });
  const second = withLock('run', async () => {
    seen.push('second in');
    withLock.afterRelease('run', () => seen.push('after second'));
  });
  withLock.afterRelease('other', () => seen.push('no one inside other'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen, ['no one inside other', 'first in']);
  open();
  await Promise.all([first, second]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen, ['no one inside other', 'first in', 'first out', 'after first', 'second in', 'after second']);
  withLock.afterRelease('run', () => seen.push('no one inside run'));
  assert.equal(seen.at(-1), 'no one inside run');
});

test('what waits for a holder that fails still runs, and the next holder still gets in', async () => {
  const withLock = createLocks();
  const seen: string[] = [];
  const failed = withLock('run', async () => {
    withLock.afterRelease('run', () => seen.push('after the failure'));
    throw new Error('disk full');
  });
  await assert.rejects(failed, /disk full/);
  await withLock('run', async () => void seen.push('next'));
  assert.deepEqual(seen, ['after the failure', 'next']);
});
