import type { Step, VariableDef } from './types';
import type { Catalog } from './broker';
import {
  BINDING_TYPES,
  bindableFields,
  providerLabel,
  resolveStep,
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
    deepEqual(actual: unknown, expected: unknown, message?: string): void;
    equal(actual: unknown, expected: unknown): void;
    match(actual: string, expected: RegExp): void;
    ok(value: unknown): void;
  };
};

/** Fable and opus with every effort, gpt-6-astra up to xhigh, gpt-6-luna up to high. */
const catalog: Catalog = {
  models: [
    { id: 'fable', provider: 'anthropic', label: 'Fable', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'opus', provider: 'anthropic', label: 'Opus', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
    { id: 'gpt-6-astra', provider: 'openai', label: 'GPT-6 Astra', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gpt-6-luna', provider: 'openai', label: 'GPT-6 Luna', efforts: ['low', 'medium', 'high'] },
  ],
  harnesses: [],
  accounts: [],
};

function agentStep(over: Partial<Step> = {}): Step {
  return {
    id: 'plan',
    name: 'Planning',
    kind: 'agent',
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
const textVar: VariableDef = { name: 'ticket', type: 'string', default: '' };

describe('bindableFields', () => {
  it('lets agent steps bind model, effort, dispatch and cwd, and script steps script and cwd', () => {
    assert.deepEqual(bindableFields('agent'), ['model', 'effort', 'dispatch', 'cwd']);
    assert.deepEqual(bindableFields('script'), ['script', 'cwd']);
    assert.deepEqual(bindableFields('split'), []);
    assert.deepEqual(bindableFields('join'), []);
  });

  it('binds model and effort to their own variable types, text fields and the cwd to a string, and no field to an agent', () => {
    assert.deepEqual(BINDING_TYPES, { model: 'model', effort: 'effort', dispatch: 'string', script: 'string', cwd: 'string' });
  });
});

describe('variableDefaults', () => {
  it('maps each declared variable to its default', () => {
    assert.deepEqual(variableDefaults([effortVar, textVar]), { planning_effort: 'medium', ticket: '' });
  });
});

describe('resolveStep', () => {
  it('replaces each bound field with the variable value and drops the bindings', () => {
    const step = agentStep({ bindings: { model: 'm', effort: 'planning_effort', dispatch: 'task' } });
    const resolved = resolveStep(step, { m: 'gpt-6-astra', planning_effort: 'high', task: 'Go.' });
    assert.equal(resolved.model, 'gpt-6-astra');
    assert.equal(resolved.effort, 'high');
    assert.equal(resolved.dispatch, 'Go.');
    assert.ok(!('bindings' in resolved));
  });

  it('unsets model and effort bound to an empty value', () => {
    const resolved = resolveStep(agentStep({ bindings: { model: 'm', effort: 'e' } }), { m: '', e: '' });
    assert.ok(!('model' in resolved));
    assert.ok(!('effort' in resolved));
  });

  it("gives a step bound to a worktree variable that directory; an empty value leaves it in the run's directory", () => {
    for (const kind of ['agent', 'script'] as const) {
      const step = agentStep({ kind, cwd: '/literal/ignored', bindings: { cwd: 'wt_1' } });
      assert.equal(resolveStep(step, { wt_1: '/work/wt-1' }).cwd, '/work/wt-1');
      assert.ok(!('cwd' in resolveStep(step, { wt_1: '' })));
      assert.ok(!('cwd' in resolveStep(step, {})));
    }
    // A literal cwd stays.
    assert.equal(resolveStep(agentStep({ cwd: 'packages/app' }), {}).cwd, 'packages/app');
  });

  it('keeps needs literal', () => {
    const step = agentStep({ needs: ['interactive'], bindings: { model: 'm' } });
    const resolved = resolveStep(step, { m: 'opus' });
    assert.deepEqual(resolved.needs, ['interactive']);
  });

  it('resolves a missing variable to an empty value', () => {
    const resolved = resolveStep(agentStep({ bindings: { dispatch: 'gone' } }), {});
    assert.equal(resolved.dispatch, '');
  });

  it('leaves fields the step kind ignores alone', () => {
    const step = agentStep({ kind: 'script', script: 'echo hi', bindings: { effort: 'e', model: 'm', script: 's' } });
    const resolved = resolveStep(step, { e: 'max', m: 'opus', s: 'echo bound' });
    assert.equal(resolved.effort, 'medium');
    assert.equal(resolved.model, 'fable');
    assert.equal(resolved.script, 'echo bound');
  });

  it('does not change its input', () => {
    const step = agentStep({ bindings: { effort: 'planning_effort', model: 'm' } });
    const copy = structuredClone(step);
    resolveStep(step, { planning_effort: 'max', m: '' });
    assert.deepEqual(step, copy);
  });
});

describe('variableValueProblem', () => {
  it('accepts valid values for each type', () => {
    for (const [def, value] of [
      [effortVar, ''],
      [effortVar, 'max'],
      [modelVar, 'gpt-6-luna'],
      [textVar, 'anything'],
    ] as const) {
      assert.equal(variableValueProblem(def, value, catalog), undefined);
    }
  });

  it("a model variable may default to any catalog model or stay blank ('', no model yet)", () => {
    for (const value of ['', ...catalog.models.map((m) => m.id)]) {
      assert.equal(variableValueProblem({ ...modelVar, default: value }, value, catalog), undefined);
    }
    assert.equal(
      variableValueProblem(modelVar, 'claude', catalog),
      'Variable "reviewer_model" must name a model the broker offers, not "claude" (available: fable, opus, gpt-6-astra, gpt-6-luna).',
    );
  });

  it('names the variable when the value is invalid for its type', () => {
    assert.match(variableValueProblem(effortVar, 'turbo', catalog)!, /"planning_effort".*"turbo"/);
    assert.match(variableValueProblem(modelVar, 'gpt-9', catalog)!, /"reviewer_model".*"gpt-9"/);
  });

  it('an enum variable takes one of its options and nothing else, the empty value included', () => {
    const backend: VariableDef = { name: 'backend', type: 'enum', default: 'dev', options: ['dev', 'local'] };
    assert.equal(variableValueProblem(backend, 'local', catalog), undefined);
    for (const value of ['trunk', 'Local', '']) {
      assert.equal(
        variableValueProblem(backend, value, catalog),
        `Variable "backend" must be one of its options, not "${value}" (available: dev, local).`,
      );
    }
  });

  it('a boolean variable takes true or false and nothing else, the empty value included', () => {
    const android: VariableDef = { name: 'android', type: 'boolean', default: 'false' };
    assert.equal(variableValueProblem(android, 'true', catalog), undefined);
    assert.equal(variableValueProblem(android, 'false', catalog), undefined);
    for (const value of ['yes', 'True', '1', '']) {
      assert.equal(variableValueProblem(android, value, catalog), `Variable "android" must be true or false, not "${value}".`);
    }
  });

  it('leaves a type it does not know, such as the old agent type, to the type check', () => {
    const agentVar = { name: 'worker', type: 'agent', default: 'claude' } as unknown as VariableDef;
    assert.equal(variableValueProblem(agentVar, 'claude', catalog), undefined);
  });
});

describe('runVariables', () => {
  it('starts from the defaults and applies given values', () => {
    const { vars, problems } = runVariables([effortVar, modelVar, textVar], { planning_effort: 'xhigh', reviewer_model: 'opus' }, catalog);
    assert.deepEqual(vars, { planning_effort: 'xhigh', reviewer_model: 'opus', ticket: '' });
    assert.deepEqual(problems, []);
  });

  it('reports undeclared names, the reserved cwd included', () => {
    const { problems } = runVariables([effortVar], { nope: 'x', cwd: '/tmp' }, catalog);
    assert.equal(problems.length, 2);
    assert.match(problems[0], /"nope"/);
    assert.match(problems[1], /"cwd"/);
  });

  it('reports values that are not strings or invalid for their type', () => {
    const { vars, problems } = runVariables(
      [effortVar, modelVar, textVar],
      { planning_effort: 'turbo', reviewer_model: 'codex', ticket: 7 },
      catalog,
    );
    assert.equal(problems.length, 3);
    assert.match(problems[0], /planning_effort/);
    assert.match(problems[1], /reviewer_model.*"codex"/);
    assert.match(problems[2], /ticket/);
    assert.deepEqual(vars, { planning_effort: 'medium', reviewer_model: '', ticket: '' }, 'invalid values keep the default');
  });
});

describe('variableOptions', () => {
  const workflow = {
    steps: [
      agentStep({ id: 'a', model: 'opus', bindings: { effort: 'planning_effort' } }),
      agentStep({ id: 'b', model: 'gpt-6-luna', bindings: { effort: 'planning_effort' } }),
      agentStep({ id: 'c', model: 'gpt-6-luna', bindings: { model: 'reviewer_model', effort: 'review_effort' } }),
    ],
  };

  it('offers the effort levels every binding model has, default first', () => {
    assert.deepEqual(
      variableOptions(effortVar, workflow, catalog).map((o) => o.value),
      ['', 'low', 'medium', 'high'],
    );
    assert.deepEqual(variableOptions(effortVar, workflow, catalog)[0], { value: '', label: 'harness default' });
  });

  it('offers every effort of the catalog when no step binds the variable with a literal model', () => {
    const reviewEffort: VariableDef = { name: 'review_effort', type: 'effort', default: '' };
    const all = ['', 'low', 'medium', 'high', 'xhigh', 'max'];
    assert.deepEqual(variableOptions(reviewEffort, workflow, catalog).map((o) => o.value), all);
    assert.deepEqual(variableOptions(effortVar, { steps: [] }, catalog).map((o) => o.value), all);
    const gptOnly: Catalog = { ...catalog, models: catalog.models.slice(2) };
    assert.deepEqual(
      variableOptions(effortVar, { steps: [] }, gptOnly).map((o) => o.value),
      ['', 'low', 'medium', 'high', 'xhigh'],
    );
  });

  it('offers every catalog model for a model variable, grouped by provider', () => {
    assert.deepEqual(variableOptions(modelVar, workflow, catalog), [
      { value: 'fable', label: 'Fable', group: 'Anthropic' },
      { value: 'opus', label: 'Opus', group: 'Anthropic' },
      { value: 'gpt-6-astra', label: 'GPT-6 Astra', group: 'OpenAI' },
      { value: 'gpt-6-luna', label: 'GPT-6 Luna', group: 'OpenAI' },
    ]);
  });

  it('offers nothing for a string variable', () => {
    assert.deepEqual(variableOptions(textVar, workflow, catalog), []);
  });

  it("offers an enum variable's own options, in their order", () => {
    const backend: VariableDef = { name: 'backend', type: 'enum', default: 'dev', options: ['dev', 'local'] };
    assert.deepEqual(variableOptions(backend, workflow, catalog), [
      { value: 'dev', label: 'dev' },
      { value: 'local', label: 'local' },
    ]);
  });
});

describe('providerLabel', () => {
  it('names the known providers and shows an unknown one as given', () => {
    assert.equal(providerLabel('anthropic'), 'Anthropic');
    assert.equal(providerLabel('openai'), 'OpenAI');
    assert.equal(providerLabel('mistral'), 'mistral');
    assert.equal(providerLabel('toString'), 'toString');
  });
});
