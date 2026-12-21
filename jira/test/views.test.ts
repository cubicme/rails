import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_VIEWS, parseView, parseViewInput, parseViewsFile, type ViewsFile } from '../src/views';

const query = (over: Record<string, unknown> = {}) => ({
  scope: { kind: 'projects', keys: ['UMP'] },
  relationship: 'creator',
  sort: 'created',
  hideFinished: true,
  ...over,
});
const input = (over: Record<string, unknown> = {}) => ({ name: 'Mine', query: query(), ...over });

test('U02.1 the defaults are the three documented views, in order', () => {
  assert.deepEqual(
    DEFAULT_VIEWS.map((v) => v.name),
    ['Created by me · UMP', 'Created by me · All', 'Assigned to me · UMP + AJNOW'],
  );
  const [ump, all, assigned] = DEFAULT_VIEWS.map((v) => v.query);
  assert.deepEqual(ump, { scope: { kind: 'projects', keys: ['UMP'] }, relationship: 'creator', sort: 'created', hideFinished: true });
  assert.deepEqual(all, { scope: { kind: 'all' }, relationship: 'creator', sort: 'created', hideFinished: true });
  assert.deepEqual(assigned, { scope: { kind: 'projects', keys: ['UMP', 'AJNOW'] }, relationship: 'assignee', sort: 'updated', hideFinished: true });
  for (const v of DEFAULT_VIEWS) assert.deepEqual(parseViewInput(v), v, 'a default passes the decoder unchanged');
});

test('U02.7 the decoder accepts every scope kind and the board with unassigned', () => {
  assert.ok(parseViewInput(input({ query: query({ scope: { kind: 'all' } }) })));
  assert.ok(parseViewInput(input({ query: query({ scope: { kind: 'projects', keys: ['UMP', 'AJNOW'] } }) })));
  const board = parseViewInput(input({ query: query({ scope: { kind: 'board', boardId: 186, boardName: 'Board' }, relationship: 'unassigned' }) }));
  assert.deepEqual(board?.query.scope, { kind: 'board', boardId: 186, boardName: 'Board' });
});

test('U02.7 a board scope with a relationship other than unassigned is refused', () => {
  const board = { kind: 'board', boardId: 186, boardName: 'Board' };
  assert.equal(parseViewInput(input({ query: query({ scope: board, relationship: 'creator' }) })), undefined);
  assert.equal(parseViewInput(input({ query: query({ scope: board, relationship: 'assignee' }) })), undefined);
});

test('U02.7 the name must be 1 to 80 characters after trimming', () => {
  assert.equal(parseViewInput(input({ name: '' })), undefined);
  assert.equal(parseViewInput(input({ name: '   ' })), undefined);
  assert.equal(parseViewInput(input({ name: 'x'.repeat(81) })), undefined);
  assert.equal(parseViewInput(input({ name: 'x'.repeat(80) }))?.name.length, 80);
  assert.equal(parseViewInput(input({ name: '  padded  ' }))?.name, 'padded');
  assert.equal(parseViewInput(input({ name: 'two\nlines' })), undefined);
  assert.equal(parseViewInput(input({ name: 7 })), undefined);
});

test('U02.7 the key list must be 1 to 50 unique valid project keys', () => {
  const keys = (list: unknown) => input({ query: query({ scope: { kind: 'projects', keys: list } }) });
  assert.equal(parseViewInput(keys([])), undefined, 'empty');
  assert.equal(parseViewInput(keys(['UMP', 'UMP'])), undefined, 'duplicated');
  assert.equal(parseViewInput(keys(['ump'])), undefined, 'lowercase');
  assert.equal(parseViewInput(keys(['UMP" OR 1=1'])), undefined, 'query text in a key');
  assert.equal(parseViewInput(keys('UMP')), undefined, 'a string is not a list');
  assert.equal(parseViewInput(keys([7])), undefined);
  const many = (n: number) => Array.from({ length: n }, (_, i) => `P${i}`);
  assert.ok(parseViewInput(keys(many(50))));
  assert.equal(parseViewInput(keys(many(51))), undefined);
});

test('U02.7 an unknown field anywhere is refused, and so is any jql field', () => {
  assert.equal(parseViewInput(input({ extra: 1 })), undefined);
  assert.equal(parseViewInput(input({ jql: 'project = X' })), undefined);
  assert.equal(parseViewInput(input({ query: query({ jql: 'project = X' }) })), undefined);
  assert.equal(parseViewInput(input({ query: query({ extra: true }) })), undefined);
  assert.equal(parseViewInput(input({ query: query({ scope: { kind: 'all', jql: 'x' } }) })), undefined);
  assert.equal(parseViewInput(input({ query: query({ scope: { kind: 'projects', keys: ['UMP'], jql: 'x' } }) })), undefined);
  assert.equal(parseViewInput(JSON.parse('{"name":"a","query":' + JSON.stringify(query()) + ',"__proto__":{"x":1}}')), undefined);
  assert.equal(parseViewInput(input({ id: 'client-chosen' })), undefined, 'a client never supplies an ID');
});

test('U02.7 the controls each take only their documented values', () => {
  assert.equal(parseViewInput(input({ query: query({ relationship: 'reporter' }) })), undefined);
  assert.equal(parseViewInput(input({ query: query({ sort: 'key' }) })), undefined);
  assert.equal(parseViewInput(input({ query: query({ hideFinished: 'yes' }) })), undefined);
  assert.equal(parseViewInput(input({ query: query({ scope: { kind: 'sprint' } }) })), undefined);
  assert.equal(parseViewInput(input({ query: query({ scope: { kind: 'board', boardId: 0, boardName: 'B' }, relationship: 'unassigned' }) })), undefined);
  assert.equal(parseViewInput(input({ query: query({ scope: { kind: 'board', boardId: 1.5, boardName: 'B' }, relationship: 'unassigned' }) })), undefined);
  assert.equal(parseViewInput(input({ query: query({ scope: { kind: 'board', boardId: 1, boardName: '' }, relationship: 'unassigned' }) })), undefined);
  for (const bad of [null, undefined, 'view', 7, [], [input()]]) assert.equal(parseViewInput(bad), undefined, JSON.stringify(bad));
});

test('U02.1 a stored view needs a safe ID; a file needs version 1 and unique IDs', () => {
  const view = (id: unknown) => ({ id, ...input() });
  assert.ok(parseView(view('abc-DEF_123')));
  for (const id of ['', '../x', 'a b', 'x'.repeat(65), 5, undefined]) assert.equal(parseView(view(id)), undefined, String(id));
  const file = (over: Record<string, unknown> = {}) => ({ version: 1, views: [view('a'), view('b')], selectedId: 'a', ...over });
  assert.ok(parseViewsFile(file()));
  assert.equal(parseViewsFile(file({ version: 2 })), undefined);
  assert.equal(parseViewsFile(file({ views: [] })), undefined);
  assert.equal(parseViewsFile(file({ views: [view('a'), view('a')] })), undefined, 'duplicate IDs');
  assert.equal(parseViewsFile(file({ views: Array.from({ length: 101 }, (_, i) => view(`v${i}`)) })), undefined);
  assert.equal(parseViewsFile(file({ selectedId: undefined })), undefined);
  assert.equal(parseViewsFile(file({ extra: 1 })), undefined);
  assert.equal(parseViewsFile(file({ views: [view('a'), { ...view('b'), jql: 'x' }] })), undefined);
});

test('U02.1 a selection that names no view is repaired to the first view, and the rest is kept', () => {
  const stored = { version: 1, views: [{ id: 'a', ...input() }, { id: 'b', ...input({ name: 'Other' }) }], selectedId: 'gone' };
  const file = parseViewsFile(stored) as ViewsFile;
  assert.equal(file.selectedId, 'a');
  assert.deepEqual(file.views.map((v) => v.name), ['Mine', 'Other']);
});
