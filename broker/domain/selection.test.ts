import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AccountAvailability, RunnerRequest } from '../../shared/broker';
import { TEST_NOW, availabilityOf, exhaustedWindow, fableWeek, testConfig } from '../testing/fakes';
import { buildCatalog } from './catalog';
import type { RunnerDecision } from './events';
import { decideRunner } from './selection';

const catalog = buildCatalog(testConfig());

/** Every account has room unless `changes` says otherwise. */
function usage(changes: Record<string, Partial<Omit<AccountAvailability, 'accountId'>>> = {}): AccountAvailability[] {
  return catalog.accounts.map((a) => availabilityOf(a.id, changes[a.id]));
}

function decide(
  request: Omit<RunnerRequest, 'key'>,
  availability = usage(),
  options: { fallback?: string; now?: string } = {},
): RunnerDecision {
  const now = new Date(options.now ?? TEST_NOW);
  return decideRunner({ request: { key: 'run-1/0', ...request }, catalog, availability, now, fallback: options.fallback });
}

/** "harness on account" for a runner, or "none". */
function picked(decision: RunnerDecision): string {
  return decision.kind === 'runner' ? `${decision.harness.id} on ${decision.account.id}` : 'none';
}

function reasonOf(decision: RunnerDecision): string {
  return decision.reason;
}

const SESSION_OUT = { windows: [exhaustedWindow({ resetsAt: '2026-11-02T14:00:00.000Z' })] };

test('a personal step never runs on the work account, even when the personal account is exhausted (then none)', () => {
  assert.equal(picked(decide({ model: 'fable', personal: true })), 'claude on claude-personal');

  const decision = decide({ model: 'fable', personal: true }, usage({ 'claude-personal': SESSION_OUT }));

  assert.equal(picked(decision), 'none');
  assert.equal(
    reasonOf(decision),
    'no account can run fable for a personal step now (claude-work: serves only work steps; ' +
      'claude-personal: Session is exhausted until 2026-11-02T14:00:00.000Z)',
  );
});

test('a work step runs on the work account while it has room, and on the personal account when the work account is exhausted, with the reason recorded', () => {
  const preferred = decide({ model: 'opus' });
  assert.equal(picked(preferred), 'claude on claude-work');
  assert.match(reasonOf(preferred), /^preferred: claude on work account claude-work/);

  const fallback = decide({ model: 'opus' }, usage({ 'claude-work': SESSION_OUT }));
  assert.equal(picked(fallback), 'claude on claude-personal');
  assert.equal(
    reasonOf(fallback),
    'work accounts exhausted; using personal account claude-personal ' +
      '(claude-work: Session is exhausted until 2026-11-02T14:00:00.000Z)',
  );
});

test('a work step gets none when the work and the personal accounts are both exhausted', () => {
  const decision = decide({ model: 'opus' }, usage({ 'claude-work': SESSION_OUT, 'claude-personal': SESSION_OUT }));

  assert.equal(picked(decision), 'none');
  assert.match(reasonOf(decision), /claude-work: Session is exhausted/);
  assert.match(reasonOf(decision), /claude-personal: Session is exhausted/);
});

test('a work account on a later harness beats a personal account on an earlier harness', () => {
  const config = testConfig();
  // pi comes after claude and also runs opus. The work login works only with pi; the personal one only with claude.
  config.harnesses.pi = {
    kind: 'pi',
    label: 'Pi',
    drivers: { batch: { command: 'pi -p {model_args} < "{prompt_file}" | tee "{log_file}"' } },
    defaultDriver: 'batch',
    capabilities: ['resume'],
    models: { opus: { id: 'anthropic/claude-opus-5-5', efforts: ['low', 'medium', 'high'] } },
  };
  config.accounts[0].harnesses = ['pi'];
  const twoHarnesses = buildCatalog(config);
  const room = twoHarnesses.accounts.map((a) => availabilityOf(a.id));
  const ask = (request: Omit<RunnerRequest, 'key'>) =>
    decideRunner({ request: { key: 'run-1/0', ...request }, catalog: twoHarnesses, availability: room, now: new Date(TEST_NOW) });

  const work = ask({ model: 'opus' });
  assert.equal(picked(work), 'pi on claude-work');
  assert.equal(reasonOf(work), 'preferred: pi on work account claude-work, the first with room for opus');

  const personal = ask({ model: 'opus', personal: true });
  assert.equal(picked(personal), 'claude on claude-personal');
  assert.match(reasonOf(personal), /^personal step: claude on claude-personal/);
});

test('an account that serves work and personal steps runs both, as the first choice', () => {
  const work = decide({ model: 'gpt-6-astra' });
  const personal = decide({ model: 'gpt-6-astra', personal: true });

  assert.equal(picked(work), 'codex on chatgpt');
  assert.equal(picked(personal), 'codex on chatgpt');
  assert.match(reasonOf(personal), /^personal step: codex on chatgpt/);
});

test('a fable step gets none when only the Fable week is exhausted, while an opus step on the same account runs', () => {
  const fableOut = usage({ 'claude-work': { windows: [fableWeek()] }, 'claude-personal': { windows: [fableWeek()] } });

  const fable = decide({ model: 'fable' }, fableOut);
  assert.equal(picked(fable), 'none');
  assert.match(reasonOf(fable), /claude-work: Fable is exhausted/);

  assert.equal(picked(decide({ model: 'opus' }, fableOut)), 'claude on claude-work');
});

test('a step that needs the Artifact tool gets claude with the interactive driver; one that needs a skill no harness has gets none', () => {
  const artifact = decide({ model: 'opus', needs: ['interactive'] });
  assert.equal(picked(artifact), 'claude on claude-work');
  assert.equal(artifact.kind === 'runner' && artifact.driver, 'interactive');

  const batch = decide({ model: 'opus' });
  assert.equal(batch.kind === 'runner' && batch.driver, 'batch');

  const skill = decide({ model: 'opus', needs: ['skill:advanced-team-skills'] });
  assert.equal(picked(skill), 'none');
  assert.equal(
    reasonOf(skill),
    'no harness runs opus with needs skill:advanced-team-skills ' +
      '(claude: does not have skill:advanced-team-skills; codex: does not run opus)',
  );
});

test('a step whose effort no harness accepts for the model gets none naming the effort', () => {
  const decision = decide({ model: 'gpt-6-luna', effort: 'max' });

  assert.equal(picked(decision), 'none');
  assert.match(reasonOf(decision), /^no harness runs gpt-6-luna with effort max \(/);
});

test('the runner keeps the requested effort, and has none when none was asked', () => {
  const high = decide({ model: 'opus', effort: 'high' });
  const plain = decide({ model: 'opus' });

  assert.equal(high.kind === 'runner' && high.effort, 'high');
  assert.equal(plain.kind, 'runner');
  assert.equal('effort' in plain, false);
});

test('codex says gpt-6-astra is unavailable: an astra step gets none; a luna step runs', () => {
  const astraOut = usage({ chatgpt: { unavailableModels: ['gpt-6-astra'] } });

  const astra = decide({ model: 'gpt-6-astra' }, astraOut);
  assert.equal(picked(astra), 'none');
  assert.equal(reasonOf(astra), 'no account can run gpt-6-astra now (chatgpt: gpt-6-astra is unavailable on this account)');
  assert.equal(astra.kind === 'none' && astra.retryAt, undefined);

  assert.equal(picked(decide({ model: 'gpt-6-luna' }, astraOut)), 'codex on chatgpt');
});

test('a pinned continuation keeps its harness and account, and gets none when that account is exhausted', () => {
  const pin = { harness: 'claude', account: 'claude-personal' };

  const kept = decide({ model: 'opus', pin });
  assert.equal(picked(kept), 'claude on claude-personal');
  assert.equal(reasonOf(kept), 'pinned: claude on claude-personal, as the earlier attempt');

  const out = decide({ model: 'opus', pin }, usage({ 'claude-personal': SESSION_OUT }));
  assert.equal(picked(out), 'none');
  assert.equal(
    reasonOf(out),
    'no account can run opus on pinned account claude-personal now ' +
      '(claude-personal: Session is exhausted until 2026-11-02T14:00:00.000Z)',
  );
  assert.equal(out.kind === 'none' && out.retryAt, '2026-11-02T14:00:00.000Z');
});

test('a personal step pinned to the work account gets none: the pin never breaks the personal rule', () => {
  const decision = decide({ model: 'opus', personal: true, pin: { harness: 'claude', account: 'claude-work' } });

  assert.equal(picked(decision), 'none');
  assert.match(reasonOf(decision), /claude-work: serves only work steps/);
});

test('usage that cannot be read counts as available', () => {
  const unknown = usage({ 'claude-work': { error: 'keychain read timed out', windows: [] } });
  assert.equal(picked(decide({ model: 'opus' }, unknown)), 'claude on claude-work');

  // An account the usage reader does not list at all is unknown too.
  assert.equal(picked(decide({ model: 'opus' }, [])), 'claude on claude-work');
});

test('none carries retryAt = the earliest reset among the windows that blocked it', () => {
  const decision = decide(
    { model: 'opus' },
    usage({
      'claude-work': { windows: [exhaustedWindow({ resetsAt: '2026-11-02T14:00:00.000Z' })] },
      'claude-personal': {
        windows: [
          // The Fable week resets first, but it does not block opus.
          fableWeek('2026-11-02T10:00:00.000Z'),
          exhaustedWindow({ kind: 'weekly_all', label: 'Week', resetsAt: '2026-11-02T11:00:00.000Z' }),
        ],
      },
    }),
  );

  assert.equal(picked(decision), 'none');
  assert.equal(decision.kind === 'none' && decision.retryAt, '2026-11-02T11:00:00.000Z');
});

test('an account blocked by two windows has room again only when the later one resets', () => {
  const decision = decide(
    { model: 'opus', pin: { harness: 'claude', account: 'claude-work' } },
    usage({
      'claude-work': {
        windows: [
          exhaustedWindow({ resetsAt: '2026-11-02T14:00:00.000Z' }),
          exhaustedWindow({ kind: 'weekly_all', label: 'Week', resetsAt: '2026-11-04T00:00:00.000Z' }),
        ],
      },
    }),
  );

  assert.equal(decision.kind === 'none' && decision.retryAt, '2026-11-04T00:00:00.000Z');
});

test('deciding never changes the request, the catalog or the availability, and gives the same answer twice', () => {
  const request: RunnerRequest = { key: 'run-1/0', model: 'opus', needs: ['interactive'] };
  const availability = usage({ 'claude-work': SESSION_OUT });
  const before = structuredClone({ request, catalog, availability });

  const now = new Date(TEST_NOW);
  const first = decideRunner({ request, catalog, availability, now, fallback: 'gpt-6-astra' });
  const second = decideRunner({ request, catalog, availability, now, fallback: 'gpt-6-astra' });

  assert.deepEqual({ request, catalog, availability }, before);
  assert.deepEqual(first, second);
});

const CLAUDE_OUT = { 'claude-work': SESSION_OUT, 'claude-personal': SESSION_OUT };
function ran(decision: RunnerDecision): string {
  return decision.kind === 'runner' ? `${decision.harness.id} on ${decision.account.id} runs ${decision.model.id}` : 'none';
}

test('another login for the same model wins over the fallback model', () => {
  const decision = decide({ model: 'opus' }, usage({ 'claude-work': SESSION_OUT }), { fallback: 'gpt-6-astra' });

  assert.equal(ran(decision), 'claude on claude-personal runs opus');
});

test('when no login can run opus the fallback model runs, with the effort kept and a reason naming both models and why opus could not run', () => {
  const decision = decide({ model: 'opus', effort: 'high' }, usage(CLAUDE_OUT), { fallback: 'gpt-6-astra' });

  assert.equal(ran(decision), 'codex on chatgpt runs gpt-6-astra');
  assert.equal(decision.kind === 'runner' && decision.effort, 'high');
  assert.equal(decision.kind === 'runner' && decision.driver, 'batch');
  assert.equal(
    reasonOf(decision),
    'fallback to gpt-6-astra: preferred: codex on work account chatgpt, the first with room for gpt-6-astra; ' +
      'no account can run opus now (claude-work: Session is exhausted until 2026-11-02T14:00:00.000Z; ' +
      'claude-personal: Session is exhausted until 2026-11-02T14:00:00.000Z)',
  );
});

test('the other way round, an astra step falls back to opus on the work login first', () => {
  const decision = decide({ model: 'gpt-6-astra' }, usage({ chatgpt: SESSION_OUT }), { fallback: 'opus' });

  assert.equal(ran(decision), 'claude on claude-work runs opus');
  assert.match(reasonOf(decision), /^fallback to opus: preferred: claude on work account claude-work/);
});

test('a personal step falls back only to accounts that serve personal steps', () => {
  const toAstra = decide({ model: 'opus', personal: true }, usage({ 'claude-personal': SESSION_OUT }), { fallback: 'gpt-6-astra' });
  assert.equal(ran(toAstra), 'codex on chatgpt runs gpt-6-astra');
  assert.match(reasonOf(toAstra), /^fallback to gpt-6-astra: personal step: codex on chatgpt/);

  const toOpus = decide({ model: 'gpt-6-astra', personal: true }, usage({ chatgpt: SESSION_OUT }), { fallback: 'opus' });
  assert.equal(ran(toOpus), 'claude on claude-personal runs opus');

  const nowhere = decide(
    { model: 'opus', personal: true },
    usage({ 'claude-personal': SESSION_OUT, chatgpt: SESSION_OUT }),
    { fallback: 'gpt-6-astra' },
  );
  assert.equal(picked(nowhere), 'none');
  assert.match(reasonOf(nowhere), /claude-work: serves only work steps/);
});

test('a pinned attempt never falls back to another model', () => {
  const decision = decide({ model: 'opus', pin: { harness: 'claude', account: 'claude-work' } }, usage(CLAUDE_OUT), { fallback: 'gpt-6-astra' });

  assert.equal(picked(decision), 'none');
  assert.doesNotMatch(reasonOf(decision), /gpt-6-astra/);
  assert.equal(decision.kind === 'none' && decision.retryAt, '2026-11-02T14:00:00.000Z');
});

test('a fable step whose Fable week is out falls back, while an opus step on the same logins does not need to', () => {
  const fableOut = usage({ 'claude-work': { windows: [fableWeek()] }, 'claude-personal': { windows: [fableWeek()] } });

  assert.equal(ran(decide({ model: 'fable' }, fableOut, { fallback: 'gpt-6-astra' })), 'codex on chatgpt runs gpt-6-astra');
  assert.equal(ran(decide({ model: 'opus' }, fableOut, { fallback: 'gpt-6-astra' })), 'claude on claude-work runs opus');
});

test('the fallback keeps every need and the effort: astra cannot take a skill, the Artifact tool or max effort, so the answer is none naming both models', () => {
  const out = usage(CLAUDE_OUT);
  const cases: [Omit<RunnerRequest, 'key'>, RegExp][] = [
    [{ model: 'opus', needs: ['skill:advanced-team-skills'] }, /^no harness runs opus with needs skill:advanced-team-skills .*; fallback to gpt-6-astra: no harness runs gpt-6-astra with needs skill:advanced-team-skills/],
    [{ model: 'opus', needs: ['interactive'] }, /^no account can run opus now .*; fallback to gpt-6-astra: no harness runs gpt-6-astra with needs interactive \(claude: does not run gpt-6-astra; codex: does not have interactive\)/],
    [{ model: 'opus', effort: 'max' }, /^no account can run opus now .*; fallback to gpt-6-astra: no harness runs gpt-6-astra with effort max/],
  ];
  for (const [request, reason] of cases) {
    const decision = decide(request, out, { fallback: 'gpt-6-astra' });
    assert.equal(picked(decision), 'none', JSON.stringify(request));
    assert.match(reasonOf(decision), reason);
  }
});

test('when neither model can run, retryAt is the earliest opening of any login of either model', () => {
  const astraFirst = decide(
    { model: 'opus' },
    usage({ ...CLAUDE_OUT, chatgpt: { windows: [exhaustedWindow({ kind: 'weekly', label: 'Week', resetsAt: '2026-11-02T11:00:00.000Z' })] } }),
    { fallback: 'gpt-6-astra' },
  );
  assert.equal(astraFirst.kind === 'none' && astraFirst.retryAt, '2026-11-02T11:00:00.000Z');

  const opusFirst = decide(
    { model: 'opus' },
    usage({ ...CLAUDE_OUT, chatgpt: { windows: [exhaustedWindow({ kind: 'weekly', label: 'Week', resetsAt: '2026-11-03T00:00:00.000Z' })] } }),
    { fallback: 'gpt-6-astra' },
  );
  assert.equal(opusFirst.kind === 'none' && opusFirst.retryAt, '2026-11-02T14:00:00.000Z');
  assert.match(reasonOf(opusFirst), /^no account can run opus now \(.*\); fallback to gpt-6-astra: no account can run gpt-6-astra now \(chatgpt: Week is exhausted/);
});

test('a live block skips the account even when its usage shows room, could not be read or is not listed', () => {
  const blocked = [{ account: 'claude-work', until: '2026-11-02T10:00:00.000Z' }];
  const room = decide({ model: 'opus', blocked });
  const failed = decide({ model: 'opus', blocked }, usage({ 'claude-work': { error: 'keychain read timed out' } }));
  const missing = decide({ model: 'opus', blocked }, []);

  for (const decision of [room, failed, missing]) assert.equal(picked(decision), 'claude on claude-personal');
  assert.equal(
    reasonOf(room),
    'work accounts exhausted; using personal account claude-personal ' +
      '(claude-work: refused an earlier attempt, blocked until 2026-11-02T10:00:00.000Z)',
  );
});

test('a block ends at its until: at that instant the account runs again', () => {
  const blocked = [{ account: 'claude-work', until: '2026-11-02T10:00:00.000Z' }];

  assert.equal(picked(decide({ model: 'opus', blocked }, usage(), { now: '2026-11-02T09:59:59.999Z' })), 'claude on claude-personal');
  assert.equal(picked(decide({ model: 'opus', blocked }, usage(), { now: '2026-11-02T10:00:00.000Z' })), 'claude on claude-work');
});

test('an account blocked and exhausted at once has room again when the later of the two ends', () => {
  const retryAt = (until: string) => {
    const decision = decide({ model: 'opus', personal: true, blocked: [{ account: 'claude-personal', until }] }, usage({ 'claude-personal': SESSION_OUT }));
    return decision.kind === 'none' ? decision.retryAt : 'a runner';
  };

  assert.equal(retryAt('2026-11-02T10:00:00.000Z'), '2026-11-02T14:00:00.000Z');
  assert.equal(retryAt('2026-11-02T15:00:00.000Z'), '2026-11-02T15:00:00.000Z');
});

test('a block on one account never blocks another, and an account id that is not in the catalog matches nobody', () => {
  const decision = decide({ model: 'opus', blocked: [{ account: 'claude-retired', until: '2026-11-02T10:00:00.000Z' }] });

  assert.equal(picked(decision), 'claude on claude-work');
});

test('an exhausted window with no reset time gives a check five minutes on, said to be a check and not an opening', () => {
  const decision = decide({ model: 'opus', personal: true }, usage({ 'claude-personal': { windows: [exhaustedWindow()] } }));

  assert.equal(decision.kind === 'none' && decision.retryAt, '2026-11-02T09:05:00.000Z');
  assert.match(reasonOf(decision), /; no reset time is known, so check again at 2026-11-02T09:05:00\.000Z$/);
});

test('a reset time that has already passed while the window is still exhausted is treated as unknown, never as a past retryAt', () => {
  const stale = { windows: [exhaustedWindow({ resetsAt: '2026-11-02T08:30:00.000Z' })] };
  const decision = decide({ model: 'opus', personal: true }, usage({ 'claude-personal': stale }));

  assert.equal(decision.kind === 'none' && decision.retryAt, '2026-11-02T09:05:00.000Z');
});

test('a known opening anywhere wins over a check, and the earliest known opening is the answer', () => {
  const decision = decide(
    { model: 'opus' },
    usage({ 'claude-work': { windows: [exhaustedWindow()] }, 'claude-personal': SESSION_OUT }),
  );

  assert.equal(decision.kind === 'none' && decision.retryAt, '2026-11-02T14:00:00.000Z');
  assert.doesNotMatch(reasonOf(decision), /check again/);
});

test('a model the provider calls unavailable gives no time on its own, but with a block or a window it is a check', () => {
  const unavailable = { unavailableModels: ['opus'] };
  const alone = decide({ model: 'opus', personal: true }, usage({ 'claude-personal': unavailable }));
  assert.equal(alone.kind === 'none' && alone.retryAt, undefined);

  const withBlock = decide(
    { model: 'opus', personal: true, blocked: [{ account: 'claude-personal', until: '2026-11-02T10:00:00.000Z' }] },
    usage({ 'claude-personal': unavailable }),
  );
  assert.equal(withBlock.kind === 'none' && withBlock.retryAt, '2026-11-02T09:05:00.000Z');
});
