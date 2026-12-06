// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/ContextsTable.test.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Context } from '../../../shared/types';
import { ContextsTable } from './ContextsTable';
import { buttonsLabelled, openableRows, rowClasses } from './testing/rows';

const rails: Context = { id: 'c1', name: 'rails', cwd: '/work/rails', text: 'Orchestration', createdAt: '2026-10-22T00:00:00.000Z', updatedAt: '2026-10-22T01:00:00.000Z' };
const orbit: Context = { ...rails, id: 'c2', name: 'orbit', cwd: '/work/orbit' };
const noop = () => {};

test('every context row opens for editing with a click; its name is a button for the keyboard; Edit is gone', () => {
  const html = renderToStaticMarkup(<ContextsTable contexts={[rails, orbit]} editingId="c2" onEdit={noop} onDelete={noop} onDispatch={noop} />);
  assert.deepEqual(rowClasses(html), ['row-link', 'row-link row-active']);
  const buttons = [...html.matchAll(/<button type="button"[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
  assert.deepEqual(buttons, ['rails', 'Dispatch', 'Delete', 'orbit', 'Dispatch', 'Delete']);
});

test('activating a context name from the keyboard edits that context', () => {
  const edited: string[] = [];
  const table = ContextsTable({ contexts: [rails, orbit], editingId: null, onEdit: (c) => edited.push(c.id), onDelete: noop, onDispatch: noop });
  // A native button turns Enter and Space into a click.
  buttonsLabelled(table, 'orbit')[0].props.onClick();
  assert.deepEqual(edited, ['c2']);
});

test('Delete deletes its context and does not edit it', () => {
  const edited: string[] = [];
  const deleted: string[] = [];
  const table = ContextsTable({ contexts: [rails, orbit], editingId: null, onEdit: (c) => edited.push(c.id), onDelete: (c) => deleted.push(c.id), onDispatch: noop });
  buttonsLabelled(table, 'Delete')[0].props.onClick();
  assert.deepEqual(deleted, ['c1']);
  assert.deepEqual(edited, []);
});

test('opening a context row edits that context', () => {
  const edited: string[] = [];
  openableRows(ContextsTable({ contexts: [rails, orbit], editingId: null, onEdit: (c) => edited.push(c.id), onDelete: noop, onDispatch: noop }))
    .forEach((row) => row.props.onOpen());
  assert.deepEqual(edited, ['c1', 'c2']);
});

test('Dispatch dispatches a run with its context and does not edit it', () => {
  const edited: string[] = [];
  const dispatched: string[] = [];
  const table = ContextsTable({ contexts: [rails, orbit], editingId: null, onEdit: (c) => edited.push(c.id), onDelete: noop, onDispatch: (c) => dispatched.push(c.id) });
  buttonsLabelled(table, 'Dispatch')[0].props.onClick();
  assert.deepEqual(dispatched, ['c1']);
  assert.deepEqual(edited, []);
});

test('a personal context shows a personal badge by its name; a work context shows none', () => {
  const html = renderToStaticMarkup(
    <ContextsTable contexts={[{ ...rails, personal: true }, orbit]} editingId={null} onEdit={noop} onDelete={noop} onDispatch={noop} />,
  );
  const names = [...html.matchAll(/<tr[^>]*><td>(.*?)<\/td>/g)].map((m) => m[1].replace(/<[^>]+>/g, ' ').trim().split(/\s+/));
  assert.deepEqual(names, [['rails', 'personal'], ['orbit']]);
  assert.match(html, /<span class="badge flag" title="Runs use only personal accounts">personal<\/span>/);
});
