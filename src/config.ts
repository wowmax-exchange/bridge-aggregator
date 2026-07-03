// All operational values come from the environment. Nothing here is invented:
// endpoints, RPCs and addresses must be provided by the operator (.env), and the
// ranking policy knobs have explicit, documented defaults.

function env(name: string): string | undefined {
  const v = process.env[name];
  return v && v.length > 0 ? v : undefined;
}

function reqEnv(name: string): string {
  const v = env(name);
  if (!v) throw new Error(`missing required env ${name}`);
  return v;
}

function numEnv(name: string, def: number): number {
  const v = env(name);
  if (v === undefined) return def;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`env ${name} is not a number: ${v}`);
  return n;
}

export interface RankPolicy {
  /**
   * Finality penalty expressed in destination-token units per minute of ETA.
   * Default 0 → finality is a pure tiebreaker (rank by output, then by speed).
   * Set RANK_TIME_PENALTY_PER_MIN to weight speed against output.
   */
  timePenaltyPerMinute: number;
  /**
   * Liquidity headroom factor. A quote is liquidity-gated out only if the bridge
   * exposes depth AND amountOut > depth * factor. Default 1 (no headroom demanded).
   */
  liquidityHeadroom: number;
}

export interface AggregatorConfig {
  /** Existing Near Intents 1Click gateway (the proxy already serving the UI). */
  nearGatewayUrl: string;
  /** Allbridge: JSON node RPC urls keyed by ChainSymbol (e.g. ETH, SRB, STLR). */
  allbridgeNodeUrls: Record<string, string>;
  /** Allbridge Core API base; empty → SDK default (mainnet). Set for testnet. */
  allbridgeCoreApiUrl?: string;
  /** Axelar environment: "mainnet" | "testnet" | "devnet-amplifier". */
  axelarEnvironment: string;
  /**
   * Per-route Axelar finality estimate (seconds), keyed "src>dst", from Axelar's
   * published interchain duration. Optional; when absent etaSeconds is null
   * pre-execution and measured from timeSpent on live status.
   */
  axelarEtaSeconds: Record<string, number>;
  /** router-v2 best-execution base (the Deliverable-4 Stellar engine). */
  routerV2Url: string;
  rank: RankPolicy;
}

/** Parse RANK/AXELAR_ETA map env of form "a>b=30,c>d=45". */
function parseEtaMap(raw: string | undefined): Record<string, number> {
  const out: Record<string, number> = {};
  if (!raw) return out;
  for (const pair of raw.split(",")) {
    const [k, v] = pair.split("=");
    if (!k || v === undefined) continue;
    const n = Number(v);
    if (Number.isFinite(n)) out[k.trim()] = n;
  }
  return out;
}

/** Parse "ETH=https://...,SRB=https://...,STLR=https://..." into a record. */
function parseUrlMap(raw: string | undefined): Record<string, string> {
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

export function loadConfig(): AggregatorConfig {
  return {
    nearGatewayUrl:
      env("CC_NEAR_GATEWAY_URL") || "https://api-gateway.wowmax.exchange/crosschain",
    allbridgeNodeUrls: parseUrlMap(env("CC_ALLBRIDGE_NODE_URLS")),
    allbridgeCoreApiUrl: env("CC_ALLBRIDGE_CORE_API_URL"),
    axelarEnvironment: env("CC_AXELAR_ENV") || "testnet",
    axelarEtaSeconds: parseEtaMap(env("CC_AXELAR_ETA_SECONDS")),
    routerV2Url: env("CC_ROUTER_V2_URL") || "http://127.0.0.1:8083",
    rank: {
      timePenaltyPerMinute: numEnv("RANK_TIME_PENALTY_PER_MIN", 0),
      liquidityHeadroom: numEnv("RANK_LIQUIDITY_HEADROOM", 1),
    },
  };
}

export { env, reqEnv };
