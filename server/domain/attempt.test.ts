import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Attempt, EndingSoFar, LaunchAnswer, Observation } from '../../shared/attempt';
import { attestEnded, authorizeAttempt, dueEffects, giveUpLaunch, launchAnswered, MAX_SENDS, mayAttest, mayReplay, observeAttempt, requestStop, sendsLeft, waitOf, type Change, type Effect } from './attempt';

const T0 = Date.parse('2026-01-02T03:04:05.000Z');
const at = (s: number) => new Date(T0 + s * 1000).toISOString();
const time = (s: number) => T0 + s * 1000;
const CLAIMED = at(1), ENDED_AT = at(30);

const EXIT_7: EndingSoFar = { at: ENDED_AT, code: 7, stopped: false };
const OPEN_7: EndingSoFar = { at: ENDED_AT, code: 7, stopped: 'unresolved' };

const seen = {
  unclaimed: { kind: 'unclaimed' },
  alive: { kind: 'alive', claimedAt: CLAIMED, orphaned: false },
  orphan: { kind: 'alive', claimedAt: CLAIMED, orphaned: true, reason: 'process 12 still runs' },
  worker: { kind: 'alive', claimedAt: CLAIMED, orphaned: false, ended: EXIT_7, reason: 'process 13 still runs' },
  exit0: { kind: 'completed', claimedAt: CLAIMED, at: ENDED_AT, code: 0, stopped: false },
  exit137: { kind: 'completed', claimedAt: CLAIMED, at: ENDED_AT, code: 137, signal: 'SIGKILL', stopped: false },
  dead: { kind: 'dead', claimedAt: CLAIMED, evidence: 'released' },
  never: { kind: 'never-started', why: 'withdrawn' },
  unknown: { kind: 'unknown', reason: 'ps failed' },
  unsure: { kind: 'unknown', reason: 'the lock file is gone', claimedAt: CLAIMED, ended: OPEN_7 },
} satisfies Record<string, Observation>;
type Seen = keyof typeof seen;

function authorized(id = 'a', replaces: Attempt[] = []): Attempt {
  const made = authorizeAttempt({ id, replaces }, T0);
  assert.ok(!('refused' in made), JSON.stringify(made));
  return made;
}
const look = (a: Attempt, what: Observation, s: number, o: { revision?: number; by?: 'observe' | 'stop' | 'forceStop' | 'revoke'; id?: string } = {}): Change =>
  observeAttempt(a, { attemptId: o.id ?? a.id, revision: o.revision ?? a.revision, by: o.by ?? 'observe', seen: what }, time(s));
const answer = (a: Attempt, what: LaunchAnswer, s: number, revision = a.revision): Change => launchAnswered(a, { attemptId: a.id, revision, answer: what }, time(s));
const kinds = (a: Attempt, s: number) => dueEffects(a, time(s)).map((e) => e.kind);
/** What is due at some time from `s` on, as far as it has to wait for that. */
function soon(a: Attempt, s: number) {
  const wait = waitOf(a.knowledge);
  return kinds(a, wait ? Math.max(s, (Date.parse(wait.nextCheckAt) - T0) / 1000) : s);
}
const sent = () => answer(authorized(), { kind: 'sent' }, 0).attempt;

// ---------------------------------------------------------------------------
// Every state against every observation
// ---------------------------------------------------------------------------

const STATES: Record<string, () => Attempt> = {
  'not sent': () => authorized(),
  sent,
  'sent, unsure': () => look(sent(), seen.unknown, 2).attempt,
  'given up': () => giveUpLaunch(sent(), { attemptId: 'a', revision: 2, why: 'no tmux' }, time(2)).attempt,
  running: () => look(sent(), seen.alive, 2).attempt,
  orphaned: () => look(sent(), seen.orphan, 2).attempt,
  'running, unsure': () => look(look(sent(), seen.alive, 2).attempt, seen.unknown, 3).attempt,
  'command over': () => look(sent(), seen.worker, 2).attempt,
  'command over, stop open': () => look(sent(), seen.unsure, 2).attempt,
  exited: () => look(sent(), seen.exit0, 2).attempt,
  lost: () => look(sent(), seen.dead, 2).attempt,
  'never started': () => look(sent(), seen.never, 2).attempt,
};

/**
 * What each state becomes. `=` unchanged, `L` launching, `R` running, `R7` running with exit 7 kept, `?` in doubt, `!`
 * blocked, `X<code>` exited, `lost`, `never`. First at the current revision, then, after `|`, at an older one if that differs.
 */
const TABLE: Record<keyof typeof STATES, Record<Seen, string>> = {
  'not sent': { unclaimed: '=', alive: 'R', orphan: 'R! | R', worker: 'R7! | R7', exit0: 'X0', exit137: 'X137', dead: 'lost', never: 'never', unknown: 'L? | =', unsure: 'R7? | =' },
  sent: { unclaimed: '=', alive: 'R', orphan: 'R! | R', worker: 'R7! | R7', exit0: 'X0', exit137: 'X137', dead: 'lost', never: 'never', unknown: 'L? | =', unsure: 'R7? | =' },
  'sent, unsure': { unclaimed: 'L | =', alive: 'R | R?', orphan: 'R! | R?', worker: 'R7! | R7?', exit0: 'X0', exit137: 'X137', dead: 'lost', never: 'never', unknown: 'L? | =', unsure: 'R7? | =' },
  'given up': { unclaimed: '=', alive: 'R', orphan: 'R! | R', worker: 'R7! | R7', exit0: 'X0', exit137: 'X137', dead: 'lost', never: 'never', unknown: 'L? | =', unsure: 'R7? | =' },
  running: { unclaimed: 'R? | =', alive: '=', orphan: 'R! | =', worker: 'R7! | R7', exit0: 'X0', exit137: 'X137', dead: 'lost', never: 'never', unknown: 'R? | =', unsure: 'R7? | =' },
  orphaned: { unclaimed: 'R? | =', alive: 'R | =', orphan: 'R! | =', worker: 'R7! | R7!', exit0: 'X0', exit137: 'X137', dead: 'lost', never: 'never', unknown: 'R? | =', unsure: 'R7? | =' },
  'running, unsure': { unclaimed: 'R? | =', alive: 'R | =', orphan: 'R! | =', worker: 'R7! | R7?', exit0: 'X0', exit137: 'X137', dead: 'lost', never: 'never', unknown: 'R? | =', unsure: 'R7? | =' },
  // A result that was read once outlives every look that cannot read it.
  'command over': { unclaimed: 'R7? | =', alive: 'R7 | =', orphan: 'R7! | =', worker: 'R7! | =', exit0: 'X0', exit137: 'X137', dead: 'X7', never: 'R7? | =', unknown: 'R7? | =', unsure: 'R7? | =' },
  'command over, stop open': { unclaimed: 'R7? | =', alive: 'R7 | =', orphan: 'R7! | =', worker: 'R7! | =', exit0: 'X0', exit137: 'X137', dead: 'R7? | =', never: 'R7? | =', unknown: 'R7? | =', unsure: 'R7? | =' },
  exited: { unclaimed: '=', alive: '=', orphan: '=', worker: '=', exit0: '=', exit137: '=', dead: '=', never: '=', unknown: '=', unsure: '=' },
  lost: { unclaimed: '=', alive: '=', orphan: '=', worker: '=', exit0: '=', exit137: '=', dead: '=', never: '=', unknown: '=', unsure: '=' },
  'never started': { unclaimed: '=', alive: '=', orphan: '=', worker: '=', exit0: '=', exit137: '=', dead: '=', never: '=', unknown: '=', unsure: '=' },
};

function brief({ lifecycle, knowledge }: Attempt): string {
  const mark = knowledge.kind === 'unknown' ? '?' : knowledge.blocked ? '!' : '';
  if (lifecycle.kind === 'launching') return `L${mark}`;
  if (lifecycle.kind === 'running') return `R${lifecycle.ended?.code ?? ''}${mark}`;
  return lifecycle.end.kind === 'exited' ? `X${lifecycle.end.code}` : lifecycle.end.kind === 'lost' ? 'lost' : 'never';
}

describe('every state against every observation', () => {
  for (const [state, row] of Object.entries(TABLE)) {
    for (const stopping of [false, true]) {
      test(`${state}${stopping ? ', with a stop wanted' : ''}`, () => {
        const before = stopping ? requestStop(STATES[state](), 'cancelled', time(4)).attempt : STATES[state]();
        const over = before.lifecycle.kind === 'ended';
        for (const name of Object.keys(seen) as Seen[]) {
          const [current, older = current] = row[name].split(' | ');
          for (const [expected, revision] of [[current, before.revision], [older, before.revision - 1]] as const) {
            const label = `${state} + ${name} at revision ${revision - before.revision}`;
            const frozen = structuredClone(before);
            const { attempt: after, changed } = look(before, seen[name], 5, { revision });
            assert.deepEqual(before, frozen, `${label}: the input is left alone`);
            assert.equal(changed === 'nothing' ? '=' : brief(after), expected, label);
            assert.equal(after === before, changed === 'nothing', `${label}: a save only for a change`);
            assert.deepEqual(after.intent, before.intent, `${label}: what Rails wants does not follow from what it sees`);
            assert.equal(after.revision, before.revision + (changed === 'nothing' ? 0 : 1), label);
            assert.equal(changed === 'ended', after.lifecycle.kind === 'ended' && !over, label);

            // What may be done next.
            const effects = soon(after, 6);
            if (after.lifecycle.kind === 'ended') assert.deepEqual(effects, [], label);
            else if (after.lifecycle.kind === 'running') assert.deepEqual(effects, [stopping ? (after.lifecycle.orphaned ? 'forceStop' : 'stop') : 'observe'], label);
            else if (stopping || after.lifecycle.givenUp) assert.deepEqual(effects, ['revoke'], label);
            else assert.ok(after.knowledge.kind === 'known' || !effects.includes('launch'), `${label}: no launch in doubt`);
            assert.equal(mayReplay([after]).ok, after.lifecycle.kind === 'ended', label);
          }
        }
      });
    }
  }
});

// ---------------------------------------------------------------------------
// Any order
// ---------------------------------------------------------------------------

/** mulberry32 */
function random(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

test('whatever arrives in whatever order: an end is final, and nothing is launched after a claim, a stop or an end', () => {
  const reached = new Set<string>();
  for (let seed = 1; seed <= 3000; seed++) {
    const next = random(seed);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)];
    let a = authorized();
    let s = 0;
    let claimed = false, ended: Attempt | undefined;
    /** Messages are not lost for good: any of them can come again, late. */
    const messages: ((a: Attempt, s: number) => Change)[] = [];
    for (let step = 0; step < 40; step++) {
      s += next() * 20;
      const { id, revision } = a;
      const what = pick(Object.values(seen)) as Observation;
      const by = pick(['observe', 'stop', 'forceStop', 'revoke'] as const);
      const reply = pick<LaunchAnswer>([{ kind: 'sent' }, { kind: 'unknown', why: 'no answer' }, { kind: 'refused', why: 'no tmux' }]);
      messages.push(
        (to, now) => look(to, what, now, { revision, by, id }),
        (to, now) => answer(to, reply, now, revision),
      );
      const before = a;
      const foreign = look(a, pick(Object.values(seen)) as Observation, s, { id: 'another' });
      assert.equal(foreign.attempt, a, `seed ${seed}: the result of another attempt`);
      const dice = next();
      const { attempt: after, changed } = dice < 0.05 ? requestStop(a, pick(['cancelled', 'run-failed']), time(s)) : pick(messages)(a, s);
      a = after;
      const label = `seed ${seed}, step ${step}`;
      assert.equal(a.revision - before.revision, changed === 'nothing' ? 0 : 1, label);
      if (before.intent.kind === 'stop') assert.deepEqual(a.intent, before.intent, `${label}: the first stop stands`);
      claimed ||= a.lifecycle.kind === 'running';
      if (ended) assert.equal(a, ended, `${label}: an end changes`);
      if (a.lifecycle.kind === 'ended') {
        ended ??= a;
        reached.add(a.lifecycle.end.kind);
      } else assert.ok(!claimed || a.lifecycle.kind === 'running', `${label}: a claim was forgotten`);
      for (const later of [s, s + 100, s + 10_000]) {
        const effects = dueEffects(a, time(later));
        for (const e of effects) assert.deepEqual([e.attemptId, e.revision], [a.id, a.revision], label);
        const due = effects.map((e) => e.kind);
        if (claimed || ended || a.intent.kind === 'stop') assert.ok(!due.includes('launch'), `${label}: launched again`);
        if (ended) assert.deepEqual(due, [], label);
        // Never stuck in silence either: whatever is not over has something to do.
        else assert.equal(dueEffects(a, time(later + 100)).length, 1, label);
      }
    }
  }
  assert.deepEqual([...reached].sort(), ['exited', 'lost', 'never-started']);
});

// ---------------------------------------------------------------------------
// Doubt
// ---------------------------------------------------------------------------

test('doubt never ends an attempt or allows a replay. Looks come later and later, at the latest after a minute', () => {
  for (const start of [sent(), STATES.running(), requestStop(STATES.running(), 'cancelled', time(2)).attempt, requestStop(sent(), 'cancelled', time(2)).attempt]) {
    let a = start, s = 3;
    const gaps: number[] = [];
    for (let n = 1; n <= 500; n++) {
      ({ attempt: a } = look(a, seen.unknown, s));
      const wait = waitOf(a.knowledge)!;
      assert.equal(a.knowledge.kind, 'unknown');
      assert.deepEqual({ reason: wait.reason, since: wait.since, checks: wait.checks }, { reason: 'ps failed', since: at(3), checks: n });
      gaps.push((Date.parse(wait.nextCheckAt) - time(s)) / 1000);
      assert.deepEqual(kinds(a, s + gaps.at(-1)! - 0.001), [], 'not before its time');
      assert.equal(kinds(a, s + gaps.at(-1)!).length, 1);
      assert.equal(mayReplay([a]).ok, false);
      assert.equal(a.lifecycle.kind, start.lifecycle.kind);
      s += gaps.at(-1)!;
    }
    assert.deepEqual(gaps.slice(0, 7), [2, 4, 8, 16, 32, 60, 60]);
    assert.equal(Math.max(...gaps), 60);
    assert.equal(look(a, seen.exit0, s).changed, 'ended', 'a result still counts after all of that');
  }
});

test('an obstacle to a running attempt is shown and looked at less often as well, and is forgotten once it is gone', () => {
  let { attempt: a } = look(sent(), seen.worker, 2);
  ({ attempt: a } = look(a, { ...seen.worker, reason: 'process 14 still runs' }, 4));
  assert.deepEqual(a.knowledge, { kind: 'known', blocked: { reason: 'process 14 still runs', since: at(2), checks: 2, nextCheckAt: at(8) } });
  assert.deepEqual(kinds(a, 7.9), []);
  // Doubt about the same attempt goes on waiting rather than starting anew.
  assert.equal(waitOf(look(a, seen.unknown, 8).attempt.knowledge)!.checks, 3);
  assert.deepEqual(look(a, seen.alive, 8).attempt.knowledge, { kind: 'known' });
});

test('a healthy attempt is looked at every time and never saved for it', () => {
  const a = STATES.running();
  for (let s = 3; s < 100; s++) {
    assert.deepEqual(kinds(a, s), ['observe']);
    assert.equal(look(a, { ...seen.alive, pane: { id: '%1', pid: 12 } }, s).attempt, a);
  }
});

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

test('an exit keeps its code, signal, time and the moment of its claim, also when it is the first thing seen. A loss has no code', () => {
  for (const before of [authorized(), sent(), STATES.running(), STATES['running, unsure']()]) {
    assert.deepEqual(look(before, seen.exit137, 40).attempt.lifecycle, { kind: 'ended', at: ENDED_AT, claimedAt: CLAIMED, end: { kind: 'exited', code: 137, signal: 'SIGKILL', stopped: false } });
    assert.deepEqual(look(before, seen.dead, 40).attempt.lifecycle, { kind: 'ended', at: at(40), claimedAt: CLAIMED, end: { kind: 'lost', evidence: 'released' } });
  }
  assert.deepEqual(look(sent(), seen.never, 40).attempt.lifecycle, { kind: 'ended', at: at(40), end: { kind: 'never-started', why: 'withdrawn' } });
});

test('a result that was read once survives a restart, weaker looks and the loss of its file', () => {
  let a = JSON.parse(JSON.stringify(look(sent(), seen.worker, 2).attempt)) as Attempt;
  for (const weaker of [seen.alive, seen.orphan, seen.unknown, seen.unclaimed, seen.never, { ...seen.worker, ended: { at: at(99), code: 1, stopped: false } }]) ({ attempt: a } = look(a, weaker, 50));
  assert.ok(a.lifecycle.kind === 'running');
  assert.deepEqual(a.lifecycle.ended, EXIT_7);
  assert.deepEqual(look(a, seen.dead, 60).attempt.lifecycle, { kind: 'ended', at: ENDED_AT, claimedAt: CLAIMED, end: { kind: 'exited', code: 7, stopped: false } });
  // Another result cannot be true as well. Only an accepted stop is added.
  const { attempt: b } = look(a, { ...seen.worker, ended: { at: at(99), code: 1, stopped: true } }, 60);
  assert.deepEqual(b.lifecycle.kind === 'running' && b.lifecycle.ended, { ...EXIT_7, stopped: true });
});

test('whether Rails stopped it stays open until that is settled, and an older look does not open it again', () => {
  const open = STATES['command over, stop open']();
  const stoppedOf = (a: Attempt) => a.lifecycle.kind === 'running' && a.lifecycle.ended?.stopped;
  assert.equal(stoppedOf(open), 'unresolved');
  assert.equal(look(open, seen.dead, 9).changed, 'knowledge', 'the end of the work does not say whether it was stopped');
  for (const stopped of [true, false]) {
    const settled = look(open, { ...seen.worker, ended: { ...EXIT_7, stopped } }, 9).attempt;
    assert.equal(stoppedOf(settled), stopped);
    assert.equal(stoppedOf(look(settled, { ...seen.worker, ended: OPEN_7 }, 10, { revision: settled.revision - 1 }).attempt), stopped, 'late news');
    assert.deepEqual(look(settled, { ...seen.exit0, code: 7, stopped }, 11).attempt.lifecycle, { kind: 'ended', at: ENDED_AT, claimedAt: CLAIMED, end: { kind: 'exited', code: 7, stopped } });
  }
  // An accepted stop signal is a fact, so it is never taken back.
  const stopped = look(open, { ...seen.worker, ended: { ...EXIT_7, stopped: true } }, 9).attempt;
  assert.equal(stoppedOf(look(stopped, { ...seen.worker, ended: EXIT_7 }, 10).attempt), true);
  // A send that shows up later can open what seemed settled while nothing was final.
  assert.equal(stoppedOf(look(STATES['command over'](), { ...seen.worker, ended: OPEN_7 }, 10).attempt), 'unresolved');
});

// ---------------------------------------------------------------------------
// Launch and stop
// ---------------------------------------------------------------------------

test('an unclaimed launch is sent again after 5, 10, 20 and 40 s, then only withdrawn', () => {
  for (const reply of [{ kind: 'sent' }, { kind: 'unknown', why: 'the terminal does not answer' }] as const) {
    let a = authorized(), s = 0;
    const launches: number[] = [];
    let effects: Effect[] = [];
    for (; s < 1000; s++) {
      effects = dueEffects(a, time(s));
      if (effects[0]?.kind === 'revoke') break;
      if (effects[0]?.kind === 'launch') { launches.push(s); ({ attempt: a } = answer(a, reply, s)); }
      else { assert.deepEqual(effects.map((e) => e.kind), ['observe']); assert.equal(look(a, seen.unclaimed, s).attempt, a); }
    }
    assert.equal(launches.length, MAX_SENDS);
    assert.deepEqual(launches, [0, 5, 15, 35, 75]);
    assert.equal(s, 115);
    assert.deepEqual(effects, [{ attemptId: 'a', revision: a.revision, kind: 'revoke', why: `no terminal started it after 5 tries${reply.kind === 'unknown' ? '. The last one: the terminal does not answer' : ''}` }]);
    assert.equal(a.lifecycle.kind, 'launching', 'it is not over before the withdrawal is made sure');
    for (const later of [116, 500, 100_000]) assert.deepEqual(kinds(a, later), ['revoke']);
    assert.deepEqual(soon(look(a, seen.unknown, 120, { by: 'revoke' }).attempt, 120), ['revoke']);
    // It was started after all.
    assert.deepEqual(kinds(look(a, seen.alive, 120, { by: 'revoke' }).attempt, 120), ['observe']);
  }
});

// recovery-guidance: the count that the owner is shown is the one that decides. After each send it says how many more Rails really sends;
// once it says none, nothing more is sent and only the withdrawal is left, also when the conflict went away before it.
test('the launches left count down to the withdrawal: none is sent after the count says none', () => {
  let a = authorized();
  const left = (x: Attempt) => (x.lifecycle.kind === 'launching' ? sendsLeft(x.lifecycle) : -1);
  assert.equal(left(a), MAX_SENDS);
  const shown: number[] = [];
  let launches = 0;
  for (let s = 0; s < 1000; s++) {
    const effects = dueEffects(a, time(s));
    if (effects[0]?.kind === 'revoke') break;
    if (effects[0]?.kind !== 'launch') continue;
    launches += 1;
    ({ attempt: a } = answer(a, { kind: 'unknown', why: 'another server listens there' }, s));
    shown.push(left(a));
    // As many more as it says are sent, if no one claims it.
    let more = 0;
    for (let b = a, t = s + 1; t < 1000; t++) {
      const next = dueEffects(b, time(t));
      if (next[0]?.kind === 'revoke') break;
      if (next[0]?.kind === 'launch') { more += 1; ({ attempt: b } = answer(b, { kind: 'unknown', why: 'another server listens there' }, t)); }
    }
    assert.equal(more, left(a), `after send ${launches}`);
  }
  assert.deepEqual(shown, [4, 3, 2, 1, 0]);
  // Given up: none.
  assert.equal(left(giveUpLaunch(authorized(), { attemptId: 'a', revision: 1, why: 'tmux is not installed' }, time(0)).attempt), 0);
});

test('a launch answer counts once, and not after the state it was sent for', () => {
  const a = authorized();
  const once = answer(a, { kind: 'sent' }, 1).attempt;
  assert.equal(answer(once, { kind: 'sent' }, 2, a.revision).attempt, once);
  assert.equal(answer(once, { kind: 'refused', why: 'x' }, 2, a.revision).attempt, once);
  const stopping = requestStop(a, 'cancelled', time(1)).attempt;
  assert.equal(answer(stopping, { kind: 'sent' }, 2, a.revision).attempt, stopping);
});

test('a refused launch is withdrawn at once and ends only when that is certain', () => {
  const { attempt: a } = answer(sent(), { kind: 'refused', why: 'tmux is not installed' }, 6);
  assert.deepEqual(dueEffects(a, time(6)), [{ attemptId: 'a', revision: a.revision, kind: 'revoke', why: 'tmux is not installed' }]);
  assert.equal(mayReplay([a]).ok, false, 'an earlier launch can still arrive');
  assert.equal(mayReplay([look(a, seen.never, 7, { by: 'revoke' }).attempt]).ok, true);
});

test('a stop during the launch withdraws it, and stops the work if the launch was faster', () => {
  const { attempt: a } = requestStop(sent(), 'run-failed', time(3));
  assert.deepEqual(dueEffects(a, time(3)), [{ attemptId: 'a', revision: a.revision, kind: 'revoke', why: 'the run failed' }]);
  const raced = look(a, seen.alive, 4, { by: 'revoke' }).attempt;
  assert.deepEqual(kinds(raced, 4), ['stop']);
  assert.equal(requestStop(raced, 'cancelled', time(5)).attempt, raced, 'the first reason stands');
});

test('a stop asks first, kills after 10 s, and kills at once when nobody is left to ask', () => {
  let a = requestStop(STATES.running(), 'cancelled', time(100)).attempt;
  // Rails was away for a minute: the supervisor has not been asked yet.
  assert.deepEqual(kinds(a, 160), ['stop']);
  ({ attempt: a } = look(a, seen.alive, 160, { by: 'stop' }));
  assert.ok(a.lifecycle.kind === 'running' && a.lifecycle.stopAskedAt === at(160));
  assert.equal(look(a, seen.alive, 162, { by: 'stop' }).attempt, a);
  assert.deepEqual(kinds(a, 169.9), ['stop']);
  assert.deepEqual(kinds(a, 170), ['forceStop']);
  // It survives that too: say so and slow down.
  ({ attempt: a } = look(a, seen.alive, 175, { by: 'forceStop' }));
  assert.deepEqual(a.knowledge, { kind: 'known', blocked: { reason: 'Rails asked this step to stop, but it still runs', since: at(175), checks: 1, nextCheckAt: at(177) } });
  assert.equal(a.lifecycle.kind, 'running');
  assert.equal(mayReplay([a]).ok, false);
  assert.deepEqual(look(a, { ...seen.exit137, stopped: true }, 177, { by: 'forceStop' }).changed, 'ended');

  assert.deepEqual(kinds(requestStop(STATES.orphaned(), 'cancelled', time(3)).attempt, 3), ['forceStop']);
});

test('a stop is acted on at once, however long the next look was put off', () => {
  for (const what of [seen.unknown, seen.worker]) {
    let a = STATES.running();
    for (let n = 0; n < 10; n++) ({ attempt: a } = look(a, what, 5));
    assert.deepEqual(kinds(a, 6), []);
    const { attempt: stopping } = requestStop(a, 'cancelled', time(6));
    assert.deepEqual(kinds(stopping, 6), ['stop']);
    assert.equal(waitOf(stopping.knowledge)!.since, at(5), 'the reason and since when stay visible');
  }
});

// ---------------------------------------------------------------------------
// The owner's word, and replay
// ---------------------------------------------------------------------------

test('the owner can confirm an end only where Rails cannot tell, for the state they were shown', () => {
  const clear = { kind: 'unknown', claimedAt: CLAIMED, noSurvivorsSeen: true, reason: 'missing lock' } as const;
  const name = (a: Attempt) => ({ attemptId: a.id, revision: a.revision });
  const refused = (a: Attempt, what = name(a)) => { const r = attestEnded(a, what, time(60), clear); return 'refused' in r ? r.refused : assert.fail(JSON.stringify(r)); };
  for (const state of ['not sent', 'sent', 'running', 'orphaned', 'command over', 'exited', 'lost', 'never started']) assert.ok(refused(STATES[state]()), state);
  assert.match(refused(STATES.orphaned()), /process 12 still runs/);

  const unsure = STATES['running, unsure']();
  assert.ok(refused(unsure, { attemptId: 'another', revision: unsure.revision }));
  assert.ok(refused(unsure, { attemptId: 'a', revision: unsure.revision - 1 }));
  for (const fresh of [seen.alive, seen.worker, seen.unknown, seen.unclaimed, seen.unsure]) {
    assert.ok('refused' in attestEnded(unsure, name(unsure), time(60), fresh));
  }
  for (const fresh of [seen.exit137, { ...clear, ended: OPEN_7 }]) {
    const result = attestEnded(unsure, name(unsure), time(60), fresh);
    assert.ok(!('refused' in result));
    const life = result.attempt.lifecycle;
    assert.ok(life.kind === 'ended' && life.end.kind === 'exited');
    assert.deepEqual([life.at, life.end.code, life.end.stopped], [ENDED_AT, fresh.kind === 'completed' ? 137 : 7, fresh.kind === 'completed' ? false : 'unresolved']);
  }
  const done = (a: Attempt) => { const r = attestEnded(a, name(a), time(60), clear); assert.ok(!('refused' in r), JSON.stringify(r)); assert.equal(r.changed, 'ended'); return r.attempt.lifecycle; };
  assert.deepEqual(done(unsure), { kind: 'ended', at: at(60), claimedAt: CLAIMED, end: { kind: 'lost', evidence: 'operator' } });
  // A real result stays a result, with what is not known about it.
  assert.deepEqual(done(STATES['command over, stop open']()), { kind: 'ended', at: ENDED_AT, claimedAt: CLAIMED, end: { kind: 'exited', confirmedBy: 'operator', code: 7, stopped: 'unresolved' } });
});

test('the owner is offered to confirm an end only where the last look found no survivor of claimed work, and the offer survives a stop', () => {
  const clear = { kind: 'unknown', claimedAt: CLAIMED, noSurvivorsSeen: true, reason: 'missing lock' } as const;
  const offered = (a: Attempt) => mayAttest(a);
  for (const state of Object.keys(STATES)) assert.equal(offered(STATES[state]()), false, state);
  const blind = look(STATES.running(), { kind: 'unknown', claimedAt: CLAIMED, reason: 'ps failed' }, 3).attempt;
  assert.equal(offered(blind), false, 'a check that failed found nothing either way');
  const quiet = look(STATES.running(), clear, 3).attempt;
  assert.equal(offered(quiet), true);
  assert.equal(offered(requestStop(quiet, 'cancelled', time(4)).attempt), true, 'Cancel looks again at once, and keeps the offer');
  assert.equal(offered(look(quiet, seen.unknown, 5).attempt), false, 'a later failed check takes it back');
  assert.equal(offered(look(quiet, seen.alive, 5).attempt), false);
  assert.equal(offered(look(sent(), { ...clear }, 3, { by: 'revoke' }).attempt), true, 'a claim found while withdrawing is claimed work too');
  assert.equal(offered(look(sent(), seen.unknown, 3).attempt), false, 'a launch that may still arrive is never offered');

  // Nothing runs, but whether Rails stopped it can no longer be read: offered, and confirmed with that left open.
  const open = look(STATES['command over, stop open'](), seen.dead, 4).attempt;
  assert.deepEqual([open.lifecycle.kind, open.knowledge.kind, offered(open)], ['running', 'unknown', true]);
  const done = attestEnded(open, { attemptId: open.id, revision: open.revision }, time(60), seen.dead);
  assert.ok(!('refused' in done), JSON.stringify(done));
  assert.deepEqual(done.attempt.lifecycle, { kind: 'ended', at: ENDED_AT, claimedAt: CLAIMED, end: { kind: 'exited', confirmedBy: 'operator', code: 7, stopped: 'unresolved' } });
  // A settled result needs nobody: dead ends it by itself.
  assert.equal(look(STATES['command over'](), seen.dead, 4).changed, 'ended');
});

test('while a launch may still arrive, the owner cannot confirm an end: not after a cancel, a failure, a refusal or the last try either', () => {
  const tired = (() => { let a = authorized(); for (let n = 0; n < MAX_SENDS; n++) ({ attempt: a } = answer(a, { kind: 'sent' }, 100 * n)); return a; })();
  const waiting: Record<string, Attempt> = {
    cancelled: requestStop(sent(), 'cancelled', time(5)).attempt,
    failed: requestStop(sent(), 'run-failed', time(5)).attempt,
    refused: answer(sent(), { kind: 'refused', why: 'no tmux' }, 5).attempt,
    'given up': STATES['given up'](),
    'sent five times': tired,
  };
  for (const [name, before] of Object.entries(waiting)) {
    assert.deepEqual(kinds(before, 1000), ['revoke'], `${name}: control`);
    let a = before, s = 1000;
    for (let n = 0; n < 8; n++) {
      ({ attempt: a } = look(a, { kind: 'unknown', reason: 'EACCES: make /steps/0 readable again' }, s, { by: 'revoke' }));
      const confirmed = attestEnded(a, { attemptId: a.id, revision: a.revision }, time(s), seen.unknown);
      assert.ok('refused' in confirmed && confirmed.refused.includes('EACCES: make /steps/0 readable again'), `${name}: ${JSON.stringify(confirmed)}`);
      assert.equal(mayReplay([a]).ok, false, name);
      assert.ok('refused' in authorizeAttempt({ id: 'b', replaces: [a] }, time(s)), name);
      assert.deepEqual(kinds(a, s), [], `${name}: not at once`);
      assert.deepEqual(soon(a, s), ['revoke'], `${name}: but again and again`);
      s += 100;
    }
    assert.equal(mayReplay([look(a, seen.never, s, { by: 'revoke' }).attempt]).ok, true, `${name}: once it is withdrawn`);
    const raced = look(a, seen.alive, s, { by: 'revoke' }).attempt;
    assert.deepEqual(raced.intent, a.intent);
    assert.deepEqual(kinds(raced, s), [a.intent.kind === 'stop' ? 'stop' : 'observe'], `${name}: the launch was faster`);
  }
  const unsure = attestEnded(STATES['sent, unsure'](), { attemptId: 'a', revision: STATES['sent, unsure']().revision }, time(60), seen.unknown);
  assert.ok('refused' in unsure && /[Cc]ancel the run/.test(unsure.refused), JSON.stringify(unsure));
});

test('an attempt is authorized only when every attempt that it replaces has ended, however it ended', () => {
  const over = [STATES.exited(), STATES.lost(), STATES['never started']()];
  assert.equal(authorized('b', over).lifecycle.kind, 'launching');
  for (const state of ['sent', 'running', 'orphaned', 'running, unsure', 'command over', 'command over, stop open']) {
    const open = STATES[state]();
    const made = authorizeAttempt({ id: 'b', replaces: [...over, open] }, T0);
    assert.ok('refused' in made && made.refused, state);
    const wait = waitOf(open.knowledge);
    if (wait) assert.ok(made.refused.includes(wait.reason), `${state}: the reason is passed on`);
  }
  assert.ok('refused' in authorizeAttempt({ id: 'a', replaces: [STATES.lost()] }, T0), 'an attempt id is used once');
});

test('an exit code cannot be written for a lost or never started attempt', () => {
  // @ts-expect-error A loss has no exit code.
  const lost: Attempt['lifecycle'] = { kind: 'ended', at: CLAIMED, end: { kind: 'lost', evidence: 'released', code: 137 } };
  // @ts-expect-error Nothing ran.
  const never: Attempt['lifecycle'] = { kind: 'ended', at: CLAIMED, end: { kind: 'never-started', why: 'x', code: 1 } };
  // @ts-expect-error Only the owner can end an attempt whose stop is unresolved.
  const open: Attempt['lifecycle'] = { kind: 'ended', at: CLAIMED, end: { kind: 'exited', code: 0, stopped: 'unresolved' } };
  assert.ok(lost && never && open);
});
