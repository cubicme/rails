// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/RunsTable.test.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { RunSummary } from '../../../shared/api';
import { RunsTable } from './RunsTable';
import { buttonsLabelled, openableRows, rowClasses } from './testing/rows';

const run: RunSummary = {
  id: 'r1', workflowId: 'w1', workflowName: 'Ship it', workflowVersion: 3, contextName: 'rails', status: 'running',
  currentStepName: 'Implement', stepsCompleted: 2, createdAt: '2026-10-22T00:00:00.000Z', updatedAt: '2026-10-22T01:00:00.000Z',
};
const waiting: RunSummary = { ...run, id: 'r2', status: 'waiting', openRequest: { id: 'q1', title: 'Does login work?' } };
const failed: RunSummary = { ...run, id: 'r3', status: 'failed', currentStepName: undefined };
const noop = () => {};

test('every run row opens with a click; no Details column is left', () => {
  const html = renderToStaticMarkup(<MemoryRouter><RunsTable runs={[run, waiting]} onOpen={noop} onRerun={noop} /></MemoryRouter>);
  assert.deepEqual(rowClasses(html), ['row-link', 'row-link']);
  assert.doesNotMatch(html, /Details/);
  assert.match(html, /<a href="\/runs\/r1">Ship it<\/a>/, 'the name still links, for a new tab');
  assert.match(html, /<a href="\/runs\/r2">Waiting: Does login work\?<\/a>/);
});

test('opening a run row opens that run', () => {
  const opened: string[] = [];
  openableRows(RunsTable({ runs: [run, waiting, failed], onOpen: (r) => opened.push(r.id), onRerun: noop })).forEach((row) => row.props.onOpen());
  assert.deepEqual(opened, ['r1', 'r2', 'r3']);
});

test('only the failed row has a Re-run button', () => {
  const html = renderToStaticMarkup(<MemoryRouter><RunsTable runs={[run, waiting, failed]} onOpen={noop} onRerun={noop} /></MemoryRouter>);
  const rows = [...html.matchAll(/<tr[^>]*>.*?<\/tr>/g)].map((m) => /Re-run/.test(m[0]));
  assert.deepEqual(rows, [false, false, false, true], 'header, running, waiting, failed');
});

test('Re-run hands that run on and does not open it', () => {
  const rerun: string[] = [];
  const opened: string[] = [];
  const table = RunsTable({ runs: [run, failed], onOpen: (r) => opened.push(r.id), onRerun: (r) => rerun.push(r.id) });
  buttonsLabelled(table, 'Re-run')[0].props.onClick();
  assert.deepEqual(rerun, ['r3']);
  assert.deepEqual(opened, []);
});

/** The text of every cell, row by row, the header first. */
function cells(html: string): string[][] {
  return [...html.matchAll(/<tr[^>]*>(.*?)<\/tr>/g)].map((tr) =>
    [...tr[1].matchAll(/<t[hd][^>]*>(.*?)<\/t[hd]>/g)].map((cell) => cell[1].replace(/<[^>]+>/g, '')),
  );
}

test("the Tokens column shows a run's counted tokens, with the exact counts on hover, and is blank without counts", () => {
  const counted: RunSummary = { ...run, tokens: { input: 1_234_567, output: 30_000, cached: 1_000_000 } };
  const html = renderToStaticMarkup(<MemoryRouter><RunsTable runs={[counted, waiting]} onOpen={noop} onRerun={noop} /></MemoryRouter>);
  const [header, ...rows] = cells(html);
  const column = header.indexOf('Tokens');
  assert.ok(column >= 0, `a Tokens column in ${JSON.stringify(header)}`);
  assert.deepEqual(rows.map((r) => r[column]), ['1.2M in / 30k out', '']);
  assert.match(html, /<td[^>]*title="1,234,567 in \/ 30,000 out; 1,000,000 of the input read from cache"[^>]*>1.2M in \/ 30k out<\/td>/);
});
