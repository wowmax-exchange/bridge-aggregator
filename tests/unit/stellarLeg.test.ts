import { describe, it, expect } from "vitest";
import { stroopsToHuman } from "../../src/stellarLeg.js";

// Pinned to the live production adapter response of 2026-07-04:
// 100 XLM in -> amountIn "1000000000", amountOut "205991792" (20.5991792 USDC).
describe("stroopsToHuman", () => {
  it("converts raw 7-decimal stroops from the captured production response", () => {
    expect(stroopsToHuman("205991792")).toBe("20.5991792");
    expect(stroopsToHuman("1000000000")).toBe("100");
  });
  it("handles sub-unit and unit-boundary amounts without float drift", () => {
    expect(stroopsToHuman("5")).toBe("0.0000005");
    expect(stroopsToHuman("10000000")).toBe("1");
    expect(stroopsToHuman("10000001")).toBe("1.0000001");
  });
  it("trims trailing zeros but keeps significant fraction", () => {
    expect(stroopsToHuman("20500000")).toBe("2.05");
    expect(stroopsToHuman("0")).toBe("0");
  });
  it("rejects anything that is not a plain non-negative integer string", () => {
    expect(stroopsToHuman("")).toBeNull();
    expect(stroopsToHuman("12.5")).toBeNull();
    expect(stroopsToHuman("-5")).toBeNull();
    expect(stroopsToHuman("abc")).toBeNull();
  });
});
