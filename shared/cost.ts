// Token sums and list-price costs. Pure: no I/O. Tokens are stored; money is computed here, every
// time, from the prices the broker's catalog carries today (broker.json). Used by the broker (costs per
// account and model), the server (run summaries) and the web (history, run page, runs table, sidebar).

import type { ModelPrice, TokenUsage } from './broker';

const MILLION = 1_000_000;

/** The sum of the counts. A part (`cached`, `cacheWrite`) is present when any entry has it. */
export function sumTokens(list: Iterable<TokenUsage>): TokenUsage {
  const total: TokenUsage = { input: 0, output: 0 };
  for (const t of list) {
    total.input += t.input;
    total.output += t.output;
    if (t.cached !== undefined) total.cached = (total.cached ?? 0) + t.cached;
    if (t.cacheWrite !== undefined) total.cacheWrite = (total.cacheWrite ?? 0) + t.cacheWrite;
  }
  return total;
}

/**
 * The list price of the tokens: the fresh part of input (input minus cache reads and writes) at
 * `input`, cache reads at `cached`, cache writes at `cacheWrite`, output at `output`, all per million.
 */
export function costUsd(tokens: TokenUsage, price: ModelPrice): number {
  const cached = tokens.cached ?? 0;
  const cacheWrite = tokens.cacheWrite ?? 0;
  const fresh = Math.max(0, tokens.input - cached - cacheWrite);
  return (fresh * price.input + cached * price.cached + cacheWrite * price.cacheWrite + tokens.output * price.output) / MILLION;
}

/** An attempt as a step record or a broker report sees it: only succeeded ones count. */
export interface CountedAttempt {
  status: string;
  tokens?: TokenUsage;
}

/** The tokens that count: the succeeded attempts that have counts. Undefined when none. */
export function countedTokens(attempts: Iterable<CountedAttempt>): TokenUsage | undefined {
  const counted: TokenUsage[] = [];
  for (const a of attempts) if (a.status === 'succeeded' && a.tokens !== undefined) counted.push(a.tokens);
  return counted.length === 0 ? undefined : sumTokens(counted);
}
