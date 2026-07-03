import "./src/loadEnv.js";
import { buildAggregator } from "./src/factory.js";
import type { BridgeRequest } from "./src/types.js";

function pad(s: string, w: number): string {
  s = String(s);
  return s.length >= w ? s.slice(0, w) : s + " ".repeat(w - s.length);
}
function padL(s: string, w: number): string {
  s = String(s);
  return s.length >= w ? s.slice(0, w) : " ".repeat(w - s.length) + s;
}
function fmtNum(v: number | null | undefined, dp: number): string {
  return v === null || v === undefined || Number.isNaN(v) ? "—" : Number(v).toFixed(dp);
}

async function main(): Promise<void> {
  const [fromChain, fromToken, amount, toChain, toToken, sender, recipient] = process.argv.slice(2);
  if (!recipient) {
    console.error("usage: show_quote.ts <fromChain> <fromToken> <amount> <toChain> <toToken> <sender> <recipient>");
    process.exit(1);
  }
  const { aggregator } = buildAggregator();
  const req: BridgeRequest = {
    from: { chain: fromChain, symbol: fromToken },
    to: { chain: toChain, symbol: toToken },
    amount,
    sender,
    recipient,
  };
  const res = await aggregator.quoteAll(req);

  // column widths
  const W = { rank: 4, bridge: 13, out: 14, net: 9, eta: 6, gas: 8, deci: 5 };
  const sep =
    "+" + "-".repeat(W.rank) + "+" + "-".repeat(W.bridge) + "+" + "-".repeat(W.out) +
    "+" + "-".repeat(W.net) + "+" + "-".repeat(W.eta) + "+" + "-".repeat(W.gas) +
    "+" + "-".repeat(W.deci) + "+";

  console.log(`\nCross-chain: ${amount} ${fromToken}@${fromChain} -> ${toToken}@${toChain}\n`);
  console.log(sep);
  console.log(
    "|" + pad(" rank", W.rank) + "|" + pad(" bridge", W.bridge) + "|" + pad(" amountOut", W.out) +
    "|" + pad(" netUSD", W.net) + "|" + pad(" eta", W.eta) + "|" + pad(" gasUSD", W.gas) +
    "|" + pad(" dec", W.deci) + "|",
  );
  console.log(sep);

  for (const r of res.ranked) {
    const q = r.quote;
    const outNum = Number(q.amountOut);
    const out = Number.isFinite(outNum) ? outNum.toFixed(6) : String(q.amountOut);
    const dec = (q.raw as { nativeDecimals?: number })?.nativeDecimals;
    console.log(
      "|" + padL(r.rank === null ? "-" : String(r.rank), W.rank - 1) + " " +
      "|" + pad(" " + q.bridge, W.bridge) +
      "|" + padL(out, W.out - 1) + " " +
      "|" + padL(fmtNum(r.netUsd, 4), W.net - 1) + " " +
      "|" + padL(fmtNum(q.etaSeconds, 0), W.eta - 1) + " " +
      "|" + padL(fmtNum(q.gasFeeUsd, 2), W.gas - 1) + " " +
      "|" + padL(dec === undefined ? "—" : String(dec), W.deci - 1) + " " + "|",
    );
  }
  console.log(sep);
  for (const nq of res.noQuotes) {
    console.log("| -  | " + pad(nq.bridge, W.bridge - 1) + "| no quote: " + nq.reason.slice(0, 60));
  }
  console.log(`\nWinner: ${res.winner ? res.winner.bridge + " -> " + Number(res.winner.amountOut).toFixed(6) + " " + toToken : "none"}\n`);
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e instanceof Error ? e.stack : String(e));
    process.exit(1);
  });
