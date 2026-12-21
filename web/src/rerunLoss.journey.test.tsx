// Journey: Re-run from a run whose step was lost. Whichever way Start a run is filled from it (the run
// page, a Runs row or a direct /runs?rerun= link), the form shows what to make sure of before Start:
// nothing the lost step started still runs, and repeating its work is safe. The run views come from the
// server's own projection of real domain attempts, so the page shows what the server would send.
// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/rerunLoss.journey.test.tsx
import './testing/dom';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { RunView } from '../../shared/api';
import type { Run, Workflow } from '../../shared/types';
import { toRunSummary, toRunView } from '../../server/api';
import { adoptLegacy, authorizeAttempt, observeAttempt } from '../../server/domain/attempt';
import { button, click, field, mountApp, row, waitFor, type MountedApp } from './testing/app';
import { serveFakeApi } from './testing/fakeApi';

const at = '2026-12-18T09:00:00.000Z';
const build: Workflow = {
  id: 'w1', name: 'build', version: 2, initialStepId: 's1', variables: [], edges: [], createdAt: at, updatedAt: at,
  steps: [{ id: 's1', name: 'Implement', kind: 'script', model: '', dispatch: '', script: 'make', position: { x: 0, y: 0 } }],
};
const context = { id: 'c1', name: 'rails', cwd: '/work/rails', text: '', createdAt: at, updatedAt: at };

type Ending = 'released' | 'no-process' | 'exit';

/** A failed run `id` whose one step ended as `ending`: lost by `released` (supervised), lost by `no-process` (an older Rails), or a real exit 7. */
function failedRun(id: string, ending: Ending, request: string): RunView {
  const t0 = Date.parse(at);
  const authorized = ending === 'no-process' ? adoptLegacy(`${id}-a`, at) : authorizeAttempt({ id: `${id}-a`, replaces: [] }, t0);
  if ('refused' in authorized) throw new Error(authorized.refused);
  const initial = authorized;
  const seen = ending === 'exit'
    ? ({ kind: 'completed', code: 7, claimedAt: at, at, stopped: false } as const)
    : ({ kind: 'dead', claimedAt: at, evidence: ending } as const);
  const observed = observeAttempt(initial, { attemptId: `${id}-a`, revision: initial.revision, by: 'observe', seen }, t0);
  const { attempt } = observed;
  const run: Run = {
    ...(ending === 'no-process' ? {} : { execution: 'supervised' as const }),
    id, workflowId: 'w1', workflow: { ...build, name: `${ending} job` }, contextId: 'c1', context, request, variables: {},
    current: { vars: {}, artifacts: [] }, status: 'failed', error: 'step Implement failed', pending: [], joins: {}, pauseRequested: false,
    requests: [], createdAt: at, updatedAt: at,
    history: [{
      index: 0, stepId: 's1', stepName: 'Implement', kind: 'script', context: { vars: {}, artifacts: [] },
      protocol: { outcomes: [], outcomeRequired: false, artifactsDir: '/a' }, startedAt: at, finishedAt: at, status: 'failed', artifactsOut: [], attempt,
    }],
  };
  return toRunView(run);
}

const runs: Record<Ending, RunView> = {
  released: failedRun('r-rel', 'released', 'Redo released'),
  'no-process': failedRun('r-old', 'no-process', 'Redo no-process'),
  exit: failedRun('r-exit', 'exit', 'Redo exit'),
};

/** The Runs API with the three failed runs. Every question the page asks is answered yes and kept. */
function serve() {
  const prompts: string[] = [];
  window.confirm = (question?: string) => {
    prompts.push(String(question));
    return true;
  };
  const api = serveFakeApi({
    'GET /api/runs': () => Object.values(runs).map(toRunSummary),
    ...Object.fromEntries(Object.values(runs).flatMap((r) => [
      [`GET /api/runs/${r.id}`, () => r],
      [`GET /api/runs/${r.id}/terminal`, () => ({ runId: r.id, state: 'none', actions: [], closes: [] })],
      [`GET /api/runs/${r.id}/steps/0/log`, () => ({ runId: r.id, index: 0, log: '' })],
    ])),
    'GET /api/requests': () => [],
    'GET /api/workflows': () => [build],
    'GET /api/contexts': () => [context],
    'POST /api/runs': () => ({ id: 'r9' }),
    'GET /api/runs/r9': () => ({ ...runs.exit, id: 'r9', status: 'running', standing: undefined }),
  });
  return { api, prompts };
}

/** The caution Start a run shows while it is filled, or undefined. */
const caution = () => document.querySelector('form .rerun-caution')?.textContent ?? undefined;

let app: MountedApp | undefined;
afterEach(() => app?.unmount());

const entries = ['the run page', 'a Runs row', 'a direct link'] as const;

for (const ending of ['released', 'no-process', 'exit'] as const) {
  for (const entry of entries) {
    const lost = ending !== 'exit';
    test(`Re-run of a run ${lost ? `lost by ${ending}` : 'that exited 7'} from ${entry} ${lost ? 'shows the caution in the form before Start' : 'shows no caution'}`, async () => {
      const source = runs[ending];
      assert.equal(source.standing?.[0]?.phase, lost ? 'lost' : undefined, 'the server reports the step as the test means');
      const { api, prompts } = serve();
      app = await mountApp(entry === 'the run page' ? `/runs/${source.id}` : entry === 'a Runs row' ? '/runs' : `/runs?rerun=${source.id}`);
      if (entry === 'the run page') await click(await waitFor(() => button('Re-run'), 'Re-run in the header'));
      if (entry === 'a Runs row') await click(button('Re-run', await waitFor(() => row(`${ending} job`), 'the row'))!);

      await waitFor(() => field<HTMLTextAreaElement>('Request')?.value === source.request, 'the form filled from the run');
      const shown = caution();
      if (lost) {
        assert.ok(shown, 'the form shows a caution while it is filled from the lost run');
        assert.match(shown, /separate run that does all of its work again/);
        assert.match(shown, /#0 Implement was lost/);
        assert.match(shown, /nothing it started still runs/, 'a detached tool may still run');
        assert.match(shown, /repeating its work is safe/, 'outside effects may repeat');
      } else {
        assert.equal(shown, undefined, 'a real exit needs no caution');
      }
      // The run page asks before it opens the form, as before; the other ways open it at once.
      assert.equal(prompts.length, lost && entry === 'the run page' ? 1 : 0);
      assert.deepEqual(api.bodiesSentTo('POST /api/runs'), [], 'nothing is started before Start');

      await click(button('Start')!);
      await waitFor(() => api.bodiesSentTo('POST /api/runs').length === 1, 'Start sends one start');
    });
  }
}

test('the caution follows the run the form is filled from: a second Re-run of a normal run clears it, and back again shows it', async () => {
  const { api } = serve();
  app = await mountApp('/runs');
  await click(button('Re-run', await waitFor(() => row('released job'), 'the lost row'))!);
  await waitFor(() => field<HTMLTextAreaElement>('Request')?.value === 'Redo released', 'filled from the lost run');
  assert.match(caution() ?? '', /#0 Implement was lost/);

  await click(button('Re-run', row('exit job')!)!);
  await waitFor(() => field<HTMLTextAreaElement>('Request')?.value === 'Redo exit', 'filled from the run that exited');
  assert.equal(caution(), undefined, 'no caution from the earlier fill is left');

  await click(button('Re-run', row('no-process job')!)!);
  await waitFor(() => field<HTMLTextAreaElement>('Request')?.value === 'Redo no-process', 'filled from the older lost run');
  assert.match(caution() ?? '', /An older|#0 Implement was lost/);
  assert.deepEqual(api.bodiesSentTo('POST /api/runs'), []);
});

test('a fresh Start a run, not filled from a run, shows no caution', async () => {
  serve();
  app = await mountApp('/runs');
  await waitFor(() => button('Start'), 'the form');
  assert.equal(caution(), undefined);
});
