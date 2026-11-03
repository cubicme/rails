// Cost lines: the counted attempts of a period, per account or per model, at today's prices. Pure.

import type { CostLine, ModelPrice, TokenUsage } from '../../shared/broker';
import { countedByModel, groupBy, pricedUsd, totalOf } from '../../shared/cost';

/** What a cost line needs of an attempt: where it ran and how it ended. */
export interface CountedRecord {
  account: string;
  model: string;
  status: string;
  tokens?: TokenUsage;
}

/**
 * One line per key that counted something. Catalog order first; a key that left broker.json comes
 * after, labelled by itself. `usd` is left out when a model in the line has no price.
 */
export function costLines(
  known: { id: string; label: string }[],
  records: CountedRecord[],
  keyOf: (record: CountedRecord) => string,
  priceOf: (model: string) => ModelPrice | undefined,
): CostLine[] {
  const labels = new Map(known.map((e) => [e.id, e.label]));
  const groups = groupBy(records, keyOf);
  const order = [...labels.keys(), ...[...groups.keys()].filter((id) => !labels.has(id))];
  return order.flatMap((id) => {
    const lines = countedByModel(groups.get(id) ?? [], (r) => r.model);
    if (lines.length === 0) return [];
    const usd = pricedUsd(lines, priceOf);
    return [{ id, label: labels.get(id) ?? id, ...totalOf(lines), ...(usd !== undefined ? { usd } : {}) }];
  });
}
