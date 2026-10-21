// Journey: read a run's artifact.
// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/artifacts.journey.test.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Artifact } from '../../shared/types';
import { ArtifactContent, artifactFormat } from './components/ArtifactContent';
import { ArtifactModal } from './components/ArtifactModal';
import { ArtifactsTable } from './components/ArtifactsTable';
import { openableRows } from './components/testing/rows';

const artifacts: Artifact[] = [
  { name: '1-plan.md', producedBy: { stepIndex: 1, stepName: 'Planning' }, createdAt: '2026-10-22T00:00:00.000Z', bytes: 9131 },
  { name: 'build.log', producedBy: { stepIndex: 2, stepName: 'Build' }, createdAt: '2026-10-22T01:00:00.000Z', bytes: 120 },
];

test('opening a markdown artifact shows it rendered in a modal; a log stays plain text', () => {
  // The run page opens the artifact a row names.
  const opened: string[] = [];
  openableRows(ArtifactsTable({ artifacts, onSelect: (name) => opened.push(name) })).forEach((row) => row.props.onOpen());
  assert.deepEqual(opened, ['1-plan.md', 'build.log']);

  // The page shows the opened artifact in a modal dialog.
  const plan = artifacts.find((a) => a.name === opened[0])!;
  const modal = renderToStaticMarkup(<ArtifactModal runId="r1" artifact={plan} onClose={() => {}} />);
  assert.match(modal, /<dialog class="artifact-modal"[^>]*>.*<code>1-plan\.md<\/code>/s);

  // Once loaded, the modal renders the text in the artifact's format.
  const rendered = renderToStaticMarkup(<ArtifactContent format={artifactFormat(plan.name)} text={'# Plan\n\n1. Do it'} />);
  assert.match(rendered, /<h1>Plan<\/h1>.*<ol>/s);
  const log = renderToStaticMarkup(<ArtifactContent format={artifactFormat(opened[1])} text={'# not a heading'} />);
  assert.equal(log, '<pre class="message"># not a heading</pre>');
});
