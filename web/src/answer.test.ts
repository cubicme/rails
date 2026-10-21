// Run with: TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx --test web/src/answer.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Request, Run } from '../../shared/types';
import { answerInput, answerProblem, openRequest } from './answer';

const choice = { options: ['works', 'broken'] };
const free = { options: [] };

test('with options, an answer must choose one of them; the text is optional', () => {
  assert.equal(answerProblem(choice, undefined, 'it crashed'), 'Choose one of: works, broken.');
  assert.equal(answerProblem(choice, '', ''), 'Choose one of: works, broken.');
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
  assert.deepEqual(answerInput(free, 'stale', ' as is '), { text: ' as is ' });
});

test("a run's open request is the open one on run.requests, only while it waits", () => {
  const request = (id: string, status: Request['status']): Request => ({
    id, runId: 'r', stepIndex: 0, stepName: 'Test', to: 'user', title: id, options: [], status, createdAt: '',
  });
  const run = { status: 'waiting', requests: [request('a', 'answered'), request('b', 'open')] } as Pick<Run, 'status' | 'requests'>;
  assert.equal(openRequest(run)?.id, 'b');
  assert.equal(openRequest({ ...run, status: 'cancelled' }), undefined);
  assert.equal(openRequest({ status: 'waiting', requests: [] }), undefined);
});
