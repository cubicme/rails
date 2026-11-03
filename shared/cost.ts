// Token sums and list-price costs. Pure: no I/O. Tokens are stored; money is computed here, every
// time, from the prices the broker's catalog carries today (broker.json). Used by the broker (costs per
// account and model), the server (run summaries) and the web (history, run page, runs table, sidebar).

import type { ModelPrice, ModelTokens, TokenUsage } from './broker';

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

/** An attempt as a step record or a broker report sees it. */
export interface CountedAttempt {
  status: string;
  tokens?: TokenUsage;
}

/** The one rule of what counts: a succeeded attempt that has counts. */
export function counts(attempt: CountedAttempt): attempt is CountedAttempt & { tokens: TokenUsage } {
  return attempt.status === 'succeeded' && attempt.tokens !== undefined;
}

/** The tokens that count, summed. Undefined when no attempt counts. */
export function countedTokens(attempts: Iterable<CountedAttempt>): TokenUsage | undefined {
  const counted = [...attempts].filter(counts).map((a) => a.tokens);
  return counted.length === 0 ? undefined : sumTokens(counted);
}

/** `items` grouped by `keyOf`, in the order the keys first appear. */
export function groupBy<T>(items: Iterable<T>, keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

/** The counted attempts per model, in the order the models first appear. An attempt without a model counts nowhere. */
export function countedByModel<T extends CountedAttempt>(attempts: Iterable<T>, modelOf: (attempt: T) => string | undefined): ModelTokens[] {
  const counted = [...attempts].filter((a) => counts(a) && modelOf(a) !== undefined);
  return [...groupBy(counted, (a) => modelOf(a) as string)].map(([model, list]) => ({
    model,
    attempts: list.length,
    tokens: sumTokens(list.map((a) => a.tokens as TokenUsage)),
  }));
}

/** The lines folded into one: how many attempts and their tokens together. */
export function totalOf(lines: Iterable<ModelTokens>): { attempts: number; tokens: TokenUsage } {
  const list = [...lines];
  return { attempts: list.reduce((n, l) => n + l.attempts, 0), tokens: sumTokens(list.map((l) => l.tokens)) };
}

/** Today's price of a model, from the catalog's models. Every model is unpriced while there is no catalog. */
export function priceLookup(models: Iterable<{ id: string; price?: ModelPrice }> | undefined): (model: string) => ModelPrice | undefined {
  const prices = new Map([...(models ?? [])].map((m) => [m.id, m.price]));
  return (model) => prices.get(model);
}

/** The list price of the lines, each at its model's price today. Undefined when a model has no price. */
export function pricedUsd(lines: Iterable<ModelTokens>, priceOf: (model: string) => ModelPrice | undefined): number | undefined {
  let usd = 0;
  for (const line of lines) {
    const price = priceOf(line.model);
    if (!price) return undefined;
    usd += costUsd(line.tokens, price);
  }
  return usd;
}
