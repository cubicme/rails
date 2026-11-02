// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/StepPanel.test.tsx
import '../testing/dom';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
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
  assert.deepEqual(extracted(html), ['a_model', 'a_effort', 'a_dispatch']);
  assert.match(extractTitles(html)[1], /the effort run variable/);
});

test('a bound field has no extract button; a script step offers only its script', () => {
  assert.deepEqual(extracted(render(opusWith({ bindings: { model: 'worker' } }))), ['a_effort', 'a_dispatch']);
  assert.deepEqual(extracted(render(opusWith({ kind: 'script' }))), ['a_script']);
});

/** The panel mounted with its node kept up to date, as the editor does; `step()` is the node as saved. */
async function mount(start: StepNode) {
  let node = start;
  const container = document.createElement('div');
  document.body.replaceChildren(container);
  const root = createRoot(container);
  const draw = () =>
    root.render(
      <StepPanel
        node={node}
        catalog={CATALOG}
        variables={[]}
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
  const box = (label: string) => {
    const field = [...container.querySelectorAll('label.field')].find((l) => l.querySelector('span')?.textContent === label);
    const input = field?.querySelector<HTMLInputElement>('input[type="checkbox"]');
    assert.ok(input, `a ${label} checkbox`);
    return input;
  };
  return {
    box,
    tick: (label: string) => act(async () => box(label).click()),
    step: () => nodeToStep(node),
    unmount: () => act(() => root.unmount()),
  };
}

test('ticking "Needs the Artifact tool" adds the interactive need; unticking removes it; Personal round-trips', async () => {
  const saved = nodeToStep(stepToNode({ ...nodeToStep(opus), personal: true, needs: ['skill:review'] }));
  const panel = await mount(stepToNode(saved));
  try {
    assert.equal(panel.box('Personal').checked, true, 'a saved personal step shows ticked');
    assert.equal(panel.box('Needs the Artifact tool').checked, false);

    await panel.tick('Needs the Artifact tool');
    assert.equal(panel.box('Needs the Artifact tool').checked, true);
    assert.deepEqual(panel.step().needs, ['skill:review', 'interactive']);

    await panel.tick('Needs the Artifact tool');
    assert.deepEqual(panel.step().needs, ['skill:review'], 'other needs stay');

    await panel.tick('Personal');
    assert.equal(panel.box('Personal').checked, false);
    assert.equal('personal' in panel.step(), false, 'a work step saves no flag');
    await panel.tick('Personal');
    assert.equal(panel.step().personal, true);
  } finally {
    await panel.unmount();
  }
});
