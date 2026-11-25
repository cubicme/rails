import './testing/dom';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { button, click, mountApp, waitFor } from './testing/app';
import { serveFakeApi } from './testing/fakeApi';

test('the Inbox opens the Plannotator review first and renders the brief on demand in Rails', async (t) => {
  const text = '## Waveform\n\n1. **Seek direction**\n\nVARS: {"plan":"plan.md"}\nASK: Accept?';
  const api = serveFakeApi({
    'GET /api/requests': () => [{
      request: { id: 'q', runId: 'r', stepIndex: 7, stepName: 'Plan', to: 'user', title: 'Accept?',
        document: 'plan.md', options: [], questions: [{ title: 'Direction?', options: [] }, { title: 'Colour?', options: [] }],
        status: 'open', createdAt: '2026-11-25T08:00:00Z', review: { threadId: 'thread' } },
      workflowName: 'Multi plan', contextName: 'Orbit', runStatus: 'waiting', messageArtifact: '7-plan.md',
    }],
    'GET /api/runs/r/artifacts/7-plan.md': () => text,
  });
  const app = await mountApp('/inbox');
  t.after(() => app.unmount());
  const link = await waitFor(() => document.querySelector('.request-title a.review-link.primary'), 'Plannotator link');
  assert.equal(link.textContent, 'Open plan.md and 2 decisions in Plannotator');
  assert.equal(link.getAttribute('href'), '/api/runs/r/requests/q/review');
  assert.equal(document.querySelector('.request-message'), null);
  assert.ok(document.querySelector('.answer-form')?.closest('[hidden]'));
  assert.equal(api.bodiesSentTo('GET /api/runs/r/artifacts/7-plan.md').length, 0);
  await click(button('Answer in Rails')!);
  assert.equal(document.querySelector('.answer-form')?.closest('[hidden]'), null);
  const brief = await waitFor(() => document.querySelector('.request-message .markdown'), 'the decision brief');
  assert.equal(brief.querySelector('h2')?.textContent, 'Waveform');
  assert.equal(brief.querySelector('li strong')?.textContent, 'Seek direction');
  assert.doesNotMatch(brief.textContent ?? '', /ASK:|VARS:/);
  await click(button('Raw')!);
  assert.equal(document.querySelector('.request-message pre')?.textContent, text);
});
