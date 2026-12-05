// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/VariableValueInput.test.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Step, VariableDef } from '../../../shared/types';
import { CATALOG } from '../testing/fakeBroker';
import { VariableValueInput } from './VariableValueInput';

const checks: VariableDef = { name: 'checks', type: 'string', default: '' };
const script = '#!/bin/bash\nnpm test';

function render(variable: VariableDef, value: string, steps: Step[] = []): string {
  return renderToStaticMarkup(
    <VariableValueInput variable={variable} value={value} catalog={CATALOG} steps={steps} onChange={() => {}} />,
  );
}

/** An agent step named `name` with `model`, binding `bindings`. */
function agentStep(id: string, model: string, bindings: Step['bindings']): Step {
  return { id, name: id, kind: 'agent', model, dispatch: '', script: '', position: { x: 0, y: 0 }, bindings };
}

/** The option values of rendered markup. */
const values = (html: string) => [...html.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]);

test('a text variable is edited in a textarea, so its lines stay apart', () => {
  const html = render(checks, script);
  assert.match(html, /^<textarea[^>]*>/);
  assert.ok(html.includes(`>${script}</textarea>`), html);
});

test('a text variable a script binds is shown in a monospace font', () => {
  const bound: Step = { id: 's', name: 'S', kind: 'script', model: '', dispatch: '', script: '', position: { x: 0, y: 0 }, bindings: { script: 'checks' } };
  assert.match(render(checks, script, [bound]), /<textarea[^>]*class="mono"/);
  assert.doesNotMatch(render(checks, script), /class="mono"/);
});

test("a model variable's choices are the catalog's models; an effort variable's choices are narrowed by the bound steps' models", () => {
  const worker: VariableDef = { name: 'worker', type: 'model', default: 'opus' };
  const model = render(worker, 'opus');
  assert.deepEqual(values(model).filter(Boolean), CATALOG.models.map((m) => m.id));
  assert.deepEqual(
    [...model.matchAll(/<optgroup label="([^"]*)">/g)].map((m) => m[1]),
    ['Anthropic', 'OpenAI'],
    'grouped by provider',
  );

  const level: VariableDef = { name: 'level', type: 'effort', default: '' };
  const steps = [agentStep('a', 'opus', { effort: 'level' }), agentStep('b', 'gpt-6-astra', { effort: 'level' })];
  assert.deepEqual(values(render(level, '', steps)), ['', 'low', 'medium', 'high', 'xhigh'], 'what both opus and gpt-6-astra take');
  assert.deepEqual(values(render(level, '', [agentStep('c', 'gpt-6-luna', { effort: 'level' })])), ['', 'low', 'medium']);
  assert.deepEqual(values(render(level, '')), ['', 'low', 'medium', 'high', 'xhigh', 'max'], 'unbound: every effort a model has');
});

test('a choice waits for the catalog', () => {
  const html = renderToStaticMarkup(
    <VariableValueInput variable={{ name: 'worker', type: 'model', default: '' }} value="opus" catalog={undefined} steps={[]} onChange={() => {}} />,
  );
  assert.match(html, /^<select disabled=""/);
});

test("an enum variable's choices are its own options, and they do not wait for the catalog", () => {
  const backend: VariableDef = { name: 'backend', type: 'enum', default: 'dev', options: ['dev', 'local'] };
  assert.deepEqual(values(render(backend, 'local')), ['dev', 'local']);
  const loading = renderToStaticMarkup(
    <VariableValueInput variable={backend} value="dev" catalog={undefined} steps={[]} onChange={() => {}} />,
  );
  assert.match(loading, /^<select>/);
  assert.match(render(backend, 'trunk'), /<option value="trunk"[^>]*>trunk \(not available\)/);
});

test('a boolean variable is a checkbox, ticked for true, and it does not wait for the catalog', () => {
  const android: VariableDef = { name: 'android', type: 'boolean', default: 'false' };
  assert.equal(render(android, 'true'), '<input type="checkbox" checked=""/>');
  assert.equal(render(android, 'false'), '<input type="checkbox"/>');
  const loading = renderToStaticMarkup(
    <VariableValueInput variable={android} value="true" catalog={undefined} steps={[]} onChange={() => {}} />,
  );
  assert.equal(loading, '<input type="checkbox" checked=""/>');
});
