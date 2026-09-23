import { describe, it, expect } from "vitest";
import {
  CONFIDENTIAL_BRIDGE,
  confidentialBridgeConflict,
  parseConfidential,
} from "../../src/confidential.js";

describe("parseConfidential", () => {
  it("treats absent/null as public", () => {
    expect(parseConfidential(undefined)).toEqual({ ok: true, value: false });
    expect(parseConfidential(null)).toEqual({ ok: true, value: false });
  });
  it("accepts real booleans", () => {
    expect(parseConfidential(true)).toEqual({ ok: true, value: true });
    expect(parseConfidential(false)).toEqual({ ok: true, value: false });
  });
  it("rejects look-alikes instead of downgrading them to public", () => {
    for (const v of ["true", "false", 1, 0, "basic", {}, []]) {
      const r = parseConfidential(v);
      expect(r.ok).toBe(false);
    }
  });
});

describe("confidentialBridgeConflict", () => {
  it("is silent for public requests and for near-intents", () => {
    expect(confidentialBridgeConflict(false, "squid")).toBeNull();
    expect(confidentialBridgeConflict(true, undefined)).toBeNull();
    expect(confidentialBridgeConflict(true, CONFIDENTIAL_BRIDGE)).toBeNull();
    expect(confidentialBridgeConflict(true, "Near-Intents")).toBeNull();
  });
  it("refuses public bridges and composites", () => {
    for (const b of ["squid", "allbridge", "axelar", "near-intents+wowmax", "allbridge+wowmax"]) {
      expect(confidentialBridgeConflict(true, b)).toMatch(/near-intents only/);
    }
  });
});
