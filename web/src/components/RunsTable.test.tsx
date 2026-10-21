// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/RunsTable.test.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { RunSummary } from '../../../shared/api';
import { RunsTable } from './RunsTable';
import { openableRows, rowClasses } from './testing/rows';

const run: RunSummary = {
  id: 'r1', workflowId: 'w1', workflowName: 'Ship it', workflowVersion: 3, contextName: 'rails', status: 'running',
  currentStepName: 'Implement', stepsCompleted: 2, createdAt: '2026-10-22T00:00:00.000Z', updatedAt: '2026-10-22T01:00:00.000Z',
};
const waiting: RunSummary = { ...run, id: 'r2', status: 'waiting', openRequest: { id: 'q1', title: 'Does login work?' } };

test('every run row opens with a click; no Details column is left', () => {
  const html = renderToStaticMarkup(<MemoryRouter><RunsTable runs={[run, waiting]} onOpen={() => {}} /></MemoryRouter>);
  assert.deepEqual(rowClasses(html), ['row-link', 'row-link']);
  assert.doesNotMatch(html, /Details/);
  assert.doesNotMatch(html, /<th><\/th>/, 'no empty column for a link');
  assert.match(html, /<a href="\/runs\/r1">Ship it<\/a>/, 'the name still links, for a new tab');
  assert.match(html, /<a href="\/runs\/r2">Waiting: Does login work\?<\/a>/);
});

test('opening a run row opens that run', () => {
  const opened: string[] = [];
  openableRows(RunsTable({ runs: [run, waiting], onOpen: (r) => opened.push(r.id) })).forEach((row) => row.props.onOpen());
  assert.deepEqual(opened, ['r1', 'r2']);
});
