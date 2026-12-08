import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CallResult, OpenCallView, PromptSection, Request } from '../shared/types';
import { splitPromptSections } from '../web/src/format';
import { createFsm } from './fsm';
import type { PromptInput } from './interfaces';

const fsm = createFsm();
const now = '2026-12-07T00:00:00.000Z';
const DIR = '/data/runs/r1/artifacts';

const question = { title: 'Stop the app?', options: ['stop'] };
const ready: CallResult = { state: 'ready', requestId: 'q9', question, outputs: { url: 'http://localhost:9999' }, messageArtifact: '1-run-app.result.md', at: now };
const open: OpenCallView = { id: 'c1', tool: 'run app', input: { platform: 'ios' }, requestId: 'q9', question, outputs: { url: 'http://localhost:9999' }, messageArtifact: '1-run-app.result.md' };
const asked: Request = { id: 'q1', runId: 'r1', stepIndex: 1, stepName: 'Build', to: 'user', title: 'Does it work?', options: ['works', 'broken'], status: 'answered', createdAt: now };
const answer = { option: 'works', text: '', by: 'user', at: now };
const answered: NonNullable<PromptInput['answer']> = { request: { ...asked, answer }, answer, askedAt: { stepIndex: 1, messageArtifact: '1-build.md' } };
const called: NonNullable<PromptInput['result']> = { call: { id: 'c1', tool: 'run app' }, result: ready, how: 'called', askedAt: { stepIndex: 1, stepName: 'Build', messageArtifact: '1-build.md' } };

const every: { [K in PromptSection['kind']]: Extract<PromptSection, { kind: K }> } = {
  project: { kind: 'project', text: 'Monorepo. Use pnpm.', cwd: '/repo' },
  request: { kind: 'request', text: 'Add tools.' },
  task: { kind: 'task', dispatch: 'Build the feature.' },
  previous: { kind: 'previous', stepName: 'Plan', outcome: 'approved', messageArtifact: '0-plan.md' },
  answer: { kind: 'answer', ...answered },
  result: { kind: 'result', ...called },
  tools: {
    kind: 'tools',
    tools: [
      {
        name: 'run app',
        description: 'Starts the app and holds while you test it.',
        inputs: [{ name: 'platform', type: 'enum', default: 'ios', options: ['ios', 'android'], description: 'where to run it' }],
        outputs: [{ name: 'url', description: 'where the app listens' }],
      },
    ],
  },
  calls: { kind: 'calls', calls: [open] },
  askCaller: { kind: 'askCaller' },
  variables: { kind: 'variables', vars: { goal: 'ship it' } },
  artifacts: { kind: 'artifacts', dir: DIR, items: [{ name: '0-plan.md', producedBy: { stepIndex: 0, stepName: 'Plan' }, createdAt: now, bytes: 10 }] },
  protocol: { kind: 'protocol', protocol: { outcomes: ['approved', 'changes'], outcomeRequired: true, artifactsDir: DIR } },
};

test('the prompt view shows every section the Fsm writes under the heading it was written with, in order', () => {
  const sections: PromptSection[] = Object.values(every);
  const headings = sections.map((s) => fsm.renderPrompt({ sections: [s] }).split('\n')[0]);
  for (const h of headings) assert.match(h, /^# \S/, 'each section starts with its heading');

  const view = splitPromptSections(fsm.renderPrompt({ sections }));
  assert.deepEqual(view.map((s) => `# ${s.heading}`), headings);
});

test('a resumed continuation is shown from its first section: the call result or the answer', () => {
  const resumed = (extra: Partial<PromptInput>) =>
    splitPromptSections(
      fsm.renderPrompt(
        fsm.composePrompt({
          step: { id: 'a', name: 'Build', kind: 'agent', model: 'opus', dispatch: 'Build it.', script: '', position: { x: 0, y: 0 } },
          project: { text: '', cwd: '/repo' },
          request: '',
          context: { vars: { cwd: '/repo' }, artifacts: [] },
          protocol: { outcomes: [], outcomeRequired: false, artifactsDir: DIR },
          resumed: true,
          calls: [open],
          ...extra,
        }),
      ),
    ).map((s) => s.heading);

  assert.deepEqual(resumed({ result: called }), ['Call result', 'Open calls', 'How to finish']);
  assert.deepEqual(resumed({ answer: answered }), ['Answer', 'Open calls', 'How to finish']);
});
