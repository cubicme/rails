import type { Agent, Step, VariableDef } from './types';
import {
  bindableFields,
  resolveStep,
  resolveWorkflow,
  runVariables,
  variableDefaults,
  variableOptions,
  variableValueProblem,
} from './variables';

// Same dynamic node:test import as validate.test.ts: web/tsconfig.json includes ../shared without Node types.
type TestFn = (name: string, fn: () => void) => void;
const load = (specifier: string): Promise<unknown> => import(specifier);
const { describe, it } = (await load('node:test')) as { describe: TestFn; it: TestFn };
const { default: assert } = (await load('node:assert/strict')) as {
  default: {
    deepEqual(actual: unknown, expected: unknown): void;
    equal(actual: unknown, expected: unknown): void;
    match(actual: string, expected: RegExp): void;
    ok(value: unknown): void;
  };
};

const agents: Agent[] = [
  {
    id: 'claude',
    label: 'Claude',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    models: [{ id: 'opus', label: 'Opus' }, { id: 'fable' }],
  },
  { id: 'codex', label: 'Codex', efforts: ['low', 'medium', 'high'], models: [{ id: 'gpt-5.5' }] },
];

function agentStep(over: Partial<Step> = {}): Step {
  return {
    id: 'plan',
    name: 'Planning',
    kind: 'agent',
    agent: 'claude',
    model: 'fable',
    effort: 'medium',
    dispatch: 'Plan it.',
    script: '',
    position: { x: 0, y: 0 },
    ...over,
  };
}

const effortVar: VariableDef = { name: 'planning_effort', type: 'effort', default: 'medium' };
const modelVar: VariableDef = { name: 'reviewer_model', type: 'model', default: '' };
const agentVar: VariableDef = { name: 'worker', type: 'agent', default: 'claude' };
const textVar: VariableDef = { name: 'ticket', type: 'string', default: '' };

describe('bindableFields', () => {
  it('lets agent steps bind everything but script, and script steps only script', () => {
    assert.deepEqual(bindableFields('agent'), ['agent', 'model', 'effort', 'dispatch']);
    assert.deepEqual(bindableFields('script'), ['script']);
  });
});

describe('variableDefaults', () => {
  it('maps each declared variable to its default', () => {
    assert.deepEqual(variableDefaults([effortVar, textVar]), { planning_effort: 'medium', ticket: '' });
  });
});

describe('resolveStep', () => {
  it('replaces each bound field with the variable value and drops the bindings', () => {
    const step = agentStep({
      bindings: { agent: 'worker', model: 'm', effort: 'planning_effort', dispatch: 'task' },
    });
    const resolved = resolveStep(step, { worker: 'codex', m: 'gpt-5.5', planning_effort: 'high', task: 'Go.' });
    assert.equal(resolved.agent, 'codex');
    assert.equal(resolved.model, 'gpt-5.5');
    assert.equal(resolved.effort, 'high');
    assert.equal(resolved.dispatch, 'Go.');
    assert.ok(!('bindings' in resolved));
  });

  it('unsets model and effort bound to an empty value', () => {
    const resolved = resolveStep(agentStep({ bindings: { model: 'm', effort: 'e' } }), { m: '', e: '' });
    assert.ok(!('model' in resolved));
    assert.ok(!('effort' in resolved));
  });

  it('resolves a missing variable to an empty value', () => {
    const resolved = resolveStep(agentStep({ bindings: { dispatch: 'gone' } }), {});
    assert.equal(resolved.dispatch, '');
  });

  it('leaves fields the step kind ignores alone', () => {
    const step = agentStep({ kind: 'script', script: 'echo hi', bindings: { effort: 'e', script: 's' } });
    const resolved = resolveStep(step, { e: 'max', s: 'echo bound' });
    assert.equal(resolved.effort, 'medium');
    assert.equal(resolved.script, 'echo bound');
  });

  it('does not change its input', () => {
    const step = agentStep({ bindings: { effort: 'planning_effort' } });
    const copy = structuredClone(step);
    resolveStep(step, { planning_effort: 'max' });
    assert.deepEqual(step, copy);
  });

  it('resolves every step of a workflow', () => {
    const wf = { name: 'x', steps: [agentStep({ bindings: { effort: 'planning_effort' } })] };
    assert.equal(resolveWorkflow(wf, { planning_effort: 'xhigh' }).steps[0].effort, 'xhigh');
    assert.equal(wf.steps[0].effort, 'medium');
  });
});

describe('variableValueProblem', () => {
  it('accepts valid values for each type', () => {
    for (const [def, value] of [
      [effortVar, ''],
      [effortVar, 'max'],
      [modelVar, ''],
      [modelVar, 'gpt-5.5'],
      [agentVar, 'codex'],
      [textVar, 'anything'],
    ] as const) {
      assert.equal(variableValueProblem(def, value, agents), undefined);
    }
  });

  it('names the variable when the value is invalid for its type', () => {
    assert.match(variableValueProblem(effortVar, 'turbo', agents)!, /"planning_effort".*"turbo"/);
    assert.match(variableValueProblem(modelVar, 'gpt-9', agents)!, /"reviewer_model".*"gpt-9"/);
    assert.match(variableValueProblem(agentVar, '', agents)!, /"worker"/);
    assert.match(variableValueProblem(agentVar, 'gemini', agents)!, /"worker".*"gemini"/);
  });
});

describe('runVariables', () => {
  it('starts from the defaults and applies given values', () => {
    const { vars, problems } = runVariables([effortVar, textVar], { planning_effort: 'xhigh' }, agents);
    assert.deepEqual(vars, { planning_effort: 'xhigh', ticket: '' });
    assert.deepEqual(problems, []);
  });

  it('reports undeclared names, the reserved cwd included', () => {
    const { problems } = runVariables([effortVar], { nope: 'x', cwd: '/tmp' }, agents);
    assert.equal(problems.length, 2);
    assert.match(problems[0], /"nope"/);
    assert.match(problems[1], /"cwd"/);
  });

  it('reports values that are not strings or invalid for their type', () => {
    const { problems } = runVariables([effortVar, textVar], { planning_effort: 'turbo', ticket: 7 }, agents);
    assert.equal(problems.length, 2);
    assert.match(problems[0], /planning_effort/);
    assert.match(problems[1], /ticket/);
  });
});

describe('variableOptions', () => {
  const workflow = {
    steps: [
      agentStep({ id: 'a', bindings: { effort: 'planning_effort' } }),
      agentStep({ id: 'b', agent: 'codex', model: undefined, bindings: { effort: 'planning_effort' } }),
      agentStep({ id: 'c', agent: 'codex', model: undefined, bindings: { model: 'reviewer_model' } }),
    ],
  };

  it('offers the effort levels every binding agent accepts, default first', () => {
    assert.deepEqual(
      variableOptions(effortVar, workflow, agents).map((o) => o.value),
      ['', 'low', 'medium', 'high'],
    );
  });

  it('offers every listed effort when no step binds the variable', () => {
    assert.deepEqual(
      variableOptions(effortVar, { steps: [] }, agents).map((o) => o.value),
      ['', 'low', 'medium', 'high', 'xhigh', 'max'],
    );
  });

  it('offers the models of the binding agents, grouped by agent', () => {
    assert.deepEqual(variableOptions(modelVar, workflow, agents), [
      { value: '', label: 'agent default' },
      { value: 'gpt-5.5', label: 'gpt-5.5', group: 'Codex' },
    ]);
  });

  it('offers every agent for an agent variable and nothing for a string', () => {
    assert.deepEqual(
      variableOptions(agentVar, workflow, agents).map((o) => o.value),
      ['claude', 'codex'],
    );
    assert.deepEqual(variableOptions(textVar, workflow, agents), []);
  });
});
