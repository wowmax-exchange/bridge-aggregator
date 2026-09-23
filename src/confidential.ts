// Confidential (private) swaps — request parsing and routing policy.
//
// A confidential swap runs through Aurora Intents' private shard, which hides
// the origin wallet and the routing trail. Only the near-intents adapter can
// honour it: Allbridge, Axelar and Squid settle publicly, and a composite's
// WOWMAX Stellar leg is a public DEX swap that would expose the intermediate
// hop. Every endpoint that accepts `confidential: true` therefore restricts the
// pass to near-intents and disables composites, and refuses (400) a request
// that pins any other bridge instead of quietly answering with a public route.
//
// Parsing is strict on purpose: `confidential: "true"` (a string) used to fall
// through as false and produce a PUBLIC quote for a caller who asked for a
// private one. Anything other than a real boolean is now a 400.

export const CONFIDENTIAL_BRIDGE = "near-intents";

export type ParsedConfidential = { ok: true; value: boolean } | { ok: false; error: string };

export function parseConfidential(v: unknown): ParsedConfidential {
  if (v === undefined || v === null) return { ok: true, value: false };
  if (typeof v === "boolean") return { ok: true, value: v };
  const shown = String(JSON.stringify(v)).slice(0, 40);
  return { ok: false, error: `confidential must be a boolean (got ${shown})` };
}

/** Error text when a confidential request pins a bridge that cannot keep it private. */
export function confidentialBridgeConflict(
  confidential: boolean,
  bridge: string | undefined,
): string | null {
  if (!confidential || !bridge) return null;
  const label = bridge.toLowerCase();
  if (label === CONFIDENTIAL_BRIDGE) return null;
  return `confidential swaps are served by ${CONFIDENTIAL_BRIDGE} only; bridge=${bridge} cannot be honoured`;
}
