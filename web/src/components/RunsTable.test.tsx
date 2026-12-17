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
  currentStepNames: ['Implement'], stepsCompleted: 2, createdAt: '2026-10-22T00:00:00.000Z', updatedAt: '2026-10-22T01:00:00.000Z',
};
const waiting: RunSummary = { ...run, id: 'r2', status: 'waiting', currentStepNames: [], openRequest: { id: 'q1', title: 'Does login work?' } };
const failed: RunSummary = { ...run, id: 'r3', status: 'failed', currentStepNames: [] };
const noop = () => {};

test('every run row opens with a click; no Details column is left', () => {
  const html = renderToStaticMarkup(<MemoryRouter><RunsTable runs={[run, waiting]} onOpen={noop} onRerun={noop} priceOf={() => undefined} /></MemoryRouter>);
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

const statuses: RunSummary['status'][] = ['running', 'waiting', 'paused', 'done', 'failed', 'cancelled'];
const everyStatus: RunSummary[] = statuses.map((status, i) => ({ ...run, id: `s${i}`, status }));

test('every row has one Re-run button, whatever its status', () => {
  const html = renderToStaticMarkup(<MemoryRouter><RunsTable runs={everyStatus} onOpen={noop} onRerun={noop} priceOf={() => undefined} /></MemoryRouter>);
  const [, ...rows] = [...html.matchAll(/<tr[^>]*>.*?<\/tr>/g)].map((m) => m[0]);
  assert.equal(rows.length, statuses.length);
  for (const row of rows) assert.equal([...row.matchAll(/<button[^>]*>Re-run<\/button>/g)].length, 1, row);
  assert.doesNotMatch(html, /<button[^>]*disabled/, 'no Re-run button is disabled');
});

test("each row's Re-run hands that row's run on and does not open it", () => {
  const rerun: string[] = [];
  const opened: string[] = [];
  const table = RunsTable({ runs: everyStatus, onOpen: (r) => opened.push(r.id), onRerun: (r) => rerun.push(r.id) });
  buttonsLabelled(table, 'Re-run').forEach((b) => b.props.onClick());
  assert.deepEqual(rerun, everyStatus.map((r) => r.id));
  assert.deepEqual(opened, []);
});

/** The text of every cell, row by row, the header first. */
function cells(html: string): string[][] {
  return [...html.matchAll(/<tr[^>]*>(.*?)<\/tr>/g)].map((tr) =>
    [...tr[1].matchAll(/<t[hd][^>]*>(.*?)<\/t[hd]>/g)].map((cell) => cell[1].replace(/<[^>]+>/g, '')),
  );
}

const FABLE = { input: 10, cached: 0.25, cacheWrite: 20, output: 50 };
const OPUS = { input: 4, cached: 0.2, cacheWrite: 8, output: 20 };
const counted: RunSummary = {
  ...run,
  counted: [
    { model: 'fable', attempts: 1, tokens: { input: 1_000_000, output: 20_000, cached: 1_000_000 } },
    { model: 'opus', attempts: 2, tokens: { input: 234_567, output: 10_000 } },
  ],
};

test("the Tokens column shows a run's counted tokens with their cost, each model at its own price, and the exact counts on hover; blank without counts", () => {
  const priceOf = (model: string) => (model === 'fable' ? FABLE : OPUS);
  const html = renderToStaticMarkup(<MemoryRouter><RunsTable runs={[counted, waiting]} onOpen={noop} onRerun={noop} priceOf={priceOf} /></MemoryRouter>);
  const [header, ...rows] = cells(html);
  const column = header.indexOf('Tokens');
  assert.ok(column >= 0, `a Tokens column in ${JSON.stringify(header)}`);
  // fable: 1M cache reads $0.25 + 20k out $1; opus: 234,567 fresh $0.94 + 10k out $0.20
  assert.deepEqual(rows.map((r) => r[column]), ['1.2M in / 30k out · ≈ $2.39', '']);
  assert.match(html, /<td[^>]*title="1,234,567 in \/ 30,000 out; 1,000,000 of the input read from cache"[^>]*>1.2M in \/ 30k out/);
});

test('the Tokens column shows tokens without money when a model has no price or the catalog is not read yet', () => {
  const unpriced = renderToStaticMarkup(
    <MemoryRouter><RunsTable runs={[counted]} onOpen={noop} onRerun={noop} priceOf={(model) => (model === 'fable' ? FABLE : undefined)} /></MemoryRouter>,
  );
  const noCatalog = renderToStaticMarkup(<MemoryRouter><RunsTable runs={[counted]} onOpen={noop} onRerun={noop} priceOf={() => undefined} /></MemoryRouter>);
  for (const html of [unpriced, noCatalog]) assert.deepEqual(cells(html)[1].filter((c) => c.includes(' in / ')), ['1.2M in / 30k out']);
});

function started(id: string, workflowName: string, minute: number, parentRunId?: string): RunSummary {
  const createdAt = `2026-12-07T00:${String(minute).padStart(2, '0')}:00.000Z`;
  return { ...run, id, workflowName, createdAt, updatedAt: createdAt, ...(parentRunId && { parentRunId }) };
}

function workflowCells(html: string): string[] {
  return [...html.matchAll(/<tr class="row-link">.*?<\/tr>/g)].map((tr) => {
    const cell = tr[0].match(/<td[^>]*>.*?<\/td>(<td([^>]*)>(.*?)<\/td>)/)!;
    const indent = cell[2].match(/padding-left:(\d+)px/)?.[1];
    return `${indent ? `${indent}px ` : ''}${cell[3].replace(/<[^>]+>/g, '')}`;
  });
}

test('a run a tool call started sits under its caller, indented, oldest first; top runs keep their order', () => {
  const runs = [
    started('top-2', 'Review', 50),
    started('child-b', 'run app', 40, 'top-1'),
    started('grandchild', 'build app', 31, 'child-a'),
    started('child-a', 'run app', 30, 'top-1'),
    started('top-1', 'Feature', 20),
  ];
  const html = renderToStaticMarkup(<MemoryRouter><RunsTable runs={runs} onOpen={noop} onRerun={noop} priceOf={() => undefined} /></MemoryRouter>);
  assert.deepEqual(workflowCells(html), [
    'Review v3',
    'Feature v3',
    '28px ↳ run app v3',
    '46px ↳ build app v3',
    '28px ↳ run app v3',
  ]);
  assert.match(html, /<a href="\/runs\/child-a">run app<\/a>.*<a href="\/runs\/grandchild">build app<\/a>.*<a href="\/runs\/child-b">run app<\/a>/);
});

test('a run whose caller is not listed is a top row', () => {
  const runs = [started('top-2', 'Review', 50), started('orphan', 'run app', 40, 'gone'), started('top-1', 'Feature', 20)];
  const html = renderToStaticMarkup(<MemoryRouter><RunsTable runs={runs} onOpen={noop} onRerun={noop} priceOf={() => undefined} /></MemoryRouter>);
  assert.deepEqual(workflowCells(html), ['Review v3', 'run app v3', 'Feature v3']);
});

test('the Current step column lists every running and pending step, and the waiting link next to them', () => {
  const parallel: RunSummary = { ...run, currentStepNames: ['Ideate A', 'Ideate B'] };
  const asking: RunSummary = { ...run, id: 'r4', currentStepNames: ['Ideate B'], openRequest: { id: 'q2', title: 'Which idea?' } };
  const html = renderToStaticMarkup(<MemoryRouter><RunsTable runs={[parallel, asking, failed]} onOpen={noop} onRerun={noop} priceOf={() => undefined} /></MemoryRouter>);
  const [header, ...rows] = cells(html);
  const column = header.indexOf('Current step');
  assert.deepEqual(rows.map((r) => r[column]), ['Ideate A, Ideate B', 'Waiting: Which idea? · Ideate B', '-']);
  assert.match(html, /<a href="\/runs\/r4">Waiting: Which idea\?<\/a>/);
});

test('a named run shows its name, with its workflow under it; an unnamed one its workflow; each step says when it is launching or stopping', () => {
  const named: RunSummary = { ...run, name: 'Fix login', currentStepNames: ['Compile (launching)', 'Test (stopping)', 'Lint', 'in tool: echo'] };
  const html = renderToStaticMarkup(<MemoryRouter><RunsTable runs={[named, failed]} onOpen={noop} onRerun={noop} priceOf={() => undefined} /></MemoryRouter>);
  assert.match(html, /<a href="\/runs\/r1">Fix login<\/a> <div class="muted run-workflow">Ship it v3<\/div>/);
  assert.match(html, /<a href="\/runs\/r3">Ship it<\/a> <span class="muted">v3<\/span>/);
  const [header, ...rows] = cells(html);
  assert.equal(rows[0][header.indexOf('Current step')], 'Compile (launching), Test (stopping), Lint, in tool: echo');
});
