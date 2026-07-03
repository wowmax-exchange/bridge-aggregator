import { describe, it, expect } from "vitest";
import { probeCapacityUsd } from "../../src/capacityProbe.js";
import type { BridgeAdapter, BridgeRequest } from "../../src/types.js";

const BASE: BridgeRequest = {
  from: { chain: "bsc", symbol: "USDT" },
  to: { chain: "eth", symbol: "USDT" },
  amount: "100",
  sender: "0xsender",
  recipient: "0xrecipient",
};

// Mock adapter: accepts a rung iff acceptUpTo >= usd (or an explicit map).
function adapterAcceptingUpTo(
  acceptUpToUsd: number,
  log: { amounts: number[]; dry: boolean[] } = { amounts: [], dry: [] },
): BridgeAdapter {
  return {
    id: "mock",
    quote: async (req: BridgeRequest, opts?: { dry?: boolean }) => {
      const usd = Number(req.amount);
      log.amounts.push(usd);
      log.dry.push(opts?.dry === true);
      if (usd <= acceptUpToUsd) {
        return { ok: true, bridge: "mock", amountIn: req.amount, amountInUsd: usd, amountOut: req.amount, amountOutUsd: usd, gasFeeUsd: 0, etaSeconds: 10, liquidityUsd: null, liquidityOk: true } as never;
      }
      return { ok: false, bridge: "mock", reason: "too big" } as never;
    },
  } as unknown as BridgeAdapter;
}

describe("probeCapacityUsd: upward ladder", () => {
  it("all rungs accepted -> caps at the ladder top (1.6m), a lower bound by design", async () => {
    expect(await probeCapacityUsd(adapterAcceptingUpTo(10_000_000), BASE)).toBe(1_600_000);
  });

  it("refusal mid-ladder -> the last accepted rung (100k accepted, 400k refused)", async () => {
    expect(await probeCapacityUsd(adapterAcceptingUpTo(250_000), BASE)).toBe(100_000);
  });

  it("boundary: exactly the rung value passes and is reported", async () => {
    expect(await probeCapacityUsd(adapterAcceptingUpTo(400_000), BASE)).toBe(400_000);
  });
});

describe("probeCapacityUsd: downward ladder", () => {
  it("first rung refused -> walks down and returns the first accepted (6k)", async () => {
    expect(await probeCapacityUsd(adapterAcceptingUpTo(9_000), BASE)).toBe(6_000);
  });

  it("the user's field case: refuses $1000 yet fills $500 -> reports 400", async () => {
    expect(await probeCapacityUsd(adapterAcceptingUpTo(500), BASE)).toBe(400);
  });

  it("only crumbs pass -> bottom rung 100", async () => {
    expect(await probeCapacityUsd(adapterAcceptingUpTo(150), BASE)).toBe(100);
  });

  it("nothing passes at all -> null (badge honestly hidden)", async () => {
    expect(await probeCapacityUsd(adapterAcceptingUpTo(10), BASE)).toBeNull();
  });
});

describe("probeCapacityUsd: discipline", () => {
  it("quotes are dry and the base request is never mutated", async () => {
    const log = { amounts: [] as number[], dry: [] as boolean[] };
    await probeCapacityUsd(adapterAcceptingUpTo(250_000), BASE, );
    const logged = { amounts: [] as number[], dry: [] as boolean[] };
    await probeCapacityUsd(adapterAcceptingUpTo(250_000, logged), BASE);
    expect(logged.dry.every(Boolean)).toBe(true);
    expect(BASE.amount).toBe("100");
    // budget: up-ladder stops at first refusal -> 25k, 100k, 400k = 3 calls
    expect(logged.amounts).toEqual([25_000, 100_000, 400_000]);
  });

  it("an adapter that throws is treated as a refusal, never propagates", async () => {
    const throwing = {
      id: "boom",
      quote: async () => {
        throw new Error("network down");
      },
    } as unknown as BridgeAdapter;
    await expect(probeCapacityUsd(throwing, BASE)).resolves.toBeNull();
  });

  it("worst case call budget stays at 5 (1 refused up + 4 down)", async () => {
    const logged = { amounts: [] as number[], dry: [] as boolean[] };
    await probeCapacityUsd(adapterAcceptingUpTo(10, logged), BASE);
    expect(logged.amounts).toEqual([25_000, 6_000, 1_500, 400, 100]);
  });
});
