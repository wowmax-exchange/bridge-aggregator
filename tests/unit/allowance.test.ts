import { describe, it, expect } from "vitest";
import { AllbridgeAdapter } from "../../src/adapters/allbridge.js";
import type { BridgeRequest } from "../../src/types.js";

// buildUnsignedTxs is a self-contained method: we instantiate the adapter shell
// via Object.create (no real SDK boot) and inject exactly the surfaces it
// touches - sdk.bridge.getAllowance / rawTxBuilder.approve|send, findToken,
// opts.chainMap. This pins the allowance decision table:
//   allowance >= amount    -> []                    (single-signature UX)
//   0 < allowance < amount -> [approve(0), approve] (USDT reset-first)
//   allowance == 0         -> [approve]
//   getAllowance throws    -> [approve]             (previous behaviour)

const REQ: BridgeRequest = {
  from: { chain: "eth", symbol: "USDT" },
  to: { chain: "stellar", symbol: "USDC" },
  amount: "150",
  sender: "0xowner",
  recipient: "GRECIPIENT",
};

const TOKEN = { tokenAddress: "0xtoken", bridgeAddress: "0xspender" };

function makeAdapter(allowance: string | null) {
  const calls: { approveAmounts: (string | undefined)[]; allowanceAsked: boolean } = {
    approveAmounts: [],
    allowanceAsked: false,
  };
  const ad = Object.create(AllbridgeAdapter.prototype) as InstanceType<typeof AllbridgeAdapter> & {
    sdk: unknown;
    opts: unknown;
    findToken: unknown;
  };
  ad.opts = { chainMap: { eth: "ETH", stellar: "SRB" } };
  ad.findToken = async () => TOKEN;
  ad.sdk = {
    bridge: {
      getAllowance: async () => {
        calls.allowanceAsked = true;
        if (allowance === null) throw new Error("rpc down");
        return allowance;
      },
      rawTxBuilder: {
        approve: async (p: { amount?: string }) => {
          calls.approveAmounts.push(p.amount);
          return { to: TOKEN.tokenAddress, data: "0xapprove", value: "0" };
        },
        send: async () => ({ to: "0xbridge", data: "0xsend", value: "1" }),
      },
    },
  };
  return { ad, calls };
}

describe("AllbridgeAdapter.buildUnsignedTxs allowance branches", () => {
  it("allowance covers the amount -> zero approvals, straight to send", async () => {
    const { ad, calls } = makeAdapter("500");
    const out = await ad.buildUnsignedTxs(REQ);
    expect(calls.allowanceAsked).toBe(true);
    expect(out.approveTxs).toHaveLength(0);
    expect(out.approveTx).toBeNull();
    expect(out.sendTx).toBeTruthy();
  });

  it("allowance exactly equals the amount -> still zero approvals (>= boundary)", async () => {
    const { ad } = makeAdapter("150");
    const out = await ad.buildUnsignedTxs(REQ);
    expect(out.approveTxs).toHaveLength(0);
  });

  it("stale partial allowance -> reset-to-zero FIRST, then the real approve", async () => {
    const { ad, calls } = makeAdapter("40");
    const out = await ad.buildUnsignedTxs(REQ);
    expect(out.approveTxs).toHaveLength(2);
    // ordered: the SDK-built reset (amount "0") precedes the max approve (no amount)
    expect(calls.approveAmounts).toEqual(["0", undefined]);
    expect(out.approveTx).toBe(out.approveTxs[0]);
  });

  it("zero allowance -> the single classic approve", async () => {
    const { ad, calls } = makeAdapter("0");
    const out = await ad.buildUnsignedTxs(REQ);
    expect(out.approveTxs).toHaveLength(1);
    expect(calls.approveAmounts).toEqual([undefined]);
  });

  it("getAllowance failure degrades to the previous behaviour: one approve, no crash", async () => {
    const { ad } = makeAdapter(null);
    const out = await ad.buildUnsignedTxs(REQ);
    expect(out.approveTxs).toHaveLength(1);
    expect(out.sendTx).toBeTruthy();
  });

  it("spender surfaced from the token's bridgeAddress", async () => {
    const { ad } = makeAdapter("500");
    const out = await ad.buildUnsignedTxs(REQ);
    expect(out.spender).toBe("0xspender");
    expect(out.chainSymbol).toBe("ETH");
  });
});
