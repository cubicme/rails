import '../testing/dom';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import type { RequestSummary } from '../../../shared/api';
import type { Request } from '../../../shared/types';
import { mountApp, waitFor, type MountedApp } from '../testing/app';
import { serveFakeApi } from '../testing/fakeApi';

const at = '2026-12-07T08:00:00.000Z';

function asking(id: string, runId: string, title: string): Request {
  return { id, runId, stepIndex: 0, stepName: 'Start app', to: 'user', title, options: [], status: 'open', createdAt: at };
}

let app: MountedApp | undefined;
afterEach(() => {
  app?.unmount();
  app = undefined;
});

async function openInbox(summaries: RequestSummary[]): Promise<HTMLElement[]> {
  serveFakeApi({ 'GET /api/requests': () => summaries });
  app = await mountApp('/inbox');
  await waitFor(() => document.querySelectorAll('.request').length === summaries.length, 'the requests');
  return [...document.querySelectorAll<HTMLElement>('.request')];
}

function runFact(request: HTMLElement): { text: string; links: string[] } {
  const dd = [...request.querySelectorAll('dt')].find((dt) => dt.textContent === 'Run')!.nextElementSibling!;
  return { text: dd.textContent ?? '', links: [...dd.querySelectorAll('a')].map((a) => `${a.textContent} -> ${a.getAttribute('href')}`) };
}

test("a tool's request shows the run a person started, then the tool's run, each linked", async () => {
  const [request] = await openInbox([
    {
      request: asking('q1', 'child-1', 'Which port?'),
      workflowName: 'run app',
      contextName: 'Orbit',
      runStatus: 'waiting',
      topRun: { id: 'top-1', workflowName: 'pstack - feature' },
    },
  ]);
  assert.deepEqual(runFact(request), {
    text: 'pstack - feature / run app waiting',
    links: ['pstack - feature -> /runs/top-1', 'run app -> /runs/child-1'],
  });
});

test('a request of a run a person started shows that run alone', async () => {
  const [request] = await openInbox([
    { request: asking('q2', 'r1', 'Accept the plan?'), workflowName: 'pstack - feature', contextName: 'Orbit', runStatus: 'waiting' },
  ]);
  assert.deepEqual(runFact(request), { text: 'pstack - feature waiting', links: ['pstack - feature -> /runs/r1'] });
});
