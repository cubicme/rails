import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Runner } from '../shared/broker';
import type { Request, Step, StepRecord } from '../shared/types';
import { attemptCwd, commandForSession, continuationCommand, continuationEnv, pinOf, pinStep, promptContinuation, runnerRequest } from './continuation';
import type { Continuation } from './continuation';
import { runnerRecordOf } from './engine';
import type { AgentInvocation } from './interfaces';
import { FakeBrokerClient, FakeHarnessAdapter } from './testing/fakes';

const AT = '2026-10-21T10:00:00.000Z';

/** A runner as the fake broker hands it out: codex on chatgpt for gpt-6-astra at high effort. */
function codexRunner(extra: Partial<Runner> = {}): Runner {
  const assignment = new FakeBrokerClient().decide({ key: 'run1/2', model: 'gpt-6-astra', effort: 'high' });
  assert.equal(assignment.kind, 'runner');
  return { ...assignment.runner, ...extra };
}

function asking(extra: Partial<StepRecord> = {}): StepRecord {
  return {
    index: 2,
    stepId: 'impl',
    stepName: 'Implement',
    kind: 'agent',
    runner: runnerRecordOf(codexRunner()),
    session: 'thread-1',
    context: { vars: { cwd: '/work/app' }, artifacts: [] },
    protocol: { outcomes: [], outcomeRequired: false, artifactsDir: '/a' },
    startedAt: AT,
    status: 'succeeded',
    messageArtifact: '2-implement.md',
    artifactsOut: [],
    ...extra,
  };
}

function continuation(rec = asking()): Extract<Continuation, { kind: 'answer' }> {
  const request: Request = {
    id: 'q1',
    runId: 'run1',
    stepIndex: rec.index,
    stepName: rec.stepName,
    to: 'user',
    title: 'Does it work?',
    options: ['works', 'broken'],
    status: 'answered',
    createdAt: AT,
    answer: { option: 'broken', text: 'crashes on rotate', by: 'user', at: AT },
  };
  return { kind: 'answer', request, answer: request.answer!, asking: rec };
}

const work = {};
const personal = { personal: true };

const inv: AgentInvocation = { promptFile: '/s/prompt.md', logFile: '/s/log.txt', lastMessageFile: '/s/last.md', cwd: '/work/app' };

const step: Step = {
  id: 'impl',
  name: 'Implement',
  kind: 'agent',
  model: 'fable',
  effort: 'max',
  needs: ['resume'],
  dispatch: 'Build it.',
  script: '',
  bindings: { model: 'which' },
  position: { x: 0, y: 0 },
};

describe('pinOf', () => {
  test('the harness and account of the earlier runner; nothing for a script or a legacy record without a runner', () => {
    assert.deepEqual(pinOf(asking()), { harness: 'codex', account: 'chatgpt' });
    assert.equal(pinOf(asking({ runner: undefined })), undefined);
    assert.equal(pinOf(asking({ kind: 'script', runner: undefined })), undefined);
  });
});

describe('pinStep', () => {
  test("the earlier runner's model and effort replace the resolved ones; needs and the rest stay", () => {
    assert.deepEqual(pinStep(step, asking()), { ...step, model: 'gpt-6-astra', effort: 'high' });
  });

  test('a runner on the harness default effort leaves the step without one', () => {
    const { effort: _effort, ...onDefault } = runnerRecordOf(codexRunner());
    const pinned = pinStep(step, asking({ runner: onDefault }));
    assert.equal(pinned.model, 'gpt-6-astra');
    assert.ok(!('effort' in pinned), 'no effort means the harness default');
  });

  test('a script continuation, or a record without a runner, keeps its step', () => {
    assert.equal(pinStep(step, asking({ kind: 'script', runner: undefined })), step);
    assert.equal(pinStep(step, asking({ runner: undefined })), step);
  });
});

describe('pinned needs follow the driver that ran', () => {
  const claudeInteractive = () => {
    const assignment = new FakeBrokerClient().decide({ key: 'run1/2', model: 'opus', needs: ['interactive'] });
    assert.equal(assignment.kind, 'runner');
    return runnerRecordOf(assignment.runner);
  };

  test('a continuation of an attempt that ran in batch on a fallback harness does not demand the interactive driver', () => {
    // A migrated step: driver interactive became needs interactive, while its old record ran on codex in batch.
    const rec = asking();
    assert.deepEqual([rec.runner?.harness, rec.runner?.kind, rec.runner?.driver], ['codex', 'codex', 'batch']);
    const interactive: Step = { ...step, model: 'opus', needs: ['interactive'] };
    const pinned = pinStep(interactive, rec);
    assert.ok(!('needs' in pinned), 'no need is left');
    assert.deepEqual(runnerRequest('run1/3', pinned, work, rec), {
      key: 'run1/3',
      model: 'gpt-6-astra',
      effort: 'high',
      pin: { harness: 'codex', account: 'chatgpt' },
    });
    // Other needs stay.
    assert.deepEqual(pinStep({ ...interactive, needs: ['interactive', 'resume'] }, rec).needs, ['resume']);
  });

  test('a continuation of an attempt that ran on the interactive driver keeps demanding it', () => {
    const rec = asking({ runner: claudeInteractive() });
    assert.deepEqual(pinStep({ ...step, needs: ['interactive'] }, rec).needs, ['interactive']);
    assert.deepEqual(pinStep({ ...step, needs: ['resume'] }, rec).needs, ['resume', 'interactive']);
    const { needs: _needs, ...withoutNeeds } = step;
    const pinned = pinStep(withoutNeeds, rec);
    assert.deepEqual(pinned.needs, ['interactive']);
    assert.deepEqual(runnerRequest('run1/3', pinned, work, rec).needs, ['interactive']);
    assert.deepEqual(runnerRequest('run1/3', pinned, work, rec).pin, { harness: 'claude', account: 'claude-work' });
  });
});

describe('runnerRequest', () => {
  test("a fresh dispatch asks with the step's model, effort and needs, personal when the context is, without a pin", () => {
    assert.deepEqual(runnerRequest('run1/0', step, personal), {
      key: 'run1/0',
      model: 'fable',
      effort: 'max',
      personal: true,
      needs: ['resume'],
    });
    const plain: Step = { ...step, effort: undefined, needs: undefined };
    for (const context of [work, { personal: false }]) {
      assert.deepEqual(runnerRequest('run1/0', plain, context), { key: 'run1/0', model: 'fable' }, 'absent fields stay absent');
    }
  });

  test("a pinned dispatch asks for the earlier runner's harness and account, still personal in a personal context", () => {
    const rec = asking();
    assert.deepEqual(runnerRequest('run1/3', pinStep(step, rec), personal, rec), {
      key: 'run1/3',
      model: 'gpt-6-astra',
      effort: 'high',
      personal: true,
      needs: ['resume'],
      pin: { harness: 'codex', account: 'chatgpt' },
    });
    assert.ok(!('pin' in runnerRequest('run1/3', step, work, asking({ runner: undefined }))), 'a legacy record is dispatched fresh');
  });
});

describe('continuationCommand', () => {
  test('resumes the asking session on the same harness and account when the cwd did not move', () => {
    const adapter = new FakeHarnessAdapter('codex');
    const runner = codexRunner();
    const out = continuationCommand(adapter, inv, runner, continuation());
    assert.deepEqual(out, { command: adapter.resumeCommand(inv, runner, 'thread-1'), resumed: true });
    assert.equal(adapter.commands.length, 0);
  });

  test('starts fresh without a session, without a resume template, when the cwd moved, or on another login', () => {
    const fresh = (runner: Runner, c: Continuation, at = inv) => {
      const adapter = new FakeHarnessAdapter('codex');
      const out = continuationCommand(adapter, at, runner, c);
      assert.equal(adapter.resumes.length, 0, 'resume is not even tried when the session cannot carry over');
      return out;
    };
    const runner = codexRunner();
    const expected = { command: new FakeHarnessAdapter('codex').command(inv, runner), resumed: false };
    assert.deepEqual(fresh(runner, continuation(asking({ session: undefined }))), expected);
    assert.deepEqual(fresh({ ...runner, command: { run: runner.command.run } }, continuation()), expected);
    assert.equal(fresh(runner, continuation(), { ...inv, cwd: '/work/app-wt' }).resumed, false);
    assert.deepEqual(fresh({ ...runner, account: 'chatgpt-2' }, continuation()).resumed, false);
    assert.deepEqual(fresh(runner, continuation(asking({ runner: undefined }))).resumed, false);
  });
});

describe('commandForSession', () => {
  test('resumes a failed attempt the same way', () => {
    const adapter = new FakeHarnessAdapter('codex');
    const runner = codexRunner();
    assert.equal(commandForSession(adapter, inv, runner, asking({ status: 'failed' })).resumed, true);
    assert.deepEqual(adapter.resumes.map((r) => r.session), ['thread-1']);
  });

  test("an attempt that ran in its step's own directory resumes there, not in the run's cwd", () => {
    const runner = codexRunner();
    const inWorktree = asking({ cwd: '/work/wt-1' });
    const at = (cwd: string) => commandForSession(new FakeHarnessAdapter('codex'), { ...inv, cwd }, runner, inWorktree).resumed;
    assert.equal(at('/work/wt-1'), true);
    assert.equal(at('/work/app'), false, "the run's cwd is not where that session ran");
  });
});

describe('attemptCwd', () => {
  test("the step's own directory when it had one, else the run's cwd it was dispatched with", () => {
    assert.equal(attemptCwd(asking()), '/work/app');
    assert.equal(attemptCwd(asking({ cwd: '/work/wt-1' })), '/work/wt-1');
    assert.equal(attemptCwd(asking({ context: { vars: {}, artifacts: [] } })), '');
  });
});

describe('continuationEnv', () => {
  test('the answer, the chosen option, the title and the request as JSON', () => {
    const c = continuation();
    assert.deepEqual(continuationEnv(c), {
      WF_ANSWER: 'crashes on rotate',
      WF_ANSWER_OPTION: 'broken',
      WF_REQUEST_TITLE: 'Does it work?',
      WF_REQUEST_JSON: JSON.stringify(c.request),
    });
    const { answer } = c;
    delete answer.option;
    assert.equal(continuationEnv(c).WF_ANSWER_OPTION, '');
  });
});

describe('promptContinuation', () => {
  test('the request, its answer and where the asking step’s message is', () => {
    const c = continuation();
    assert.deepEqual(promptContinuation(c), { answer: { request: c.request, answer: c.answer, askedAt: { stepIndex: 2, messageArtifact: '2-implement.md' } } });
  });
});
