// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/StepPanel.test.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Agent, VariableDef } from '../../../shared/types';
import { stepToNode, type StepNode } from '../flow/convert';
import { StepPanel } from './StepPanel';

// Disjoint catalogs, so a menu built for the wrong agent is plain to see.
const agents: Agent[] = [
  { id: 'claude', label: 'Claude Code', efforts: ['xhigh', 'max'], models: [{ id: 'opus' }] },
  { id: 'codex', label: 'Codex', efforts: ['low', 'medium'], models: [{ id: 'gpt-5.5' }] },
];
const variables: VariableDef[] = [{ name: 'worker', type: 'agent', default: 'codex' }];

function render(node: StepNode): string {
  return renderToStaticMarkup(
    <StepPanel node={node} agents={agents} variables={variables} isInitial onChange={() => {}} onSetInitial={() => {}} onDelete={() => {}} />,
  );
}

/** The option values of the select that follows the `<span>label</span>`. */
function options(html: string, label: string): string[] {
  const select = new RegExp(`<span>${label}</span><select[^>]*>(.*?)</select>`).exec(html)?.[1];
  assert.ok(select, `a ${label} select`);
  return [...select.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]);
}

const literalClaude = stepToNode({ id: 'a', name: 'A', kind: 'agent', agent: 'claude', dispatch: '', script: '', position: { x: 0, y: 0 } });
const boundToWorker: StepNode = { ...literalClaude, data: { ...literalClaude.data, bindings: { agent: 'worker' } } };

test('model and effort menus offer what the literal agent offers', () => {
  const html = render(literalClaude);
  assert.deepEqual(options(html, 'Model'), ['', 'opus']);
  assert.deepEqual(options(html, 'Effort'), ['', 'xhigh', 'max']);
});

test("with the agent bound to a variable, the menus offer what the variable's default agent offers", () => {
  const html = render(boundToWorker);
  assert.deepEqual(options(html, 'Model'), ['', 'gpt-5.5']);
  assert.deepEqual(options(html, 'Effort'), ['', 'low', 'medium']);
  assert.match(html, /Only for Codex/);
});
