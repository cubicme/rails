import type { TokenUsage } from '../../../shared/broker';
import { LIST_PRICE_NOTE, formatTokens, formatUsd } from '../format';

/**
 * Tokens in few characters and, when known, their list-price cost: "1.2M in / 30k out · ≈ $1.23".
 * The element around it carries the exact counts on hover (tokensTitle).
 */
export function TokensCost({ tokens, usd }: { tokens: TokenUsage; usd: number | undefined }) {
  return (
    <>
      {formatTokens(tokens)}
      {usd !== undefined && <span title={LIST_PRICE_NOTE}>{` · ${formatUsd(usd)}`}</span>}
    </>
  );
}
