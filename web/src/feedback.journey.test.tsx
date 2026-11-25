import './testing/dom';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { button, click, mountApp, waitFor } from './testing/app';
import { serveFakeApi } from './testing/fakeApi';

test('the Inbox renders a decision brief, links to its saved review, and can show the exact raw message', async (t) => {
  const text = '## Waveform\n\n1. **Seek direction**\n\nVARS: {"plan":"plan.md"}\nASK: Accept?';
  serveFakeApi({
    'GET /api/requests': () => [{
      request: { id: 'q', runId: 'r', stepIndex: 7, stepName: 'Plan', to: 'user', title: 'Accept?',
        options: [], status: 'open', createdAt: '2026-11-25T08:00:00Z', review: { threadId: 'thread' } },
      workflowName: 'Multi plan', contextName: 'Orbit', runStatus: 'waiting', messageArtifact: '7-plan.md',
    }],
    'GET /api/runs/r/artifacts/7-plan.md': () => text,
  });
  const app = await mountApp('/inbox');
  t.after(() => app.unmount());
  const brief = await waitFor(() => document.querySelector('.request-message .markdown'), 'the decision brief');
  assert.equal(brief.querySelector('h2')?.textContent, 'Waveform');
  assert.equal(brief.querySelector('li strong')?.textContent, 'Seek direction');
  assert.doesNotMatch(brief.textContent ?? '', /ASK:|VARS:/);
  const link = document.querySelector('.request-title a.review-link.primary[href="/api/runs/r/requests/q/review"]');
  assert.equal(link?.textContent, 'Review and comment');
  await click(button('Raw')!);
  assert.equal(document.querySelector('.request-message pre')?.textContent, text);
});
