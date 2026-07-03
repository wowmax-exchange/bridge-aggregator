// Axelar getDepositAddress diagnostic.
// The service surfaces a useless "body used already for .../otc?..." because the
// axelarjs-sdk reads the OTC error body twice. We wrap global fetch to log the
// REAL status+body of every Axelar call (reading a CLONE, so we never disturb the
// SDK's own read), then try getDepositAddress with several asset-denom spellings
// to learn which one the OTC endpoint actually accepts for binance->ethereum USDC.
//
// Run:  cd /root/unibot/bridge-aggregator && npx tsx /tmp/ax_otc.ts
import {
  AxelarAssetTransfer,
  Environment,
  loadAssets,
} from "@axelar-network/axelarjs-sdk";

const SRC = "binance"; // CC_AXELAR_CHAINMAP bsc=binance
const DST = "ethereum"; // CC_AXELAR_CHAINMAP eth=ethereum
const DEST_ADDR = "0x7431F9AD0119109e03f8AcF8E9F0271DF0Cd1a56"; // EVM recipient on dst

// ---- fetch interceptor: log raw status + body of Axelar requests ----
const origFetch: any = (globalThis as any).fetch;
(globalThis as any).fetch = async (input: any, init: any) => {
  const url = typeof input === "string" ? input : input?.url ?? String(input);
  const res = await origFetch(input, init);
  try {
    if (String(url).includes("axelar")) {
      let body = "";
      try {
        body = await res.clone().text();
      } catch (_e) {
        body = "<clone read failed>";
      }
      console.log(`[fetch] ${res.status} ${url}`);
      if (body) console.log(`        body: ${body.slice(0, 500)}`);
    }
  } catch (_e) {
    // never let logging break the call
  }
  return res;
};

function symUp(s: any): string {
  return String(s ?? "").toUpperCase();
}

async function main() {
  const env = Environment.MAINNET;

  console.log("== loadAssets: locate the USDC gateway asset listed on both chains ==");
  const assets: any[] = (await loadAssets({ environment: env })) as any;
  const isUsdcAlias = (al: any) =>
    al && (symUp(al.assetSymbol) === "USDC" || symUp(al.assetSymbol) === "AXLUSDC");
  const usdc = assets.find(
    (a) => isUsdcAlias(a.chain_aliases?.[SRC]) && isUsdcAlias(a.chain_aliases?.[DST])
  );

  if (!usdc) {
    console.log("!! no USDC gateway asset found listed on both", SRC, "and", DST);
  } else {
    console.log("USDC asset:");
    console.log("  id          =", usdc.id);
    console.log("  common_key  =", JSON.stringify(usdc.common_key));
    console.log(`  ${SRC} alias =`, JSON.stringify(usdc.chain_aliases?.[SRC]));
    console.log(`  ${DST} alias =`, JSON.stringify(usdc.chain_aliases?.[DST]));
  }

  // Candidate denom spellings, de-duplicated, in order of likelihood.
  const candidatesRaw = [
    usdc?.common_key?.[env],
    usdc?.id,
    usdc?.chain_aliases?.[SRC]?.assetSymbol,
    "uusdc",
    "usdc",
    "axlUSDC",
  ];
  const seen = new Set<string>();
  const candidates = candidatesRaw.filter((c) => {
    if (!c) return false;
    const k = String(c);
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  }) as string[];

  console.log("\n== getDepositAddress trials (binance -> ethereum, recipient", DEST_ADDR, ") ==");
  const transfer = new AxelarAssetTransfer({ environment: env });
  for (const asset of candidates) {
    try {
      const addr = await transfer.getDepositAddress(SRC, DST, DEST_ADDR, asset);
      console.log(`  asset="${asset}"  -> OK  ${addr}`);
    } catch (e: any) {
      console.log(`  asset="${asset}"  -> ERR ${e?.message ?? e}`);
    }
  }

  console.log(
    "\nThe denom on the OK line is what initiate() must pass to getDepositAddress."
  );
}

main().catch((e) => {
  console.error("FATAL", e);
  process.exit(1);
});
