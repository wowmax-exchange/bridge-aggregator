// Core contracts for the WOWMAX cross-chain bridge aggregator (Deliverable 5).
//
// One BridgeAdapter interface, three implementations (Near Intents / Allbridge /
// Axelar). The aggregator collects quotes from every adapter that supports a
// request, ranks them by destination output (cost) with a finality penalty and a
// liquidity gate, auto-selects the winner, and exposes status / retry / refund
// for execution tracking. The Stellar destination leg is handed off to the
// router-v2 best-execution engine (see stellarLeg.ts).

export type BridgeId = "near-intents" | "allbridge" | "axelar" | "squid";

export const BRIDGE_IDS: BridgeId[] = ["near-intents", "allbridge", "axelar", "squid"];

/** A token on a specific chain, in operator-facing terms. */
export interface ChainAsset {
  /** Operator chain key, e.g. "ethereum-sepolia", "bsc", "stellar-testnet". */
  chain: string;
  /** Token symbol, e.g. "USDC", "USDT", "XLM". */
  symbol: string;
  /** Optional explicit on-chain address/contract. Adapters resolve it if absent. */
  address?: string;
  /** Optional decimals; adapters resolve from chain metadata if absent. */
  decimals?: number;
}

export interface BridgeRequest {
  /** Source asset (e.g. Sepolia USDC). */
  from: ChainAsset;
  /** Destination asset on Stellar (e.g. Stellar USDC). */
  to: ChainAsset;
  /** Human/float amount of the source token (e.g. "100.5"). */
  amount: string;
  /** Source-chain sender address. */
  sender: string;
  /** Stellar recipient (G... account or C... contract). */
  recipient: string;
  /** Slippage in basis points; adapter default applies when omitted. */
  slippageBps?: number;
  /**
   * Confidential swap (Aurora Intents private shard). Only the near-intents
   * adapter can honour it; every other bridge would settle publicly. Callers
   * that set this MUST also restrict the pass to near-intents and skip
   * composites — a composite's second leg runs publicly on Stellar and would
   * expose the intermediate hop. See the quote-compat handler in server.ts.
   */
  confidential?: boolean;
}

export interface BridgeQuote {
  bridge: BridgeId;
  ok: true;
  /** Float amount of the source token actually consumed. */
  amountIn: string;
  /** Float amount of the destination token delivered on Stellar (before router leg). */
  amountOut: string;
  amountInUsd: number | null;
  amountOutUsd: number | null;
  /** Bridge protocol fee in USD (cost dimension). null = not exposed. */
  bridgeFeeUsd: number | null;
  /** Source+destination gas in USD (cost dimension). null = not exposed. */
  gasFeeUsd: number | null;
  /** End-to-end finality estimate in seconds. null = bridge does not expose it. */
  etaSeconds: number | null;
  /** Route liquidity depth in USD. null = not exposed by the bridge. */
  liquidityUsd: number | null;
  /** Whether the amount fits available depth. true when depth is unknown but a route returned. */
  liquidityOk: boolean;
  /** Human-readable annotation about pricing/cost model, shown in the ranked table. */
  note?: string;
  /** Native bridge payload required to execute this quote. */
  raw: unknown;
}

export interface BridgeNoQuote {
  bridge: BridgeId;
  ok: false;
  /** Why no route/quote (no liquidity, unsupported pair, error text). */
  reason: string;
}

export type QuoteResult = BridgeQuote | BridgeNoQuote;

export interface TransferHandle {
  bridge: BridgeId;
  /** Tracking id: deposit address (Near/Axelar deposit model), src tx hash, or GMP id. */
  id: string;
  /** Source tx hash once broadcast (used by status APIs that key on it). */
  srcTxHash?: string;
  /** Chain symbol some status APIs require (e.g. Allbridge getTransferStatus). */
  chainSymbolForStatus?: string;
  meta?: Record<string, unknown>;
}

export type TransferState = "pending" | "success" | "failed" | "refunded";

export interface TransferStatus {
  state: TransferState;
  detail?: string;
  destTxHash?: string;
  refundTxHash?: string;
  /** Measured elapsed seconds when the bridge reports it (e.g. Axelar timeSpent). */
  elapsedSeconds?: number | null;
  raw?: unknown;
}

/**
 * Execution context. Signers are kept opaque (`unknown`) at the type level so the
 * core has no hard dependency on ethers/stellar-sdk; adapters narrow them.
 */
export interface ExecContext {
  /** ethers.Signer for the EVM source leg. */
  evmSigner?: unknown;
  /** ethers.Provider for the EVM source leg. */
  evmProvider?: unknown;
  /** Stellar signing material (Keypair or sign callback) for Stellar-side ops. */
  stellarSigner?: unknown;
}

export interface BridgeAdapter {
  id: BridgeId;
  /** Cheap, synchronous capability check for a request (chains/tokens wired). */
  supports(req: BridgeRequest): boolean;
  /** Fetch a live quote. Never throws — returns BridgeNoQuote on any failure. */
  quote(req: BridgeRequest, opts?: { dry?: boolean }): Promise<QuoteResult>;
  /**
   * Discovery: list the tokens this bridge can actually move on a given operator
   * chain key. Drives data-driven route building — the aggregator asks each
   * bridge what it supports instead of hard-coding token lists. Optional: a
   * bridge that cannot enumerate returns nothing and is simply skipped in
   * discovery (it still works via quote()). Never throws — returns [] on failure.
   */
  listTokens?(chainKey: string): Promise<TokenInfo[]>;
  /** Begin the transfer. Present only on adapters that can execute. */
  initiate?(quote: BridgeQuote, req: BridgeRequest, ctx: ExecContext): Promise<TransferHandle>;
  /** Poll transfer status. */
  status?(h: TransferHandle): Promise<TransferStatus>;
  /** Re-drive a stuck transfer (manual relay / gas top-up / claim). */
  retry?(h: TransferHandle, ctx: ExecContext): Promise<TransferHandle>;
  /** Trigger/observe a refund where the bridge supports it. */
  refund?(h: TransferHandle, ctx: ExecContext): Promise<TransferStatus>;
}

/**
 * A token a bridge can move on a specific chain, discovered from the bridge's own
 * registry (not hard-coded). `same-asset` bridges (Axelar ITS) move a token only
 * to chains where the SAME tokenId is registered; `pool` bridges (Allbridge) move
 * between chains that both hold the token in a pool; `swap` bridges (Near) can
 * convert, so any listed source token can reach any listed destination token.
 */
export interface TokenInfo {
  /** Token symbol as the bridge labels it (e.g. "USDC"). */
  symbol: string;
  /** On-chain address/contract/denom when the bridge exposes it. */
  address?: string;
  decimals?: number;
  /** Bridge-specific id used for routing (e.g. Axelar ITS tokenId, Allbridge poolAddress). */
  bridgeTokenId?: string;
}

/**
 * A unified row for the HTTP /bridge/quote response: either a direct bridge
 * quote or a composite (WOWMAX leg + bridge), merged on one net-USD axis so the
 * frontend can render a single ranked list.
 */
export interface RankedQuoteLike {
  kind: "direct" | "composite";
  /** "near-intents" / "allbridge" / "axelar" / "<bridge>+wowmax" for composites. */
  bridge: string;
  amountOut: string;
  amountOutUsd: number | null;
  netUsd: number | null;
  etaSeconds: number | null;
  note: string | null;
  /** Intermediate stable for composites (e.g. "USDC"). */
  via?: string;
  /** Filled by the server after sorting (1 = best); null when not USD-priced. */
  rank?: number | null;
  /** Max input the route can absorb, USD (liquidity depth); null when unknown. */
  maxAmountInUsd?: number | null;
}
