// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/StepPanel.test.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Agent, VariableDef } from '../../../shared/types';
import { stepToNode, type StepNode } from '../flow/convert';
import { StepPanel } from './StepPanel';

// Disjoint catalogs, so a menu built for the wrong agent is plain to see.
const agents: Agent[] = [
  { id: 'claude', label: 'Claude Code', efforts: ['xhigh', 'max'], models: [{ id: 'opus' }], drivers: ['batch', 'interactive'], defaultDriver: 'batch' },
  { id: 'codex', label: 'Codex', efforts: ['low', 'medium'], models: [{ id: 'gpt-5.5' }], drivers: ['batch'], defaultDriver: 'batch' },
];
const variables: VariableDef[] = [{ name: 'worker', type: 'agent', default: 'codex' }];

function render(node: StepNode): string {
  return renderToStaticMarkup(
    <StepPanel
      node={node}
      agents={agents}
      variables={variables}
      isInitial
      onChange={() => {}}
      onExtract={() => {}}
      onSetInitial={() => {}}
      onDelete={() => {}}
    />,
  );
}

/** The option values of the select that follows the field title `label` (with or without its extract button). */
function options(html: string, label: string): string[] {
  const select = new RegExp(`<span[^>]*>${label}(?:<button.*?</button>)?</span><select[^>]*>(.*?)</select>`).exec(html)?.[1];
  assert.ok(select, `a ${label} select`);
  return [...select.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]);
}

const literalClaude = stepToNode({ id: 'a', name: 'A', kind: 'agent', agent: 'claude', dispatch: '', script: '', position: { x: 0, y: 0 } });
const boundToWorker: StepNode = { ...literalClaude, data: { ...literalClaude.data, bindings: { agent: 'worker' } } };

test('model, effort and driver menus offer what the literal agent offers', () => {
  const html = render(literalClaude);
  assert.deepEqual(options(html, 'Model'), ['', 'opus']);
  assert.deepEqual(options(html, 'Effort'), ['', 'xhigh', 'max']);
  assert.deepEqual(options(html, 'Driver'), ['', 'batch', 'interactive']);
});

test('a driver the agent does not offer stays visible as not offered', () => {
  const stale: StepNode = { ...literalClaude, data: { ...literalClaude.data, agent: 'codex', driver: 'interactive' } };
  const html = render(stale);
  assert.deepEqual(options(html, 'Driver'), ['', 'batch', 'interactive']);
  assert.match(html, /interactive \(not offered by Codex\)/);
});

/** The title attributes of the extract buttons, in field order. */
function extractTitles(html: string): string[] {
  return [...html.matchAll(/<button type="button" class="link-button extract" title="([^"]*)"/g)].map((m) => m[1].replace(/&quot;/g, '"'));
}

test('every literal field offers to extract a variable named after the step and the field', () => {
  const titles = extractTitles(render(literalClaude));
  assert.deepEqual(titles.map((t) => /"([^"]+)"/.exec(t)?.[1]), ['a_agent', 'a_model', 'a_effort', 'a_dispatch']);
  assert.match(titles[2], /the effort run variable/);
});

test('a bound field has no extract button; a script step offers only its script', () => {
  const bound = extractTitles(render(boundToWorker));
  assert.deepEqual(bound.map((t) => /"([^"]+)"/.exec(t)?.[1]), ['a_model', 'a_effort', 'a_dispatch']);
  const script: StepNode = { ...literalClaude, data: { ...literalClaude.data, kind: 'script' } };
  assert.deepEqual(extractTitles(render(script)).map((t) => /"([^"]+)"/.exec(t)?.[1]), ['a_script']);
});

test("with the agent bound to a variable, the menus offer what the variable's default agent offers", () => {
  const html = render(boundToWorker);
  assert.deepEqual(options(html, 'Model'), ['', 'gpt-5.5']);
  assert.deepEqual(options(html, 'Effort'), ['', 'low', 'medium']);
  assert.deepEqual(options(html, 'Driver'), ['', 'batch']);
  assert.match(html, /Only for Codex/);
});
