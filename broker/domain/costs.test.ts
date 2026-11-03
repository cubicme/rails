import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { priceLookup } from '../../shared/cost';
import { costLines } from './costs';

const KNOWN = [
  { id: 'claude-work', label: 'Claude (work)' },
  { id: 'chatgpt', label: 'ChatGPT' },
];
const priceOf = priceLookup([{ id: 'fable', price: { input: 10, cached: 0.25, cacheWrite: 20, output: 50 } }, { id: 'gpt-6-luna' }]);

describe('costLines', () => {
  it('lists the keys that counted in catalog order, an unknown key after them labelled by itself, and no usd for an unpriced model', () => {
    const lines = costLines(
      KNOWN,
      [
        { account: 'chatgpt', model: 'gpt-6-luna', status: 'succeeded', tokens: { input: 1000, output: 10 } },
        { account: 'old-login', model: 'fable', status: 'succeeded', tokens: { input: 1_000_000, output: 0 } },
        { account: 'claude-work', model: 'fable', status: 'failed', tokens: { input: 5, output: 5 } },
        { account: 'claude-work', model: 'fable', status: 'succeeded', tokens: { input: 0, output: 1_000_000 } },
      ],
      (r) => r.account,
      priceOf,
    );
    assert.deepEqual(lines, [
      { id: 'claude-work', label: 'Claude (work)', attempts: 1, tokens: { input: 0, output: 1_000_000 }, usd: 50 },
      { id: 'chatgpt', label: 'ChatGPT', attempts: 1, tokens: { input: 1000, output: 10 } },
      { id: 'old-login', label: 'old-login', attempts: 1, tokens: { input: 1_000_000, output: 0 }, usd: 10 },
    ]);
  });
});
