import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AccountAvailability, RunnerRequest } from '../../shared/broker';
import { availabilityOf, exhaustedWindow, fableWeek, testConfig } from '../testing/fakes';
import { buildCatalog } from './catalog';
import type { RunnerDecision } from './events';
import { decideRunner } from './selection';

const catalog = buildCatalog(testConfig());

/** Every account has room unless `changes` says otherwise. */
function usage(changes: Record<string, Partial<Omit<AccountAvailability, 'accountId'>>> = {}): AccountAvailability[] {
  return catalog.accounts.map((a) => availabilityOf(a.id, changes[a.id]));
}

function decide(request: Omit<RunnerRequest, 'key'>, availability = usage()): RunnerDecision {
  return decideRunner({ request: { key: 'run-1/0', ...request }, catalog, availability });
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
    decideRunner({ request: { key: 'run-1/0', ...request }, catalog: twoHarnesses, availability: room });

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
  assert.match(reasonOf(fable), /claude-work: Week \(Fable\) is exhausted/);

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

  const first = decideRunner({ request, catalog, availability });
  const second = decideRunner({ request, catalog, availability });

  assert.deepEqual({ request, catalog, availability }, before);
  assert.deepEqual(first, second);
});
