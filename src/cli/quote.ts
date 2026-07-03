import "../loadEnv.js";
// CLI: produce ranked bridge quotes for a cross-chain request, auto-select the
// optimal bridge, and (optionally) quote the Stellar destination leg through
// router-v2. Covers the D5 measurement points "ranked bridge quotes available"
// and "optimal bridge selected automatically".
//
//   npx tsx src/cli/quote.ts \
//     --from-chain bsc --from-token USDC --amount 10 \
//     --to-chain stellar --to-token USDC \
//     --sender 0xabc... --recipient G... [--router-leg-to XLM] [--json]
//
// Bridges are ranked by NET USD delivered (output USD minus separately-paid gas
// USD); the rank-1 quote is auto-selected as the optimal bridge.

import { Command } from "commander";
import { buildAggregator } from "../factory.js";
import { quoteStellarLeg } from "../stellarLeg.js";
import type { BridgeRequest } from "../types.js";

interface Opts {
  fromChain: string;
  fromToken: string;
  amount: string;
  toChain: string;
  toToken: string;
  sender: string;
  recipient: string;
  routerLegTo?: string;
  json?: boolean;
}

async function main(): Promise<void> {
  const program = new Command();
  program
    .requiredOption("--from-chain <key>", "source chain key (e.g. ethereum-sepolia)")
    .requiredOption("--from-token <symbol>", "source token symbol")
    .requiredOption("--amount <float>", "source amount (float)")
    .requiredOption("--to-chain <key>", "destination chain key (e.g. stellar-testnet)")
    .requiredOption("--to-token <symbol>", "destination Stellar token symbol")
    .requiredOption("--sender <addr>", "source-chain sender address")
    .requiredOption("--recipient <addr>", "Stellar recipient (G... or C...)")
    .option("--router-leg-to <symbol>", "also quote the Stellar leg to this final asset via router-v2")
    .option("--json", "machine-readable JSON output", false);
  program.parse();
  const o = program.opts<Opts>();

  const { aggregator, routerV2Url, stellarNetwork } = buildAggregator();

  const req: BridgeRequest = {
    from: { chain: o.fromChain, symbol: o.fromToken },
    to: { chain: o.toChain, symbol: o.toToken },
    amount: o.amount,
    sender: o.sender,
    recipient: o.recipient,
  };

  const result = await aggregator.quoteAll(req);

  let stellarLeg = null;
  if (o.routerLegTo && result.winner) {
    stellarLeg = await quoteStellarLeg(
      routerV2Url,
      o.toToken,
      o.routerLegTo,
      result.winner.amountOut,
      stellarNetwork,
    );
  }

  if (o.json) {
    process.stdout.write(JSON.stringify({ request: req, result, stellarLeg }, null, 2) + "\n");
    return;
  }

  const lines: string[] = [];
  lines.push(`Cross-chain quote: ${o.amount} ${o.fromToken}@${o.fromChain} -> ${o.toToken}@${o.toChain}`);
  lines.push("");
  lines.push("Ranked bridge quotes:");
  lines.push("  # | bridge        | amountOut       | netUSD   | ETA(s) | gasUSD | liqUSD     | note");
  lines.push("  --+---------------+-----------------+----------+--------+--------+------------+-----");
  for (const r of result.ranked) {
    const q = r.quote;
    const rank = r.rank === null ? "-" : String(r.rank);
    lines.push(
      `  ${rank.padStart(1)} | ${q.bridge.padEnd(13)} | ${q.amountOut.padStart(15)} | ` +
        `${fmt(r.netUsd, 4).padStart(8)} | ` +
        `${fmt(q.etaSeconds, 0).padStart(6)} | ${fmt(q.gasFeeUsd, 2).padStart(6)} | ${fmt(q.liquidityUsd, 0).padStart(10)} | ` +
        `${r.gatedReason ?? q.note ?? ""}`,
    );
  }
  for (const nq of result.noQuotes) {
    lines.push(`  - | ${nq.bridge.padEnd(13)} | (no quote)      |          |        |        |            | ${nq.reason}`);
  }
  lines.push("");
  if (result.winner) {
    lines.push(`Optimal bridge (auto-selected): ${result.winner.bridge} -> ${result.winner.amountOut} ${o.toToken}`);
  } else {
    lines.push("Optimal bridge: none (no bridge produced a route)");
  }
  if (stellarLeg) {
    lines.push("");
    if (stellarLeg.ok) {
      lines.push(
        `Stellar leg (router-v2): ${stellarLeg.amountIn} ${o.toToken} -> ${stellarLeg.amountOut} ${o.routerLegTo} (${stellarLeg.mode})`,
      );
    } else {
      lines.push(`Stellar leg (router-v2): no route (${stellarLeg.reason})`);
    }
  }
  process.stdout.write(lines.join("\n") + "\n");
}

function fmt(v: number | null, dp: number): string {
  if (v === null) return "-";
  return v.toFixed(dp);
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e instanceof Error ? e.stack : String(e));
    process.exit(1);
  });
