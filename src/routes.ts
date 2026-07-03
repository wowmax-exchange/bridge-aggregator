// Data-driven route discovery (Stage 2C-2). Given a (fromChain, toChain) pair,
// compute which token routes are actually available across all bridges, plus
// composite routes via the WOWMAX Stellar leg. Built entirely from each bridge's
// DISCOVERED token lists (listTokensCached) — no hard-coded token assumptions, so
// adding chains/tokens needs no code change.
//
// Bridge routing semantics:
//   swap bridge (Near Intents): converts — any source token -> any dest token.
//   same-asset bridge (Allbridge pool, Axelar ITS): moves token T only to a chain
//     that also holds T (T -> T).
// Composite routes (one side is Stellar): bridge a stable, then WOWMAX-swap it on
// Stellar to/from the desired non-stable asset — this reaches pairs no single
// bridge handles directly (e.g. USDC@BSC -> XLM@Stellar).

import type { BridgeAggregator } from "./aggregator.js";
import type { TokenInfo } from "./types.js";

// Bridges that can convert between different tokens. Everything else is treated
// as same-asset (moves a token only where the same token exists).
const SWAP_BRIDGES = new Set<string>(["near-intents"]);

const STELLAR_KEYS = new Set(["stellar", "stellar-testnet", "stellar-mainnet"]);
function isStellar(chainKey: string): boolean {
  return STELLAR_KEYS.has(chainKey.toLowerCase());
}
function isStable(sym: string): boolean {
  const s = sym.toUpperCase();
  return s === "USDC" || s === "USDT" || s === "USD" || s === "DAI" || s === "USDC.E";
}

/** A direct token route and the bridges that can carry it. */
export interface DirectRoute {
  fromToken: string;
  toToken: string;
  bridges: string[];
}

/**
 * A composite route possibility: bridge a stable across, then WOWMAX-swap on the
 * Stellar side. Listed as a possibility from discovery; the exact output is
 * confirmed by /bridge/quote (which prices both legs live).
 */
export interface CompositeRoute {
  fromToken: string;
  toToken: string;
  /** Intermediate stable bridged across. */
  via: string;
  /** Bridges that can carry the stable leg. */
  bridges: string[];
  /** Which leg the WOWMAX swap is on. */
  wowmaxLeg: "source" | "dest";
  note: string;
}

export interface RoutesResult {
  fromChain: string;
  toChain: string;
  direct: DirectRoute[];
  composite: CompositeRoute[];
  note?: string;
}

function symbolsUpper(tokens: TokenInfo[]): string[] {
  return tokens.map((t) => t.symbol.toUpperCase());
}

export async function buildRoutes(
  agg: BridgeAggregator,
  fromChain: string,
  toChain: string,
): Promise<RoutesResult> {
  const adapters = agg.allAdapters();

  // Discover token lists per bridge for both chains (4h cached).
  const srcByBridge = new Map<string, TokenInfo[]>();
  const dstByBridge = new Map<string, TokenInfo[]>();
  await Promise.all(
    adapters.flatMap((a) => [
      agg.listTokensCached(a.id, fromChain).then((t) => void srcByBridge.set(a.id, t)),
      agg.listTokensCached(a.id, toChain).then((t) => void dstByBridge.set(a.id, t)),
    ]),
  );

  // Direct routes keyed "FROM>TO" -> bridges.
  const routeMap = new Map<string, Set<string>>();
  const add = (from: string, to: string, bridge: string): void => {
    const key = `${from}>${to}`;
    if (!routeMap.has(key)) routeMap.set(key, new Set());
    routeMap.get(key)!.add(bridge);
  };

  for (const a of adapters) {
    const srcSyms = symbolsUpper(srcByBridge.get(a.id) ?? []);
    const dstSyms = symbolsUpper(dstByBridge.get(a.id) ?? []);
    const dstSet = new Set(dstSyms);
    if (srcSyms.length === 0 || dstSet.size === 0) continue;

    if (SWAP_BRIDGES.has(a.id)) {
      // Swap bridge: any source token reaches any destination token.
      for (const s of srcSyms) for (const d of dstSet) add(s, d, a.id);
    } else {
      // Same-asset bridge: only T -> T where T exists on both sides.
      for (const s of srcSyms) if (dstSet.has(s)) add(s, s, a.id);
    }
  }

  const direct: DirectRoute[] = [...routeMap.entries()]
    .map(([key, bridges]) => {
      const parts = key.split(">");
      return { fromToken: parts[0]!, toToken: parts[1]!, bridges: [...bridges].sort() };
    })
    .sort((x, y) => (x.fromToken + x.toToken).localeCompare(y.fromToken + y.toToken));

  // Composite routes: only when one side is Stellar. We bridge a stable that has
  // a direct same-asset route across, then WOWMAX-swap on the Stellar side to a
  // discovered Stellar target token that is not the stable itself.
  const composite: CompositeRoute[] = [];
  const stellarOnDest = isStellar(toChain);
  const stellarOnSource = isStellar(fromChain);

  if (stellarOnDest || stellarOnSource) {
    const wowmaxLeg: "source" | "dest" = stellarOnSource ? "source" : "dest";

    // Stables bridgeable across via a same-asset (T->T) route → composite seeds.
    const seeds = direct.filter((r) => r.fromToken === r.toToken && isStable(r.fromToken));

    // Candidate Stellar assets = union of tokens discovered on the Stellar side
    // across all bridges (this is what WOWMAX can plausibly swap to/from).
    const stellarChain = stellarOnDest ? toChain : fromChain;
    const stellarTokens = new Set<string>();
    for (const a of adapters) {
      const list = stellarOnDest ? dstByBridge.get(a.id) : srcByBridge.get(a.id);
      for (const t of list ?? []) stellarTokens.add(t.symbol.toUpperCase());
    }

    for (const seed of seeds) {
      for (const target of stellarTokens) {
        if (target === seed.fromToken) continue; // same as stable = direct, not composite
        if (stellarOnDest) {
          // EVM stable -> Stellar: bridge stable, then WOWMAX stable->target.
          composite.push({
            fromToken: seed.fromToken,
            toToken: target,
            via: seed.fromToken,
            bridges: seed.bridges,
            wowmaxLeg,
            note: `bridge ${seed.fromToken} to ${stellarChain}, then WOWMAX ${seed.fromToken}->${target}`,
          });
        } else {
          // Stellar target -> EVM stable: WOWMAX target->stable on Stellar, then bridge.
          composite.push({
            fromToken: target,
            toToken: seed.fromToken,
            via: seed.fromToken,
            bridges: seed.bridges,
            wowmaxLeg,
            note: `WOWMAX ${target}->${seed.fromToken} on ${stellarChain}, then bridge ${seed.fromToken}`,
          });
        }
      }
    }
  }

  let note: string | undefined;
  if (direct.length === 0 && composite.length === 0) {
    note = "no direct routes or composite possibilities discovered for this pair";
  }

  return { fromChain, toChain, direct, composite, note };
}
