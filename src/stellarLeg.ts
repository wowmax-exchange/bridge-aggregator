// Stellar destination leg: once a bridge delivers an asset on Stellar, route it
// through the router-v2 best-execution engine (Deliverable 4) to the user's
// desired final Stellar asset. This is the "route the Stellar destination leg
// through WOWMAX's best-execution engine" requirement.
//
// router-v2 GET /quote?from=&to=&amount=&network=  ->  { wowmax: { amountOut } }
// (param names and response shape verified against src/server/server.ts).

import axios from "axios";

export interface StellarLegQuote {
  from: string;
  to: string;
  amountIn: string;
  amountOut: string | null;
  mode: string | null;
  /** null when router-v2 found no route for the pair. */
  ok: boolean;
  reason?: string;
}

export async function quoteStellarLeg(
  routerV2Url: string,
  fromAsset: string,
  toAsset: string,
  amount: string,
  network: "mainnet" | "testnet",
): Promise<StellarLegQuote> {
  if (fromAsset === toAsset) {
    // Bridge already delivered the final asset; no execution leg needed.
    return { from: fromAsset, to: toAsset, amountIn: amount, amountOut: amount, mode: "passthrough", ok: true };
  }
  try {
    const res = await axios.get(`${routerV2Url}/quote`, {
      params: { from: fromAsset, to: toAsset, amount, network },
      timeout: 30_000,
    });
    const wowmax = res.data?.wowmax;
    if (!wowmax || wowmax.error || wowmax.amountOut === undefined) {
      return {
        from: fromAsset,
        to: toAsset,
        amountIn: amount,
        amountOut: null,
        mode: null,
        ok: false,
        reason: String(wowmax?.error ?? "no_route"),
      };
    }
    return {
      from: fromAsset,
      to: toAsset,
      amountIn: amount,
      amountOut: String(wowmax.amountOut),
      mode: wowmax.mode ?? null,
      ok: true,
    };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return { from: fromAsset, to: toAsset, amountIn: amount, amountOut: null, mode: null, ok: false, reason: msg };
  }
}
