// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/StepPanel.test.tsx
import '../testing/dom';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Catalog } from '../../../shared/broker';
import type { VariableDef } from '../../../shared/types';
import { nodeToStep, stepToNode, type StepNode } from '../flow/convert';
import { CATALOG } from '../testing/fakeBroker';
import { StepPanel } from './StepPanel';

const variables: VariableDef[] = [{ name: 'worker', type: 'model', default: 'gpt-6-luna' }];

/** The panel's markup; `loading` renders it before the catalog has arrived. */
function render(node: StepNode, { loading = false } = {}): string {
  return renderToStaticMarkup(
    <StepPanel
      node={node}
      catalog={loading ? undefined : CATALOG}
      variables={variables}
      isInitial
      onChange={() => {}}
      onExtract={() => {}}
      onSetInitial={() => {}}
      onDelete={() => {}}
    />,
  );
}

/** The inside of the select that follows the field title `label` (with or without its extract button). */
function select(html: string, label: string): string {
  const inner = new RegExp(`<span[^>]*>${label}(?:<button.*?</button>)?</span><select[^>]*>(.*?)</select>`).exec(html)?.[1];
  assert.ok(inner !== undefined, `a ${label} select`);
  return inner;
}

/** The option values of a select's markup. */
function values(markup: string): string[] {
  return [...markup.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]);
}

/** Each option group of a select's markup with the option labels in it. */
function groups(markup: string): [string, string[]][] {
  return [...markup.matchAll(/<optgroup label="([^"]*)">(.*?)<\/optgroup>/g)].map((m) => [
    m[1],
    [...m[2].matchAll(/<option[^>]*>([^<]*)<\/option>/g)].map((o) => o[1]),
  ]);
}

const opus = stepToNode({ id: 'a', name: 'A', kind: 'agent', model: 'opus', dispatch: '', script: '', position: { x: 0, y: 0 } });
const opusWith = (over: Partial<StepNode['data']>): StepNode => ({ ...opus, data: { ...opus.data, ...over } });

test("the step panel offers the catalog's models grouped by provider, and the efforts of the chosen model", () => {
  const html = render(opus);
  assert.deepEqual(groups(select(html, 'Model')), [
    ['Anthropic', ['Fable', 'Opus']],
    ['OpenAI', ['GPT-6 Astra', 'GPT-6 Luna']],
    ['Run variable', ['$worker']],
  ]);
  assert.deepEqual(values(select(html, 'Model')), ['fable', 'opus', 'gpt-6-astra', 'gpt-6-luna', 'var:worker']);
  assert.deepEqual(values(select(html, 'Effort')), ['', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.match(select(html, 'Effort'), /^<option value=""[^>]*>default<\/option>/, 'default comes first');
  assert.deepEqual(values(select(render(opusWith({ model: 'gpt-6-luna' })), 'Effort')), ['', 'low', 'medium']);
  assert.doesNotMatch(html, /<span[^>]*>(Agent|Driver)/, 'no Agent or Driver select');
});

test('a step without a model asks for one; a model the catalog lacks shows as not offered', () => {
  const blank = render(opusWith({ model: '' }));
  assert.equal(values(select(blank, 'Model'))[0], '');
  assert.match(select(blank, 'Model'), /^<option value="" selected="">\(choose a model\)<\/option>/);
  assert.deepEqual(values(select(blank, 'Effort')), [''], 'no model, no efforts');

  const stale = render(opusWith({ model: 'gpt-5.5', effort: 'high' }));
  assert.match(select(stale, 'Model'), /<option value="gpt-5.5" selected="">gpt-5.5 \(not offered\)<\/option>/);
  assert.match(select(stale, 'Effort'), /<option value="high" selected="">high \(not offered\)<\/option>/);
});

test('while the catalog loads, the selects wait and mark nothing as not offered', () => {
  const html = render(opusWith({ effort: 'max' }), { loading: true });
  assert.match(html, /<select disabled=""><option value="opus" selected="">opus<\/option>/);
  assert.doesNotMatch(html, /not offered/);
  assert.match(html, /Waiting for the models from the broker/);
});

test("with the model bound to a variable, the efforts are those of the variable's default model", () => {
  const html = render(opusWith({ bindings: { model: 'worker' } }));
  assert.deepEqual(values(select(html, 'Effort')), ['', 'low', 'medium']);
  assert.match(html, /The efforts of GPT-6 Luna, the default of \$worker/);
});

/** The title attributes of the extract buttons, in field order. */
function extractTitles(html: string): string[] {
  return [...html.matchAll(/<button type="button" class="link-button extract" title="([^"]*)"/g)].map((m) => m[1].replace(/&quot;/g, '"'));
}
const extracted = (html: string) => extractTitles(html).map((t) => /"([^"]+)"/.exec(t)?.[1]);

test('every literal field offers to extract a variable named after the step and the field', () => {
  const html = render(opus);
  assert.deepEqual(extracted(html), ['a_model', 'a_effort', 'a_dispatch', 'a_cwd']);
  assert.match(extractTitles(html)[1], /the effort run variable/);
  assert.match(extractTitles(html)[3], /the string run variable/);
});

test('a bound field has no extract button; a script step offers its script and its working directory', () => {
  assert.deepEqual(extracted(render(opusWith({ bindings: { model: 'worker' } }))), ['a_effort', 'a_dispatch', 'a_cwd']);
  assert.deepEqual(extracted(render(opusWith({ kind: 'script' }))), ['a_script', 'a_cwd']);
});

test("an agent or script step has a Working directory field; left empty, the step runs in the run's directory", () => {
  for (const node of [opus, opusWith({ kind: 'script' })]) {
    const html = render(node);
    const field = /<span class="field-head">Working directory.*?<\/label>/.exec(html)?.[0] ?? '';
    assert.match(field, /<input[^>]*placeholder="Empty: the run&#x27;s directory \(cwd\)"/);
    assert.match(field, /relative path is resolved against the run&#x27;s directory/);
  }
});

test('the working directory is typed here or bound to a string variable, such as a worktree a setup step reported', async () => {
  const panel = await mount(opus, { variables: [{ name: 'wt_1', type: 'string', default: '' }, ...variables] });
  const input = () => {
    const found = document.querySelector<HTMLInputElement>('input[placeholder^="Empty: the run"]');
    assert.ok(found, 'a working directory input');
    return found;
  };
  try {
    await type(input(), ' /work/wt-review ');
    assert.equal(panel.step().cwd, '/work/wt-review', 'saved trimmed');

    await panel.choose('Working directory', 'var:wt_1');
    assert.deepEqual(panel.step().bindings, { cwd: 'wt_1' });
    assert.equal(input().disabled, true, 'the variable decides at dispatch');
    assert.match(document.body.textContent ?? '', /Bound to run variable wt_1/);

    await panel.choose('Working directory', '');
    assert.equal(panel.step().bindings, undefined);
    assert.equal(panel.step().cwd, '/work/wt-review', 'the typed directory is back');

    await type(input(), '');
    assert.equal('cwd' in panel.step(), false, "an empty field saves no cwd: the run's directory");
  } finally {
    await panel.unmount();
  }
});

test('a split or a join shows no model, effort, flag, dispatch, script or working directory field, only what it does', () => {
  for (const [kind, help] of [['split', /starts every outgoing step at once/], ['join', /waits until every incoming step has arrived/]] as const) {
    const html = render(opusWith({ kind }));
    assert.match(html, help);
    for (const field of ['Model', 'Effort', 'Interactive', 'Dispatch', 'Script', 'Working directory']) {
      assert.doesNotMatch(html, new RegExp(`>${field}`), `${kind} has no ${field}`);
    }
    assert.deepEqual(extracted(html), [], `${kind} binds nothing`);
    assert.doesNotMatch(html, /parallel steps merge/);
  }
  assert.deepEqual(values(/<span>Kind<\/span><select[^>]*>(.*?)<\/select>/.exec(render(opus))?.[1] ?? ''), ['agent', 'script', 'split', 'join']);
});

test('an agent or script step says how variables and cwd behave with parallel steps', () => {
  for (const node of [opus, opusWith({ kind: 'script' })]) {
    assert.match(render(node), /Variables from parallel steps merge in the order they finish; the last one wins/);
  }
});

/** Types `value` into a text field the way React notices: through the native setter and an input event. */
async function type(element: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')?.set;
  await act(async () => {
    setter?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

/** The panel mounted with its node kept up to date, as the editor does; `step()` is the node as saved. */
async function mount(
  start: StepNode,
  { catalog = CATALOG, loading = false, variables = [] }: { catalog?: Catalog; loading?: boolean; variables?: VariableDef[] } = {},
) {
  let node = start;
  const container = document.createElement('div');
  document.body.replaceChildren(container);
  const root = createRoot(container);
  const draw = () =>
    root.render(
      <StepPanel
        node={node}
        catalog={loading ? undefined : catalog}
        variables={variables}
        isInitial
        onChange={(patch) => {
          node = { ...node, data: { ...node.data, ...patch } };
          draw();
        }}
        onExtract={() => {}}
        onSetInitial={() => {}}
        onDelete={() => {}}
      />,
    );
  await act(async () => draw());
  // A field's title is the text of its own span, beside a checkbox or an extract button.
  const title = (span: Element | null) =>
    [...(span?.childNodes ?? [])]
      .filter((n) => n.nodeType === Node.TEXT_NODE)
      .map((n) => n.textContent)
      .join('')
      .trim();
  const field = (label: string) =>
    [...container.querySelectorAll('label.field')].find((l) => title(l.querySelector('span')) === label);
  const box = (label: string) => {
    const input = field(label)?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    assert.ok(input, `a ${label} checkbox`);
    return input;
  };
  return {
    box,
    help: () => container.querySelector('#interactive-help')?.textContent ?? '',
    tick: (label: string) => act(async () => box(label).click()),
    choose: (label: string, value: string) =>
      act(async () => {
        const select = field(label)?.querySelector<HTMLSelectElement>('select');
        assert.ok(select, `a ${label} select`);
        select.value = value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      }),
    step: () => nodeToStep(node),
    unmount: () => act(() => root.unmount()),
  };
}

test('ticking Interactive adds the interactive need; unticking removes it; there is no Personal flag', async () => {
  assert.doesNotMatch(render(opus), />Personal/, "whether a run is personal is its context's");
  // `resume` is a need claude has, so Interactive stays available beside it.
  const saved = nodeToStep(stepToNode({ ...nodeToStep(opus), needs: ['resume'] }));
  const panel = await mount(stepToNode(saved));
  try {
    assert.equal(panel.box('Interactive').checked, false);

    await panel.tick('Interactive');
    assert.equal(panel.box('Interactive').checked, true);
    assert.deepEqual(panel.step().needs, ['resume', 'interactive']);

    await panel.tick('Interactive');
    assert.deepEqual(panel.step().needs, ['resume'], 'other needs stay');
  } finally {
    await panel.unmount();
  }
});

test('Ask for feedback is ticked unless the step was saved with ask: false; unticking saves ask: false and drops ASK from the Dispatch help', async () => {
  const dispatchHelp = (html: string) => /Dispatch.*?<small class="help">(.*?)<\/small>/s.exec(html)?.[1] ?? '';
  assert.match(dispatchHelp(render(opus)), /ASK:/, 'ticked: the help names ASK');
  assert.doesNotMatch(dispatchHelp(render(opusWith({ ask: false }))), /ASK/, 'unticked: it does not');

  const panel = await mount(stepToNode(nodeToStep(opus)));
  try {
    assert.equal(panel.box('Ask for feedback').checked, true, 'a step without the flag shows ticked');
    await panel.tick('Ask for feedback');
    assert.equal(panel.box('Ask for feedback').checked, false);
    assert.equal(panel.step().ask, false);
    await panel.tick('Ask for feedback');
    assert.equal('ask' in panel.step(), false, 'a step that may ask saves no flag');
  } finally {
    await panel.unmount();
  }

  const unticked = await mount(stepToNode({ ...nodeToStep(opus), ask: false }));
  try {
    assert.equal(unticked.box('Ask for feedback').checked, false, 'a step saved with ask: false shows unticked');
  } finally {
    await unticked.unmount();
  }
});

test('a script step has no Ask for feedback box', () => {
  const html = render(stepToNode({ id: 's', name: 'S', kind: 'script', model: '', dispatch: '', script: 'echo hi', position: { x: 0, y: 0 } }));
  assert.ok(!html.includes('Ask for feedback'));
});

test('Interactive is greyed out for a model no interactive harness runs, and the help line says so', async () => {
  const panel = await mount(opusWith({ model: 'gpt-6-astra' }));
  try {
    assert.equal(panel.box('Interactive').disabled, true);
    assert.equal(panel.help(), 'No harness runs GPT-6 Astra as an interactive session.');

    await panel.choose('Model', 'opus');
    assert.equal(panel.box('Interactive').disabled, false);
    assert.equal(
      panel.help(),
      "Runs Claude Code as an interactive session in the step's pane instead of in batch mode. The Artifact tool needs this.",
    );
  } finally {
    await panel.unmount();
  }
});

test('a ticked Interactive stays clickable after the model changed to one that cannot run it, so it can be cleared', async () => {
  const panel = await mount(opus);
  try {
    await panel.tick('Interactive');
    await panel.choose('Model', 'gpt-6-astra');
    assert.equal(panel.box('Interactive').checked, true);
    assert.equal(panel.box('Interactive').disabled, false);
    assert.match(panel.help(), /Untick it or change the model/);

    await panel.tick('Interactive');
    assert.equal(panel.step().needs, undefined);
    assert.equal(panel.box('Interactive').disabled, true, 'once cleared it cannot be ticked again');
  } finally {
    await panel.unmount();
  }
});

test('Interactive follows the bound model and the effort: support comes from the catalog, not the model name', async () => {
  // claude runs opus interactively only at low effort here.
  const catalog = structuredClone(CATALOG);
  catalog.harnesses[0].models.opus.efforts = ['low'];
  const vars: VariableDef[] = [
    { name: 'worker', type: 'model', default: 'gpt-6-luna' },
    { name: 'level', type: 'effort', default: 'high' },
  ];
  const panel = await mount(opusWith({ bindings: { model: 'worker' } }), { catalog, variables: vars });
  try {
    assert.equal(panel.box('Interactive').disabled, true, 'the bound default gpt-6-luna has no interactive harness');

    await panel.choose('Model', 'opus');
    assert.equal(panel.box('Interactive').disabled, false, 'opus with the default effort');

    await panel.choose('Effort', 'var:level');
    assert.equal(panel.box('Interactive').disabled, true, 'the bound default effort high is too much for claude');
    assert.equal(panel.help(), 'No harness runs Opus as an interactive session with effort high.');

    await panel.choose('Effort', 'low');
    assert.equal(panel.box('Interactive').disabled, false);
  } finally {
    await panel.unmount();
  }
});

test('while the catalog loads, Interactive waits like the selects; a step without a model is told to choose one', async () => {
  const loading = await mount(opus, { loading: true });
  try {
    assert.equal(loading.box('Interactive').disabled, true);
    assert.equal(loading.help(), 'Waiting for the harnesses from the broker.');
  } finally {
    await loading.unmount();
  }
  const blank = await mount(opusWith({ model: '' }));
  try {
    assert.equal(blank.box('Interactive').disabled, true);
    assert.equal(blank.help(), 'Choose a model to see whether it can run interactively.');
  } finally {
    await blank.unmount();
  }
});

test('an effort the model does not offer at all greys Interactive out too, instead of being ignored', async () => {
  const catalog = structuredClone(CATALOG);
  catalog.models.find((m) => m.id === 'opus')!.efforts = ['low'];
  catalog.harnesses[0].models.opus.efforts = ['low'];
  const panel = await mount(opusWith({ effort: 'high' }), { catalog });
  try {
    assert.equal(panel.box('Interactive').disabled, true);
    assert.equal(panel.help(), 'No harness runs Opus as an interactive session with effort high.');

    await panel.choose('Effort', 'low');
    assert.equal(panel.box('Interactive').disabled, false);
  } finally {
    await panel.unmount();
  }
});
