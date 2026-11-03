import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ModelPrice } from './broker';
import { costUsd, countedTokens, sumTokens } from './cost';

const FABLE: ModelPrice = { input: 10, cached: 0.25, cacheWrite: 20, output: 50 };

describe('sumTokens', () => {
  it('adds every count and keeps a part only when some entry has it', () => {
    assert.deepEqual(sumTokens([{ input: 100, output: 5 }, { input: 50, output: 1, cached: 40 }]), {
      input: 150,
      output: 6,
      cached: 40,
    });
    assert.deepEqual(sumTokens([]), { input: 0, output: 0 });
  });
});

describe('costUsd', () => {
  it('prices the fresh input, the cache reads, the cache writes and the output at their own rates', () => {
    // 1M input of which 600k read from cache and 100k written: 300k fresh.
    const usd = costUsd({ input: 1_000_000, output: 10_000, cached: 600_000, cacheWrite: 100_000 }, FABLE);
    assert.equal(usd, 0.3 * 10 + 0.6 * 0.25 + 0.1 * 20 + 0.01 * 50);
  });
  it('prices all input as fresh when the cache parts are unknown', () => {
    assert.equal(costUsd({ input: 1_000_000, output: 0 }, FABLE), 10);
  });
});

describe('countedTokens', () => {
  it('sums the succeeded attempts that have counts and leaves failed ones out', () => {
    const attempts = [
      { status: 'succeeded', tokens: { input: 10, output: 1 } },
      { status: 'failed', tokens: { input: 1000, output: 100 } },
      { status: 'succeeded' },
      { status: 'succeeded', tokens: { input: 5, output: 2, cached: 3 } },
    ];
    assert.deepEqual(countedTokens(attempts), { input: 15, output: 3, cached: 3 });
  });
  it('is undefined when no attempt counts', () => {
    assert.equal(countedTokens([{ status: 'failed', tokens: { input: 1, output: 1 } }]), undefined);
  });
});
