// Compatibility layer (path 2 / variant Y): map the aggregator's winning route
// into the 1Click `QuoteResponse`/`QuoteDto` shape the existing cross-chain UI
// already consumes. The UI keeps rendering exactly as today; under the hood the
// quote is now the best of Near + Allbridge + Axelar + WOWMAX composites.
//
// The UI reads from quote: amountIn, amountInFormatted, amountInUsd, minAmountIn,
// amountOut, amountOutFormatted, amountOutUsd, minAmountOut, plus depositAddress/
// depositMemo (deposit-model winners only, i.e. Near) and timeEstimate. Fields
// ending in In/Out (no "Formatted") are integer smallest-units; "...Formatted"
// are human-readable.

import type { BridgeAggregator } from "./aggregator.js";
import type { TokenInfo } from "./types.js";

export interface CompatQuoteDto {
  depositAddress?: string;
  depositMemo?: string;
  amountIn: string;
  amountInFormatted: string;
  amountInUsd: string;
  minAmountIn: string;
  amountOut: string;
  amountOutFormatted: string;
  amountOutUsd: string;
  minAmountOut: string;
  deadline?: string;
  timeEstimate: number;
}

export interface CompatResponse {
  timestamp: string;
  signature: string;
  quoteRequest: unknown;
  quote: CompatQuoteDto;
  // Aggregator-only metadata (ignored by the legacy UI; used by execute later).
  _winner: {
    bridge: string;
    kind: "direct" | "composite";
    via?: string;
    note: string | null;
  };
}

// Minimal winner shape needed for the compat mapping. Built by the server from
// either a direct ranked quote (full BridgeQuote: carries amountIn/amountInUsd)
// or a composite candidate (input is the request amount; input USD approximated
// from a stable input or left blank).
export interface CompatWinner {
  bridge: string;
  kind: "direct" | "composite";
  via?: string;
  note: string | null;
  /** Human-readable source amount actually consumed. */
  amountIn: string;
  amountInUsd: number | null;
  /** Human-readable destination amount delivered. */
  amountOut: string;
  amountOutUsd: number | null;
  etaSeconds: number | null;
  /**
   * Max input this route can absorb, USD (bridge liquidity depth). null when the
   * bridge does not expose depth. Surfaced to the UI via _routes for the
   * capacity badge; not used by the compat quote itself.
   */
  maxAmountInUsd?: number | null;
}

// Convert a human-readable decimal string to integer smallest-units without
// floating point error. ("1.5", 6) -> "1500000".
export function toSmallestUnit(human: string, decimals: number): string {
  const t = human.trim();
  const neg = t.startsWith("-");
  const s = neg ? t.slice(1) : t;
  const [intPart, fracRaw = ""] = s.split(".");
  const frac = fracRaw.slice(0, decimals).padEnd(decimals, "0");
  const digits = `${intPart}${frac}`.replace(/^0+(?=\d)/, "");
  const out = digits === "" ? "0" : digits;
  return neg ? `-${out}` : out;
}

function decimalsFor(tokens: TokenInfo[], symbol: string, fallback: number): number {
  const up = symbol.toUpperCase();
  const hit = tokens.find((t) => t.symbol.toUpperCase() === up);
  return hit?.decimals ?? fallback;
}

export interface BuildCompatParams {
  fromChain: string;
  fromToken: string;
  toChain: string;
  toToken: string;
  /** Slippage in basis points (e.g. 100 = 1%). Used for minAmountOut. */
  slippageBps?: number;
  /** ISO deadline echoed back if the caller provides one. */
  deadline?: string;
  /** Original request body, echoed into quoteRequest. */
  request: unknown;
}

/** Bridge id used for token-decimals discovery (composite -> the carrying bridge). */
function discoveryBridgeId(winner: CompatWinner): string {
  // Composite bridge label is like "allbridge+wowmax"; use the bridge part.
  return winner.bridge.split("+")[0] ?? winner.bridge;
}

/** Build a 1Click-shaped quote from the aggregator winner. */
export async function buildCompatQuote(
  agg: BridgeAggregator,
  winner: CompatWinner,
  p: BuildCompatParams,
): Promise<CompatResponse> {
  const bridgeId = discoveryBridgeId(winner);
  const [fromTokens, toTokens] = await Promise.all([
    agg.listTokensCached(bridgeId, p.fromChain).catch(() => [] as TokenInfo[]),
    agg.listTokensCached(bridgeId, p.toChain).catch(() => [] as TokenInfo[]),
  ]);
  const fromDecimals = decimalsFor(fromTokens, p.fromToken, p.fromChain === "stellar" ? 7 : 18);
  const toDecimals = decimalsFor(toTokens, p.toToken, p.toChain === "stellar" ? 7 : 18);

  const humanIn = winner.amountIn;
  const humanOut = winner.amountOut;

  const slip = (p.slippageBps ?? 100) / 10_000;
  const minOutHuman = (() => {
    const n = Number(humanOut);
    if (!Number.isFinite(n)) return humanOut;
    return (n * (1 - slip)).toFixed(Math.min(toDecimals, 12));
  })();

  const quote: CompatQuoteDto = {
    amountIn: toSmallestUnit(humanIn, fromDecimals),
    amountInFormatted: humanIn,
    amountInUsd: winner.amountInUsd != null ? String(winner.amountInUsd) : "",
    minAmountIn: toSmallestUnit(humanIn, fromDecimals),
    amountOut: toSmallestUnit(humanOut, toDecimals),
    amountOutFormatted: humanOut,
    amountOutUsd: winner.amountOutUsd != null ? String(winner.amountOutUsd) : "",
    minAmountOut: toSmallestUnit(minOutHuman, toDecimals),
    deadline: p.deadline,
    timeEstimate: winner.etaSeconds ?? 0,
  };

  return {
    timestamp: new Date().toISOString(),
    signature: "",
    quoteRequest: p.request,
    quote,
    _winner: {
      bridge: winner.bridge,
      kind: winner.kind,
      via: winner.via,
      note: winner.note,
    },
  };
}
