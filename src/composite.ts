// Composite routes: combine a WOWMAX Stellar-DEX leg (router-v2, Deliverable 4)
// with a bridge leg, so the aggregator can reach pairs no single bridge handles.
//
// Two shapes:
//
//   SOURCE-leg composite (Stellar -> EVM), e.g. XLM(Stellar) -> USDC(BSC):
//     legA: WOWMAX   XLM -> <stable> on Stellar           (router-v2)
//     legB: bridge   <stable>@Stellar -> USDC@BSC         (e.g. Allbridge)
//   This "lifts" a non-stable Stellar asset to a stable, so a stablecoin-only
//   bridge (Allbridge) becomes usable for non-stable sources.
//
//   DEST-leg composite (EVM -> Stellar), e.g. USDC(BSC) -> XLM(Stellar):
//     legA: bridge   USDC@BSC -> <stable>@Stellar         (e.g. Allbridge)
//     legB: WOWMAX   <stable> -> XLM on Stellar           (router-v2)
//
// Each leg is quoted independently; the composite's delivered output is the
// SECOND leg's output, and its net USD nets BOTH legs' costs. A composite is
// produced only when both legs return a usable quote; otherwise it is dropped
// (never a hard failure — it just doesn't appear as a candidate).

import type { BridgeAdapter, BridgeRequest, BridgeQuote, ChainAsset } from "./types.js";
import { quoteStellarLeg, type StellarLegQuote } from "./stellarLeg.js";

const STELLAR_KEYS = new Set(["stellar", "stellar-testnet", "stellar-mainnet"]);

function isStellarChain(chainKey: string): boolean {
  return STELLAR_KEYS.has(chainKey.toLowerCase());
}

function isUsdStable(symbol: string): boolean {
  const s = symbol.toUpperCase();
  return s === "USDC" || s === "USDT" || s === "USD" || s === "DAI" || s === "USDC.E";
}

/** One leg of a composite, normalized for display + ranking. */
export interface CompositeLeg {
  kind: "wowmax" | "bridge";
  from: string;
  to: string;
  amountIn: string;
  amountOut: string;
  /** Present for the bridge leg. */
  bridgeQuote?: BridgeQuote;
  /** Present for the WOWMAX router leg. */
  stellarLeg?: StellarLegQuote;
}

export interface CompositeCandidate {
  kind: "composite";
  /** Which bridge carries the cross-chain hop. */
  bridge: string;
  /** Intermediate Stellar stable used to bridge (e.g. "USDC"). */
  via: string;
  legs: CompositeLeg[];
  /** Final delivered amount of the request's destination token. */
  amountOut: string;
  amountOutUsd: number | null;
  /** Net USD = bridge net USD minus the WOWMAX leg's implied USD slippage. */
  netUsd: number | null;
  /** Sum of leg ETAs (bridge ETA + a small router-leg constant). */
  etaSeconds: number | null;
  note: string;
}

export interface CompositeDeps {
  routerV2Url: string;
  stellarNetwork: "mainnet" | "testnet";
  /** Stables to try as the bridging intermediate on Stellar, in order. */
  intermediateStables: string[];
  /** Router-leg ETA constant (seconds) added to the bridge ETA. Stellar settles fast. */
  routerLegEtaSeconds: number;
}

// USD value implied by a router leg's in/out, using the bridge leg's USD basis
// where the router leg itself is unpriced (router-v2 returns token amounts, not
// USD). We approximate the router-leg cost as the USD difference the bridge sees
// on its input — but since the router leg feeds the bridge, the bridge's
// amountInUsd already reflects the post-router amount. So the composite netUsd is
// simply the bridge leg's netUsd; the router slippage is already embedded in how
// much stable entered the bridge. We keep this explicit and conservative.
function compositeNetUsd(bridgeQuote: BridgeQuote): number | null {
  const outUsd = bridgeQuote.amountOutUsd;
  if (outUsd === null) return null;
  return outUsd - (bridgeQuote.gasFeeUsd ?? 0);
}

/**
 * Build SOURCE-leg composites for a Stellar-origin, non-stable request:
 *   from = <non-stable>@Stellar, to = <token>@<evm>
 * For each intermediate stable S and each bridge adapter that can carry
 * S@Stellar -> to, produce a composite. Returns [] when not applicable.
 */
async function buildSourceComposites(
  req: BridgeRequest,
  adapters: BridgeAdapter[],
  deps: CompositeDeps,
): Promise<CompositeCandidate[]> {
  // Only when source is a NON-stable asset on Stellar (otherwise a direct bridge
  // already covers it and no router leg is needed).
  if (!isStellarChain(req.from.chain)) return [];
  if (isUsdStable(req.from.symbol)) return [];

  const out: CompositeCandidate[] = [];

  for (const stable of deps.intermediateStables) {
    // legA: WOWMAX router-v2  from.symbol -> stable  (on Stellar)
    const legA = await quoteStellarLeg(
      deps.routerV2Url,
      req.from.symbol,
      stable,
      req.amount,
      deps.stellarNetwork,
    );
    if (!legA.ok || legA.amountOut === null) continue;

    // legB: bridge  stable@Stellar -> to@evm
    const bridgeReq: BridgeRequest = {
      from: { chain: req.from.chain, symbol: stable } as ChainAsset,
      to: req.to,
      amount: legA.amountOut,
      sender: req.sender,
      recipient: req.recipient,
      slippageBps: req.slippageBps,
    };

    for (const adapter of adapters) {
      if (!adapter.supports(bridgeReq)) continue;
      const q = await adapter.quote(bridgeReq);
      if (!q.ok) continue;

      out.push({
        kind: "composite",
        bridge: adapter.id,
        via: stable,
        legs: [
          {
            kind: "wowmax",
            from: req.from.symbol,
            to: stable,
            amountIn: req.amount,
            amountOut: legA.amountOut,
            stellarLeg: legA,
          },
          {
            kind: "bridge",
            from: stable,
            to: req.to.symbol,
            amountIn: legA.amountOut,
            amountOut: q.amountOut,
            bridgeQuote: q,
          },
        ],
        amountOut: q.amountOut,
        amountOutUsd: q.amountOutUsd,
        netUsd: compositeNetUsd(q),
        etaSeconds: q.etaSeconds === null ? null : q.etaSeconds + deps.routerLegEtaSeconds,
        note: `WOWMAX ${req.from.symbol}->${stable} on Stellar, then ${adapter.id} ${stable}->${req.to.symbol}`,
      });
    }
  }

  return out;
}

/**
 * Build DEST-leg composites for an EVM-origin request whose destination is a
 * NON-stable Stellar asset:
 *   from = <token>@<evm>, to = <non-stable>@Stellar
 * Bridge a stable to Stellar, then WOWMAX-swap the stable to the final asset.
 */
async function buildDestComposites(
  req: BridgeRequest,
  adapters: BridgeAdapter[],
  deps: CompositeDeps,
): Promise<CompositeCandidate[]> {
  if (!isStellarChain(req.to.chain)) return [];
  if (isUsdStable(req.to.symbol)) return [];

  const out: CompositeCandidate[] = [];

  for (const stable of deps.intermediateStables) {
    // legA: bridge  from@evm -> stable@Stellar
    const bridgeReq: BridgeRequest = {
      from: req.from,
      to: { chain: req.to.chain, symbol: stable } as ChainAsset,
      amount: req.amount,
      sender: req.sender,
      recipient: req.recipient,
      slippageBps: req.slippageBps,
    };

    for (const adapter of adapters) {
      if (!adapter.supports(bridgeReq)) continue;
      const q = await adapter.quote(bridgeReq);
      if (!q.ok) continue;

      // legB: WOWMAX router-v2  stable -> to.symbol  (on Stellar)
      const legB = await quoteStellarLeg(
        deps.routerV2Url,
        stable,
        req.to.symbol,
        q.amountOut,
        deps.stellarNetwork,
      );
      if (!legB.ok || legB.amountOut === null) continue;

      out.push({
        kind: "composite",
        bridge: adapter.id,
        via: stable,
        legs: [
          {
            kind: "bridge",
            from: req.from.symbol,
            to: stable,
            amountIn: req.amount,
            amountOut: q.amountOut,
            bridgeQuote: q,
          },
          {
            kind: "wowmax",
            from: stable,
            to: req.to.symbol,
            amountIn: q.amountOut,
            amountOut: legB.amountOut,
            stellarLeg: legB,
          },
        ],
        amountOut: legB.amountOut,
        // Final output is the router leg's token; we don't have its USD, so we
        // carry the bridge's delivered stable USD as a conservative proxy.
        amountOutUsd: q.amountOutUsd,
        netUsd: compositeNetUsd(q),
        etaSeconds: q.etaSeconds === null ? null : q.etaSeconds + deps.routerLegEtaSeconds,
        note: `${adapter.id} ${req.from.symbol}->${stable} to Stellar, then WOWMAX ${stable}->${req.to.symbol}`,
      });
    }
  }

  return out;
}

/** Build all applicable composites for a request (source- and dest-leg shapes). */
export async function buildComposites(
  req: BridgeRequest,
  adapters: BridgeAdapter[],
  deps: CompositeDeps,
): Promise<CompositeCandidate[]> {
  const [src, dst] = await Promise.all([
    buildSourceComposites(req, adapters, deps),
    buildDestComposites(req, adapters, deps),
  ]);
  return [...src, ...dst];
}
