import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { ModelPrice } from './broker';
import { costUsd, countedByModel, countedTokens, counts, priceLookup, pricedUsd, sumTokens, totalOf } from './cost';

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

describe('countedByModel', () => {
  it('groups the counted attempts by model in first-seen order and skips what has no model', () => {
    const lines = countedByModel(
      [
        { status: 'succeeded', tokens: { input: 10, output: 1 }, runner: { model: 'fable' } },
        { status: 'failed', tokens: { input: 99, output: 9 }, runner: { model: 'fable' } },
        { status: 'succeeded', tokens: { input: 5, output: 2 }, runner: { model: 'opus' } },
        { status: 'succeeded', tokens: { input: 20, output: 3, cached: 4 }, runner: { model: 'fable' } },
        { status: 'succeeded', tokens: { input: 7, output: 7 } },
      ],
      (a) => a.runner?.model,
    );
    assert.deepEqual(lines, [
      { model: 'fable', attempts: 2, tokens: { input: 30, output: 4, cached: 4 } },
      { model: 'opus', attempts: 1, tokens: { input: 5, output: 2 } },
    ]);
    assert.deepEqual(totalOf(lines), { attempts: 3, tokens: { input: 35, output: 6, cached: 4 } });
  });
  it('counts a succeeded attempt with counts and nothing else', () => {
    assert.equal(counts({ status: 'succeeded', tokens: { input: 0, output: 0 } }), true);
    assert.equal(counts({ status: 'succeeded' }), false);
    assert.equal(counts({ status: 'cancelled', tokens: { input: 1, output: 1 } }), false);
  });
});

describe('pricedUsd', () => {
  const lines = [
    { model: 'fable', attempts: 1, tokens: { input: 1_000_000, output: 0 } },
    { model: 'opus', attempts: 1, tokens: { input: 0, output: 1_000_000 } },
  ];
  it('adds each line at its own price from the catalog', () => {
    const priceOf = priceLookup([
      { id: 'fable', price: FABLE },
      { id: 'opus', price: { input: 4, cached: 0.2, cacheWrite: 8, output: 20 } },
    ]);
    assert.equal(pricedUsd(lines, priceOf), 30);
  });
  it('has no answer when a line is on a model without a price, or there is no catalog yet', () => {
    assert.equal(pricedUsd(lines, priceLookup([{ id: 'fable', price: FABLE }, { id: 'opus' }])), undefined);
    assert.equal(pricedUsd(lines, priceLookup(undefined)), undefined);
    assert.equal(pricedUsd([], priceLookup(undefined)), 0);
  });
});
