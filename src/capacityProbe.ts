// Route-capacity probe for RFQ-style bridges that publish no limits (Near
// Intents solvers, Squid Coral inventory): the only way to learn how much a
// route can absorb is to ask. Ascending dry quotes walk a fixed USD ladder;
// the last accepted rung is a conservative LOWER BOUND on capacity (never an
// upper estimate — the badge must not overpromise). Quotes are price-only
// (dry / quoteOnly), commit nothing, and are spaced out to stay polite.
//
// The ladder is deliberately amount-independent so the cached result is a
// property of the (bridge, pair), not of whatever amount the user happened to
// type. Callers must only invoke this when the INPUT token is a USD stable —
// the ladder is denominated in input-token units and equates them to USD.

import type { BridgeAdapter, BridgeRequest } from "./types.js";

const LADDER_UP_USD = [25_000, 100_000, 400_000, 1_600_000];
// When even the first rung refuses, walk downward in the same /4 geometry the
// upward ladder uses (x4): tiny routes are still alive — some pairs refuse
// $1000 yet fill $500 — and "bring only hundreds here" is exactly the signal
// the badge exists to deliver. The last accepted rung stays a conservative
// lower bound (a 400 badge on a ~500-capacity route underpromises, never over).
const LADDER_DOWN_USD = [6_000, 1_500, 400, 100];
const STEP_PAUSE_MS = 250;

async function rungOk(adapter: BridgeAdapter, base: BridgeRequest, usd: number): Promise<boolean> {
  const req: BridgeRequest = { ...base, amount: String(usd) };
  try {
    const q = await adapter.quote(req, { dry: true });
    return q.ok;
  } catch {
    return false;
  }
}

const pause = () => new Promise((r) => setTimeout(r, STEP_PAUSE_MS));

export async function probeCapacityUsd(
  adapter: BridgeAdapter,
  base: BridgeRequest,
): Promise<number | null> {
  let lastOk: number | null = null;
  for (const usd of LADDER_UP_USD) {
    if (!(await rungOk(adapter, base, usd))) break;
    lastOk = usd;
    await pause();
  }
  if (lastOk !== null) return lastOk;
  // First rung refused — walk down until something passes.
  for (const usd of LADDER_DOWN_USD) {
    await pause();
    if (await rungOk(adapter, base, usd)) return usd;
  }
  return null;
}
