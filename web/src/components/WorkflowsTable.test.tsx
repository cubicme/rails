// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/WorkflowsTable.test.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { Workflow } from '../../../shared/types';
import { openableRows, rowClasses } from './testing/rows';
import { WorkflowsTable } from './WorkflowsTable';

const workflow: Workflow = {
  id: 'w1', name: 'Ship it', version: 3, initialStepId: null, variables: [], steps: [], edges: [],
  createdAt: '2026-10-22T00:00:00.000Z', updatedAt: '2026-10-22T01:00:00.000Z',
};
const noop = () => {};

test('every workflow row opens with a click; Duplicate and Delete stay, Open is gone', () => {
  const html = renderToStaticMarkup(
    <MemoryRouter><WorkflowsTable workflows={[workflow]} onOpen={noop} onDuplicate={noop} onDelete={noop} /></MemoryRouter>,
  );
  assert.deepEqual(rowClasses(html), ['row-link']);
  const buttons = [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
  assert.deepEqual(buttons, ['Duplicate', 'Delete']);
  assert.match(html, /<a href="\/workflows\/w1">Ship it<\/a>/);
});

test('opening a workflow row opens that workflow', () => {
  const opened: string[] = [];
  const table = WorkflowsTable({ workflows: [workflow], onOpen: (wf) => opened.push(wf.id), onDuplicate: noop, onDelete: noop });
  openableRows(table).forEach((row) => row.props.onOpen());
  assert.deepEqual(opened, ['w1']);
});
