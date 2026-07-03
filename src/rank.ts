import type { BridgeQuote, QuoteResult } from "./types.js";
import type { RankPolicy } from "./config.js";

// Ranking uses native Number arithmetic on USD. All candidates move value to the
// same Stellar recipient, so the fair basis for comparison is the NET USD the
// recipient ends up with: gross output USD minus separately-paid gas USD.
//
//   netUsd = amountOutUsd - (gasFeeUsd ?? 0)
//
// Why this and not raw amountOut: bridges report output differently. A pool
// bridge (Allbridge) already nets its pool fee into amountOut but charges gas on
// top; an ITS bridge (Axelar) returns 1:1 token output and charges gas entirely
// separately. Comparing raw amountOut would flatter the bridge whose gas is not
// yet subtracted. Netting gas into USD puts every bridge on one axis.
//
// Unknown cost is never masked as free: a quote that cannot state a USD output
// (amountOutUsd null) is not credited a net and is ordered AFTER every quote that
// can. A bridge whose gas USD is genuinely zero/none (e.g. a deposit-address
// quote that bakes all fees into amountOut) reports gasFeeUsd null while still
// stating amountOutUsd, so it is scored at its stated output.
//
// (Deliberately no decimal.js: float64 is far beyond what ordering USD amounts
// needs, and its export shape resolves inconsistently across TS module modes.)

export interface RankedQuote {
  quote: BridgeQuote;
  /** Net USD delivered to recipient (output USD minus gas USD), or null if not USD-priceable. */
  netUsd: number | null;
  /** Sort score: net USD minus any finality penalty; null when not USD-priceable. */
  score: number | null;
  /** Why a quote was gated out, if it was. */
  gatedReason?: string;
  /** Position in the ranking (1 = best). Gated quotes get rank null. */
  rank: number | null;
}

export interface RankingResult {
  /** Quotes that priced, sorted best-first; gated quotes appended with rank null. */
  ranked: RankedQuote[];
  /** Adapters that returned no route, with their reasons. */
  noQuotes: { bridge: string; reason: string }[];
  /** Auto-selected optimal bridge (the rank-1 quote), or null if none priced. */
  winner: BridgeQuote | null;
}

/**
 * Rank quotes for a single (src, dst, amount) request by net USD delivered.
 *
 *   netUsd = amountOutUsd - (gasFeeUsd ?? 0)
 *   score  = netUsd - etaMinutes * timePenaltyPerMinute   (penalty in USD/min)
 *
 * A quote is gated out only when the bridge exposes depth and the output exceeds
 * depth * headroom (or the adapter already flagged liquidityOk = false).
 */
export function rankQuotes(results: QuoteResult[], policy: RankPolicy): RankingResult {
  const noQuotes: { bridge: string; reason: string }[] = [];
  const priced: BridgeQuote[] = [];

  for (const r of results) {
    if (r.ok) priced.push(r);
    else noQuotes.push({ bridge: r.bridge, reason: r.reason });
  }

  const scored: RankedQuote[] = priced.map((q) => {
    const outUsd = q.amountOutUsd;
    const netUsd = outUsd === null ? null : outUsd - (q.gasFeeUsd ?? 0);

    let penalty = 0;
    if (netUsd !== null && q.etaSeconds !== null && policy.timePenaltyPerMinute > 0) {
      penalty = (q.etaSeconds / 60) * policy.timePenaltyPerMinute;
    }
    const score = netUsd === null ? null : netUsd - penalty;

    let gatedReason: string | undefined;
    if (!q.liquidityOk) {
      gatedReason = "liquidity gate (adapter)";
    } else if (q.liquidityUsd !== null && q.amountOutUsd !== null) {
      const depth = q.liquidityUsd * policy.liquidityHeadroom;
      if (q.amountOutUsd > depth) {
        gatedReason = `output $${q.amountOutUsd} exceeds depth $${q.liquidityUsd}`;
      }
    }

    return { quote: q, netUsd, score, gatedReason, rank: null };
  });

  const eligible = scored.filter((s) => !s.gatedReason);
  const gated = scored.filter((s) => s.gatedReason);

  eligible.sort(compareRanked);
  eligible.forEach((s, i) => (s.rank = i + 1));

  return {
    ranked: [...eligible, ...gated],
    noQuotes,
    winner: eligible.length > 0 ? eligible[0]!.quote : null,
  };
}

// Order: USD-priced quotes first (higher net USD wins); quotes with no USD
// valuation last. Ties break on more output tokens, then faster finality.
function compareRanked(a: RankedQuote, b: RankedQuote): number {
  const as = a.score;
  const bs = b.score;
  if (as !== null && bs !== null) {
    if (bs !== as) return bs - as;
  } else if (as !== null) {
    return -1;
  } else if (bs !== null) {
    return 1;
  }
  const ao = Number(a.quote.amountOut);
  const bo = Number(b.quote.amountOut);
  if (Number.isFinite(ao) && Number.isFinite(bo) && bo !== ao) return bo - ao;
  const ea = a.quote.etaSeconds ?? Number.POSITIVE_INFINITY;
  const eb = b.quote.etaSeconds ?? Number.POSITIVE_INFINITY;
  return ea - eb;
}
