// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/ArtifactModal.test.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Artifact } from '../../../shared/types';
import { ArtifactModal } from './ArtifactModal';

const plan: Artifact = { name: '1-plan.md', producedBy: { stepIndex: 1, stepName: 'Planning' }, createdAt: '2026-10-22T00:00:00.000Z', bytes: 9131 };

test('the modal is a dialog naming the artifact, the step that produced it, and its size', () => {
  const html = renderToStaticMarkup(<ArtifactModal runId="r1" artifact={plan} onClose={() => {}} />);
  assert.match(html, /^<dialog class="artifact-modal"/);
  assert.match(html, /<code>1-plan\.md<\/code>/);
  assert.match(html, /#1 Planning/);
  assert.match(html, /8\.9 KB/);
  assert.match(html, />Close<\/button>/);
});
