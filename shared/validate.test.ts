import type { Agent, Edge, EdgeRule, Step, VariableDef } from './types';
import type { ContextInput, WorkflowInput } from './api';
import { validateContextInput, validateStep, validateWorkflow } from './validate';

// web/tsconfig.json includes ../shared without Node types, so a static `node:test`
// import would fail the web typecheck. Loading by a non-literal specifier keeps this
// file typecheckable there; the small types below cover what the tests use.
type TestFn = (name: string, fn: () => void) => void;
const load = (specifier: string): Promise<unknown> => import(specifier);
const { describe, it } = (await load('node:test')) as { describe: TestFn; it: TestFn };
const { default: assert } = (await load('node:assert/strict')) as {
  default: { deepEqual(actual: unknown, expected: unknown): void };
};

const agents: Agent[] = [
  {
    id: 'claude',
    label: 'Claude',
    efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
    models: [{ id: 'opus', label: 'Opus' }, { id: 'sonnet' }],
    drivers: ['batch', 'interactive'],
    defaultDriver: 'batch',
  },
  {
    id: 'codex',
    label: 'Codex',
    efforts: ['low', 'medium', 'high'],
    models: [{ id: 'gpt-5.5' }],
    drivers: ['batch'],
    defaultDriver: 'batch',
  },
];

function agentStep(id: string, name: string, over: Partial<Step> = {}): Step {
  return {
    id,
    name,
    kind: 'agent',
    agent: 'claude',
    dispatch: `Do the ${name.toLowerCase()} work.`,
    script: '',
    position: { x: 0, y: 0 },
    ...over,
  };
}

function scriptStep(id: string, name: string, over: Partial<Step> = {}): Step {
  return { ...agentStep(id, name), kind: 'script', dispatch: '', script: 'echo ok', ...over };
}

const always: EdgeRule = { kind: 'always' };
const fallback: EdgeRule = { kind: 'fallback' };
const error: EdgeRule = { kind: 'error' };
const outcome = (label: string): EdgeRule => ({ kind: 'outcome', label });

let edgeSeq = 0;
function edge(from: string, to: string, rule: EdgeRule, id = `e${++edgeSeq}`): Edge {
  return { id, from, to, rule };
}

function workflow(steps: Step[], edges: Edge[] = [], over: Partial<WorkflowInput> = {}): WorkflowInput {
  return { name: 'Ship a feature', initialStepId: steps[0]?.id ?? null, variables: [], steps, edges, ...over };
}

/** plan -> implement -> review, with review looping back on "changes". */
function validWorkflow(): WorkflowInput {
  return workflow(
    [
      agentStep('plan', 'Plan', { model: 'opus', effort: 'max' }),
      agentStep('impl', 'Implement', { agent: 'codex', model: 'gpt-5.5', effort: 'high' }),
      agentStep('review', 'Review'),
      scriptStep('notify', 'Notify'),
      scriptStep('cleanup', 'Cleanup'),
    ],
    [
      edge('plan', 'impl', always),
      edge('plan', 'cleanup', error),
      edge('impl', 'review', always),
      edge('review', 'notify', outcome('approved')),
      edge('review', 'impl', outcome('changes')),
      edge('review', 'plan', fallback),
      edge('review', 'cleanup', error),
      edge('notify', 'cleanup', fallback),
    ],
  );
}

/** Runtime values the types forbid but a request body can still carry. */
function loose<T>(value: unknown): T {
  return value as T;
}

describe('validateWorkflow', () => {
  it('returns [] for a valid workflow', () => {
    assert.deepEqual(validateWorkflow(validWorkflow(), agents), []);
  });

  it('accepts a workflow without an initial step or edges', () => {
    assert.deepEqual(validateWorkflow(workflow([agentStep('a', 'A')], [], { initialStepId: null }), agents), []);
    assert.deepEqual(validateWorkflow(workflow([]), agents), []);
  });

  it('requires a workflow name', () => {
    for (const name of ['', '   ']) {
      assert.deepEqual(validateWorkflow({ ...validWorkflow(), name }, agents), ['The workflow needs a name.']);
    }
  });

  it('requires unique step ids', () => {
    const input = workflow([agentStep('a', 'Plan'), agentStep('a', 'Review'), agentStep('b', 'Ship')]);
    assert.deepEqual(validateWorkflow(input, agents), [
      '"Plan" and "Review" share the step id "a"; step ids must be unique.',
    ]);
  });

  it('requires step names and refers to unnamed steps by position', () => {
    const input = workflow([agentStep('a', 'Plan'), agentStep('b', '  ', { dispatch: '' })]);
    assert.deepEqual(validateWorkflow(input, agents), [
      'Step 2 has no name.',
      'Step 2 has no dispatch; an agent step needs instructions.',
    ]);
  });

  it('requires kind agent or script', () => {
    const input = workflow([agentStep('a', 'Plan', { kind: loose<Step['kind']>('human') })]);
    assert.deepEqual(validateWorkflow(input, agents), [
      '"Plan" has unknown kind "human"; it must be agent or script.',
    ]);
  });

  it('requires the agent of an agent step to be configured', () => {
    const input = workflow([agentStep('a', 'Plan', { agent: 'codex', model: 'anything' })]);
    assert.deepEqual(validateWorkflow(input, agents.slice(0, 1)), [
      '"Plan" uses agent "codex", which is not configured (available: claude).',
    ]);
    assert.deepEqual(validateWorkflow(workflow([agentStep('a', 'Plan')]), []), [
      '"Plan" uses agent "claude", which is not configured (available: none).',
    ]);
  });

  it("requires the model to be one of the agent's models", () => {
    const wrongAgent = workflow([agentStep('a', 'Plan', { model: 'gpt-5.5' })]);
    assert.deepEqual(validateWorkflow(wrongAgent, agents), [
      '"Plan" uses model "gpt-5.5", which Claude does not offer (available: opus, sonnet).',
    ]);
    const blank = workflow([agentStep('a', 'Plan', { model: ' ' })]);
    assert.deepEqual(validateWorkflow(blank, agents), [
      `"Plan" has a blank model; leave it unset to use Claude's default.`,
    ]);
  });

  it("requires the effort to be one of the agent's efforts", () => {
    const unlisted = workflow([agentStep('a', 'Implement', { agent: 'codex', effort: 'max' })]);
    assert.deepEqual(validateWorkflow(unlisted, agents), [
      '"Implement" uses effort "max", which Codex does not accept (available: low, medium, high).',
    ]);
    const unknown = workflow([agentStep('a', 'Plan', { effort: loose<Step['effort']>('ultra') })]);
    assert.deepEqual(validateWorkflow(unknown, agents), [
      '"Plan" uses effort "ultra", which Claude does not accept (available: low, medium, high, xhigh, max).',
    ]);
    const blank = workflow([agentStep('a', 'Plan', { effort: loose<Step['effort']>('') })]);
    assert.deepEqual(validateWorkflow(blank, agents), [
      `"Plan" has a blank effort; leave it unset to use Claude's default.`,
    ]);
  });

  it("requires the driver to be one of the agent's drivers", () => {
    const accepted = workflow([
      agentStep('a', 'Plan', { driver: 'interactive' }),
      agentStep('b', 'Implement', { agent: 'codex', driver: 'batch' }),
    ]);
    assert.deepEqual(validateWorkflow(accepted, agents), []);
    const unlisted = workflow([agentStep('a', 'Implement', { agent: 'codex', driver: 'interactive' })]);
    assert.deepEqual(validateWorkflow(unlisted, agents), [
      '"Implement" uses driver "interactive", which Codex does not offer (available: batch).',
    ]);
    const unknown = workflow([agentStep('a', 'Plan', { driver: loose<Step['driver']>('pty') })]);
    assert.deepEqual(validateWorkflow(unknown, agents), [
      '"Plan" uses driver "pty", which Claude does not offer (available: batch, interactive).',
    ]);
    const blank = workflow([agentStep('a', 'Plan', { driver: loose<Step['driver']>(' ') })]);
    assert.deepEqual(validateWorkflow(blank, agents), [
      `"Plan" has a blank driver; leave it unset to use Claude's default.`,
    ]);
  });

  it('ignores the driver on script steps', () => {
    const input = workflow([scriptStep('a', 'Build', { agent: 'codex', driver: loose<Step['driver']>('pty') })]);
    assert.deepEqual(validateWorkflow(input, agents), []);
  });

  it('ignores agent, model and effort on script steps', () => {
    const input = workflow([
      scriptStep('a', 'Build', { agent: 'codex', model: 'opus', effort: loose<Step['effort']>('ultra') }),
    ]);
    assert.deepEqual(validateWorkflow(input, agents.slice(0, 1)), []);
  });

  it('requires a dispatch on agent steps', () => {
    const input = workflow([agentStep('a', 'Plan', { dispatch: ' \n ', script: 'echo ignored' })]);
    assert.deepEqual(validateWorkflow(input, agents), [
      '"Plan" has no dispatch; an agent step needs instructions.',
    ]);
  });

  it('requires a script on script steps', () => {
    const input = workflow([scriptStep('a', 'Build', { script: '', dispatch: 'ignored' })]);
    assert.deepEqual(validateWorkflow(input, agents), ['"Build" has no script; a script step needs bash source.']);
  });

  it('requires edges to reference existing steps', () => {
    const input = workflow(
      [agentStep('a', 'Plan'), agentStep('b', 'Review')],
      [edge('a', 'zz', always), edge('yy', 'b', always), edge('xx', 'ww', always)],
    );
    assert.deepEqual(validateWorkflow(input, agents), [
      'An edge from "Plan" leads to unknown step "zz".',
      'An edge to "Review" comes from unknown step "yy".',
      'An edge from unknown step "xx" leads to unknown step "ww".',
    ]);
  });

  it('requires unique edge ids', () => {
    const input = workflow(
      [agentStep('a', 'Plan'), agentStep('b', 'Review'), agentStep('c', 'Ship')],
      [edge('a', 'b', always, 'e'), edge('b', 'c', always, 'e')],
    );
    assert.deepEqual(validateWorkflow(input, agents), [
      'The edge id "e" is used by 2 edges; edge ids must be unique.',
    ]);
  });

  it('rejects an unknown edge rule', () => {
    const input = workflow(
      [agentStep('a', 'Plan'), agentStep('b', 'Review')],
      [edge('a', 'b', loose<EdgeRule>({ kind: 'sometimes' })), { id: 'x', from: 'b', to: 'a', rule: loose<EdgeRule>(undefined) }],
    );
    assert.deepEqual(validateWorkflow(input, agents), [
      'The edge from "Plan" to "Review" has unknown rule "sometimes"; it must be always, outcome, fallback or error.',
      'The edge from "Review" to "Plan" has unknown rule "undefined"; it must be always, outcome, fallback or error.',
    ]);
  });

  it('allows at most one always edge per step', () => {
    const input = workflow(
      [agentStep('a', 'Plan'), agentStep('b', 'Review'), agentStep('c', 'Ship')],
      [edge('a', 'b', always), edge('a', 'c', always)],
    );
    assert.deepEqual(validateWorkflow(input, agents), ['"Plan" has 2 "always" edges; a step may have at most one.']);
  });

  it('allows at most one fallback edge per step', () => {
    const input = workflow(
      [agentStep('a', 'Plan'), agentStep('b', 'Review'), agentStep('c', 'Ship')],
      [edge('a', 'b', outcome('ok')), edge('a', 'b', fallback), edge('a', 'c', fallback)],
    );
    assert.deepEqual(validateWorkflow(input, agents), ['"Plan" has 2 "fallback" edges; a step may have at most one.']);
  });

  it('allows at most one error edge per step', () => {
    const input = workflow(
      [agentStep('a', 'Plan'), agentStep('b', 'Review'), agentStep('c', 'Ship')],
      [edge('a', 'b', always), edge('a', 'b', error), edge('a', 'c', error), edge('a', 'a', error)],
    );
    assert.deepEqual(validateWorkflow(input, agents), ['"Plan" has 3 "error" edges; a step may have at most one.']);
  });

  it('allows an always edge only as the step\'s only non-error edge', () => {
    const steps = [agentStep('a', 'Plan'), agentStep('b', 'Review'), agentStep('c', 'Ship')];
    const message =
      '"Plan" has an "always" edge next to other edges; "always" must be the step\'s only edge apart from "error".';
    const withOutcome = workflow(steps, [edge('a', 'b', always), edge('a', 'c', outcome('done'))]);
    assert.deepEqual(validateWorkflow(withOutcome, agents), [message]);
    const withFallback = workflow(steps, [edge('a', 'b', always), edge('a', 'c', fallback)]);
    assert.deepEqual(validateWorkflow(withFallback, agents), [message]);
    const withError = workflow(steps, [edge('a', 'b', always), edge('a', 'c', error)]);
    assert.deepEqual(validateWorkflow(withError, agents), []);
  });

  it('requires outcome labels', () => {
    const steps = [agentStep('a', 'Review'), agentStep('b', 'Ship'), agentStep('c', 'Fix')];
    const one = workflow(steps, [edge('a', 'b', outcome('approved')), edge('a', 'c', outcome('  '))]);
    assert.deepEqual(validateWorkflow(one, agents), ['"Review" has an outcome edge with no label.']);
    const two = workflow(steps, [edge('a', 'b', outcome('')), edge('a', 'c', loose<EdgeRule>({ kind: 'outcome' }))]);
    assert.deepEqual(validateWorkflow(two, agents), ['"Review" has 2 outcome edges with no label.']);
  });

  it('requires outcome labels to be unique per step, ignoring case and spaces', () => {
    const steps = [agentStep('a', 'Review'), agentStep('b', 'Ship'), agentStep('c', 'Fix')];
    const input = workflow(steps, [
      edge('a', 'b', outcome('Approved')),
      edge('a', 'c', outcome(' approved ')),
      edge('b', 'c', outcome('approved')),
      edge('b', 'a', outcome('rejected')),
    ]);
    assert.deepEqual(validateWorkflow(input, agents), [
      '"Review" has 2 outcome edges labelled "Approved"; outcome labels must be unique (ignoring case).',
    ]);
  });

  it('requires the initial step to be null or an existing step', () => {
    const steps = [agentStep('a', 'Plan')];
    assert.deepEqual(validateWorkflow(workflow(steps, [], { initialStepId: 'a' }), agents), []);
    assert.deepEqual(validateWorkflow(workflow(steps, [], { initialStepId: null }), agents), []);
    assert.deepEqual(validateWorkflow(workflow(steps, [], { initialStepId: 'gone' }), agents), [
      'The initial step id "gone" does not match any step.',
    ]);
  });

  it('reports every problem at once, grouped by step', () => {
    const input: WorkflowInput = {
      name: '',
      initialStepId: 'nope',
      variables: [],
      steps: [agentStep('a', 'Plan', { dispatch: '', model: 'gpt-5.5' }), scriptStep('b', 'Build', { script: '' })],
      edges: [edge('a', 'b', outcome('ok')), edge('a', 'b', outcome('OK'))],
    };
    assert.deepEqual(validateWorkflow(input, agents), [
      'The workflow needs a name.',
      '"Plan" has no dispatch; an agent step needs instructions.',
      '"Plan" uses model "gpt-5.5", which Claude does not offer (available: opus, sonnet).',
      '"Build" has no script; a script step needs bash source.',
      '"Plan" has 2 outcome edges labelled "ok"; outcome labels must be unique (ignoring case).',
      'The initial step id "nope" does not match any step.',
    ]);
  });
});

describe('validateWorkflow with run variables', () => {
  const effortVar: VariableDef = { name: 'planning_effort', type: 'effort', default: 'medium' };
  const withVars = (variables: VariableDef[], steps: Step[]) => workflow(steps, [], { variables });

  it('accepts declared variables and steps bound to them', () => {
    const input = withVars(
      [
        effortVar,
        { name: 'reviewer', type: 'agent', default: 'codex', description: 'Who reviews' },
        { name: 'reviewer_model', type: 'model', default: '' },
        { name: 'task', type: 'string', default: 'Review it.' },
        { name: 'check', type: 'string', default: 'npm test' },
      ],
      [
        agentStep('plan', 'Plan', { bindings: { effort: 'planning_effort' } }),
        agentStep('review', 'Review', { bindings: { agent: 'reviewer', model: 'reviewer_model', dispatch: 'task' } }),
        scriptStep('test', 'Test', { script: '', bindings: { script: 'check' } }),
      ],
    );
    assert.deepEqual(validateWorkflow(input, agents), []);
  });

  it('checks the driver against the agent a bound agent resolves to', () => {
    const input = withVars(
      [{ name: 'reviewer', type: 'agent', default: 'claude' }],
      [agentStep('review', 'Review', { driver: 'interactive', bindings: { agent: 'reviewer' } })],
    );
    assert.deepEqual(validateWorkflow(input, agents), []);
    assert.deepEqual(validateWorkflow(input, agents, { reviewer: 'codex' }), [
      '"Review" uses driver "interactive", which Codex does not offer (available: batch).',
    ]);
  });

  it('requires variable names that are valid, unreserved and unique ignoring case', () => {
    const input = withVars(
      [
        { name: ' ', type: 'string', default: '' },
        { name: '2nd-try', type: 'string', default: '' },
        { name: 'cwd', type: 'string', default: '' },
        { name: 'ticket', type: 'string', default: '' },
        { name: 'Ticket', type: 'string', default: '' },
      ],
      [],
    );
    assert.deepEqual(validateWorkflow(input, agents), [
      'Variable 1 has no name.',
      'Variable "2nd-try" has an invalid name; use letters, digits and _, starting with a letter or _.',
      'Variable "cwd" uses a reserved name.',
      'Variable "Ticket" repeats the name "ticket" (ignoring case); variable names must be unique.',
    ]);
  });

  it('requires a known type and a default valid for it', () => {
    const input = withVars(
      [
        { name: 'size', type: loose<VariableDef['type']>('number'), default: '3' },
        { name: 'effort', type: 'effort', default: 'turbo' },
        { name: 'who', type: 'agent', default: '' },
        { name: 'text', type: 'string', default: loose<string>(undefined) },
      ],
      [],
    );
    assert.deepEqual(validateWorkflow(input, agents), [
      'Variable "size" has unknown type "number"; it must be string, agent, model or effort.',
      'Variable "effort" must be an effort level, not "turbo" (available: low, medium, high, xhigh, max).',
      'Variable "who" must name a configured agent, not "" (available: claude, codex).',
      'Variable "text" has a default that is not text.',
    ]);
  });

  it('requires bindings to name a declared variable of the matching type', () => {
    const input = withVars(
      [effortVar, { name: 'task', type: 'string', default: 'Go.' }],
      [
        agentStep('plan', 'Plan', {
          bindings: loose<Step['bindings']>({ effort: 'task', model: 'missing', dispatch: ' ', name: 'task' }),
        }),
      ],
    );
    assert.deepEqual(validateWorkflow(input, agents), [
      '"Plan" binds "name", which cannot be bound (bindable: agent, model, effort, dispatch).',
      '"Plan" binds model to variable "missing", which the workflow does not declare.',
      '"Plan" binds effort to variable "task" of type string; effort needs a variable of type effort.',
      '"Plan" binds dispatch to a variable with no name.',
    ]);
  });

  it('ignores bindings of fields the step kind ignores', () => {
    const input = withVars([], [scriptStep('a', 'Build', { bindings: { effort: 'nope', agent: 'nope' } })]);
    assert.deepEqual(validateWorkflow(input, agents), []);
  });

  it('checks bound steps as a run with the defaults would dispatch them', () => {
    const input = withVars(
      [
        { name: 'impl_effort', type: 'effort', default: 'max' },
        { name: 'task', type: 'string', default: '' },
      ],
      [agentStep('impl', 'Implement', { agent: 'codex', bindings: { effort: 'impl_effort', dispatch: 'task' } })],
    );
    assert.deepEqual(validateWorkflow(input, agents), [
      '"Implement" has no dispatch; an agent step needs instructions. (bound to variable "task")',
      '"Implement" uses effort "max", which Codex does not accept (available: low, medium, high). (bound to variable "impl_effort")',
    ]);
  });
});

describe('validateWorkflow with given variable values', () => {
  it('checks bound steps with the given values instead of the defaults', () => {
    const input = workflow([agentStep('impl', 'Implement', { agent: 'codex', bindings: { effort: 'e' } })], [], {
      variables: [{ name: 'e', type: 'effort', default: 'low' }],
    });
    assert.deepEqual(validateWorkflow(input, agents, { e: 'high' }), []);
    assert.deepEqual(validateWorkflow(input, agents, { e: 'max' }), [
      '"Implement" uses effort "max", which Codex does not accept (available: low, medium, high). (bound to variable "e")',
    ]);
  });
});

describe('validateStep', () => {
  it('reports the problems of one step as it would be dispatched', () => {
    assert.deepEqual(validateStep(agentStep('a', 'Plan', { effort: 'high' }), agents), []);
    assert.deepEqual(validateStep(agentStep('a', 'Plan', { agent: 'codex', effort: 'max' }), agents), [
      '"Plan" uses effort "max", which Codex does not accept (available: low, medium, high).',
    ]);
  });
});

describe('validateContextInput', () => {
  const valid: ContextInput = { name: 'Rails repo', cwd: '/Users/me/rails', text: 'Monorepo. Use pnpm.' };

  it('returns [] for a valid context, with or without text', () => {
    assert.deepEqual(validateContextInput(valid), []);
    assert.deepEqual(validateContextInput({ ...valid, text: '' }), []);
  });

  it('requires a name', () => {
    assert.deepEqual(validateContextInput({ ...valid, name: '  ' }), ['The context needs a name.']);
  });

  it('requires a cwd', () => {
    assert.deepEqual(validateContextInput({ ...valid, cwd: '' }), ['The context needs a working directory (cwd).']);
  });

  it('requires an absolute cwd', () => {
    for (const cwd of ['repo', './repo', '~/repo']) {
      assert.deepEqual(validateContextInput({ ...valid, cwd }), [
        `The context's working directory (cwd) must be an absolute path such as /home/me/project, not "${cwd}".`,
      ]);
    }
  });
});
