import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Request } from '../shared/types';
import { decisionBrief } from '../shared/decisionBrief';
import { reviewResponse, type ReviewInbox } from './plannotator';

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
