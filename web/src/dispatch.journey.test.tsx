// Journey: dispatch a run from the Contexts tab.
// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/dispatch.journey.test.tsx
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Context } from '../../shared/types';
import { ContextsTable } from './components/ContextsTable';
import { buttonsLabelled } from './components/testing/rows';
import { contextToStart, dispatchedContextId, dispatchPath } from './dispatch';

const rails: Context = { id: 'c1', name: 'rails', cwd: '/work/rails', text: '', createdAt: '', updatedAt: '' };
const orbit: Context = { ...rails, id: 'c2', name: 'orbit', cwd: '/work/orbit' };

test('Dispatch on a context row opens Runs with that context picked to start a run', () => {
  // The Contexts page navigates to the dispatch path of the row's context.
  const visited: string[] = [];
  const edited: string[] = [];
  const table = ContextsTable({
    contexts: [rails, orbit],
    editingId: null,
    onEdit: (c) => edited.push(c.id),
    onDelete: () => {},
    onDispatch: (c) => visited.push(dispatchPath(c.id)),
  });
  buttonsLabelled(table, 'Dispatch')[1].props.onClick();
  assert.deepEqual(visited, ['/runs?context=c2']);
  assert.deepEqual(edited, [], 'dispatching does not open the context for editing');

  // The Runs page reads the context from its URL; Start a run picks it over the first context.
  const url = new URL(visited[0], 'http://rails.test');
  assert.equal(url.pathname, '/runs');
  const dispatched = dispatchedContextId(url.searchParams);
  assert.equal(contextToStart([orbit, rails].sort((a, b) => a.name.localeCompare(b.name)), dispatched), 'c2');
});
