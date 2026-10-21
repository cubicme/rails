// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/VariableValueInput.test.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Step, VariableDef } from '../../../shared/types';
import { VariableValueInput } from './VariableValueInput';

const checks: VariableDef = { name: 'checks', type: 'string', default: '' };
const script = '#!/bin/bash\nnpm test';

function render(steps: Step[] = []): string {
  return renderToStaticMarkup(
    <VariableValueInput variable={checks} value={script} agents={[]} steps={steps} onChange={() => {}} />,
  );
}

test('a text variable is edited in a textarea, so its lines stay apart', () => {
  const html = render();
  assert.match(html, /^<textarea[^>]*>/);
  assert.ok(html.includes(`>${script}</textarea>`), html);
});

test('a text variable a script binds is shown in a monospace font', () => {
  const bound: Step = { id: 's', name: 'S', kind: 'script', agent: 'claude', dispatch: '', script: '', position: { x: 0, y: 0 }, bindings: { script: 'checks' } };
  assert.match(render([bound]), /<textarea[^>]*class="mono"/);
  assert.doesNotMatch(render(), /class="mono"/);
});
