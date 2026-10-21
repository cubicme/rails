// Run with: node --import tsx --test web/src/dispatch.test.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Context } from '../../shared/types';
import { contextToStart, dispatchedContextId, dispatchPath } from './dispatch';

const ctx = (id: string): Context => ({ id, name: id, cwd: `/work/${id}`, text: '', createdAt: '', updatedAt: '' });

test('dispatchPath leads to the Runs tab with the context in the query', () => {
  assert.equal(dispatchPath('c1'), '/runs?context=c1');
  assert.equal(dispatchPath('a b&c'), '/runs?context=a%20b%26c');
});

test('dispatchedContextId reads the context back, or nothing without one', () => {
  assert.equal(dispatchedContextId(new URLSearchParams('context=a%20b%26c')), 'a b&c');
  assert.equal(dispatchedContextId(new URLSearchParams('')), undefined);
  assert.equal(dispatchedContextId(new URLSearchParams('context=')), undefined);
});

test('contextToStart picks the dispatched context, else the first, else none', () => {
  assert.equal(contextToStart([ctx('a'), ctx('b')], 'b'), 'b');
  assert.equal(contextToStart([ctx('a'), ctx('b')], 'gone'), 'a', 'a deleted context falls back to the first');
  assert.equal(contextToStart([ctx('a'), ctx('b')]), 'a');
  assert.equal(contextToStart([], 'b'), '');
});
