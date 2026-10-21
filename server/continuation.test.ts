import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Request, Step, StepRecord } from '../shared/types';
import { continuationCommand, continuationEnv, pinnedSettings, pinStep, promptAnswer } from './continuation';
import type { AgentInvocation } from './interfaces';
import type { Continuation } from './requests';
import { FakeAdapter } from './testing/fakes';

const AT = '2026-10-21T10:00:00.000Z';

function asking(extra: Partial<StepRecord> = {}): StepRecord {
  return {
    index: 2,
    stepId: 'impl',
    stepName: 'Implement',
    kind: 'agent',
    preferredAgent: 'claude',
    agent: 'codex',
    allocationReason: 'claude quota exceeded, using codex',
    effort: 'high',
    driver: 'batch',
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

function continuation(rec = asking()): Continuation {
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
  return { request, answer: request.answer!, asking: rec };
}

const inv: AgentInvocation = { promptFile: '/s/prompt.md', logFile: '/s/log.txt', lastMessageFile: '/s/last.md', cwd: '/work/app' };

describe('pinnedSettings', () => {
  test('the asking record’s model, effort and driver, only those it has', () => {
    assert.deepEqual(pinnedSettings(asking()), { effort: 'high', driver: 'batch' });
    assert.deepEqual(pinnedSettings(asking({ model: 'opus', effort: undefined, driver: 'interactive' })), { model: 'opus', driver: 'interactive' });
  });
});

describe('pinStep', () => {
  const step: Step = {
    id: 'impl',
    name: 'Implement',
    kind: 'agent',
    agent: 'claude',
    model: 'opus',
    effort: 'max',
    driver: 'interactive',
    dispatch: 'Build it.',
    script: '',
    bindings: { model: 'which' },
    position: { x: 0, y: 0 },
  };

  test('the serving agent and the asking settings replace the resolved ones; the rest stays', () => {
    const { model: _model, ...onDefaultModel } = step;
    const pinned = pinStep(step, asking());
    assert.deepEqual(pinned, { ...onDefaultModel, agent: 'codex', effort: 'high', driver: 'batch' });
    assert.ok(!('model' in pinned), 'an asking record on the default model leaves the step on it');
  });

  test('a script continuation keeps its step', () => {
    assert.equal(pinStep(step, asking({ kind: 'script' })), step);
  });
});

describe('continuationCommand', () => {
  test('resumes the asking session when the adapter can and the cwd did not move', () => {
    const adapter = new FakeAdapter('codex');
    adapter.resumeTemplate = true;
    const c = continuation();
    const out = continuationCommand(adapter, inv, { effort: 'high' }, c);
    assert.deepEqual(out, { command: `fake-codex --resume thread-1 < "/s/prompt.md" | tee "/s/log.txt"`, resumed: true });
    assert.deepEqual(adapter.resumes, [{ inv, settings: { effort: 'high' }, session: 'thread-1' }]);
    assert.equal(adapter.commands.length, 0);
  });

  test('starts fresh without a session, without a resume template, or when the cwd moved', () => {
    const fresh = `fake-codex < "/s/prompt.md" | tee "/s/log.txt"`;
    const noTemplate = new FakeAdapter('codex');
    assert.deepEqual(continuationCommand(noTemplate, inv, {}, continuation()), { command: fresh, resumed: false });

    const adapter = new FakeAdapter('codex');
    adapter.resumeTemplate = true;
    assert.deepEqual(continuationCommand(adapter, inv, {}, continuation(asking({ session: undefined }))), { command: fresh, resumed: false });
    assert.deepEqual(continuationCommand(adapter, { ...inv, cwd: '/work/app-wt' }, {}, continuation()), { command: fresh, resumed: false });
    assert.equal(adapter.resumes.length, 0, 'resume is not even tried when the session cannot carry over');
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

describe('promptAnswer', () => {
  test('the request, its answer and where the asking step’s message is', () => {
    const c = continuation();
    assert.deepEqual(promptAnswer(c), { request: c.request, answer: c.answer, askedAt: { stepIndex: 2, messageArtifact: '2-implement.md' } });
  });
});
