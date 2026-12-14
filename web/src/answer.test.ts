// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/answer.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Request, Run } from '../../shared/types';
import { answerInput, answerProblem, openRequests } from './answer';

const choice = { options: ['works', 'broken'] };
const free = { options: [] };

test('with options, a chosen option makes the text optional; without one the text is the answer', () => {
  assert.equal(answerProblem(choice, undefined, 'it crashed'), undefined);
  assert.equal(answerProblem(choice, '', ''), 'Choose one of: works, broken, or write your own answer.');
  assert.equal(answerProblem(choice, undefined, '  \n'), 'Choose one of: works, broken, or write your own answer.');
  assert.equal(answerProblem(choice, 'maybe', ''), '"maybe" is not one of: works, broken.');
  assert.equal(answerProblem(choice, 'works', ''), undefined);
  assert.equal(answerProblem(choice, ' BROKEN ', 'login fails'), undefined);
});

test('without options, an answer needs non-blank text and no option', () => {
  assert.equal(answerProblem(free, undefined, ''), 'Write an answer.');
  assert.equal(answerProblem(free, undefined, '  \n '), 'Write an answer.');
  assert.equal(answerProblem(free, 'works', 'yes'), 'This request offers no options; write an answer.');
  assert.equal(answerProblem(free, undefined, 'use the staging key'), undefined);
});

test('the body sent carries the option only when the request offers options, and the text as written', () => {
  assert.deepEqual(answerInput(choice, 'broken', ''), { option: 'broken', text: '' });
  assert.deepEqual(answerInput(choice, undefined, 'my own'), { text: 'my own' });
  assert.deepEqual(answerInput(free, 'stale', ' as is '), { text: ' as is ' });
});

test("a run's open requests are every open one on run.requests, oldest first, whatever the run's status", () => {
  const request = (id: string, status: Request['status']): Request => ({
    id, runId: 'r', stepIndex: 0, stepName: 'Test', to: 'user', title: id, options: [], status, createdAt: '',
  });
  const run: Pick<Run, 'requests'> = { requests: [request('a', 'answered'), request('b', 'open'), request('c', 'cancelled'), request('d', 'open')] };
  assert.deepEqual(openRequests(run).map((r) => r.id), ['b', 'd']);
  assert.deepEqual(openRequests({ requests: [] }), []);
});

test('a quota question needs exactly one of its options; text alone, even an option name, is no answer', () => {
  const quota = { options: ['Wait', 'Switch now', 'Stop'], purpose: 'quota' as const };
  const choose = 'Choose one of: Wait, Switch now, Stop.';
  assert.equal(answerProblem(quota, undefined, ''), choose);
  assert.equal(answerProblem(quota, undefined, 'Stop'), choose);
  assert.equal(answerProblem(quota, 'later', ''), choose);
  assert.equal(answerProblem(quota, 'Wait', ''), undefined);
  assert.equal(answerProblem(quota, 'switch now', 'on the personal login'), undefined);
  assert.deepEqual(answerInput(quota, 'Stop', 'not today'), { option: 'Stop', text: 'not today' });
});
