// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/components/ContextsTable.test.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Context } from '../../../shared/types';
import { ContextsTable } from './ContextsTable';
import { openableRows, rowClasses } from './testing/rows';

const rails: Context = { id: 'c1', name: 'rails', cwd: '/work/rails', text: 'Orchestration', createdAt: '2026-10-22T00:00:00.000Z', updatedAt: '2026-10-22T01:00:00.000Z' };
const orbit: Context = { ...rails, id: 'c2', name: 'orbit', cwd: '/work/orbit' };
const noop = () => {};

test('every context row opens for editing with a click; Delete stays, Edit is gone', () => {
  const html = renderToStaticMarkup(<ContextsTable contexts={[rails, orbit]} editingId="c2" onEdit={noop} onDelete={noop} />);
  assert.deepEqual(rowClasses(html), ['row-link', 'row-link row-active']);
  const buttons = [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
  assert.deepEqual(buttons, ['Delete', 'Delete']);
});

test('opening a context row edits that context', () => {
  const edited: string[] = [];
  openableRows(ContextsTable({ contexts: [rails, orbit], editingId: null, onEdit: (c) => edited.push(c.id), onDelete: noop }))
    .forEach((row) => row.props.onOpen());
  assert.deepEqual(edited, ['c1', 'c2']);
});
