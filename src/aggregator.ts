// The aggregator runs every supporting adapter's quote() in parallel, ranks the
// results, and returns the ranked list plus the auto-selected winner. Adapters
// never throw from quote(), so one slow/broken bridge cannot sink the others.

import type { BridgeAdapter, BridgeRequest, QuoteResult, TokenInfo } from "./types.js";
import { rankQuotes, type RankingResult } from "./rank.js";
import type { RankPolicy } from "./config.js";

export class BridgeAggregator {
  /** Token-discovery cache: key `${bridgeId}:${chainKey}` -> tokens + fetch time. */
  private tokenCache = new Map<string, { at: number; tokens: TokenInfo[] }>();
  private static readonly TOKEN_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours

  constructor(
    private adapters: BridgeAdapter[],
    private policy: RankPolicy,
  ) {}

  adapterById(id: string): BridgeAdapter | undefined {
    return this.adapters.find((a) => a.id === id);
  }

  /** All wired adapters (used by the composite builder to quote bridge legs). */
  allAdapters(): BridgeAdapter[] {
    return this.adapters;
  }

  /**
   * Discovery: tokens a bridge can move on a chain, cached for 4h. Adapters
   * without listTokens (or that error) contribute nothing. Never throws.
   */
  async listTokensCached(bridgeId: string, chainKey: string): Promise<TokenInfo[]> {
    const adapter = this.adapterById(bridgeId);
    if (!adapter || !adapter.listTokens) return [];
    const key = `${bridgeId}:${chainKey}`;
    const hit = this.tokenCache.get(key);
    const now = Date.now();
    if (hit && now - hit.at < BridgeAggregator.TOKEN_TTL_MS) return hit.tokens;
    try {
      const tokens = await adapter.listTokens(chainKey);
      this.tokenCache.set(key, { at: now, tokens });
      return tokens;
    } catch {
      // On failure keep any stale entry rather than thrashing; else empty.
      return hit?.tokens ?? [];
    }
  }

  async quoteAll(req: BridgeRequest, onlyBridges?: string[]): Promise<RankingResult> {
    const usable = this.adapters.filter(
      (a) => a.supports(req) && (!onlyBridges || onlyBridges.includes(a.id)),
    );
    const settled = await Promise.allSettled(usable.map((a) => a.quote(req)));

    const results: QuoteResult[] = settled.map((s, i) => {
      if (s.status === "fulfilled") return s.value;
      return { bridge: usable[i]!.id, ok: false, reason: String(s.reason) };
    });

    // Adapters that don't support the request at all are reported too, so the
    // ranking always explains why an option is missing. Exception: adapters
    // listed in CC_SILENT_UNSUPPORTED are deliberately scoped away from some
    // routes (e.g. the direct Axelar adapter on Stellar, which Squid serves
    // through the ITS Hub) — reporting them would be noise, not information.
    const silent = new Set(
      (process.env["CC_SILENT_UNSUPPORTED"] ?? "axelar")
        .split(",").map((x) => x.trim().toLowerCase()).filter(Boolean),
    );
    for (const a of this.adapters) {
      if (!usable.includes(a) && !silent.has(a.id.toLowerCase())) {
        results.push({ bridge: a.id, ok: false, reason: "unsupported route (chains/tokens not wired)" });
      }
    }

    return rankQuotes(results, this.policy);
  }
}
