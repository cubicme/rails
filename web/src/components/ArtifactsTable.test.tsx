// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/ArtifactsTable.test.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Artifact } from '../../../shared/types';
import { ArtifactsTable } from './ArtifactsTable';
import { openableRows, rowClasses } from './testing/rows';

const artifacts: Artifact[] = [
  { name: '1-plan.md', producedBy: { stepIndex: 1, stepName: 'Planning' }, createdAt: '2026-10-22T00:00:00.000Z', bytes: 9131 },
  { name: '2-report.md', producedBy: { stepIndex: 2, stepName: 'Implement' }, createdAt: '2026-10-22T01:00:00.000Z', bytes: 120 },
];

test('every artifact row opens with a click, and the shown one stays marked', () => {
  const html = renderToStaticMarkup(<ArtifactsTable artifacts={artifacts} selected="2-report.md" onSelect={() => {}} />);
  assert.deepEqual(rowClasses(html), ['row-link', 'row-link row-active']);
});

test('opening an artifact row shows that artifact', () => {
  const shown: string[] = [];
  const table = ArtifactsTable({ artifacts, onSelect: (name) => shown.push(name) });
  openableRows(table).forEach((row) => row.props.onOpen());
  assert.deepEqual(shown, ['1-plan.md', '2-report.md']);
});
