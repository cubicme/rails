// Unit 7: the drop zone, the draft and the one start, through the real tab on a fake dashboard server.
// Drags, clicks and keys are simulated events. A physical drag in a browser is not tested here.

import { button, changeSelect, click, CONTEXTS, deferred, drag, fakeServer, json, maybeButton, mountTab, press, rowKeys, run, requestOf, standardRoutes, startedAnswer, text, ticket, transfer, typeInto, WORKFLOWS, RAILS_WEB, type Call, type Mounted } from './uiHarness';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DRAG_TYPE } from '../src/ui/draftStore';

const panel = (tab: Mounted) => tab.host.querySelector<HTMLElement>('[data-testid="drop-panel"]')!;
const selects = (tab: Mounted) => panel(tab).querySelectorAll<HTMLSelectElement>('select');
const noteField = (tab: Mounted) => panel(tab).querySelector<HTMLTextAreaElement>('textarea')!;
const preview = (tab: Mounted) => panel(tab).querySelector('[data-testid="request"]')?.textContent ?? null;
const draftKey = (tab: Mounted) => panel(tab).querySelector('.target .key')?.textContent ?? null;
const startButton = (tab: Mounted) => button(panel(tab), 'Start run');
const send = (tab: Mounted, key: string) => click(button(tab.host, `Send to Rails: ${key}`));
const launchState = (tab: Mounted) => panel(tab).querySelector('[data-testid="launch"]')?.getAttribute('data-launch') ?? null;
const bodyOf = (c: Call) => c.body as { launchId: string; issueKey: string; contextId: string; workflowId: string; note: string };

/** Stages a ticket and makes both choices, as a user does. */
async function prepare(tab: Mounted, key = 'UMP-1', note?: string) {
  await send(tab, key);
  await changeSelect(selects(tab)[0], 'ctx-a');
  await changeSelect(selects(tab)[1], 'wf-a');
  if (note !== undefined) await typeInto(noteField(tab), note);
}

const rowId = (key: string) => String(1000 + Number(key.split('-')[1]));

test('U07.1 a simulated drop from the handle and the Send button produce the same draft', async () => {
  const server = fakeServer(standardRoutes());
  const tab = await mountTab(server);
  await send(tab, 'UMP-2');
  const byButton = JSON.stringify(tab.dashboard.draft.store.get().draft);
  await click(button(panel(tab), 'Clear'));
  assert.equal(draftKey(tab), null);

  // The handle puts the issue ID, and only that, under the private type.
  const handle = tab.host.querySelector('li[data-issue-id="1002"] .grip')!;
  const out = transfer();
  await drag('dragstart', handle, out);
  assert.deepEqual(out.data, { [DRAG_TYPE]: '1002' });
  const over = transfer(out.data);
  const overEvent = await drag('dragover', panel(tab).querySelector('.target')!, over);
  assert.equal(overEvent.defaultPrevented, true);
  assert.equal(over.dropEffect, 'copy');
  await drag('drop', panel(tab).querySelector('.target')!, transfer(out.data));
  assert.equal(JSON.stringify(tab.dashboard.draft.store.get().draft), byButton);
  assert.equal(draftKey(tab), 'UMP-2');
  assert.equal(text(panel(tab), '[data-testid="draft-summary"]'), 'Summary 2');
});

test('U07.2 a drop carrying text or a link, or an unknown ID, stages nothing', async () => {
  const server = fakeServer(standardRoutes());
  const tab = await mountTab(server);
  const target = panel(tab).querySelector('.target')!;
  const drops: Array<Record<string, string>> = [{ 'text/plain': 'https://evil.example/browse/UMP-1' }, { 'text/uri-list': 'https://example.atlassian.net/browse/UMP-1' }, { 'text/plain': '1001', 'text/uri-list': '1001' }, { [DRAG_TYPE]: '424242' }, { [DRAG_TYPE]: '' }, {}];
  for (const data of drops) {
    await drag('drop', target, transfer(data));
    assert.equal(draftKey(tab), null, JSON.stringify(data));
  }
  assert.equal(server.to('GET contexts').length, 0, 'nothing was staged, so no list was read');
  // A foreign drag is not accepted by cursor, and the default (opening the link here) is prevented.
  const foreign = transfer({ 'text/uri-list': 'https://x.example/' });
  const event = await drag('dragover', target, foreign);
  assert.equal(event.defaultPrevented, true);
  assert.equal(foreign.dropEffect, 'none');
});

test('U07.3 a second stage asks; Keep leaves ticket and note; Replace gives a blank draft', async () => {
  const server = fakeServer(standardRoutes());
  const tab = await mountTab(server);
  await prepare(tab, 'UMP-1', 'my note');
  await send(tab, 'UMP-2');
  assert.match(text(panel(tab), '[data-testid="replace"]'), /Replace the draft of UMP-1 with UMP-2\?/);
  assert.equal(draftKey(tab), 'UMP-1', 'nothing is replaced silently');
  await click(button(panel(tab), 'Keep'));
  assert.equal(panel(tab).querySelector('[data-testid="replace"]'), null);
  assert.equal(draftKey(tab), 'UMP-1');
  assert.equal(noteField(tab).value, 'my note');
  assert.equal(selects(tab)[0].value, 'ctx-a');

  await send(tab, 'UMP-2');
  await click(button(panel(tab), 'Replace'));
  assert.equal(draftKey(tab), 'UMP-2');
  assert.equal(noteField(tab).value, '');
  assert.deepEqual([selects(tab)[0].value, selects(tab)[1].value], ['', '']);
  assert.equal(preview(tab), 'https://example.atlassian.net/browse/UMP-2');
  assert.equal(server.to('POST launches').length, 0);

  // The same ticket again is not a different one: no question.
  await send(tab, 'UMP-2');
  assert.equal(panel(tab).querySelector('[data-testid="replace"]'), null);
});

test('U07.4 Start run is disabled until both choices are made, and while submitting', async () => {
  const hold = deferred<Response>();
  const server = fakeServer(standardRoutes({ 'POST launches': () => hold.promise }));
  const tab = await mountTab(server);
  assert.equal(panel(tab).querySelector('button.primary'), null, 'no draft, no start');
  await send(tab, 'UMP-1');
  assert.equal(startButton(tab).disabled, true);
  await changeSelect(selects(tab)[0], 'ctx-a');
  assert.equal(startButton(tab).disabled, true, 'a workflow is still needed');
  assert.equal(selects(tab)[1].value, '', 'nothing is preselected');
  await changeSelect(selects(tab)[1], 'wf-b');
  assert.equal(startButton(tab).disabled, false);
  await click(startButton(tab));
  assert.equal(startButton(tab).disabled, true, 'disabled while submitting');
  assert.equal(launchState(tab), 'submitting');
  hold.resolve(json(200, startedAnswer()));
  await run(() => {});
});

test('U07.5 the preview is the request the server sends, with and without a note and for a blank note', async () => {
  const server = fakeServer(standardRoutes({ 'POST launches': () => json(200, startedAnswer()) }));
  for (const [note, expected] of [
    [undefined, 'https://example.atlassian.net/browse/UMP-1'],
    ['Check this first.', 'https://example.atlassian.net/browse/UMP-1\n\nCheck this first.'],
    ['   \n  ', 'https://example.atlassian.net/browse/UMP-1'],
    ['  padded  ', 'https://example.atlassian.net/browse/UMP-1\n\npadded'],
  ] as const) {
    const tab = await mountTab(server);
    await prepare(tab, 'UMP-1', note);
    assert.equal(preview(tab), expected);
    const before = server.to('POST launches').length;
    await click(startButton(tab));
    const call = server.to('POST launches')[before];
    assert.equal(requestOf(bodyOf(call)), expected, 'what the server would post to Rails');
    assert.deepEqual(Object.keys(bodyOf(call)).sort(), ['contextId', 'issueKey', 'launchId', 'note', 'workflowId']);
    assert.equal(bodyOf(call).issueKey, 'UMP-1');
    assert.equal(bodyOf(call).contextId, 'ctx-a');
    assert.equal(bodyOf(call).workflowId, 'wf-a');
    assert.equal(bodyOf(call).note, note ?? '', 'the note is always sent, "" for none');
    assert.match(bodyOf(call).launchId, /^[A-Za-z0-9_-]{8,64}$/);
  }
});

test('U07.6 two synchronous clicks on Start run make exactly one POST', async () => {
  const hold = deferred<Response>();
  const server = fakeServer(standardRoutes({ 'POST launches': () => hold.promise }));
  const tab = await mountTab(server);
  await prepare(tab);
  const start = startButton(tab);
  await run(() => {
    start.click();
    start.click();
    tab.dashboard.draft.start();
  });
  assert.equal(server.to('POST launches').length, 1);
  hold.resolve(json(200, startedAnswer()));
  await run(() => {});
  assert.equal(server.to('POST launches').length, 1);
});

const rejection = (message = 'No such context', problems = ['contextId is unknown']) => json(200, { kind: 'rejected', status: 404, message, problems });

test('U07.7 rejected: Rails\' message and problems are shown, ticket and note kept, both lists reloaded, choices stay and Start works again', async () => {
  let first = true;
  const server = fakeServer(standardRoutes({ 'POST launches': () => (first ? ((first = false), rejection()) : json(200, startedAnswer(2))) }));
  const tab = await mountTab(server);
  await prepare(tab, 'UMP-1', 'keep me');
  await click(startButton(tab));
  assert.equal(launchState(tab), 'rejected');
  assert.match(text(panel(tab), '[data-testid="launch"]'), /nothing was started: No such context/);
  assert.match(text(panel(tab), '[data-testid="launch"] li'), /contextId is unknown/);
  assert.equal(draftKey(tab), 'UMP-1');
  assert.equal(noteField(tab).value, 'keep me');
  assert.equal(server.to('GET contexts').length, 2);
  assert.equal(server.to('GET workflows').length, 2);
  assert.deepEqual([selects(tab)[0].value, selects(tab)[1].value], ['ctx-a', 'wf-a']);
  assert.equal(startButton(tab).disabled, false);
  await click(startButton(tab));
  assert.equal(server.to('POST launches').length, 2);
  assert.notEqual(bodyOf(server.to('POST launches')[0]).launchId, bodyOf(server.to('POST launches')[1]).launchId, 'a new press is a new launch');
  assert.equal(launchState(tab), 'started');
});

test('U07.7 rejected because a context was deleted: the choice is cleared with a message, workflow and note stay, and the next start sends the new ID', async () => {
  let contexts = CONTEXTS;
  const server = fakeServer(
    standardRoutes({
      'GET contexts': () => json(200, contexts),
      'POST launches': (c) => {
        if (bodyOf(c).contextId === 'ctx-a') {
          contexts = CONTEXTS.filter((x) => x.id !== 'ctx-a');
          return rejection('Context not found', []);
        }
        return json(200, startedAnswer());
      },
    }),
  );
  const tab = await mountTab(server);
  await prepare(tab, 'UMP-1', 'n');
  await click(startButton(tab));
  assert.equal(selects(tab)[0].value, '', 'the deleted context is not selected, and nothing else is');
  assert.match(panel(tab).textContent ?? '', /context you chose is no longer in Rails/);
  assert.equal(selects(tab)[1].value, 'wf-a');
  assert.equal(noteField(tab).value, 'n');
  assert.equal(startButton(tab).disabled, true, 'a context must be chosen by hand');
  await changeSelect(selects(tab)[0], 'ctx-b');
  assert.equal(startButton(tab).disabled, false);
  await click(startButton(tab));
  assert.equal(bodyOf(server.to('POST launches')[1]).contextId, 'ctx-b');
  assert.equal(launchState(tab), 'started');
});

test('U07.7 a deleted workflow is cleared the same way', async () => {
  let workflows = WORKFLOWS;
  const server = fakeServer(
    standardRoutes({
      'GET workflows': () => json(200, workflows),
      'POST launches': () => {
        workflows = WORKFLOWS.filter((x) => x.id !== 'wf-a');
        return rejection('Workflow not found', []);
      },
    }),
  );
  const tab = await mountTab(server);
  await prepare(tab);
  await click(startButton(tab));
  assert.equal(selects(tab)[1].value, '');
  assert.match(panel(tab).textContent ?? '', /workflow you chose is no longer in Rails/);
  assert.equal(selects(tab)[0].value, 'ctx-a');
  assert.equal(startButton(tab).disabled, true);
});

test('U07.7 rejected and the reload fails: the draft stays and Start is disabled until a reload succeeds', async () => {
  let up = true;
  const server = fakeServer(
    standardRoutes({
      'GET contexts': () => (up ? json(200, CONTEXTS) : json(503, { error: 'offline' })),
      'POST launches': () => {
        up = false;
        return rejection();
      },
    }),
  );
  const tab = await mountTab(server);
  await prepare(tab, 'UMP-1', 'n');
  await click(startButton(tab));
  assert.equal(draftKey(tab), 'UMP-1');
  assert.equal(noteField(tab).value, 'n');
  assert.match(panel(tab).textContent ?? '', /Rails is offline: the list of contexts could not be loaded/);
  assert.equal(startButton(tab).disabled, true);
  up = true;
  await click(button(panel(tab), 'Reload lists'));
  assert.equal(startButton(tab).disabled, false);
  assert.equal(selects(tab)[0].value, 'ctx-a', 'the choice survived because the list still holds it');
});

test('U07.7 offline: every field is kept, nothing reloads, and Start works again', async () => {
  let offline = true;
  const server = fakeServer(standardRoutes({ 'POST launches': () => (offline ? json(200, { kind: 'offline' }) : json(200, startedAnswer())) }));
  const tab = await mountTab(server);
  await prepare(tab, 'UMP-1', 'n');
  await click(startButton(tab));
  assert.equal(launchState(tab), 'offline');
  assert.match(text(panel(tab), '[data-testid="launch"]'), /Rails is offline\. Nothing was sent/);
  assert.deepEqual([selects(tab)[0].value, selects(tab)[1].value, noteField(tab).value], ['ctx-a', 'wf-a', 'n']);
  assert.equal(server.to('GET contexts').length, 1);
  assert.equal(startButton(tab).disabled, false);
  offline = false;
  await click(startButton(tab));
  assert.equal(launchState(tab), 'started');
});

test('U07.8 unconfirmed, and a failed call to the dashboard: Start unconfirmed, Start locked until Allow another start, and no second POST by itself', async (t) => {
  for (const answer of [() => json(200, { kind: 'unconfirmed', message: 'Rails may have it' }), () => Promise.reject(new TypeError('network down'))]) {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const server = fakeServer(standardRoutes({ 'POST launches': answer }));
    const tab = await mountTab(server);
    await prepare(tab, 'UMP-1', 'n');
    await click(startButton(tab));
    assert.equal(launchState(tab), 'unconfirmed');
    assert.match(text(panel(tab), '[data-testid="launch"]'), /Start unconfirmed\./);
    assert.equal(panel(tab).querySelector<HTMLAnchorElement>('[data-testid="launch"] a')?.getAttribute('href'), `${RAILS_WEB}/runs`);
    assert.equal(startButton(tab).disabled, true);
    t.mock.timers.tick(60_000);
    await run(() => {});
    assert.equal(server.to('POST launches').length, 1, 'no retry after 60 s');
    assert.equal(startButton(tab).disabled, true);
    assert.equal(noteField(tab).value, 'n', 'the draft is kept');
    await click(button(panel(tab), 'Allow another start'));
    assert.equal(startButton(tab).disabled, false);
    assert.equal(server.to('POST launches').length, 1, 'allowing is not starting');
    t.mock.timers.reset();
  }
});

test('U07.9 a reload of the lists without the chosen context clears that choice with a message, selects nothing else and keeps the note', async () => {
  let contexts = CONTEXTS;
  const server = fakeServer(standardRoutes({ 'GET contexts': () => json(200, contexts) }));
  const tab = await mountTab(server);
  await prepare(tab, 'UMP-1', 'keep');
  contexts = CONTEXTS.filter((c) => c.id !== 'ctx-a');
  await click(button(panel(tab), 'Reload lists'));
  assert.equal(selects(tab)[0].value, '', 'the first context was not chosen in its place');
  assert.match(panel(tab).textContent ?? '', /context you chose is no longer in Rails/);
  assert.equal(noteField(tab).value, 'keep');
  assert.equal(selects(tab)[1].value, 'wf-a');
  assert.equal(startButton(tab).disabled, true);
});

test('U07.10 a refresh and a view change keep the draft; Clear removes it and posts nothing', async () => {
  const server = fakeServer(standardRoutes());
  const tab = await mountTab(server);
  await prepare(tab, 'UMP-1', 'still here');
  await click(button(tab.host, 'Refresh'));
  await click(button(tab.host, 'Created by me · All'));
  assert.equal(draftKey(tab), 'UMP-1');
  assert.equal(noteField(tab).value, 'still here');
  assert.equal(selects(tab)[0].value, 'ctx-a');
  assert.equal(preview(tab), 'https://example.atlassian.net/browse/UMP-1\n\nstill here');
  await click(button(panel(tab), 'Clear'));
  assert.equal(draftKey(tab), null);
  assert.equal(panel(tab).querySelector('textarea'), null);
  assert.equal(server.to('POST launches').length, 0);
});

test('U07.11 after started the card shows the run link, and staging that ticket again starts a new draft without a question', async () => {
  const server = fakeServer(standardRoutes());
  const tab = await mountTab(server);
  await prepare(tab, 'UMP-1', 'n');
  await click(startButton(tab));
  assert.equal(launchState(tab), 'started');
  const open = panel(tab).querySelector<HTMLAnchorElement>('[data-testid="launch"] a')!;
  assert.equal(open.textContent, 'Open run');
  assert.equal(open.getAttribute('href'), `${RAILS_WEB}/runs/run-1`);
  const card = tab.host.querySelector('li[data-issue-id="1001"] .runlink');
  assert.equal(card?.getAttribute('href'), `${RAILS_WEB}/runs/run-1`);
  assert.equal(tab.host.querySelector('li[data-issue-id="1002"] .runlink'), null);
  assert.equal(startButton(tab).disabled, true, 'a started draft is a record, not a form');
  assert.equal(noteField(tab).disabled, true);

  await send(tab, 'UMP-1');
  assert.equal(panel(tab).querySelector('[data-testid="replace"]'), null, 'no prompt');
  assert.equal(launchState(tab), null);
  assert.equal(noteField(tab).value, '');
  assert.equal(selects(tab)[0].value, '');
  assert.ok(tab.host.querySelector('li[data-issue-id="1001"] .runlink'), 'the card keeps its link for the session');
  // A move to another view and back does not lose the mark.
  await click(button(tab.host, 'Created by me · All'));
  await click(button(tab.host, 'Created by me · UMP'));
  assert.ok(tab.host.querySelector('li[data-issue-id="1001"] .runlink'));
});

test('U07.12 with the keyboard only, on real buttons, selects and a textarea, a ticket is staged and started', async () => {
  const server = fakeServer(standardRoutes());
  const tab = await mountTab(server);
  // Every control is a native element reachable in document order: no positive tabindex, no custom widget.
  const sendButton = button(tab.host, 'Send to Rails: UMP-1');
  await press(sendButton, 'Enter');
  assert.equal(draftKey(tab), 'UMP-1');
  assert.equal(document.activeElement, selects(tab)[0], 'focus moved to the first field of the draft');
  await changeSelect(selects(tab)[0], 'ctx-b');
  await changeSelect(selects(tab)[1], 'wf-b');
  await typeInto(noteField(tab), 'by keyboard');
  const controls = [...panel(tab).querySelectorAll<HTMLElement>('button, select, textarea, a[href], input')];
  assert.ok(controls.length >= 6);
  for (const el of controls) {
    assert.match(el.tagName, /^(BUTTON|SELECT|TEXTAREA|A|INPUT)$/);
    assert.equal(el.getAttribute('tabindex'), null);
  }
  const labels = [...tab.host.querySelectorAll('[tabindex]')];
  assert.equal(labels.length, 0, 'nothing overrides the natural tab order');
  await press(startButton(tab), ' ');
  assert.equal(server.to('POST launches').length, 1);
  assert.deepEqual([bodyOf(server.to('POST launches')[0]).contextId, bodyOf(server.to('POST launches')[0]).workflowId, bodyOf(server.to('POST launches')[0]).note], ['ctx-b', 'wf-b', 'by keyboard']);
  assert.equal(launchState(tab), 'started');
});

test('U07.13 with the answer held back, nothing can change the draft, and the answer lands on the submitted ticket only', async () => {
  const hold = deferred<Response>();
  const server = fakeServer(standardRoutes({ 'POST launches': () => hold.promise }));
  const tab = await mountTab(server);
  await prepare(tab, 'UMP-1', 'original');
  await send(tab, 'UMP-2');
  assert.ok(panel(tab).querySelector('[data-testid="replace"]'), 'a question is open before Start');
  await click(startButton(tab));
  assert.equal(panel(tab).querySelector('[data-testid="replace"]'), null, 'Start closes the question');
  assert.equal(server.to('POST launches').length, 1);
  const submitted = preview(tab);
  assert.equal(submitted, 'https://example.atlassian.net/browse/UMP-1\n\noriginal');

  const draft = tab.dashboard.draft;
  const before = JSON.stringify(draft.store.get().draft);
  await click(maybeButton(panel(tab), 'Clear')!);
  await send(tab, 'UMP-2');
  await run(() => {
    draft.clear();
    draft.stage(rowId('UMP-2'));
    draft.confirmReplace();
    draft.keepDraft();
    draft.setNote('changed');
    draft.setContext('ctx-b');
    draft.setWorkflow('wf-b');
    draft.start();
    draft.allowAnotherStart();
    draft.reloadLists();
  });
  for (const field of [...selects(tab), noteField(tab)]) assert.equal(field.disabled, true);
  assert.equal(JSON.stringify(draft.store.get().draft), before, 'the draft did not change');
  assert.equal(panel(tab).querySelector('[data-testid="replace"]'), null);
  assert.equal(preview(tab), submitted, 'the preview still shows the submitted request');
  assert.equal(server.to('POST launches').length, 1);
  assert.equal(server.to('GET contexts').length, 1, 'no list was reloaded');

  hold.resolve(json(200, startedAnswer(7)));
  await run(() => {});
  assert.equal(draftKey(tab), 'UMP-1');
  assert.equal(launchState(tab), 'started');
  assert.equal(tab.host.querySelector('li[data-issue-id="1001"] .runlink')?.getAttribute('href'), `${RAILS_WEB}/runs/run-7`);
  assert.equal(tab.host.querySelector('li[data-issue-id="1002"] .runlink'), null);
});

test('U07.14 the dashboard refusing a start (400, 403, 413, 415) keeps every field and Start works again', async () => {
  for (const status of [400, 403, 413, 415]) {
    let refuse = true;
    const server = fakeServer(standardRoutes({ 'POST launches': () => (refuse ? json(status, { error: 'invalid' }) : json(200, startedAnswer())) }));
    const tab = await mountTab(server);
    await prepare(tab, 'UMP-1', 'n');
    await click(startButton(tab));
    assert.equal(launchState(tab), 'refused', String(status));
    assert.match(text(panel(tab), '[data-testid="launch"]'), /The dashboard refused this start\. Nothing was sent/);
    assert.deepEqual([draftKey(tab), selects(tab)[0].value, selects(tab)[1].value, noteField(tab).value], ['UMP-1', 'ctx-a', 'wf-a', 'n']);
    assert.equal(startButton(tab).disabled, false);
    refuse = false;
    await click(startButton(tab));
    assert.equal(launchState(tab), 'started');
    assert.equal(server.to('POST launches').length, 2);
  }
});

test('U07.14 409 launch_conflict, a 500 and an answer that is not an outcome show Start unconfirmed with no second POST', async () => {
  const answers = [() => json(409, { error: 'launch_conflict' }), () => json(500, { error: 'internal' }), () => json(200, { kind: 'started' }), () => json(200, { kind: 'started', runId: 'x', runUrl: 'javascript:alert(1)' }), () => json(200, { nothing: true })];
  for (const answer of answers) {
    const server = fakeServer(standardRoutes({ 'POST launches': answer }));
    const tab = await mountTab(server);
    await prepare(tab);
    await click(startButton(tab));
    assert.equal(launchState(tab), 'unconfirmed');
    assert.equal(startButton(tab).disabled, true);
    assert.equal(server.to('POST launches').length, 1);
    assert.equal(tab.host.querySelector('a[href^="javascript"]'), null);
  }
});

test('U07.15 lists load when a draft is staged; a failed list says Rails is offline for that list and keeps the draft', async () => {
  const server = fakeServer(standardRoutes({ 'GET workflows': () => json(503, { error: 'offline' }) }));
  const tab = await mountTab(server);
  assert.equal(server.to('GET contexts').length, 0);
  await send(tab, 'UMP-1');
  assert.equal(server.to('GET contexts').length, 1);
  assert.equal(server.to('GET workflows').length, 1);
  assert.equal(draftKey(tab), 'UMP-1');
  assert.match(panel(tab).textContent ?? '', /Rails is offline: the list of workflows could not be loaded/);
  assert.doesNotMatch(panel(tab).textContent ?? '', /list of contexts could not/);
  assert.equal(selects(tab)[1].disabled, true);
  await changeSelect(selects(tab)[0], 'ctx-a');
  assert.equal(startButton(tab).disabled, true);
  assert.match(text(panel(tab), 'select option:nth-child(2)'), /Orbit — \/work\/orbit — work/);
  assert.equal(text(panel(tab), '[data-testid="context-detail"]'), 'Directory /work/orbit · work');
  await changeSelect(selects(tab)[0], 'ctx-b');
  assert.equal(text(panel(tab), '[data-testid="context-detail"]'), 'Directory /home/me/notes · personal');
});

test('U07.16 the note field holds at most 20 000 characters, and a longer note cannot be started', async () => {
  const server = fakeServer(standardRoutes());
  const tab = await mountTab(server);
  await prepare(tab);
  assert.equal(noteField(tab).getAttribute('maxlength'), '20000');
  assert.match(panel(tab).textContent ?? '', /0 of 20,000 characters at most/);
  tab.dashboard.draft.setNote('x'.repeat(20_001));
  await run(() => {});
  assert.equal(startButton(tab).disabled, true);
  assert.match(panel(tab).textContent ?? '', /note is too long/);
  tab.dashboard.draft.setNote('x'.repeat(20_000));
  await run(() => {});
  assert.equal(startButton(tab).disabled, false);
  await click(startButton(tab));
  assert.equal(bodyOf(server.to('POST launches')[0]).note.length, 20_000);
});

test('U07.17 ticket text is shown as text in the draft too, and a row that left the list cannot be staged', async () => {
  let rows = [ticket(1, { summary: '<img src=x onerror=alert(1)>' }), ticket(2)];
  const server = fakeServer(standardRoutes({ 'POST issues': () => json(200, { items: rows }) }));
  const tab = await mountTab(server);
  await send(tab, 'UMP-1');
  assert.equal(panel(tab).querySelector('img'), null);
  assert.equal(text(panel(tab), '[data-testid="draft-summary"]'), '<img src=x onerror=alert(1)>');
  await click(button(panel(tab), 'Clear'));
  rows = [ticket(2)];
  await click(button(tab.host, 'Refresh'));
  assert.deepEqual(rowKeys(tab.host), ['UMP-2']);
  tab.dashboard.draft.stage(rowId('UMP-1'));
  await run(() => {});
  assert.equal(draftKey(tab), null, 'an ID that is no longer on screen is not staged');
});
