// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/ArtifactsTable.test.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Artifact } from '../../../shared/types';
import { ArtifactsTable } from './ArtifactsTable';
import { OpenableRow } from './OpenableRow';

const artifacts: Artifact[] = [
  { name: '1-plan.md', producedBy: { stepIndex: 1, stepName: 'Planning' }, createdAt: '2026-10-22T00:00:00.000Z', bytes: 9131 },
  { name: '2-report.md', producedBy: { stepIndex: 2, stepName: 'Implement' }, createdAt: '2026-10-22T01:00:00.000Z', bytes: 120 },
];

/** The OpenableRow elements in a rendered tree, in order. */
function openableRows(node: ReactNode): ReactElement<{ onOpen: () => void }>[] {
  if (!isValidElement<{ children?: ReactNode }>(node)) return Array.isArray(node) ? node.flatMap(openableRows) : [];
  if (node.type === OpenableRow) return [node as ReactElement<{ onOpen: () => void }>];
  return openableRows(node.props.children);
}

test('every artifact row opens with a click, and the shown one stays marked', () => {
  const html = renderToStaticMarkup(<ArtifactsTable artifacts={artifacts} selected="2-report.md" onSelect={() => {}} />);
  const rows = [...html.matchAll(/<tr class="([^"]*)">/g)].map((m) => m[1]);
  assert.deepEqual(rows, ['row-link', 'row-link row-active']);
});

test('opening an artifact row shows that artifact', () => {
  const shown: string[] = [];
  const table = ArtifactsTable({ artifacts, onSelect: (name) => shown.push(name) });
  openableRows(table).forEach((row) => row.props.onOpen());
  assert.deepEqual(shown, ['1-plan.md', '2-report.md']);
});
