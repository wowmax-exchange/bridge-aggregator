import { describe, it, expect } from "vitest";
import { rankQuotes } from "../../src/rank.js";
import type { BridgeQuote, QuoteResult } from "../../src/types.js";
import type { RankPolicy } from "../../src/config.js";

const POLICY: RankPolicy = { timePenaltyPerMinute: 0, liquidityHeadroom: 1 };

function q(over: Partial<BridgeQuote>): BridgeQuote {
  return {
    ok: true,
    bridge: over.bridge ?? "b",
    amountIn: "100",
    amountInUsd: 100,
    amountOut: over.amountOut ?? "100",
    amountOutUsd: over.amountOutUsd ?? 100,
    gasFeeUsd: over.gasFeeUsd ?? null,
    etaSeconds: over.etaSeconds ?? 60,
    liquidityUsd: over.liquidityUsd ?? null,
    liquidityOk: over.liquidityOk ?? true,
    ...over,
  } as BridgeQuote;
}

describe("rankQuotes: net USD & ordering", () => {
  it("nets gas into USD: cheaper-net loses to higher-net despite bigger gross", () => {
    const r = rankQuotes(
      [
        q({ bridge: "grossy", amountOutUsd: 101, gasFeeUsd: 5 }), // net 96
        q({ bridge: "netty", amountOutUsd: 99, gasFeeUsd: 0 }), // net 99
      ],
      POLICY,
    );
    expect(r.winner?.bridge).toBe("netty");
    expect(r.ranked[0]!.netUsd).toBe(99);
    expect(r.ranked[1]!.netUsd).toBe(96);
  });

  it("null gasFeeUsd means 'fees baked in', not free-plus-unknown: net equals output", () => {
    const r = rankQuotes([q({ bridge: "baked", amountOutUsd: 98.5, gasFeeUsd: null })], POLICY);
    expect(r.ranked[0]!.netUsd).toBe(98.5);
  });

  it("a quote without USD valuation is never credited a net and sorts after every priced quote", () => {
    const r = rankQuotes(
      [
        q({ bridge: "unpriced", amountOutUsd: null, amountOut: "9999" }),
        q({ bridge: "priced", amountOutUsd: 50 }),
      ],
      POLICY,
    );
    expect(r.ranked.map((x) => x.quote.bridge)).toEqual(["priced", "unpriced"]);
    expect(r.ranked[1]!.netUsd).toBeNull();
    expect(r.ranked[1]!.rank).toBe(2);
    expect(r.winner?.bridge).toBe("priced");
  });

  it("ties on score break on more output tokens, then on faster finality", () => {
    const r = rankQuotes(
      [
        q({ bridge: "slow-big", amountOutUsd: 100, amountOut: "100.5", etaSeconds: 600 }),
        q({ bridge: "fast-big", amountOutUsd: 100, amountOut: "100.5", etaSeconds: 10 }),
        q({ bridge: "small", amountOutUsd: 100, amountOut: "100.1", etaSeconds: 5 }),
      ],
      POLICY,
    );
    expect(r.ranked.map((x) => x.quote.bridge)).toEqual(["fast-big", "slow-big", "small"]);
  });
});

describe("rankQuotes: time penalty", () => {
  it("penalty in USD/min can flip a slower, richer route below a faster one", () => {
    const policy: RankPolicy = { timePenaltyPerMinute: 0.1, liquidityHeadroom: 1 };
    const r = rankQuotes(
      [
        q({ bridge: "slow-rich", amountOutUsd: 100.5, etaSeconds: 1800 }), // -3.0 -> 97.5
        q({ bridge: "fast-lean", amountOutUsd: 100.0, etaSeconds: 60 }), // -0.1 -> 99.9
      ],
      policy,
    );
    expect(r.winner?.bridge).toBe("fast-lean");
    // netUsd stays un-penalized; only the sort score is.
    expect(r.ranked.find((x) => x.quote.bridge === "slow-rich")!.netUsd).toBe(100.5);
  });
});

describe("rankQuotes: liquidity gates", () => {
  it("adapter-flagged liquidityOk=false gates the quote out of ranking", () => {
    const r = rankQuotes(
      [q({ bridge: "gated", liquidityOk: false }), q({ bridge: "clean", amountOutUsd: 90 })],
      POLICY,
    );
    const gated = r.ranked.find((x) => x.quote.bridge === "gated")!;
    expect(gated.gatedReason).toMatch(/adapter/);
    expect(gated.rank).toBeNull();
    expect(r.winner?.bridge).toBe("clean");
    // gated quotes are appended after ranked ones
    expect(r.ranked[r.ranked.length - 1]!.quote.bridge).toBe("gated");
  });

  it("depth gate: output above liquidityUsd*headroom is gated, exactly at depth is not", () => {
    const over = q({ bridge: "over", amountOutUsd: 101, liquidityUsd: 100 });
    const at = q({ bridge: "at", amountOutUsd: 100, liquidityUsd: 100 });
    const r = rankQuotes([over, at], POLICY);
    expect(r.ranked.find((x) => x.quote.bridge === "over")!.gatedReason).toMatch(/exceeds depth/);
    expect(r.ranked.find((x) => x.quote.bridge === "at")!.gatedReason).toBeUndefined();
    expect(r.winner?.bridge).toBe("at");
  });

  it("headroom scales the gate: 0.5 headroom halves the allowed output", () => {
    const policy: RankPolicy = { timePenaltyPerMinute: 0, liquidityHeadroom: 0.5 };
    const r = rankQuotes([q({ bridge: "b", amountOutUsd: 60, liquidityUsd: 100 })], policy);
    expect(r.ranked[0]!.gatedReason).toMatch(/exceeds depth/);
    expect(r.winner).toBeNull();
  });
});

describe("rankQuotes: failures & winner", () => {
  it("collects adapter refusals into noQuotes with their reasons", () => {
    const fail: QuoteResult = { ok: false, bridge: "squid", reason: "Low liquidity" };
    const r = rankQuotes([fail, q({ bridge: "ok" })], POLICY);
    expect(r.noQuotes).toEqual([{ bridge: "squid", reason: "Low liquidity" }]);
    expect(r.winner?.bridge).toBe("ok");
  });

  it("a sole unpriced quote still wins - a route beats no route - with null net", () => {
    const r = rankQuotes([q({ bridge: "u", amountOutUsd: null })], POLICY);
    expect(r.winner?.bridge).toBe("u");
    expect(r.ranked[0]!.rank).toBe(1);
    expect(r.ranked[0]!.netUsd).toBeNull();
  });
});
