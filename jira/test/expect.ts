// Assertions shared by the test files.

import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { Failure, type FailureCode, type Operation } from '../src/domain';

/** A rejection check for assert.rejects: a Failure with exactly this operation, code and delay. */
export const failure = (operation: Operation, code: FailureCode, retryAfterSeconds?: number) => (err: unknown) => {
  assert.ok(err instanceof Failure, `a Failure, got ${inspect(err)}`);
  assert.deepEqual([err.operation, err.code, err.retryAfterSeconds], [operation, code, retryAfterSeconds]);
  return true;
};

export const aborted = (err: unknown) => (err as Error).name === 'AbortError';
