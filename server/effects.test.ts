import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEffects, type Decision, type Effect } from './effects';
import { createLocks } from './locks';

const nothing: Decision = async () => [];

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}

function setup() {
  const withLock = createLocks();
  let locked = 0;
  const effects = createEffects((key, fn) => withLock(key, async () => {
    locked++;
    try { return await fn(); } finally { locked--; }
  }));
  return { effects, withLock, locked: () => locked };
}

test('an effect is carried out without the lock, its result is decided on under it, and advance resolves when nothing is due', async () => {
  const { effects, locked } = setup();
  const seen: [string, number][] = [];
  const effect = (key: string, next: Effect[]): Effect => ({
    key,
    async perform() {
      seen.push([`perform ${key}`, locked()]);
      return async () => { seen.push([`decide on ${key}`, locked()]); return next; };
    },
  });
  await effects.advance('run', async () => { seen.push(['decide', locked()]); return [effect('a', [effect('b', [])])]; });
  assert.deepEqual(seen, [['decide', 1], ['perform a', 0], ['decide on a', 1], ['perform b', 0], ['decide on b', 1]]);
});

test('a key that is under way is not started again until its result is in', async () => {
  const { effects } = setup();
  const held = gate();
  let performed = 0;
  const due = async (): Promise<Effect[]> => [{ key: 'a', async perform() { performed++; await held.opened; return nothing; } }];
  const first = effects.advance('run', due);
  while (performed === 0) await Promise.resolve();
  await effects.advance('run', due);
  assert.deepEqual([performed, effects.underWay('a')], [1, true]);
  held.open();
  await first;
  assert.equal(effects.underWay('a'), false);
  await effects.advance('run', due);
  assert.equal(performed, 2);
});

test('who waits for the lock finds the key free once the result is in, and taken before that', async () => {
  const { effects, withLock } = setup();
  const held = gate();
  const seen: boolean[] = [];
  const done = effects.advance('run', async () => [{ key: 'a', perform: async () => async () => { await held.opened; seen.push(effects.underWay('a')); return []; } }]);
  while (!effects.underWay('a')) await Promise.resolve();
  for (let i = 0; i < 10; i++) await Promise.resolve();
  const next = withLock('run', async () => { seen.push(effects.underWay('a')); });
  held.open();
  await Promise.all([done, next]);
  assert.deepEqual(seen, [true, false]);
});

test('calls do not queue up behind a lock that is held, and other runs go on', async () => {
  const { effects, withLock } = setup();
  const held = gate();
  void withLock('slow', () => held.opened);
  let decided = 0;
  const count: Decision = async () => { decided++; return []; };
  const waiting = effects.advance('slow', count);
  for (let i = 0; i < 5; i++) await effects.advance('slow', count);
  await effects.advance('other', count);
  assert.equal(decided, 1);
  held.open();
  await waiting;
  assert.equal(decided, 2);
});

test('an error is passed on after the other effects are done, and leaves neither its key nor the run behind', async () => {
  const { effects } = setup();
  let other = false;
  const fails = (where: 'perform' | 'decide'): Effect => ({
    key: where,
    async perform() {
      if (where === 'perform') throw new Error(where);
      return async () => { throw new Error(where); };
    },
  });
  const slow: Effect = { key: 'slow', async perform() { await new Promise((resolve) => setTimeout(resolve, 5)); other = true; return nothing; } };
  await assert.rejects(effects.advance('run', async () => [fails('perform'), slow]), /perform/);
  assert.equal(other, true);
  await assert.rejects(effects.advance('run', async () => [fails('decide')]), /decide/);
  await assert.rejects(effects.advance('run', async () => { throw new Error('first'); }), /first/);
  assert.deepEqual([effects.underWay('perform'), effects.underWay('decide')], [false, false]);
  let again = false;
  await effects.advance('run', async () => { again = true; return []; });
  assert.equal(again, true);
});
