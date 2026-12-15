import type { Edge, EdgeRule, Step, Tool, VariableDef } from './types';
import type { Catalog } from './broker';
import type { ContextInput, WorkflowInput } from './api';
import { toolProblems, validateContextInput, validateStep, validateWorkflow } from './validate';

// web/tsconfig.json includes ../shared without Node types, so a static `node:test`
// import would fail the web typecheck. Loading by a non-literal specifier keeps this
// file typecheckable there; the small types below cover what the tests use.
type TestFn = (name: string, fn: () => void) => void;
const load = (specifier: string): Promise<unknown> => import(specifier);
const { describe, it } = (await load('node:test')) as { describe: TestFn; it: TestFn };
const { default: assert } = (await load('node:assert/strict')) as {
  default: { deepEqual(actual: unknown, expected: unknown): void };
};

const ALL_EFFORTS: Catalog['models'][number]['efforts'] = ['low', 'medium', 'high', 'xhigh', 'max'];

/**
 * A small broker catalog: claude runs fable and opus and offers the Artifact tool; codex runs the GPT
 * models; pi runs opus and gpt-6-luna, up to medium effort, with a skill. claude-work serves work only, claude-personal personal only,
 * chatgpt both (codex and pi).
 */
const catalog: Catalog = {
  models: [
    { id: 'fable', provider: 'anthropic', label: 'Fable', efforts: ALL_EFFORTS },
    { id: 'opus', provider: 'anthropic', label: 'Opus', efforts: ALL_EFFORTS },
    { id: 'gpt-6-astra', provider: 'openai', label: 'GPT-6 Astra', efforts: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gpt-6-luna', provider: 'openai', label: 'GPT-6 Luna', efforts: ['low', 'medium', 'high'] },
  ],
  harnesses: [
    {
      id: 'claude',
      kind: 'claude',
      label: 'Claude Code',
      drivers: ['batch', 'interactive'],
      defaultDriver: 'batch',
      capabilities: ['interactive', 'resume'],
      models: { fable: { id: 'fable', efforts: ALL_EFFORTS }, opus: { id: 'claude-opus-5-5', efforts: ALL_EFFORTS } },
    },
    {
      id: 'codex',
      kind: 'codex',
      label: 'Codex',
      drivers: ['batch'],
      defaultDriver: 'batch',
      capabilities: ['resume'],
      models: {
        'gpt-6-astra': { id: 'gpt-6-astra', efforts: ['low', 'medium', 'high', 'xhigh'] },
        'gpt-6-luna': { id: 'gpt-6-luna', efforts: ['low', 'medium', 'high'] },
      },
    },
    {
      id: 'pi',
      kind: 'pi',
      label: 'Pi',
      drivers: ['batch'],
      defaultDriver: 'batch',
      capabilities: ['resume', 'skill:advanced-team-skills'],
      models: {
        opus: { id: 'anthropic/claude-opus-5-5', efforts: ['low', 'medium'] },
        'gpt-6-luna': { id: 'openai-codex/gpt-6-luna', efforts: ['low', 'medium'] },
      },
    },
  ],
  accounts: [
    { id: 'claude-work', label: 'Claude (work)', provider: 'anthropic', serves: ['work'], harnesses: ['claude'] },
    { id: 'claude-personal', label: 'Claude (personal)', provider: 'anthropic', serves: ['personal'], harnesses: ['claude'] },
    { id: 'chatgpt', label: 'ChatGPT', provider: 'openai', serves: ['work', 'personal'], harnesses: ['codex', 'pi'] },
  ],
};

const MODELS = 'fable, opus, gpt-6-astra, gpt-6-luna';

const workOnly: Catalog = { ...catalog, accounts: catalog.accounts.filter((a) => a.id !== 'claude-personal') };
const personal = { personal: true };

function agentStep(id: string, name: string, over: Partial<Step> = {}): Step {
  return {
    id,
    name,
    kind: 'agent',
    model: 'opus',
    dispatch: `Do the ${name.toLowerCase()} work.`,
    script: '',
    position: { x: 0, y: 0 },
    ...over,
  };
}

function scriptStep(id: string, name: string, over: Partial<Step> = {}): Step {
  return { ...agentStep(id, name), kind: 'script', model: '', dispatch: '', script: 'echo ok', ...over };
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
      agentStep('plan', 'Plan', { model: 'fable', effort: 'max', needs: ['interactive'] }),
      agentStep('impl', 'Implement', { model: 'gpt-6-astra', effort: 'high' }),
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
    assert.deepEqual(validateWorkflow(validWorkflow(), catalog), []);
  });

  it('accepts a workflow without an initial step or edges', () => {
    assert.deepEqual(validateWorkflow(workflow([agentStep('a', 'A')], [], { initialStepId: null }), catalog), []);
    assert.deepEqual(validateWorkflow(workflow([]), catalog), []);
  });

  it('requires a workflow name', () => {
    for (const name of ['', '   ']) {
      assert.deepEqual(validateWorkflow({ ...validWorkflow(), name }, catalog), ['The workflow needs a name.']);
    }
  });

  it('requires unique step ids', () => {
    const input = workflow([agentStep('a', 'Plan'), agentStep('a', 'Review'), agentStep('b', 'Ship')]);
    assert.deepEqual(validateWorkflow(input, catalog), [
      '"Plan" and "Review" share the step id "a"; step ids must be unique.',
    ]);
  });

  it('requires step names and refers to unnamed steps by position', () => {
    const input = workflow([agentStep('a', 'Plan'), agentStep('b', '  ', { dispatch: '' })]);
    assert.deepEqual(validateWorkflow(input, catalog), [
      'Step 2 has no name.',
      'Step 2 has no dispatch; an agent step needs instructions.',
    ]);
  });

  it('requires kind agent, script, split or join', () => {
    const input = workflow([agentStep('a', 'Plan', { kind: loose<Step['kind']>('human') })]);
    assert.deepEqual(validateWorkflow(input, catalog), [
      '"Plan" has unknown kind "human"; it must be agent, script, split or join.',
    ]);
  });

  it('a step that names a model the broker does not offer is refused with the available models', () => {
    const input = workflow([agentStep('a', 'Plan', { model: 'gpt-5.5', effort: 'max', needs: ['interactive'] })]);
    assert.deepEqual(validateWorkflow(input, catalog), [
      `"Plan" uses model "gpt-5.5", which the broker does not offer (available: ${MODELS}).`,
    ]);
    assert.deepEqual(validateWorkflow(workflow([agentStep('a', 'Plan')]), { models: [], harnesses: [], accounts: [] }), [
      '"Plan" uses model "opus", which the broker does not offer (available: none).',
    ]);
  });

  it('requires an agent step to name a model', () => {
    for (const model of ['', ' ', loose<string>(undefined)]) {
      assert.deepEqual(validateWorkflow(workflow([agentStep('a', 'Plan', { model })]), catalog), [
        `"Plan" has a blank model; an agent step needs one (available: ${MODELS}).`,
      ]);
    }
  });

  it('a step effort the model does not have is refused', () => {
    const unlisted = workflow([agentStep('a', 'Implement', { model: 'gpt-6-luna', effort: 'max' })]);
    assert.deepEqual(validateWorkflow(unlisted, catalog), [
      '"Implement" uses effort "max", which gpt-6-luna does not accept (available: low, medium, high).',
    ]);
    const unknown = workflow([agentStep('a', 'Plan', { effort: loose<Step['effort']>('ultra') })]);
    assert.deepEqual(validateWorkflow(unknown, catalog), [
      '"Plan" uses effort "ultra", which opus does not accept (available: low, medium, high, xhigh, max).',
    ]);
    const blank = workflow([agentStep('a', 'Plan', { effort: loose<Step['effort']>('') })]);
    assert.deepEqual(validateWorkflow(blank, catalog), [
      '"Plan" has a blank effort; leave it unset to use the harness default.',
    ]);
  });

  it('a step that needs the Artifact tool is accepted when claude runs the model, refused for a codex-only model', () => {
    const claude = workflow([agentStep('a', 'Design', { model: 'fable', needs: ['interactive'] })]);
    assert.deepEqual(validateWorkflow(claude, catalog), []);
    const codex = workflow([agentStep('a', 'Design', { model: 'gpt-6-astra', needs: ['interactive', 'resume'] })]);
    assert.deepEqual(validateWorkflow(codex, catalog), [
      '"Design" needs "interactive", which no harness running gpt-6-astra offers.',
    ]);
  });

  it('a need is accepted when any harness running the model offers it', () => {
    const skill = 'skill:advanced-team-skills';
    assert.deepEqual(validateWorkflow(workflow([agentStep('a', 'Team', { model: 'gpt-6-luna', needs: [skill] })]), catalog), []);
    assert.deepEqual(validateWorkflow(workflow([agentStep('a', 'Team', { model: 'gpt-6-astra', needs: [skill, skill] })]), catalog), [
      '"Team" needs "skill:advanced-team-skills", which no harness running gpt-6-astra offers.',
    ]);
    assert.deepEqual(validateWorkflow(workflow([agentStep('a', 'Team', { needs: loose<Step['needs']>('interactive') })]), catalog), [
      '"Team" has needs that are not a list.',
    ]);
  });

  it('needs split across two harnesses are refused', () => {
    const skill = 'skill:advanced-team-skills';
    // claude has the Artifact tool and pi has the skill, but no one harness running opus has both.
    const split = workflow([agentStep('a', 'Team', { model: 'opus', needs: ['interactive', skill, 'interactive'] })]);
    assert.deepEqual(validateWorkflow(split, catalog), [
      '"Team" needs "interactive" and "skill:advanced-team-skills", which no single harness running opus offers.',
    ]);
    // Only pi has the skill, and pi does not run opus at max effort.
    const effort = workflow([agentStep('a', 'Team', { model: 'opus', effort: 'max', needs: [skill] })]);
    assert.deepEqual(validateWorkflow(effort, catalog), [
      '"Team" needs "skill:advanced-team-skills", which no single harness running opus offers with effort max.',
    ]);
    // A bound effort is named like any effort problem.
    const bound = workflow([agentStep('a', 'Team', { model: 'opus', needs: [skill], bindings: { effort: 'e' } })], [], {
      variables: [{ name: 'e', type: 'effort', default: 'xhigh' }],
    });
    assert.deepEqual(validateWorkflow(bound, catalog), [
      '"Team" needs "skill:advanced-team-skills", which no single harness running opus offers with effort xhigh. (bound to variable "e")',
    ]);
    // A need no harness has at all keeps its own sentence, and the split is not reported on top.
    const unknown = workflow([agentStep('a', 'Team', { model: 'opus', needs: ['interactive', 'skill:none'] })]);
    assert.deepEqual(validateWorkflow(unknown, catalog), [
      '"Team" needs "skill:none", which no harness running opus offers.',
    ]);
  });

  it('needs a single harness offers pass', () => {
    const skill = 'skill:advanced-team-skills';
    const steps = [
      agentStep('a', 'Team', { model: 'opus', effort: 'medium', needs: ['resume', skill] }),
      agentStep('b', 'Design', { model: 'opus', effort: 'max', needs: ['interactive', 'resume'] }),
      agentStep('c', 'Luna', { model: 'gpt-6-luna', needs: [skill, 'resume'] }),
      agentStep('d', 'Plain', { model: 'opus', effort: 'max', needs: [] }),
    ];
    assert.deepEqual(validateWorkflow(workflow(steps), catalog), []);
  });

  it('in a personal context, a step is refused when no personal account can run its model; a work context accepts it', () => {
    const steps = [agentStep('a', 'Plan', { model: 'fable' }), agentStep('b', 'Implement', { model: 'gpt-6-astra' })];
    assert.deepEqual(validateWorkflow(workflow(steps), catalog, undefined, personal), []);
    assert.deepEqual(validateWorkflow(workflow(steps), workOnly, undefined, personal), [
      '"Plan" uses fable, which no personal account can run, and the context is personal.',
    ]);
    for (const work of [undefined, {}, { personal: false }]) {
      assert.deepEqual(validateWorkflow(workflow(steps), workOnly, undefined, work), []);
    }
  });

  it('in a personal context, a model bound to a variable that no personal account can run names the variable', () => {
    const input = workflow([agentStep('impl', 'Implement', { model: '', bindings: { model: 'm' } })], [], {
      variables: [{ name: 'm', type: 'model', default: 'gpt-6-astra' }],
    });
    assert.deepEqual(validateWorkflow(input, workOnly, undefined, personal), []);
    assert.deepEqual(validateWorkflow(input, workOnly, { m: 'opus' }, personal), [
      '"Implement" uses opus, which no personal account can run, and the context is personal. (bound to variable "m")',
    ]);
    assert.deepEqual(validateWorkflow(input, workOnly, { m: 'opus' }), []);
  });

  it("in a personal context, an interactive step is refused when the personal account's harness cannot run interactive", () => {
    // The personal login works only with a batch-only harness that runs opus up to medium effort.
    const batchOnly: Catalog = {
      ...catalog,
      harnesses: [
        ...catalog.harnesses,
        {
          id: 'claude-batch',
          kind: 'claude',
          label: 'Claude Code (batch)',
          drivers: ['batch'],
          defaultDriver: 'batch',
          capabilities: ['resume'],
          models: { fable: { id: 'fable', efforts: ALL_EFFORTS }, opus: { id: 'opus', efforts: ['low', 'medium'] } },
        },
      ],
      accounts: catalog.accounts.map((a) => (a.id === 'claude-personal' ? { ...a, harnesses: ['claude-batch'] } : a)),
    };
    const refused = workflow([
      agentStep('a', 'Design', { model: 'fable', needs: ['interactive'] }),
      agentStep('b', 'Plan', { model: 'opus', effort: 'max' }),
    ]);
    assert.deepEqual(validateWorkflow(refused, batchOnly, undefined, personal), [
      '"Design" uses fable, which no personal account can run with what the step needs, and the context is personal.',
      '"Plan" uses opus, which no personal account can run with what the step needs, and the context is personal.',
    ]);
    assert.deepEqual(validateWorkflow(refused, batchOnly), []);
    const accepted = workflow([
      agentStep('a', 'Draft', { model: 'fable', needs: ['resume'] }),
      agentStep('b', 'Plan', { model: 'opus', effort: 'medium' }),
    ]);
    assert.deepEqual(validateWorkflow(accepted, batchOnly, undefined, personal), []);
    // No harness fits at all: only the needs problem, not a personal one on top.
    const split = workflow([agentStep('a', 'Team', { model: 'opus', needs: ['interactive', 'skill:advanced-team-skills'] })]);
    assert.deepEqual(validateWorkflow(split, batchOnly, undefined, personal), [
      '"Team" needs "interactive" and "skill:advanced-team-skills", which no single harness running opus offers.',
    ]);
  });

  it('an ask flag that is not a boolean is refused on an agent step, ignored on a script step', () => {
    const odd = workflow([agentStep('a', 'Plan', { ask: loose<boolean>('no') })]);
    assert.deepEqual(validateWorkflow(odd, catalog), ['"Plan" has an ask flag that is not true or false.']);
    assert.deepEqual(validateWorkflow(workflow([agentStep('a', 'Plan', { ask: false })]), catalog), []);
    assert.deepEqual(validateWorkflow(workflow([scriptStep('a', 'Build', { ask: loose<boolean>('no') })]), catalog), []);
  });

  it("a script step's model, effort and flags are not checked, in a personal context either", () => {
    const input = workflow([
      scriptStep('a', 'Build', { model: 'gpt-9', effort: loose<Step['effort']>('ultra'), needs: ['skill:none'] }),
      scriptStep('b', 'Lint', { model: loose<string>(undefined), needs: loose<Step['needs']>('odd') }),
      scriptStep('c', 'Test', { model: 'opus' }),
    ]);
    assert.deepEqual(validateWorkflow(input, { models: [], harnesses: [], accounts: [] }), []);
    assert.deepEqual(validateWorkflow(input, workOnly, undefined, personal), []);
  });

  it('requires a dispatch on agent steps', () => {
    const input = workflow([agentStep('a', 'Plan', { dispatch: ' \n ', script: 'echo ignored' })]);
    assert.deepEqual(validateWorkflow(input, catalog), [
      '"Plan" has no dispatch; an agent step needs instructions.',
    ]);
  });

  it('requires a script on script steps', () => {
    const input = workflow([scriptStep('a', 'Build', { script: '', dispatch: 'ignored' })]);
    assert.deepEqual(validateWorkflow(input, catalog), ['"Build" has no script; a script step needs bash source.']);
  });

  it('requires edges to reference existing steps', () => {
    const input = workflow(
      [agentStep('a', 'Plan'), agentStep('b', 'Review')],
      [edge('a', 'zz', always), edge('yy', 'b', always), edge('xx', 'ww', always)],
    );
    assert.deepEqual(validateWorkflow(input, catalog), [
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
    assert.deepEqual(validateWorkflow(input, catalog), [
      'The edge id "e" is used by 2 edges; edge ids must be unique.',
    ]);
  });

  it('rejects an unknown edge rule', () => {
    const input = workflow(
      [agentStep('a', 'Plan'), agentStep('b', 'Review')],
      [edge('a', 'b', loose<EdgeRule>({ kind: 'sometimes' })), { id: 'x', from: 'b', to: 'a', rule: loose<EdgeRule>(undefined) }],
    );
    assert.deepEqual(validateWorkflow(input, catalog), [
      'The edge from "Plan" to "Review" has unknown rule "sometimes"; it must be always, outcome, fallback or error.',
      'The edge from "Review" to "Plan" has unknown rule "undefined"; it must be always, outcome, fallback or error.',
    ]);
  });

  it('allows at most one always edge per step', () => {
    const input = workflow(
      [agentStep('a', 'Plan'), agentStep('b', 'Review'), agentStep('c', 'Ship')],
      [edge('a', 'b', always), edge('a', 'c', always)],
    );
    assert.deepEqual(validateWorkflow(input, catalog), ['"Plan" has 2 "always" edges; a step may have at most one.']);
  });

  it('allows at most one fallback edge per step', () => {
    const input = workflow(
      [agentStep('a', 'Plan'), agentStep('b', 'Review'), agentStep('c', 'Ship')],
      [edge('a', 'b', outcome('ok')), edge('a', 'b', fallback), edge('a', 'c', fallback)],
    );
    assert.deepEqual(validateWorkflow(input, catalog), ['"Plan" has 2 "fallback" edges; a step may have at most one.']);
  });

  it('allows at most one error edge per step', () => {
    const input = workflow(
      [agentStep('a', 'Plan'), agentStep('b', 'Review'), agentStep('c', 'Ship')],
      [edge('a', 'b', always), edge('a', 'b', error), edge('a', 'c', error), edge('a', 'a', error)],
    );
    assert.deepEqual(validateWorkflow(input, catalog), ['"Plan" has 3 "error" edges; a step may have at most one.']);
  });

  it('allows an always edge only as the step\'s only non-error edge', () => {
    const steps = [agentStep('a', 'Plan'), agentStep('b', 'Review'), agentStep('c', 'Ship')];
    const message =
      '"Plan" has an "always" edge next to other edges; "always" must be the step\'s only edge apart from "error".';
    const withOutcome = workflow(steps, [edge('a', 'b', always), edge('a', 'c', outcome('done'))]);
    assert.deepEqual(validateWorkflow(withOutcome, catalog), [message]);
    const withFallback = workflow(steps, [edge('a', 'b', always), edge('a', 'c', fallback)]);
    assert.deepEqual(validateWorkflow(withFallback, catalog), [message]);
    const withError = workflow(steps, [edge('a', 'b', always), edge('a', 'c', error)]);
    assert.deepEqual(validateWorkflow(withError, catalog), []);
  });

  it('requires outcome labels', () => {
    const steps = [agentStep('a', 'Review'), agentStep('b', 'Ship'), agentStep('c', 'Fix')];
    const one = workflow(steps, [edge('a', 'b', outcome('approved')), edge('a', 'c', outcome('  '))]);
    assert.deepEqual(validateWorkflow(one, catalog), ['"Review" has an outcome edge with no label.']);
    const two = workflow(steps, [edge('a', 'b', outcome('')), edge('a', 'c', loose<EdgeRule>({ kind: 'outcome' }))]);
    assert.deepEqual(validateWorkflow(two, catalog), ['"Review" has 2 outcome edges with no label.']);
  });

  it('requires outcome labels to be unique per step, ignoring case and spaces', () => {
    const steps = [agentStep('a', 'Review'), agentStep('b', 'Ship'), agentStep('c', 'Fix')];
    const input = workflow(steps, [
      edge('a', 'b', outcome('Approved')),
      edge('a', 'c', outcome(' approved ')),
      edge('b', 'c', outcome('approved')),
      edge('b', 'a', outcome('rejected')),
    ]);
    assert.deepEqual(validateWorkflow(input, catalog), [
      '"Review" has 2 outcome edges labelled "Approved"; outcome labels must be unique (ignoring case).',
    ]);
  });

  it('requires the initial step to be null or an existing step', () => {
    const steps = [agentStep('a', 'Plan')];
    assert.deepEqual(validateWorkflow(workflow(steps, [], { initialStepId: 'a' }), catalog), []);
    assert.deepEqual(validateWorkflow(workflow(steps, [], { initialStepId: null }), catalog), []);
    assert.deepEqual(validateWorkflow(workflow(steps, [], { initialStepId: 'gone' }), catalog), [
      'The initial step id "gone" does not match any step.',
    ]);
  });

  it('reports every problem at once, grouped by step', () => {
    const input: WorkflowInput = {
      name: '',
      initialStepId: 'nope',
      variables: [],
      steps: [
        agentStep('a', 'Plan', { dispatch: '', model: 'gpt-6-luna', effort: 'max', needs: ['interactive'] }),
        scriptStep('b', 'Build', { script: '' }),
      ],
      edges: [edge('a', 'b', outcome('ok')), edge('a', 'b', outcome('OK'))],
    };
    assert.deepEqual(validateWorkflow(input, catalog), [
      'The workflow needs a name.',
      '"Plan" has no dispatch; an agent step needs instructions.',
      '"Plan" uses effort "max", which gpt-6-luna does not accept (available: low, medium, high).',
      '"Plan" needs "interactive", which no harness running gpt-6-luna offers.',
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
        { name: 'reviewer_model', type: 'model', default: 'gpt-6-astra', description: 'Who reviews' },
        { name: 'task', type: 'string', default: 'Review it.' },
        { name: 'check', type: 'string', default: 'npm test' },
      ],
      [
        agentStep('plan', 'Plan', { bindings: { effort: 'planning_effort' } }),
        agentStep('review', 'Review', { bindings: { model: 'reviewer_model', dispatch: 'task' } }),
        scriptStep('test', 'Test', { script: '', bindings: { script: 'check' } }),
      ],
    );
    assert.deepEqual(validateWorkflow(input, catalog), []);
  });

  it('a model variable may default to any catalog model or stay blank (\'\', no model yet)', () => {
    const defaults = ['', ...catalog.models.map((m) => m.id)];
    const input = withVars(
      defaults.map((value, i) => ({ name: `model_${i}`, type: 'model', default: value })),
      [],
    );
    assert.deepEqual(validateWorkflow(input, catalog), []);
    const unknown = withVars([{ name: 'reviewer', type: 'model', default: 'claude' }], []);
    assert.deepEqual(validateWorkflow(unknown, catalog), [
      `Variable "reviewer" must name a model the broker offers, not "claude" (available: ${MODELS}).`,
    ]);
  });

  it('a step bound to a model variable that is empty has a blank model', () => {
    const input = withVars(
      [{ name: 'reviewer', type: 'model', default: '' }],
      [agentStep('review', 'Review', { bindings: { model: 'reviewer' } })],
    );
    assert.deepEqual(validateWorkflow(input, catalog), [
      `"Review" has a blank model; an agent step needs one (available: ${MODELS}). (bound to variable "reviewer")`,
    ]);
    assert.deepEqual(validateWorkflow(input, catalog, { reviewer: 'fable' }), []);
  });

  it('checks needs and effort against the model a bound model resolves to', () => {
    const input = withVars(
      [{ name: 'reviewer', type: 'model', default: 'opus' }],
      [agentStep('review', 'Review', { effort: 'max', needs: ['interactive'], bindings: { model: 'reviewer' } })],
    );
    assert.deepEqual(validateWorkflow(input, catalog), []);
    assert.deepEqual(validateWorkflow(input, catalog, { reviewer: 'gpt-6-astra' }), [
      '"Review" uses effort "max", which gpt-6-astra does not accept (available: low, medium, high, xhigh).',
      '"Review" needs "interactive", which no harness running gpt-6-astra offers.',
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
    assert.deepEqual(validateWorkflow(input, catalog), [
      'Variable 1 has no name.',
      'Variable "2nd-try" has an invalid name; use letters, digits and _, starting with a letter or _.',
      'Variable "cwd" uses a reserved name.',
      'Variable "Ticket" repeats the name "ticket" (ignoring case); variable names must be unique.',
    ]);
  });

  it('requires an enum to list its options and to default to one of them', () => {
    const input = withVars(
      [
        { name: 'backend', type: 'enum', default: 'dev', options: ['dev', 'local'] },
        { name: 'none', type: 'enum', default: '' },
        { name: 'messy', type: 'enum', default: 'a', options: ['a', ' ', 'b', 'b'] },
        { name: 'stray', type: 'enum', default: 'staging', options: ['dev', 'local'] },
        { name: 'unset', type: 'enum', default: '', options: ['dev', 'local'] },
      ],
      [],
    );
    assert.deepEqual(validateWorkflow(input, catalog), [
      'Variable "none" is an enum and needs at least one option.',
      'Variable "messy" has a blank option.',
      'Variable "messy" repeats the option "b".',
      'Variable "stray" must be one of its options, not "staging" (available: dev, local).',
      'Variable "unset" must be one of its options, not "" (available: dev, local).',
    ]);
  });

  it('requires a known type and a default valid for it', () => {
    const input = withVars(
      [
        { name: 'size', type: loose<VariableDef['type']>('number'), default: '3' },
        { name: 'who', type: loose<VariableDef['type']>('agent'), default: 'claude' },
        { name: 'effort', type: 'effort', default: 'turbo' },
        { name: 'model', type: 'model', default: 'gpt-5.5' },
        { name: 'text', type: 'string', default: loose<string>(undefined) },
      ],
      [],
    );
    assert.deepEqual(validateWorkflow(input, catalog), [
      'Variable "size" has unknown type "number"; it must be string, model, effort, enum or boolean.',
      'Variable "who" has unknown type "agent"; it must be string, model, effort, enum or boolean.',
      'Variable "effort" must be an effort level, not "turbo" (available: low, medium, high, xhigh, max).',
      `Variable "model" must name a model the broker offers, not "gpt-5.5" (available: ${MODELS}).`,
      'Variable "text" has a default that is not text.',
    ]);
  });

  it('requires bindings to name a declared variable of the matching type', () => {
    const input = withVars(
      [effortVar, { name: 'task', type: 'string', default: 'Go.' }],
      [
        agentStep('plan', 'Plan', {
          bindings: loose<Step['bindings']>({ effort: 'task', model: 'missing', dispatch: ' ', agent: 'task' }),
        }),
      ],
    );
    assert.deepEqual(validateWorkflow(input, catalog), [
      '"Plan" binds "agent", which cannot be bound (bindable: model, effort, dispatch, cwd).',
      '"Plan" binds model to variable "missing", which the workflow does not declare.',
      '"Plan" binds effort to variable "task" of type string; effort needs a variable of type effort.',
      '"Plan" binds dispatch to a variable with no name.',
    ]);
  });

  it('lets an agent or script step work in a directory of its own, literal or bound to a string variable', () => {
    const input = withVars(
      [{ name: 'wt_1', type: 'string', default: '' }],
      [
        agentStep('review', 'Review', { cwd: '/work/wt-review' }),
        agentStep('fix', 'Fix', { cwd: '', bindings: { cwd: 'wt_1' } }),
        scriptStep('test', 'Test', { cwd: 'packages/app' }),
        scriptStep('lint', 'Lint', { bindings: { cwd: 'wt_1' } }),
      ],
    );
    assert.deepEqual(validateWorkflow(input, catalog), []);
  });

  it("refuses a working directory that is not text, and one bound to a variable that does not hold text", () => {
    const input = withVars(
      [{ name: 'reviewer', type: 'model', default: 'opus' }, effortVar],
      [
        agentStep('review', 'Review', { cwd: loose<string>(['/work']) }),
        scriptStep('test', 'Test', { cwd: loose<string>(7) }),
        agentStep('fix', 'Fix', { bindings: { cwd: 'reviewer' } }),
        scriptStep('lint', 'Lint', { bindings: { cwd: 'planning_effort' } }),
      ],
    );
    assert.deepEqual(validateWorkflow(input, catalog), [
      '"Review" has a working directory (cwd) that is not text.',
      '"Test" has a working directory (cwd) that is not text.',
      '"Fix" binds cwd to variable "reviewer" of type model; cwd needs a variable of type string.',
      '"Lint" binds cwd to variable "planning_effort" of type effort; cwd needs a variable of type string.',
    ]);
  });

  it('ignores bindings of fields the step kind ignores', () => {
    const input = withVars([], [scriptStep('a', 'Build', { bindings: { effort: 'nope', model: 'nope' } })]);
    assert.deepEqual(validateWorkflow(input, catalog), []);
  });

  it('checks bound steps as a run with the defaults would dispatch them', () => {
    const input = withVars(
      [
        { name: 'impl_effort', type: 'effort', default: 'max' },
        { name: 'task', type: 'string', default: '' },
      ],
      [agentStep('impl', 'Implement', { model: 'gpt-6-luna', bindings: { effort: 'impl_effort', dispatch: 'task' } })],
    );
    assert.deepEqual(validateWorkflow(input, catalog), [
      '"Implement" has no dispatch; an agent step needs instructions. (bound to variable "task")',
      '"Implement" uses effort "max", which gpt-6-luna does not accept (available: low, medium, high). (bound to variable "impl_effort")',
    ]);
  });
});

describe('validateWorkflow with given variable values', () => {
  it('checks bound steps with the given values instead of the defaults', () => {
    const input = workflow([agentStep('impl', 'Implement', { model: 'gpt-6-luna', bindings: { effort: 'e' } })], [], {
      variables: [{ name: 'e', type: 'effort', default: 'low' }],
    });
    assert.deepEqual(validateWorkflow(input, catalog, { e: 'high' }), []);
    assert.deepEqual(validateWorkflow(input, catalog, { e: 'max' }), [
      '"Implement" uses effort "max", which gpt-6-luna does not accept (available: low, medium, high). (bound to variable "e")',
    ]);
  });
});

describe('validateStep', () => {
  it('reports the problems of one step as it would be dispatched', () => {
    assert.deepEqual(validateStep(agentStep('a', 'Plan', { effort: 'high' }), catalog), []);
    assert.deepEqual(validateStep(agentStep('a', 'Plan', { model: 'gpt-6-luna', effort: 'max' }), catalog, personal), [
      '"Plan" uses effort "max", which gpt-6-luna does not accept (available: low, medium, high).',
    ]);
    assert.deepEqual(validateStep(agentStep('a', 'Plan', { model: 'opus' }), workOnly, personal), [
      '"Plan" uses opus, which no personal account can run, and the context is personal.',
    ]);
    assert.deepEqual(validateStep(agentStep('a', 'Plan', { model: 'opus' }), workOnly), []);
    const { model: _model, ...unset } = agentStep('a', 'Plan');
    assert.deepEqual(validateStep(loose<Step>(unset), catalog), [
      `"Plan" has a blank model; an agent step needs one (available: ${MODELS}).`,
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

describe('toolProblems', () => {
  const paint = {
    id: 'w-paint',
    name: 'paint',
    variables: [
      { name: 'level', type: 'effort', default: '' },
      { name: 'model', type: 'model', default: '' },
    ] satisfies VariableDef[],
  };
  const fixing = (fixed: Tool['fixed']): Tool[] => [{ name: 'paint', workflowId: 'w-paint', fixed }];

  it('refuses a fixed effort that is no effort level, without a catalog', () => {
    assert.deepEqual(toolProblems(fixing({ level: 'turbo' }), [paint]), [
      'Tool "paint": Variable "level" must be an effort level, not "turbo" (available: low, medium, high, xhigh, max).',
    ]);
    assert.deepEqual(toolProblems(fixing({ level: '' }), [paint]), []);
    assert.deepEqual(toolProblems(fixing({ level: 'high' }), [paint]), []);
  });

  it('leaves a fixed model to the start of the call, where the catalog is read', () => {
    assert.deepEqual(toolProblems(fixing({ model: 'no-such-model' }), [paint]), []);
  });
});

// ---------------------------------------------------------------------------
// Gateways (round 10)
// ---------------------------------------------------------------------------

function gateway(id: string, name: string, kind: 'split' | 'join', over: Partial<Step> = {}): Step {
  return { id, name, kind, model: '', dispatch: '', script: '', position: { x: 0, y: 0 }, ...over };
}

/** Plan -> split -> Ideate A, Ideate B -> join -> Solve -> Test: the team-solve shape. */
function teamSolve(): WorkflowInput {
  return workflow(
    [
      scriptStep('plan', 'Plan'),
      gateway('split', 'Split', 'split'),
      agentStep('a', 'Ideate A'),
      agentStep('b', 'Ideate B', { model: 'gpt-6-astra' }),
      gateway('join', 'Join', 'join'),
      agentStep('solve', 'Solve'),
      scriptStep('test', 'Test'),
    ],
    [
      edge('plan', 'split', always),
      edge('split', 'a', always),
      edge('split', 'b', always),
      edge('a', 'join', always),
      edge('b', 'join', always),
      edge('join', 'solve', always),
      edge('solve', 'test', always),
    ],
  );
}

/** The team-solve workflow with its edges replaced by `edges`, step ids kept. */
function withEdges(edges: Edge[], over: Partial<WorkflowInput> = {}): WorkflowInput {
  return { ...teamSolve(), edges, ...over };
}

describe('validateWorkflow: split and join', () => {
  const branches = [edge('a', 'join', always), edge('b', 'join', always), edge('join', 'solve', always), edge('plan', 'split', always)];

  it('a valid split and join workflow has no problems; a gateway needs no model, dispatch or script', () => {
    assert.deepEqual(validateWorkflow(teamSolve(), catalog), []);
  });

  it('a split with one outgoing edge needs at least two', () => {
    assert.deepEqual(validateWorkflow(withEdges([...branches, edge('split', 'a', always)]), catalog), [
      '"Split" is a split and needs at least two outgoing edges.',
    ]);
  });

  it('a split with an outcome, fallback or error edge says every edge must be always', () => {
    for (const rule of [outcome('x'), fallback, error]) {
      const input = withEdges([...branches, edge('split', 'a', always), edge('split', 'b', rule)]);
      assert.deepEqual(validateWorkflow(input, catalog), ['"Split" is a split; every edge from it must be "always".'], rule.kind);
    }
  });

  it('a split with two always edges has no "at most one always" and no "only edge" problem', () => {
    const input = withEdges([...branches, edge('split', 'a', always), edge('split', 'b', always), edge('split', 'solve', always)]);
    assert.deepEqual(validateWorkflow(input, catalog), []);
  });

  it('a join with incoming edges from one step, by one edge or two, needs two steps', () => {
    const base = [edge('plan', 'split', always), edge('split', 'a', always), edge('split', 'b', always), edge('join', 'solve', always)];
    const one = withEdges([...base, edge('a', 'join', always)]);
    const twoFromA = withEdges([...base, edge('a', 'join', outcome('x')), edge('a', 'join', outcome('y'))]);
    for (const input of [one, twoFromA]) {
      assert.ok(validateWorkflow(input, catalog).includes('"Join" is a join and needs incoming edges from at least two steps.'));
    }
  });

  it('a join with zero, two, or one non-always outgoing edge needs exactly one always edge', () => {
    const base = branches.filter((e) => e.from !== 'join').concat(edge('split', 'a', always), edge('split', 'b', always));
    const problem = '"Join" is a join and needs exactly one outgoing edge, and it must be "always".';
    for (const out of [[], [edge('join', 'solve', always), edge('join', 'test', always)], [edge('join', 'solve', outcome('ok'))]]) {
      assert.ok(validateWorkflow(withEdges([...base, ...out]), catalog).includes(problem), String(out.length));
    }
  });

  it('a join cannot be the initial step', () => {
    const input = withEdges(teamSolve().edges, { initialStepId: 'join' });
    assert.deepEqual(validateWorkflow(input, catalog), ['"Join" is a join and cannot be the initial step.']);
  });

  it('a gateway with a binding binds nothing', () => {
    const input = teamSolve();
    input.steps = input.steps.map((s) => (s.id === 'split' ? { ...s, bindings: { model: 'm' } } : s));
    assert.deepEqual(validateWorkflow(input, catalog), ['"Split" is a split and binds nothing; remove its bindings.']);
  });

  it('a gateway with a working directory runs in none; a blank one is no directory', () => {
    const input = teamSolve();
    input.steps = input.steps.map((s) =>
      s.id === 'split' ? { ...s, cwd: '/work/wt' } : s.id === 'join' ? { ...s, cwd: loose<string>(3) } : s,
    );
    assert.deepEqual(validateWorkflow(input, catalog), [
      '"Split" is a split and runs in no directory; remove its cwd.',
      '"Join" is a join and runs in no directory; remove its cwd.',
    ]);
    input.steps = input.steps.map((s) => (s.id === 'split' || s.id === 'join' ? { ...s, cwd: ' ' } : s));
    assert.deepEqual(validateWorkflow(input, catalog), []);
  });
});
