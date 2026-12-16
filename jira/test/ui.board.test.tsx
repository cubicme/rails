// Unit 9: the Board choice in the view editor, through the real tab on a fake dashboard server.

import { button, changeSelect, click, editorRadio, fakeServer, file, json, maybeButton, mountTab, sessionBody, standardRoutes, text, VIEWS, run } from './uiHarness';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IssueQuery } from '../src/domain';
import type { View } from '../src/views';

const BOARDS = [
  { id: 186, name: 'UMP Kanban', type: 'kanban', projectKey: 'UMP', available: true },
  { id: 268, name: 'UMP Scrum', type: 'scrum', projectKey: 'UMP', available: false, reason: 'not_verified' },
  { id: 301, name: 'Orbit Kanban', type: 'kanban', available: false, reason: 'no_credentials' },
];

const routes = (boards: unknown, over: Parameters<typeof standardRoutes>[0] = {}) =>
  standardRoutes({
    'GET boards': () => json(200, boards),
    'PUT views/v1': (c) => json(200, file([{ id: 'v1', ...(c.body as { view: { name: string; query: IssueQuery } }).view }, ...VIEWS.slice(1)])),
    'POST views': (c) => json(200, file([...VIEWS, { id: 'v9', ...(c.body as { view: { name: string; query: IssueQuery } }).view }], 'v1')),
    ...over,
  });

const boardSelect = (host: ParentNode) => host.querySelector<HTMLSelectElement>('[data-testid="editor"] .boardpick select')!;
const relationship = (host: ParentNode) => [...host.querySelectorAll<HTMLSelectElement>('[data-testid="editor"] select')].find((s) => s.closest('label')?.textContent?.startsWith('Relationship'))!;
const savedQuery = (server: ReturnType<typeof fakeServer>): IssueQuery => (server.to('PUT views/v1')[0].body as { view: { query: IssueQuery } }).view.query;

test('U09.4 choosing Board fixes Relationship at Unassigned, says why, and saves the board ID and name', async () => {
  const server = fakeServer(routes(BOARDS));
  const tab = await mountTab(server);
  await click(button(tab.host, 'Edit view'));
  assert.equal(relationship(tab.host).value, 'creator', 'a created-by-me view starts as that');
  assert.equal(relationship(tab.host).disabled, false);
  await click(editorRadio(tab.host, 'Board'));
  assert.equal(relationship(tab.host).value, 'unassigned');
  assert.equal(relationship(tab.host).disabled, true);
  assert.match(text(tab.host, '[data-testid="board-hint"]'), /unassigned issues only.*Relationship is fixed at Unassigned/);
  assert.match(text(tab.host, '[data-testid="editor"] [role="alert"]'), /Choose a board/);
  assert.equal(button(tab.host, 'Save changes').disabled, true, 'no board, nothing to save');
  await changeSelect(boardSelect(tab.host), '186');
  assert.equal(maybeButton(tab.host, 'Save changes')?.disabled, false);
  await click(button(tab.host, 'Save changes'));
  assert.deepEqual(savedQuery(server), { scope: { kind: 'board', boardId: 186, boardName: 'UMP Kanban' }, relationship: 'unassigned', sort: 'created', hideFinished: true });
});

test('U09.4 an unavailable board of any type is disabled with its reason and cannot be chosen', async () => {
  const server = fakeServer(routes(BOARDS));
  const tab = await mountTab(server);
  await click(button(tab.host, 'Edit view'));
  await click(editorRadio(tab.host, 'Board'));
  const options = [...boardSelect(tab.host).querySelectorAll('option')].filter((o) => o.value !== '').map((o) => [o.value, o.disabled, o.textContent]);
  assert.deepEqual(options, [
    ['186', false, 'UMP Kanban'],
    ['268', true, 'UMP Scrum (not available: not verified yet)'],
    ['301', true, 'Orbit Kanban (not available: the dashboard has no Jira REST login)'],
  ]);
  // Even a change event that names an unavailable board (a scrum one, then a kanban one) chooses nothing.
  for (const id of ['268', '301']) {
    await changeSelect(boardSelect(tab.host), id);
    assert.equal(button(tab.host, 'Save changes').disabled, true, `board ${id} was not chosen`);
  }
  await changeSelect(boardSelect(tab.host), '186');
  await changeSelect(boardSelect(tab.host), '268');
  await click(button(tab.host, 'Save changes'));
  assert.deepEqual(savedQuery(server).scope, { kind: 'board', boardId: 186, boardName: 'UMP Kanban' }, 'the earlier choice stands');
});

test('U09.4 with no board available the whole Board choice is disabled and says why', async () => {
  const cases: Array<[unknown, RegExp]> = [
    [BOARDS.slice(1), /none has been verified \(JIRA_VERIFIED_BOARDS\)/],
    [[{ id: 5, name: 'A', type: 'scrum', available: false, reason: 'no_credentials' }, { id: 6, name: 'B', type: 'kanban', available: false, reason: 'no_credentials' }], /no Jira REST login \(JIRA_EMAIL and JIRA_API_TOKEN\)/],
    [[], /Jira lists no board/],
  ];
  for (const [boards, why] of cases) {
    const server = fakeServer(routes(boards));
    const tab = await mountTab(server);
    await click(button(tab.host, 'Edit view'));
    assert.equal(editorRadio(tab.host, 'Board').disabled, true);
    assert.match(text(tab.host, '[data-testid="board-why"]'), why);
    await click(editorRadio(tab.host, 'Board'));
    assert.equal(editorRadio(tab.host, 'Projects').checked, true, 'the click did nothing');
    assert.equal(tab.host.querySelector('.boardpick'), null);
  }
});

test('U09.4 boards that fail to load disable the choice, say so (never "no boards") and can be loaded again', async () => {
  let up = false;
  const server = fakeServer(routes(BOARDS, { 'GET boards': () => (up ? json(200, BOARDS) : json(503, { error: 'offline' })) }));
  const tab = await mountTab(server);
  await click(button(tab.host, 'Edit view'));
  assert.equal(editorRadio(tab.host, 'Board').disabled, true);
  assert.match(text(tab.host, '[data-testid="board-why"]'), /could not be loaded/);
  assert.match(text(tab.host, '[data-testid="editor"] [role="alert"]'), /Jira cannot be reached/);
  assert.doesNotMatch(tab.host.textContent ?? '', /lists no board/);
  up = true;
  await click(button(tab.host, 'Reload boards'));
  assert.equal(editorRadio(tab.host, 'Board').disabled, false);
});

test('U09.4 the boards are read once per tab and a malformed list is a failure', async () => {
  const server = fakeServer(routes(BOARDS));
  const tab = await mountTab(server);
  await click(button(tab.host, 'Edit view'));
  await click(button(tab.host, 'Cancel'));
  await click(button(tab.host, 'Edit view'));
  assert.equal(server.to('GET boards').length, 1);

  const bad = [
    [{ id: 186, name: 'A', type: 'kanban', available: true, reason: 'not_verified' }],
    [{ id: 186, name: 'A', type: 'kanban', available: false }],
    [{ id: 186, name: 'A', type: 'kanban', available: false, reason: 'because' }],
    [{ id: 0, name: 'A', type: 'kanban', available: true }],
    [{ id: 186, name: '', type: 'kanban', available: true }],
    { not: 'a list' },
  ];
  for (const body of bad) {
    const broken = fakeServer(routes(body));
    const t2 = await mountTab(broken);
    await click(button(t2.host, 'Edit view'));
    assert.match(text(t2.host, '[data-testid="editor"] [role="alert"]'), /does not understand/, JSON.stringify(body).slice(0, 60));
    assert.equal(editorRadio(t2.host, 'Board').disabled, true);
  }
});

test('U09.4 leaving Board restores the relationship the view had, and project-wide unassigned is saved as Projects, never as a board', async () => {
  const assigned: View = VIEWS[2];
  const server = fakeServer(routes(BOARDS, { 'GET session': () => json(200, sessionBody(VIEWS, 'v3')), 'PUT views/v3': (c) => json(200, file([...VIEWS.slice(0, 2), { id: 'v3', ...(c.body as { view: Omit<View, 'id'> }).view }], 'v3')) }));
  const tab = await mountTab(server);
  await click(button(tab.host, 'Edit view'));
  assert.equal(relationship(tab.host).value, assigned.query.relationship);
  await click(editorRadio(tab.host, 'Board'));
  assert.equal(relationship(tab.host).value, 'unassigned');
  await click(editorRadio(tab.host, 'Projects'));
  assert.equal(relationship(tab.host).disabled, false);
  assert.equal(relationship(tab.host).value, 'assignee', 'the old relationship is back');
  await changeSelect(relationship(tab.host), 'unassigned');
  await click(button(tab.host, 'Save changes'));
  const sent = (server.to('PUT views/v3')[0].body as { view: { query: IssueQuery } }).view.query;
  assert.deepEqual(sent.scope, assigned.query.scope, 'the projects stay');
  assert.equal(sent.relationship, 'unassigned');
  assert.notEqual(sent.scope.kind, 'board');
  assert.doesNotMatch(tab.host.textContent ?? '', /Board:/);
});

test('U09.4 a saved board is shown as the chosen one, also when the list does not hold it, and saving keeps it', async () => {
  const saved: View = { id: 'v1', name: 'Kanban unassigned', query: { scope: { kind: 'board', boardId: 777, boardName: 'Gone board' }, relationship: 'unassigned', sort: 'updated', hideFinished: false } };
  const server = fakeServer(routes(BOARDS, { 'GET session': () => json(200, sessionBody([saved, VIEWS[1]])), 'POST issues': () => json(404, { error: 'board_unavailable' }) }));
  const tab = await mountTab(server);
  await click(button(tab.host, 'Edit view'));
  assert.equal(editorRadio(tab.host, 'Board').checked, true);
  assert.equal(boardSelect(tab.host).selectedOptions[0].textContent, 'Gone board (not available)');
  await changeSelect(boardSelect(tab.host), '186');
  await changeSelect(boardSelect(tab.host), '186');
  await click(button(tab.host, 'Save changes'));
  assert.deepEqual(savedQuery(server), { scope: { kind: 'board', boardId: 186, boardName: 'UMP Kanban' }, relationship: 'unassigned', sort: 'updated', hideFinished: false });
  await run(() => {});
});

test('U09.4 Save as new from Board stores a second view and leaves the first as it was', async () => {
  const server = fakeServer(routes(BOARDS));
  const tab = await mountTab(server);
  await click(button(tab.host, 'Edit view'));
  await click(editorRadio(tab.host, 'Board'));
  await changeSelect(boardSelect(tab.host), '186');
  const name = tab.host.querySelector<HTMLInputElement>('[data-testid="editor"] input[type="text"]')!;
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(name), 'value')!.set!;
  await run(() => {
    setter.call(name, 'UMP Kanban unassigned');
    name.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click(button(tab.host, 'Save as new'));
  const sent = server.to('POST views')[0].body as { view: { name: string; query: IssueQuery } };
  assert.equal(sent.view.name, 'UMP Kanban unassigned');
  assert.deepEqual(sent.view.query.scope, { kind: 'board', boardId: 186, boardName: 'UMP Kanban' });
  assert.equal(server.to('PUT views/v1').length, 0);
});
