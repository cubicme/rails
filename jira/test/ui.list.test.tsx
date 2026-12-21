// Unit 6: the ticket list, the views and the editor, through the real tab on a fake dashboard server.
// Events are simulated; a real browser is not used.

import { type Handler, button, changeSelect, click, deferred, file, fakeServer, json, listState, maybeButton, mountTab, rowKeys, same, RAILS_WEB, sessionBody, standardRoutes, tabNames, text, ticket, typeInto, VIEWS, ACCOUNT, run, nameInput, editorBox, editorRadio } from './uiHarness';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IssueQuery, ProjectKey } from '../src/domain';
import { DEFAULT_VIEWS, type View } from '../src/views';

const queryOf = (body: unknown) => (body as { query: IssueQuery }).query;

test('U06.1 entry: three tabs in order, the first selected, its rows shown from its stored query', async () => {
  const server = fakeServer(standardRoutes());
  const tab = await mountTab(server);
  assert.deepEqual(tabNames(tab.host), ['Created by me · UMP', 'Created by me · All', 'Assigned to me · UMP + AJNOW']);
  const pressed = [...tab.host.querySelectorAll('nav button')].map((b) => b.getAttribute('aria-pressed'));
  assert.deepEqual(pressed, ['true', 'false', 'false']);
  assert.deepEqual(rowKeys(tab.host), ['UMP-1', 'UMP-2']);
  assert.equal(server.to('POST issues').length, 1);
  assert.deepEqual(queryOf(server.to('POST issues')[0].body), DEFAULT_VIEWS[0].query);
  assert.equal(text(tab.host, '[data-testid="site"]'), 'example.atlassian.net');
  assert.equal(tab.host.querySelector<HTMLAnchorElement>('header a')?.getAttribute('href'), RAILS_WEB);
});

test('U06.1 choosing a view saves the choice and loads that view\'s stored query', async () => {
  const server = fakeServer(standardRoutes({ 'POST issues': (c) => json(200, { items: [ticket(same(queryOf(c.body), DEFAULT_VIEWS[2].query) ? 9 : 1)] }) }));
  const tab = await mountTab(server);
  await click(button(tab.host, 'Assigned to me · UMP + AJNOW'));
  assert.deepEqual(server.to('PUT selection').map((c) => c.body), [{ account: ACCOUNT, id: 'v3' }]);
  assert.deepEqual(rowKeys(tab.host), ['UMP-9']);
  assert.deepEqual(queryOf(server.to('POST issues')[1].body), DEFAULT_VIEWS[2].query);
});

test('U06.2 answers out of order: view A requested, view B requested, B answers, then A answers: B\'s rows stay', async () => {
  const a = deferred<Response>();
  const b = deferred<Response>();
  const server = fakeServer(
    standardRoutes({
      'POST issues': (c) => (same(queryOf(c.body), DEFAULT_VIEWS[0].query) ? a.promise : b.promise),
    }),
  );
  const tab = await mountTab(server);
  assert.equal(listState(tab.host), 'loading');
  await click(button(tab.host, 'Created by me · All'));
  b.resolve(json(200, { items: [ticket(20)] }));
  await run(() => {});
  assert.deepEqual(rowKeys(tab.host), ['UMP-20']);
  a.resolve(json(200, { items: [ticket(10)] }));
  await run(() => {});
  assert.deepEqual(rowKeys(tab.host), ['UMP-20'], 'the late answer for the old view was dropped');
});

test('U06.3 a refresh failing offline keeps the rows and says they are stale; a first load failing says offline, never empty', async () => {
  let fail = false;
  const server = fakeServer(standardRoutes({ 'POST issues': () => (fail ? json(503, { error: 'offline' }) : json(200, { items: [ticket(1), ticket(2)] })) }));
  const tab = await mountTab(server);
  fail = true;
  await click(button(tab.host, 'Refresh'));
  assert.deepEqual(rowKeys(tab.host), ['UMP-1', 'UMP-2'], 'the rows stay');
  assert.match(text(tab.host, '[data-state="stale"]'), /out of date.*Jira cannot be reached/);
  assert.equal(tab.host.querySelector('[data-testid="empty"]'), null);
  fail = false;
  await click(button(tab.host, 'Refresh'));
  assert.equal(tab.host.querySelector('[data-state="stale"]'), null, 'a good refresh clears the stale text');

  const down = fakeServer(standardRoutes({ 'POST issues': () => json(503, { error: 'offline' }) }));
  const first = await mountTab(down);
  assert.equal(listState(first.host), 'failed-offline');
  assert.match(first.host.textContent ?? '', /Jira cannot be reached/);
  assert.equal(first.host.querySelector('[data-testid="empty"]'), null);
  assert.doesNotMatch(first.host.textContent ?? '', /No tickets match/);
});

test('U06.4 a successful empty answer shows the empty text', async () => {
  const server = fakeServer(standardRoutes({ 'POST issues': () => json(200, { items: [] }) }));
  const tab = await mountTab(server);
  assert.equal(listState(tab.host), 'empty');
  assert.equal(text(tab.host, '[data-testid="empty"]'), 'No tickets match this view.');
});

test('U06.5 load more appends, skips an ID already shown and hides the button on the last page', async () => {
  const server = fakeServer(
    standardRoutes({
      'POST issues': () => json(200, { items: [ticket(1), ticket(2)], next: 'tok-page-2-aaaaaaaa' }),
      'POST issues/more': () => json(200, { items: [ticket(2), ticket(3)] }),
    }),
  );
  const tab = await mountTab(server);
  assert.ok(maybeButton(tab.host, 'Load more'));
  await click(button(tab.host, 'Load more'));
  assert.deepEqual(rowKeys(tab.host), ['UMP-1', 'UMP-2', 'UMP-3'], 'UMP-2 is not listed twice');
  assert.equal(maybeButton(tab.host, 'Load more'), undefined, 'the last page has no button');
  assert.deepEqual(server.to('POST issues/more').map((c) => c.body), [{ next: 'tok-page-2-aaaaaaaa' }]);
});

test('U06.5 a failed load more keeps the rows and can be pressed again with the same token', async () => {
  let fail = true;
  const server = fakeServer(
    standardRoutes({
      'POST issues': () => json(200, { items: [ticket(1)], next: 'tok-page-2-aaaaaaaa' }),
      'POST issues/more': () => (fail ? json(504, { error: 'timeout' }) : json(200, { items: [ticket(2)] })),
    }),
  );
  const tab = await mountTab(server);
  await click(button(tab.host, 'Load more'));
  assert.deepEqual(rowKeys(tab.host), ['UMP-1']);
  assert.match(tab.host.textContent ?? '', /Could not load more\. Jira took too long/);
  assert.ok(maybeButton(tab.host, 'Load more'), 'the button is back');
  fail = false;
  await click(button(tab.host, 'Load more'));
  assert.deepEqual(rowKeys(tab.host), ['UMP-1', 'UMP-2']);
  assert.deepEqual(server.to('POST issues/more').map((c) => c.body), [{ next: 'tok-page-2-aaaaaaaa' }, { next: 'tok-page-2-aaaaaaaa' }]);
});

test('U06.5 an expired continuation keeps the rows, marks them stale and offers no more until a refresh', async () => {
  const server = fakeServer(
    standardRoutes({
      'POST issues': () => json(200, { items: [ticket(1)], next: 'tok-page-2-aaaaaaaa' }),
      'POST issues/more': () => json(410, { error: 'list_expired' }),
    }),
  );
  const tab = await mountTab(server);
  await click(button(tab.host, 'Load more'));
  assert.deepEqual(rowKeys(tab.host), ['UMP-1']);
  assert.match(text(tab.host, '[data-state="stale"]'), /list has expired/);
  assert.equal(maybeButton(tab.host, 'Load more'), undefined);
});

test('U06.5 a load more answering after a refresh began is dropped', async () => {
  const more = deferred<Response>();
  let calls = 0;
  const server = fakeServer(
    standardRoutes({
      'POST issues': () => json(200, calls++ === 0 ? { items: [ticket(1)], next: 'tok-page-2-aaaaaaaa' } : { items: [ticket(7)] }),
      'POST issues/more': () => more.promise,
    }),
  );
  const tab = await mountTab(server);
  await click(button(tab.host, 'Load more'));
  await click(button(tab.host, 'Refresh'));
  assert.deepEqual(rowKeys(tab.host), ['UMP-7']);
  more.resolve(json(200, { items: [ticket(99)] }));
  await run(() => {});
  assert.deepEqual(rowKeys(tab.host), ['UMP-7'], 'the older page did not join the new list');
});

test('U06.6 editing the four controls and pressing Save changes sends the exact query; the list loads it', async () => {
  const saved: View = {
    id: 'v1',
    name: DEFAULT_VIEWS[0].name,
    query: { scope: { kind: 'projects', keys: ['UMP', 'AJNOW'] as ProjectKey[] }, relationship: 'assignee', sort: 'updated', hideFinished: false },
  };
  const server = fakeServer(standardRoutes({ 'PUT views/v1': () => json(200, file([saved, VIEWS[1], VIEWS[2]])) }));
  const tab = await mountTab(server);
  await click(button(tab.host, 'Edit view'));
  const box = (label: string) => editorBox(tab.host, label);
  assert.equal(box('UMP').checked, true);
  assert.equal(box('AJNOW').checked, false);
  assert.equal(box('Hide finished').checked, true);
  await click(box('AJNOW'));
  const selects = tab.host.querySelectorAll<HTMLSelectElement>('[data-testid="editor"] select');
  await changeSelect(selects[0], 'assignee');
  await changeSelect(selects[1], 'updated');
  await click(box('Hide finished'));
  assert.equal(server.to('PUT views/v1').length, 0, 'nothing is sent while editing');
  assert.equal(server.to('POST issues').length, 1, 'the list still follows the stored view');
  assert.match(text(tab.host, '[data-testid="editor"]'), /Excludes issues in the Done category or with a resolution\./);
  await click(button(tab.host, 'Save changes'));
  assert.deepEqual(server.to('PUT views/v1').map((c) => c.body), [{ account: ACCOUNT, view: { name: saved.name, query: saved.query } }]);
  assert.deepEqual(queryOf(server.to('POST issues')[1].body), saved.query, 'the list loaded what was saved');
  assert.equal(tab.host.querySelector('[data-testid="editor"]'), null, 'the editor closed');
});

test('U06.6 Cancel sends nothing and restores the controls', async () => {
  const server = fakeServer(standardRoutes());
  const tab = await mountTab(server);
  await click(button(tab.host, 'Edit view'));
  const editor = () => tab.host.querySelector('[data-testid="editor"]')!;
  const selects = editor().querySelectorAll<HTMLSelectElement>('select');
  await changeSelect(selects[0], 'unassigned');
  await changeSelect(selects[1], 'updated');
  await click(button(tab.host, 'Cancel'));
  assert.equal(tab.host.querySelector('[data-testid="editor"]'), null);
  await click(button(tab.host, 'Edit view'));
  const again = editor().querySelectorAll<HTMLSelectElement>('select');
  assert.equal(again[0].value, 'creator');
  assert.equal(again[1].value, 'created');
  assert.deepEqual(server.calls.filter((c) => c.method === 'PUT' || c.method === 'DELETE' || c.path === 'views'), [], 'no write was sent');
  assert.equal(server.to('POST issues').length, 1);
});

test('U06.6 the projects control offers all or the listed projects, and keeps a saved key the list does not hold', async () => {
  const odd: View = { id: 'v1', name: 'Odd', query: { scope: { kind: 'projects', keys: ['GONE'] as ProjectKey[] }, relationship: 'creator', sort: 'created', hideFinished: true } };
  const server = fakeServer(standardRoutes({ 'GET session': () => json(200, sessionBody([odd])) }));
  const tab = await mountTab(server);
  await click(button(tab.host, 'Edit view'));
  const labels = [...tab.host.querySelectorAll('[data-testid="editor"] fieldset.projects label')].map((l) => l.textContent?.trim());
  assert.deepEqual(labels, ['All projects', 'AJNOW · AJNOW-ORBIT', 'UMP · Unified Mobile Platform', 'GONE']);
});

test('U06.6 an editor with no project chosen cannot be saved', async () => {
  const server = fakeServer(standardRoutes());
  const tab = await mountTab(server);
  await click(button(tab.host, 'Edit view'));
  await click(editorBox(tab.host, 'UMP'));
  assert.equal(button(tab.host, 'Save changes').disabled, true);
  assert.match(tab.host.textContent ?? '', /Choose at least one project, or all projects\./);
});

test('U06.7 Save as new, Rename and Remove update the tabs from the server\'s answer', async () => {
  const fourth: View = { id: 'v4', name: 'My new view', query: DEFAULT_VIEWS[0].query };
  const renamed = { ...VIEWS[1], name: 'Renamed view' };
  let files: View[] = VIEWS;
  const server = fakeServer(
    standardRoutes({
      'POST views': () => json(200, file((files = [...VIEWS, fourth]))),
      'PUT views/v2': () => json(200, file((files = files.map((v) => (v.id === 'v2' ? renamed : v))), 'v1')),
      'DELETE views/v4': () => json(200, file((files = files.filter((v) => v.id !== 'v4')), 'v1')),
      'PUT selection': (c) => json(200, file(files, (c.body as { id: string }).id)),
    }),
  );
  const tab = await mountTab(server);

  await click(button(tab.host, 'Edit view'));
  await typeInto(nameInput(tab.host), 'My new view');
  await click(button(tab.host, 'Save as new'));
  assert.deepEqual(server.to('POST views').map((c) => c.body), [{ account: ACCOUNT, view: { name: 'My new view', query: DEFAULT_VIEWS[0].query } }]);
  assert.deepEqual(tabNames(tab.host), [...VIEWS.map((v) => v.name), 'My new view']);
  assert.deepEqual(server.to('PUT selection').map((c) => c.body), [{ account: ACCOUNT, id: 'v4' }], 'the new view is selected');
  assert.equal(tab.host.querySelector('nav button[aria-pressed="true"]')?.textContent, 'My new view');

  await click(button(tab.host, 'Created by me · All'));
  await click(button(tab.host, 'Edit view'));
  await typeInto(nameInput(tab.host), 'Renamed view');
  await click(button(tab.host, 'Rename'));
  assert.deepEqual(server.to('PUT views/v2').map((c) => c.body), [{ account: ACCOUNT, view: { name: 'Renamed view', query: VIEWS[1].query } }]);
  assert.deepEqual(tabNames(tab.host), ['Created by me · UMP', 'Renamed view', 'Assigned to me · UMP + AJNOW', 'My new view']);

  await click(button(tab.host, 'My new view'));
  await click(button(tab.host, 'Edit view'));
  await click(button(tab.host, 'Remove'));
  assert.equal(server.to('DELETE views/v4').length, 0, 'Remove asks first');
  await click(button(tab.host, 'Remove “My new view”'));
  assert.deepEqual(server.to('DELETE views/v4').map((c) => c.body), [{ account: ACCOUNT }]);
  assert.deepEqual(tabNames(tab.host), ['Created by me · UMP', 'Renamed view', 'Assigned to me · UMP + AJNOW']);
});

test('U06.7 Remove is disabled on the last view, and Rename and Save as new refuse a name already used', async () => {
  const only: View = VIEWS[0];
  const server = fakeServer(standardRoutes({ 'GET session': () => json(200, sessionBody([only])) }));
  const tab = await mountTab(server);
  await click(button(tab.host, 'Edit view'));
  assert.equal(button(tab.host, 'Remove').disabled, true);
  assert.equal(button(tab.host, 'Rename').disabled, true, 'the name is unchanged');
  assert.equal(button(tab.host, 'Save as new').disabled, true, 'the name is taken by this very view');

  const many = fakeServer(standardRoutes());
  const m = await mountTab(many);
  await click(button(m.host, 'Edit view'));
  await typeInto(nameInput(m.host), 'created by me · all');
  assert.equal(button(m.host, 'Rename').disabled, true);
  assert.equal(button(m.host, 'Save as new').disabled, true);
  assert.match(text(m.host, '[data-testid="editor"] [role="alert"]'), /already exists/);
  assert.equal(button(m.host, 'Remove').disabled, false);
});

test('U06.8 ticket text is shown as text: no element is made from a summary', async () => {
  const hostile = ticket(1, { summary: '<img src=x onerror=alert(1)>', status: '<b>Open</b>' });
  const server = fakeServer(standardRoutes({ 'POST issues': () => json(200, { items: [hostile] }) }));
  const tab = await mountTab(server);
  assert.equal(tab.host.querySelector('img'), null);
  assert.equal(tab.host.querySelector('ul.rows b'), null);
  assert.equal(text(tab.host, '.summary'), '<img src=x onerror=alert(1)>');
  assert.equal(text(tab.host, '.badge'), '<b>Open</b>');
});

test('U06.9 every failure code has its own text; throttled shows the seconds', async () => {
  const codes: Array<[number, string, RegExp, Record<string, unknown>?]> = [
    [401, 'signed_out', /signed out of Jira/],
    [403, 'forbidden', /did not allow this read/],
    [429, 'throttled', /Try again in 42 seconds/, { retryAfterSeconds: 42 }],
    [503, 'offline', /Jira cannot be reached/],
    [503, 'cli_missing', /twg command was not found/],
    [504, 'timeout', /took too long/],
    [502, 'malformed', /could not use/],
    [502, 'failed', /could not complete the read/],
    [404, 'scope_unavailable', /project or board in this view is not available/],
    [404, 'board_unavailable', /Project-wide unassigned tickets are a separate view; this view stays saved/],
    [410, 'list_expired', /list has expired/],
    [500, 'internal', /\(internal\)/],
  ];
  const seen = new Set<string>();
  for (const [status, code, pattern, extra] of codes) {
    const server = fakeServer(standardRoutes({ 'POST issues': () => json(status, { error: code, ...extra }) }));
    const tab = await mountTab(server);
    const shown = text(tab.host, '[role="alert"] p');
    assert.match(shown, pattern, code);
    assert.equal(listState(tab.host), `failed-${code}`);
    assert.equal(seen.has(shown), false, `${code} has words no other code has`);
    seen.add(shown);
    assert.equal(tab.host.querySelector('[data-testid="empty"]'), null, `${code} is not an empty queue`);
  }
  const lost = fakeServer(standardRoutes({ 'POST issues': () => Promise.reject(new TypeError('failed to fetch')) }));
  const tab = await mountTab(lost);
  assert.match(text(tab.host, '[role="alert"] p'), /dashboard server did not answer/);
});

test('U06.9 a saved board view stays and says why it shows no list', async () => {
  const boardView: View = { id: 'v1', name: 'Board unassigned', query: { scope: { kind: 'board', boardId: 186, boardName: 'UMP Kanban' }, relationship: 'unassigned', sort: 'created', hideFinished: true } };
  const server = fakeServer(
    standardRoutes({
      'GET session': () => json(200, sessionBody([boardView, VIEWS[1]])),
      'POST issues': () => json(404, { error: 'board_unavailable' }),
      'PUT views/v1': (c) => json(200, file([{ ...boardView, ...(c.body as { view: Partial<View> }).view }, VIEWS[1]])),
    }),
  );
  const tab = await mountTab(server);
  assert.deepEqual(tabNames(tab.host), ['Board unassigned', 'Created by me · All']);
  assert.match(text(tab.host, '[role="alert"] p'), /separate view/);
  await click(button(tab.host, 'Edit view'));
  const picked = tab.host.querySelector<HTMLSelectElement>('[data-testid="editor"] .boardpick select')!;
  assert.equal(picked.selectedOptions[0].textContent?.startsWith('UMP Kanban'), true, 'the saved board is the chosen one');
  assert.equal(editorRadio(tab.host, 'Board').checked, true);
  await click(button(tab.host, 'Save changes'));
  assert.deepEqual((server.to('PUT views/v1')[0].body as { view: { query: IssueQuery } }).view.query.scope, { kind: 'board', boardId: 186, boardName: 'UMP Kanban' }, 'saving keeps the board scope');
});

test('U06.9 a failed first session shows its own text and Try again enters again', async () => {
  let up = false;
  const server = fakeServer(standardRoutes({ 'GET session': () => (up ? json(200, sessionBody()) : json(401, { error: 'signed_out' })) }));
  const tab = await mountTab(server);
  assert.equal(listState(tab.host), 'session-signed_out');
  assert.equal(server.to('POST issues').length, 0, 'no list is read without a session');
  up = true;
  await click(button(tab.host, 'Try again'));
  assert.deepEqual(rowKeys(tab.host), ['UMP-1', 'UMP-2']);
});

test('U06.10 the page has no textarea, and no input whose label or name mentions JQL or a query', async () => {
  const server = fakeServer(standardRoutes());
  const tab = await mountTab(server);
  await click(button(tab.host, 'Edit view'));
  assert.equal(tab.host.querySelectorAll('textarea').length, 0);
  const fields = [...tab.host.querySelectorAll<HTMLElement>('input, select, textarea')];
  assert.ok(fields.length >= 6, 'the editor controls are there');
  for (const field of fields) {
    const label = field.closest('label')?.textContent ?? '';
    const named = `${field.getAttribute('name') ?? ''} ${field.getAttribute('aria-label') ?? ''} ${field.getAttribute('placeholder') ?? ''} ${field.id} ${label}`;
    assert.doesNotMatch(named, /jql|query/i, named);
  }
});

test('U06.11 a row links to Jira by site and key, in a new tab without opener, and labels the sorted date', async () => {
  const server = fakeServer(standardRoutes());
  const tab = await mountTab(server);
  const link = tab.host.querySelector<HTMLAnchorElement>('ul.rows .key')!;
  assert.equal(link.getAttribute('href'), 'https://example.atlassian.net/browse/UMP-1');
  assert.equal(link.getAttribute('target'), '_blank');
  assert.deepEqual(link.getAttribute('rel')?.split(' ').sort(), ['noopener', 'noreferrer']);
  assert.match(text(tab.host, 'ul.rows time'), /^Created /);
  await click(button(tab.host, 'Assigned to me · UMP + AJNOW'));
  assert.match(text(tab.host, 'ul.rows time'), /^Updated /);
  assert.equal(tab.host.querySelector('ul.rows time')?.getAttribute('datetime'), ticket(1).updated);
});

test('U06.12 a changed login (409) on a read reloads the session and then the view; it is never an empty list', async () => {
  let issues = 0;
  let accountNow = 'acct1';
  const server = fakeServer(
    standardRoutes({
      'GET session': () => json(200, sessionBody(VIEWS, 'v1', accountNow)),
      'POST issues': () => {
        issues++;
        if (issues === 1) {
          accountNow = 'acct2';
          return json(409, { error: 'account_changed' });
        }
        return json(200, { items: [ticket(5)] });
      },
    }),
  );
  const tab = await mountTab(server);
  assert.equal(server.to('GET session').length, 2, 'the session was read again');
  assert.equal(server.to('POST issues').length, 2, 'then the view');
  assert.deepEqual(rowKeys(tab.host), ['UMP-5']);
  assert.equal(tab.host.querySelector('[data-testid="empty"]'), null);
});

test('U06.12 a second 409 during the recovery is shown as a failure, not retried forever', async () => {
  const server = fakeServer(standardRoutes({ 'POST issues': () => json(409, { error: 'account_changed' }) }));
  const tab = await mountTab(server);
  assert.equal(server.to('GET session').length, 2);
  assert.equal(server.to('POST issues').length, 2);
  assert.equal(listState(tab.host), 'failed-account_changed');
  assert.match(tab.host.textContent ?? '', /login changed/);
});

test('U06.12 a view write refused with 409 account_changed keeps the editor values unsent, says so and reloads the session', async () => {
  let accountNow = ACCOUNT;
  const server = fakeServer(
    standardRoutes({
      'GET session': () => json(200, sessionBody(VIEWS, 'v1', accountNow)),
      'PUT views/v1': () => {
        accountNow = 'acct2';
        return json(409, { error: 'account_changed' });
      },
    }),
  );
  const tab = await mountTab(server);
  await click(button(tab.host, 'Edit view'));
  await click(button(tab.host, 'Save changes'));
  assert.equal(server.to('PUT views/v1').length, 1, 'the write is not retried');
  assert.equal(server.to('GET session').length, 2);
  assert.match(text(tab.host, '[data-testid="notice"]'), /login changed/);
});

// Unit 9, amended in lap 7: a changed login followed by a session reload that fails must end in a failure
// the user can see and act on, never in a list that stays loading or refreshing for good.

test('U09.9a a refresh answering account_changed, then a failed session reload: Refresh is enabled again and the stale text is shown', async () => {
  let refreshing = false;
  let sessions = 0;
  const server = fakeServer(
    standardRoutes({
      'GET session': () => (++sessions === 1 ? json(200, sessionBody()) : json(503, { error: 'offline' })),
      'POST issues': () => (refreshing ? json(409, { error: 'account_changed' }) : json(200, { items: [ticket(1), ticket(2)] })),
    }),
  );
  const tab = await mountTab(server);
  refreshing = true;
  await click(button(tab.host, 'Refresh'));
  assert.equal(server.to('GET session').length, 2, 'the session was read again');
  assert.deepEqual(rowKeys(tab.host), ['UMP-1', 'UMP-2'], 'the rows stay');
  assert.equal(button(tab.host, 'Refresh').disabled, false, 'Refresh is not stuck as "Refreshing…"');
  assert.match(text(tab.host, '[data-state="stale"]'), /out of date.*login changed/);
  assert.equal(tab.host.querySelector('[data-testid="empty"]'), null);
});

test('U09.9b a first load answering account_changed, then a failed session reload: the failure text and Try again, never the empty text', async () => {
  let sessions = 0;
  const server = fakeServer(
    standardRoutes({
      'GET session': () => (++sessions === 1 ? json(200, sessionBody()) : json(503, { error: 'offline' })),
      'POST issues': () => json(409, { error: 'account_changed' }),
    }),
  );
  const tab = await mountTab(server);
  assert.equal(server.to('GET session').length, 2);
  assert.equal(listState(tab.host), 'failed-account_changed');
  assert.match(text(tab.host, '[role="alert"] p'), /login changed/);
  assert.ok(maybeButton(tab.host, 'Try again'), 'Try again is offered');
  assert.equal(tab.host.querySelector('[data-testid="empty"]'), null);
  assert.doesNotMatch(tab.host.textContent ?? '', /No tickets match|Loading tickets/);
});

test('U09.9c control: when the session reload succeeds the list loads once more', async () => {
  let issues = 0;
  const server = fakeServer(
    standardRoutes({ 'POST issues': () => (++issues === 1 ? json(409, { error: 'account_changed' }) : json(200, { items: [ticket(7)] })) }),
  );
  const tab = await mountTab(server);
  assert.equal(server.to('GET session').length, 2);
  assert.equal(server.to('POST issues').length, 2);
  assert.deepEqual(rowKeys(tab.host), ['UMP-7']);
});

test('U09.9d Try again after a failed recovery reloads the session before it reads the list', async () => {
  let sessions = 0;
  let issues = 0;
  const server = fakeServer(
    standardRoutes({
      'GET session': () => (sessions++ === 1 ? json(503, { error: 'offline' }) : json(200, sessionBody())),
      'POST issues': () => (++issues === 1 ? json(409, { error: 'account_changed' }) : json(200, { items: [ticket(8)] })),
    }),
  );
  const tab = await mountTab(server);
  assert.equal(listState(tab.host), 'failed-account_changed');
  await click(button(tab.host, 'Try again'));
  assert.equal(server.to('GET session').length, 3, 'the session was read before the list');
  assert.deepEqual(rowKeys(tab.host), ['UMP-8']);
});

test('U09.10 an empty list whose refresh fails shows the stale text, not "No tickets match this view."', async () => {
  let fail = false;
  const server = fakeServer(standardRoutes({ 'POST issues': () => (fail ? json(503, { error: 'offline' }) : json(200, { items: [] })) }));
  const tab = await mountTab(server);
  assert.equal(listState(tab.host), 'empty');
  fail = true;
  await click(button(tab.host, 'Refresh'));
  assert.match(text(tab.host, '[data-state="stale"]'), /out of date.*Jira cannot be reached/);
  assert.equal(tab.host.querySelector('[data-testid="empty"]'), null);
  assert.doesNotMatch(tab.host.textContent ?? '', /No tickets match/);
});

// Repair lap 9: the list answers the stored query of the selected view, also when another tab changed that
// view before this tab selected it; and a load more across a changed login ends like a refresh does.

const PROJECT_WITNESS = ticket(2);
const queryTicket = (q: IssueQuery) => ticket(q.scope.kind === 'board' ? 50 : q.relationship === 'unassigned' ? 40 : 1);

/** A tab whose saved view v2 was changed elsewhere: the first session answer still has the old query, the selection answer has `revised`. */
async function viewChangedElsewhere(revised: IssueQuery, over: Record<string, Handler> = {}) {
  const changed: View[] = [VIEWS[0], { ...VIEWS[1], query: revised }, VIEWS[2]];
  const server = fakeServer(
    standardRoutes({
      'PUT selection': (c) => json(200, file(changed, (c.body as { id: string }).id)),
      'POST issues': (c) => json(200, { items: [queryTicket(queryOf(c.body))] }),
      ...over,
    }),
  );
  return { server, tab: await mountTab(server), changed };
}

const projectRevision: IssueQuery = { scope: { kind: 'projects', keys: ['UMP' as ProjectKey] }, relationship: 'unassigned', sort: 'updated', hideFinished: false };
const boardRevision: IssueQuery = { scope: { kind: 'board', boardId: 42, boardName: 'Blue' }, relationship: 'unassigned', sort: 'created', hideFinished: true };

for (const [name, revised, witness] of [
  ['a project view', projectRevision, 'UMP-40'],
  ['a board view', boardRevision, 'UMP-50'],
] as const) {
  test(`U09.11a ${name} changed in another tab, then selected here: the list answers the stored query, also after Refresh`, async () => {
    const { server, tab } = await viewChangedElsewhere(revised);
    await click(button(tab.host, 'Created by me · All'));
    assert.deepEqual(rowKeys(tab.host), [witness], 'the rows answer the revised query');
    assert.deepEqual(tab.dashboard.list.query(), revised);
    assert.deepEqual(queryOf(server.to('POST issues').at(-1)!.body), revised);
    await click(button(tab.host, 'Refresh'));
    assert.deepEqual(rowKeys(tab.host), [witness]);
    assert.deepEqual(queryOf(server.to('POST issues').at(-1)!.body), revised, 'Refresh reads the revised query');
    assert.notEqual(PROJECT_WITNESS.key, witness);
  });
}

test('U09.11b the selection answer is late: the list shows the revised query after it, and the old query\'s answer is dropped', async () => {
  const old = deferred<Response>();
  const { tab } = await viewChangedElsewhere(projectRevision, {
    'POST issues': (c) => (same(queryOf(c.body), VIEWS[1].query) ? old.promise : json(200, { items: [queryTicket(queryOf(c.body))] })),
  });
  await click(button(tab.host, 'Created by me · All'));
  assert.deepEqual(rowKeys(tab.host), ['UMP-40']);
  old.resolve(json(200, { items: [ticket(1)] }));
  await run(() => {});
  assert.deepEqual(rowKeys(tab.host), ['UMP-40'], 'the late answer for the old query was dropped');
});

test('U09.11c control: a view that did not change is read exactly once when selected', async () => {
  const { server, tab } = await viewChangedElsewhere(VIEWS[1].query);
  const before = server.to('POST issues').length;
  await click(button(tab.host, 'Created by me · All'));
  assert.equal(server.to('POST issues').length - before, 1);
  assert.deepEqual(rowKeys(tab.host), ['UMP-1']);
});

test('U09.11d a selection answer during a running account recovery sends no read of its own', async () => {
  let sessions = 0;
  let issues = 0;
  const sessionGate = deferred<Response>();
  const putGate = deferred<Response>();
  const changed: View[] = [VIEWS[0], { ...VIEWS[1], query: projectRevision }, VIEWS[2]];
  const { server, tab } = await viewChangedElsewhere(projectRevision, {
    'GET session': () => (++sessions === 1 ? json(200, sessionBody()) : sessionGate.promise),
    'PUT selection': () => putGate.promise,
    'POST issues': (c) => (++issues === 2 ? json(409, { error: 'account_changed' }) : json(200, { items: [queryTicket(queryOf(c.body))] })),
  });
  await click(button(tab.host, 'Created by me · All'));
  assert.equal(server.to('GET session').length, 2, 'the recovery waits for the session');
  const during = server.to('POST issues').length;
  putGate.resolve(json(200, file(changed, 'v2')));
  await run(() => {});
  assert.equal(server.to('POST issues').length, during, 'the selection answer did not read the list while the recovery runs');
  sessionGate.resolve(json(200, sessionBody(changed, 'v2')));
  await run(() => {});
  assert.equal(server.to('POST issues').length - during, 1, 'the recovery reads the list once');
  assert.deepEqual(rowKeys(tab.host), ['UMP-40']);
});

const PAGED = { items: [ticket(1)], next: 'tok-page-2-aaaaaaaa' };

test('U09.12a a load more answering account_changed, then a failed session reload: the rows stay stale, Load more works again', async () => {
  let sessions = 0;
  const server = fakeServer(
    standardRoutes({
      'GET session': () => (++sessions === 1 ? json(200, sessionBody()) : json(503, { error: 'offline' })),
      'POST issues': () => json(200, PAGED),
      'POST issues/more': () => json(409, { error: 'account_changed' }),
    }),
  );
  const tab = await mountTab(server);
  await click(button(tab.host, 'Load more'));
  assert.equal(server.to('GET session').length, 2, 'the session was read again');
  assert.deepEqual(rowKeys(tab.host), ['UMP-1'], 'the rows stay');
  assert.match(text(tab.host, '[data-state="stale"]'), /out of date.*login changed/);
  const more = maybeButton(tab.host, 'Load more');
  assert.ok(more, 'the control is still offered');
  assert.equal(more.disabled, false, 'and is not stuck on Loading…');
  assert.doesNotMatch(tab.host.textContent ?? '', /Loading…/);
});

test('U09.12b after that failure Refresh reloads the session before the list', async () => {
  let sessions = 0;
  let first = true;
  const server = fakeServer(
    standardRoutes({
      'GET session': () => (++sessions === 2 ? json(503, { error: 'offline' }) : json(200, sessionBody())),
      'POST issues': () => (first ? ((first = false), json(200, PAGED)) : json(200, { items: [ticket(7)] })),
      'POST issues/more': () => json(409, { error: 'account_changed' }),
    }),
  );
  const tab = await mountTab(server);
  await click(button(tab.host, 'Load more'));
  assert.equal(server.to('GET session').length, 2);
  const reads = server.to('POST issues').length;
  await click(button(tab.host, 'Refresh'));
  assert.equal(server.to('GET session').length, 3, 'Refresh read the session first');
  assert.equal(server.to('POST issues').length - reads, 1);
  assert.deepEqual(rowKeys(tab.host), ['UMP-7']);
});

test('U09.12d after that failure the next Load more reloads the session first instead of sending the old continuation', async () => {
  let sessions = 0;
  let first = true;
  const server = fakeServer(
    standardRoutes({
      'GET session': () => (++sessions === 2 ? json(503, { error: 'offline' }) : json(200, sessionBody())),
      'POST issues': () => (first ? ((first = false), json(200, PAGED)) : json(200, { items: [ticket(7)] })),
      'POST issues/more': () => json(409, { error: 'account_changed' }),
    }),
  );
  const tab = await mountTab(server);
  await click(button(tab.host, 'Load more'));
  await click(button(tab.host, 'Load more'));
  assert.equal(server.to('GET session').length, 3, 'the session was read before anything else');
  assert.equal(server.to('POST issues/more').length, 1, 'the old continuation was not sent again');
  assert.deepEqual(rowKeys(tab.host), ['UMP-7']);
});

test('U09.12c control: a load more answering account_changed with a session reload that works reloads the view', async () => {
  let issues = 0;
  const server = fakeServer(
    standardRoutes({
      'POST issues': () => (++issues === 1 ? json(200, PAGED) : json(200, { items: [ticket(9)] })),
      'POST issues/more': () => json(409, { error: 'account_changed' }),
    }),
  );
  const tab = await mountTab(server);
  await click(button(tab.host, 'Load more'));
  assert.equal(server.to('GET session').length, 2);
  assert.deepEqual(rowKeys(tab.host), ['UMP-9']);
  assert.equal(listState(tab.host), 'loaded');
});
