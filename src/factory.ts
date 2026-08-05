// Wires the three adapters from config. Chain maps (operator chain key -> each
// bridge's native chain identifier) come from env so nothing is hard-coded:
//   CC_NEAR_CHAINMAP   e.g. "ethereum-sepolia=eth,bsc=bsc,stellar=stellar"
//   CC_ALLBRIDGE_CHAINMAP e.g. "ethereum-sepolia=ETH,stellar-testnet=STLR"
//   CC_AXELAR_CHAINMAP e.g. "ethereum-sepolia=ethereum-sepolia,stellar-testnet=stellar-2025-q1"

import { ChainSymbol } from "@allbridge/bridge-core-sdk";
import { NearIntentsAdapter } from "./adapters/nearIntents.js";
import { AllbridgeAdapter } from "./adapters/allbridge.js";
import { AxelarAdapter } from "./adapters/axelar.js";
import { SquidAdapter, type SquidToken } from "./adapters/squid.js";
import { BridgeAggregator } from "./aggregator.js";
import { loadConfig, env } from "./config.js";
import type { BridgeAdapter } from "./types.js";

function parseChainMap(raw: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const pair of raw.split(",")) {
    const idx = pair.indexOf("=");
    if (idx < 0) continue;
    const k = pair.slice(0, idx).trim();
    const v = pair.slice(idx + 1).trim();
    if (k && v) out[k] = v;
  }
  return out;
}

/** Parse Squid token map env: "stellar:XLM=CAS3...:7,bsc:BNB=0xeee...:18".
 *  Shape chainKey:SYMBOL=address:decimals -> { chainKey: { SYMBOL: {symbol,address,decimals} } }. */
function parseSquidTokens(raw: string | undefined): Record<string, Record<string, SquidToken>> {
  const out: Record<string, Record<string, SquidToken>> = {};
  if (!raw) return out;
  for (const entry of raw.split(",")) {
    const e = entry.trim();
    if (!e) continue;
    const eq = e.indexOf("=");
    const colon = e.indexOf(":");
    if (eq < 0 || colon < 0 || colon > eq) continue;
    const chainKey = e.slice(0, colon).trim();
    const symbol = e
      .slice(colon + 1, eq)
      .trim()
      .toUpperCase();
    const rhs = e.slice(eq + 1).trim();
    const lastColon = rhs.lastIndexOf(":");
    if (lastColon < 0) continue;
    const address = rhs.slice(0, lastColon).trim();
    const decimals = Number(rhs.slice(lastColon + 1).trim());
    if (!chainKey || !symbol || !address || !Number.isFinite(decimals)) continue;
    if (!out[chainKey]) out[chainKey] = {};
    out[chainKey][symbol] = { symbol, address, decimals };
  }
  return out;
}

export interface BuiltAggregator {
  aggregator: BridgeAggregator;
  routerV2Url: string;
  stellarNetwork: "mainnet" | "testnet";
}

export function buildAggregator(): BuiltAggregator {
  const cfg = loadConfig();
  const adapters: BridgeAdapter[] = [];

  const nearOrigin = env("CC_NEAR_ORIGIN") ?? "https://app.wowmax.exchange";
  const nearHeaders: Record<string, string> = {
    Origin: nearOrigin,
    Referer: nearOrigin + "/",
    "User-Agent":
      env("CC_NEAR_USER_AGENT") ??
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    Accept: "application/json, text/plain, */*",
    "Content-Type": "application/json",
  };

  const stellarNetwork = (env("CC_STELLAR_NETWORK") as "mainnet" | "testnet") ?? "testnet";
  const horizonUrl =
    env("CC_STELLAR_HORIZON_URL") ??
    (stellarNetwork === "mainnet"
      ? "https://horizon.stellar.org"
      : "https://horizon-testnet.stellar.org");

  const memoOriginChains = new Set(
    (env("CC_NEAR_MEMO_CHAINS") ?? "stellar")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );

  adapters.push(
    new NearIntentsAdapter({
      gatewayUrl: cfg.nearGatewayUrl,
      chainMap: parseChainMap(env("CC_NEAR_CHAINMAP")),
      defaultSlippageBps: Number(env("CC_NEAR_SLIPPAGE_BPS") ?? "100"),
      referral: env("CC_NEAR_REFERRAL") ?? "wowmax",
      quoteWaitingTimeMs: Number(env("CC_NEAR_QUOTE_WAIT_MS") ?? "0"),
      headers: nearHeaders,
      horizonUrl,
      memoOriginChains,
    })
  );

  // Allbridge requires node RPC urls; only wire it when configured.
  if (Object.keys(cfg.allbridgeNodeUrls).length > 0) {
    const cm = parseChainMap(env("CC_ALLBRIDGE_CHAINMAP"));
    const chainMap: Record<string, ChainSymbol | string> = {};
    for (const [k, v] of Object.entries(cm)) chainMap[k] = v;
    adapters.push(
      new AllbridgeAdapter({
        nodeUrls: cfg.allbridgeNodeUrls,
        chainMap,
        sdkParams: cfg.allbridgeCoreApiUrl ? { coreApiUrl: cfg.allbridgeCoreApiUrl } : undefined,
      })
    );
  }

  const axelarGmpOnly = new Set(
    (env("CC_AXELAR_GMP_ONLY_DESTS") ?? "stellar")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
  // 2026-08-05: the direct axelarjs adapter is off by default. Axelar reaches
  // Stellar through the ITS Hub, which we consume via Squid — so a standalone
  // Axelar adapter only ever produced "unsupported"/"same-asset only" noQuotes
  // for routes Squid already serves. Set CC_AXELAR_ENABLED=true to bring the
  // direct adapter back (e.g. for diagnostics or if Axelar wires Stellar into
  // its classic gateway).
  if (env("CC_AXELAR_ENABLED") !== "false") {
    adapters.push(
      new AxelarAdapter({
        environment: cfg.axelarEnvironment,
        chainMap: parseChainMap(env("CC_AXELAR_CHAINMAP")),
        destGasLimit: env("CC_AXELAR_GAS_LIMIT") ?? "700000",
        etaSeconds: cfg.axelarEtaSeconds,
        gmpOnlyDests: axelarGmpOnly,
        skipChains: new Set(
          (env("CC_AXELAR_SKIP_CHAINS") ?? "stellar")
            .split(",").map((x) => x.trim().toLowerCase()).filter(Boolean)
        ),
      })
    );
  }

  // Squid — only wired when an integrator id + token map are configured. Squid's
  // Stellar tokens are not in its public chains list, so the chain/token maps are
  // operator-supplied via env (CC_SQUID_CHAINMAP / CC_SQUID_TOKENS).
  const squidIntegrator = env("CC_SQUID_INTEGRATOR_ID");
  const squidTokens = parseSquidTokens(env("CC_SQUID_TOKENS"));
  if (squidIntegrator && Object.keys(squidTokens).length > 0) {
    const squidHeaders: Record<string, string> = {
      "User-Agent":
        env("CC_SQUID_USER_AGENT") ??
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      Accept: "application/json, text/plain, */*",
      "Content-Type": "application/json",
    };
    // Squid validates Origin/Referer against the integrator id (cross-origin
    // check, returns 401 "Invalid cross-origin" when they don't match). Set them
    // to the origin the integrator id is registered for via env.
    const squidOrigin = env("CC_SQUID_ORIGIN");
    if (squidOrigin) {
      squidHeaders["Origin"] = squidOrigin;
      squidHeaders["Referer"] = squidOrigin.endsWith("/") ? squidOrigin : squidOrigin + "/";
    }
    adapters.push(
      new SquidAdapter({
        apiUrl: env("CC_SQUID_API_URL") ?? "https://v2.api.squidrouter.com/v2",
        integratorId: squidIntegrator,
        chainMap: parseChainMap(env("CC_SQUID_CHAINMAP")),
        tokenMap: squidTokens,
        defaultSlippageBps: Number(env("CC_SQUID_SLIPPAGE_BPS") ?? "150"),
        headers: squidHeaders,
      })
    );
  }

  return {
    aggregator: new BridgeAggregator(adapters, cfg.rank),
    routerV2Url: cfg.routerV2Url,
    stellarNetwork,
  };
}
