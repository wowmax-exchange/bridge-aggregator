import "../loadEnv.js";
// CLI: inspect data-driven routes for a chain pair, built from bridge discovery.
//
//   npx tsx src/cli/routes.ts --from bsc --to stellar [--json]
//
// Prints the direct token routes (and the bridges that carry each) plus composite
// route possibilities via the WOWMAX Stellar leg. Pure discovery — no quotes.

import { Command } from "commander";
import { buildAggregator } from "../factory.js";
import { buildRoutes } from "../routes.js";

interface Opts {
  from: string;
  to: string;
  json?: boolean;
}

async function main(): Promise<void> {
  const program = new Command();
  program
    .requiredOption("--from <key>", "source chain key (e.g. bsc)")
    .requiredOption("--to <key>", "destination chain key (e.g. stellar)")
    .option("--json", "machine-readable JSON output", false);
  program.parse();
  const o = program.opts<Opts>();

  const { aggregator } = buildAggregator();
  const result = await buildRoutes(aggregator, o.from, o.to);

  if (o.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return;
  }

  const lines: string[] = [];
  lines.push(`Routes: ${o.from} -> ${o.to}`);
  lines.push("");
  lines.push("Direct routes:");
  lines.push("  fromToken      | toToken        | bridges");
  lines.push("  ---------------+----------------+------------------------------");
  if (result.direct.length === 0) {
    lines.push("  (none)");
  } else {
    for (const r of result.direct) {
      lines.push(`  ${r.fromToken.padEnd(14)} | ${r.toToken.padEnd(14)} | ${r.bridges.join(", ")}`);
    }
  }
  lines.push("");
  lines.push("Composite routes (WOWMAX Stellar leg):");
  if (result.composite.length === 0) {
    lines.push("  (none)");
  } else {
    for (const c of result.composite) {
      lines.push(`  ${c.fromToken.padEnd(14)} | ${c.toToken.padEnd(14)} | via ${c.via} | ${c.note}`);
    }
  }
  if (result.note) {
    lines.push("");
    lines.push(`Note: ${result.note}`);
  }
  process.stdout.write(lines.join("\n") + "\n");
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e instanceof Error ? e.stack : String(e));
    process.exit(1);
  });
