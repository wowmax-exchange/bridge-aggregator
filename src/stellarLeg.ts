// Stellar destination leg: once a bridge delivers an asset on Stellar, route it
// through the router-v2 best-execution engine (Deliverable 4) to the user's
// desired final Stellar asset. This is the "route the Stellar destination leg
// through WOWMAX's best-execution engine" requirement.
//
// Endpoint: the PRODUCTION adapter route the web app itself calls —
//   GET /chains/100000148/quote?from=&to=&amount=&network=
// It answers from the router's warm graph snapshot (sub-second), unlike the
// rich documented /quote, which by the D1 contract rebuilds the graph with
// live reserves on every request (~10-17s) and is meant for reproducibility,
// not for sitting inside a composite quote's critical path.
//
// Response shape (verified against a live production response, 2026-07-04):
//   { amountIn: "1000000000", amountOut: "205991792", routes: [...],
//     meta: { mode: "classic" | "soroban", network: "stellar-mainnet" } }
// Amounts are RAW integer stroops (7 decimals); errors come back as
// { error, message } with HTTP 400.

import axios from "axios";

const STELLAR_FRONTEND_CHAIN_ID = "100000148";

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

// Raw 7-decimal stroops string -> human decimal string, without floating
// point ("205991792" -> "20.5991792", "1000000000" -> "100"). Null on
// anything that is not a plain non-negative integer string.
export function stroopsToHuman(stroops: string): string | null {
  const t = String(stroops).trim();
  if (!/^\d+$/.test(t)) return null;
  const padded = t.padStart(8, "0");
  const intPart = padded.slice(0, -7).replace(/^0+(?=\d)/, "");
  const frac = padded.slice(-7).replace(/0+$/, "");
  return frac.length > 0 ? `${intPart}.${frac}` : intPart;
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
    const res = await axios.get(
      `${routerV2Url}/chains/${STELLAR_FRONTEND_CHAIN_ID}/quote`,
      {
        params: { from: fromAsset, to: toAsset, amount, network },
        timeout: 30_000,
        // The adapter reports business failures (unknown asset, no route) as
        // HTTP 400 with { error, message }; treat those as clean reasons, not
        // as transport exceptions.
        validateStatus: (s) => s === 200 || s === 400,
      },
    );
    if (res.status !== 200 || res.data?.error) {
      return {
        from: fromAsset,
        to: toAsset,
        amountIn: amount,
        amountOut: null,
        mode: null,
        ok: false,
        reason: String(res.data?.error ?? `http_${res.status}`),
      };
    }
    const human = stroopsToHuman(String(res.data?.amountOut ?? ""));
    if (human === null) {
      return {
        from: fromAsset,
        to: toAsset,
        amountIn: amount,
        amountOut: null,
        mode: null,
        ok: false,
        reason: "bad_amount_out",
      };
    }
    return {
      from: fromAsset,
      to: toAsset,
      amountIn: amount,
      amountOut: human,
      mode: res.data?.meta?.mode != null ? String(res.data.meta.mode) : null,
      ok: true,
    };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return { from: fromAsset, to: toAsset, amountIn: amount, amountOut: null, mode: null, ok: false, reason: msg };
  }
}
