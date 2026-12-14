import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Request } from '../shared/types';
import { decisionBrief } from '../shared/decisionBrief';
import { reviewResponse, reviewUrl, type ReviewInbox } from './plannotator';

test('a review link opens this message and its plan beside its decisions and falls back to its brief', () => {
  const request: Request = { id: 'r', runId: 'run', stepIndex: 7, stepName: 'Plan', to: 'user',
    title: 'Decide', status: 'open', createdAt: '', options: [], review: { threadId: 'thread', messageId: 'ask' } };
  const ask = { id: 'ask', author: { kind: 'agent' }, body: '', reply_to: null, attachments: [
    { id: 'brief', name: 'Decision.md', kind: 'markdown' },
    { id: 'plan', name: 'Step-7-plan.md', kind: 'markdown' },
  ] };
  const later = { ...ask, id: 'second', attachments: [{ id: 'other-plan', name: 'Step-7-plan.md', kind: 'markdown' }] };
  const messages = [later, ask];
  const link = () => new URL(reviewUrl('http://localhost:59712/#thread=thread', request, messages));
  assert.equal(link().hash, '#thread=thread&msg=ask&file=plan&view=side');
  ask.attachments.pop();
  assert.equal(link().hash, '#thread=thread&msg=ask&file=brief&view=side');
  ask.attachments.pop();
  assert.equal(link().hash, '#thread=thread&msg=ask');
  messages.pop();
  assert.equal(link().hash, '#thread=thread');
  assert.throws(() => reviewUrl('https://example.com', request, messages), /local Inbox/);
});

test('the clean brief hides the reporting footer and keeps examples and prose', () => {
  const prose = '# Decisions\n\n```text\nASK: example\n```\n\n**Recommended**';
  assert.equal(decisionBrief(prose + '\n\nVARS: {\n  "plan": "plan.md"\n}\nASK: choose'), prose);
  assert.equal(decisionBrief('ASK: on its own as an example\n\nMore prose'), 'ASK: on its own as an example\n\nMore prose');
  assert.equal(decisionBrief('ASK: choose'), '');
});

test('grouped questions wait for every sent answer and preserve notes from separate sends', () => {
  const request: Request = { id: 'r', runId: 'run', stepIndex: 1, stepName: 'Review', to: 'user',
    title: 'Plan', status: 'open', createdAt: '', options: [], review: { messageId: 'ask' },
    questions: [{ title: 'Direction', options: ['LTR', 'RTL'] }, { title: 'Explain', options: [] }] };
  const question = { kind: 'text', key: 'q', state: 'sent', choices: [], sent_reply_id: 'first',
    answer: { selected: [], text: 'Keep the direction' } };
  const second = { ...question, state: 'open', sent_reply_id: 'second' };
  const messages: Awaited<ReturnType<ReviewInbox['read']>> = [
    { id: 'ask', author: { kind: 'agent' }, reply_to: null, body: '', questions: [question, second] },
    { id: 'first', author: { kind: 'person' }, reply_to: 'ask', body: 'Keep the direction' },
  ];
  assert.equal(reviewResponse(request, messages), undefined);
  second.state = 'sent';
  assert.equal(reviewResponse(request, messages), undefined);
  messages.push({ id: 'second', author: { kind: 'person' }, reply_to: 'ask', body: 'Section 3: left to right.' });
  assert.deepEqual(reviewResponse(request, messages), { text: 'Keep the direction\n\nSection 3: left to right.' });
});

test('an Other reply to a choice question answers with its text, or picks the step\'s own Other option', () => {
  const request: Request = { id: 'r', runId: 'run', stepIndex: 27, stepName: 'Implementer', to: 'user',
    title: 'How should the findings be fixed?', status: 'open', createdAt: '', review: { messageId: 'ask' },
    options: ['A: redesign', 'B: patch', 'C: leave as is'] };
  const body = 'Answered 1 question.\n\n## Answers to your questions\n\n1 of 1 question answered.\n\n' +
    '### Q1. How should the findings be fixed? (line 8)\nAnswer: Other:\n> Drop the device list.';
  const question = { kind: 'single', key: 'q', state: 'sent', sent_reply_id: 'reply',
    choices: request.options.map((label) => ({ label })), answer: { selected: [], other: 'Drop the device list.' } };
  const messages: Awaited<ReturnType<ReviewInbox['read']>> = [
    { id: 'ask', author: { kind: 'agent' }, reply_to: null, body: '', questions: [question] },
    { id: 'reply', author: { kind: 'person' }, reply_to: 'ask', body },
  ];
  assert.deepEqual(reviewResponse(request, messages), { text: body });

  const withOther = { ...request, options: ['A: redesign', 'Other (describe)'] };
  question.choices = withOther.options.map((label) => ({ label }));
  assert.deepEqual(reviewResponse(withOther, messages), { option: 'Other (describe)', text: body });

  question.answer = { selected: [], other: '  ' };
  assert.throws(() => reviewResponse(request, messages), /requires one of the offered choices/);
});

test('Q7.S, U3.4: a quota reply needs one pick among the exact offered labels in order; anything else is an error, never a choice', () => {
  const request: Request = { id: 'q', runId: 'run', stepIndex: 4, stepName: 'Settle design', to: 'user', purpose: 'quota',
    title: 'Settle design used 33 minutes on fable with claude-work. Wait, switch or stop?', status: 'open', createdAt: '',
    review: { messageId: 'ask' }, options: ['Wait', 'Switch now', 'Stop'] };
  const stock = (label: string) => 'Answered 1 question.\n\n## Answers to your questions\n\n1 of 1 question answered.\n\n' +
    `### Q1. ${request.title}\nAnswer: ${label}`;
  const thread = (answer: { selected: string[]; other?: string; skipped?: boolean }, opts: { labels?: string[]; author?: string; body?: string } = {}) => [
    { id: 'ask', author: { kind: 'agent' }, reply_to: null, body: '', questions: [{ kind: 'single', key: 'q1', state: 'sent', sent_reply_id: 'reply',
      choices: (opts.labels ?? request.options).map((label) => ({ label })), answer }] },
    { id: 'reply', author: { kind: opts.author ?? 'person' }, reply_to: 'ask', body: opts.body ?? stock(answer.selected[0] ?? '') },
  ];
  assert.deepEqual(reviewResponse(request, thread({ selected: ['Stop'] })), { option: 'Stop', text: '' });
  const noted = `${stock('Wait')}\n\nThe reset is soon.`;
  assert.deepEqual(reviewResponse(request, thread({ selected: ['Wait'] }, { body: noted })), { option: 'Wait', text: noted }, 'a note stays with the decision');
  const refused = /Choose exactly one of Wait, Switch now, Stop/;
  assert.throws(() => reviewResponse(request, thread({ selected: ['Stop'] }, { labels: ['Stop', 'Wait', 'Switch now'] })), refused, 'labels in another order');
  assert.throws(() => reviewResponse(request, thread({ selected: ['Stop'] }, { labels: ['Wait', 'Switch', 'Stop'] })), refused, 'a renamed label');
  assert.throws(() => reviewResponse(request, thread({ selected: ['Stop', 'Wait'] })), refused, 'two picks');
  assert.throws(() => reviewResponse(request, thread({ selected: [] })), refused, 'no pick');
  assert.throws(() => reviewResponse(request, thread({ selected: [], other: 'stop it all' })), refused, 'Other');
  assert.throws(() => reviewResponse(request, thread({ selected: ['Stop'], skipped: true })), /skipped/);
  assert.equal(reviewResponse(request, thread({ selected: ['Stop'] }, { author: 'agent' })), undefined, "only the person's reply answers");
});
