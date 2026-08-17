// Near Intents adapter — reuses the EXISTING gateway proxy that already serves
// the UI (api-gateway.wowmax.exchange/crosschain), which fronts the Near 1Click
// API. We do not duplicate 1Click auth or re-implement the solver path; we call
// the same /v0/tokens, /v0/quote, /v0/status surface the frontend uses.
//
// 1Click is mainnet-oriented (no Sepolia testnet). This adapter therefore
// participates as a quote source and a mainnet execution path; the Sepolia
// testnet demonstration is carried by Allbridge and Axelar.

import axios from "axios";
import type {
  BridgeAdapter,
  BridgeRequest,
  QuoteResult,
  BridgeQuote,
  TransferHandle,
  TransferStatus,
  TokenInfo,
} from "../types.js";

interface OneClickToken {
  assetId: string;
  decimals: number;
  blockchain: string;
  symbol: string;
  price?: string;
}

interface OneClickQuote {
  amountIn: string;
  amountInFormatted: string;
  amountInUsd: string;
  minAmountIn: string;
  amountOut: string;
  amountOutFormatted: string;
  amountOutUsd: string;
  deadline?: string;
  timeEstimate: number;
  depositAddress?: string;
  depositMemo?: string;
}

interface OneClickQuoteResponse {
  quote: OneClickQuote;
}

export interface NearIntentsOptions {
  gatewayUrl: string;
  /** Maps operator chain key -> 1Click blockchain id (e.g. "ethereum-sepolia" -> "eth"). */
  chainMap: Record<string, string>;
  defaultSlippageBps: number;
  /** Referral tag the gateway expects (UI sends "wowmax"). */
  referral: string;
  /** How long 1Click waits to collect solver quotes, ms (UI sends 0). */
  quoteWaitingTimeMs: number;
  /** Browser-like headers the gateway WAF expects (Origin/Referer/User-Agent). */
  headers: Record<string, string>;
  /** Stellar Horizon base URL, used to pre-check a non-native destination recipient
   *  (account exists + has the asset trustline) so we return a clean reason instead
   *  of the gateway's generic 500 when the recipient cannot receive the asset. */
  horizonUrl: string;
  /** 1Click blockchain ids whose ORIGIN deposit REQUIRES depositMode=MEMO (the
   *  deposit is a payment to a deposit address WITH a memo). 1Click documents
   *  Stellar as such a chain; SIMPLE mode is rejected for it. Lower-cased. */
  memoOriginChains: Set<string>;
}

export class NearIntentsAdapter implements BridgeAdapter {
  readonly id = "near-intents" as const;
  private tokenCache: OneClickToken[] | null = null;

  constructor(private opts: NearIntentsOptions) {}

  supports(req: BridgeRequest): boolean {
    return this.opts.chainMap[req.from.chain] !== undefined && this.opts.chainMap[req.to.chain] !== undefined;
  }

  private async tokens(): Promise<OneClickToken[]> {
    if (this.tokenCache) return this.tokenCache;
    const res = await axios.get<OneClickToken[]>(`${this.opts.gatewayUrl}/v0/tokens`, {
      timeout: 20_000,
      headers: this.opts.headers,
    });
    this.tokenCache = res.data;
    return res.data;
  }

  // Discovery: every 1Click token whose blockchain matches this operator chain
  // key. 1Click is a swap bridge, so any of these source tokens can reach any
  // destination token; the route builder treats Near's lists accordingly.
  async listTokens(chainKey: string): Promise<TokenInfo[]> {
    try {
      const blockchain = this.opts.chainMap[chainKey];
      if (!blockchain) return [];
      const list = await this.tokens();
      return list
        .filter((t) => t.blockchain === blockchain)
        .map((t) => ({ symbol: t.symbol, address: t.assetId, decimals: t.decimals }));
    } catch {
      return [];
    }
  }

  private async resolveToken(chainKey: string, symbol: string, explicit?: string): Promise<OneClickToken> {
    const blockchain = this.opts.chainMap[chainKey];
    const list = await this.tokens();
    const hit = list.find((t) =>
      explicit
        ? t.assetId === explicit || (t.blockchain === blockchain && t.symbol.toUpperCase() === symbol.toUpperCase())
        : t.blockchain === blockchain && t.symbol.toUpperCase() === symbol.toUpperCase(),
    );
    if (!hit) throw new Error(`no 1Click asset for ${symbol} on ${chainKey} (${blockchain})`);
    return hit;
  }

  // Returns a clean failure reason if the Stellar recipient definitively cannot
  // receive the (non-native) asset: the account does not exist (404), or it
  // exists but holds no trustline for the asset code. Returns null when the
  // recipient can receive OR when we cannot determine (Horizon/network error) —
  // failing open so a valid route is never blocked by a transient lookup error.
  private async stellarRecipientBlocker(recipient: string, symbol: string): Promise<string | null> {
    try {
      const res = await axios.get(`${this.opts.horizonUrl}/accounts/${recipient}`, {
        timeout: 15_000,
        validateStatus: (s) => s === 200 || s === 404,
      });
      if (res.status === 404) {
        return `near: recipient not activated on Stellar — cannot receive ${symbol} (needs account + trustline; XLM works as it is native)`;
      }
      const balances: Array<{ asset_code?: string }> = res.data?.balances ?? [];
      const hasTrustline = balances.some((b) => (b.asset_code ?? "").toUpperCase() === symbol.toUpperCase());
      if (!hasTrustline) {
        return `near: recipient has no ${symbol} trustline on Stellar — cannot receive (XLM works as it is native)`;
      }
      return null;
    } catch {
      return null; // fail open: undeterminable -> let the gateway decide
    }
  }

  async quote(req: BridgeRequest, opts?: { dry?: boolean }): Promise<QuoteResult> {
    try {
      const srcTok = await this.resolveToken(req.from.chain, req.from.symbol, req.from.address);
      const dstTok = await this.resolveToken(req.to.chain, req.to.symbol, req.to.address);

      // Non-native Stellar assets (e.g. USDC) require the recipient account to
      // exist AND hold a trustline for that asset. 1Click rejects such a quote
      // with a generic "Internal server error" (HTTP 400) when the recipient
      // cannot receive — which is indistinguishable from a real fault in the raw
      // body. Pre-check Horizon so the comparison shows a clean, true reason.
      // XLM is native (no trustline; a transfer auto-creates the account), so it
      // is never pre-checked. Fail open on Horizon/network errors: if we cannot
      // determine, we let the gateway answer rather than block a valid route.
      if (dstTok.blockchain === "stellar" && dstTok.symbol.toUpperCase() !== "XLM") {
        const block = await this.stellarRecipientBlocker(req.recipient, dstTok.symbol);
        if (block) return { bridge: this.id, ok: false, reason: block };
      }

      const slippageBps = req.slippageBps ?? this.opts.defaultSlippageBps;
      const decimals = req.from.decimals ?? srcTok.decimals;
      // 1Click expects `amount` as an integer in the origin asset's smallest unit.
      const amountSmallest = toSmallestUnit(req.amount, decimals);

      // Some origin chains (e.g. Stellar) reject SIMPLE deposits and REQUIRE
      // depositMode=MEMO: the deposit is a payment to depositAddress WITH a memo.
      // 1Click returns depositMemo in that case; the wallet must include it.
      const depositMode = this.opts.memoOriginChains.has(srcTok.blockchain.toLowerCase()) ? "MEMO" : "SIMPLE";

      // dry:true = price-only ranking quote (no committed intent, no deposit
      // address). dry:false is requested ONLY at Confirm to mint the actual
      // deposit address+memo — so browsing/refresh no longer spams committed
      // intents, and the 20-min deadline starts counting from Confirm.
      const dry = opts?.dry ?? true;

      const params = {
        dry,
        depositMode,
        swapType: "EXACT_INPUT",
        slippageTolerance: slippageBps,
        originAsset: srcTok.assetId,
        depositType: "ORIGIN_CHAIN",
        destinationAsset: dstTok.assetId,
        amount: amountSmallest,
        // Refund routing. A confidential swap MUST refund into the confidential
        // Intents balance, not publicly on the origin chain: ORIGIN_CHAIN would
        // send the money straight back to the origin wallet, re-establishing on
        // chain exactly the origin<->destination link the private shard hides —
        // a failed swap would undo the privacy of a successful one. Confirmed
        // by Aurora 2026-08-17.
        //
        // refundTo stays the origin EVM address either way, but CONFIDENTIAL_INTENTS
        // requires it LOWERCASED (NEAR Intents account abstraction resolves
        // accounts by exact string; a checksummed address is rejected with
        // "refundTo is not valid"). ORIGIN_CHAIN accepts either casing, so the
        // lowercasing is scoped to the confidential branch rather than applied
        // globally — measured on both refund types, 2026-08-17.
        refundType: req.confidential ? "CONFIDENTIAL_INTENTS" : "ORIGIN_CHAIN",
        // Lowercasing applies to EVM addresses ONLY. Stellar (and Tron base58)
        // addresses are case-SENSITIVE, and Aurora does not validate them in
        // this field: a lowercased Stellar address is accepted with a 200 while
        // the correctly-cased one is rejected — measured 2026-08-17. Lowercasing
        // unconditionally therefore produced a valid-looking quote whose refund
        // would go to an account that does not exist. Scope it by format.
        refundTo:
          req.confidential && /^0x[0-9a-fA-F]{40}$/.test(req.sender)
            ? req.sender.toLowerCase()
            : req.sender,
        recipientType: "DESTINATION_CHAIN",
        recipient: req.recipient,
        deadline: new Date(Date.now() + 20 * 60 * 1000).toISOString(),
        quoteWaitingTimeMs: this.opts.quoteWaitingTimeMs,
        referral: this.opts.referral,
        // Confidential swaps: routed through Aurora's private NEAR shard, which
        // hides the origin wallet and the routing trail. The gateway validates
        // the mode, refuses it on a non-Aurora upstream, and verifies the
        // upstream echo before returning — so a 200 here already means the
        // quote is genuinely confidential and this adapter needs no re-check.
        // "basic", not "advanced": Aurora confirmed on 2026-08-17 that the two
        // are functionally identical today and that advanced is where future
        // confidentiality features will land. They recommend basic, and we
        // agree — an upstream that silently changes behaviour under us in
        // production is a liability. Switching back is one word here plus the
        // matching value on the client; the gateway accepts either.
        ...(req.confidential ? { confidentiality: "basic" } : {}),
      };

      const res = await axios.post<OneClickQuoteResponse>(`${this.opts.gatewayUrl}/v0/quote`, params, {
        timeout: 30_000,
        headers: this.opts.headers,
      });
      const q = res.data.quote;
      return {
        bridge: this.id,
        ok: true,
        amountIn: q.amountInFormatted,
        amountOut: q.amountOutFormatted,
        amountInUsd: numOrNull(q.amountInUsd),
        amountOutUsd: numOrNull(q.amountOutUsd),
        // 1Click bakes fees into amountOut; the implied spread is the cost.
        bridgeFeeUsd: spreadUsd(q.amountInUsd, q.amountOutUsd),
        gasFeeUsd: null,
        etaSeconds: q.timeEstimate,
        liquidityUsd: null,
        liquidityOk: true,
        raw: q,
      };
    } catch (e: unknown) {
      return { bridge: this.id, ok: false, reason: errMsg(e) };
    }
  }

  // Execution model: the quote returns a depositAddress; the user funds it on the
  // source chain, then we submit the hash and poll status (same as the UI).
  async initiate(quote: BridgeQuote): Promise<TransferHandle> {
    const q = quote.raw as OneClickQuote;
    if (!q.depositAddress) throw new Error("1Click quote has no depositAddress");
    return { bridge: this.id, id: q.depositAddress, meta: { memo: q.depositMemo } };
  }

  async status(h: TransferHandle): Promise<TransferStatus> {
    try {
      const res = await axios.get(`${this.opts.gatewayUrl}/v0/status`, {
        // 1Click routes Stellar MEMO-mode deposits on a SHARED deposit address;
        // the per-quote binding is the memo. Without it the gateway 404s
        // ("deposit address not found"). Forward memo when we have it.
        params: h.meta?.memo
          ? { depositAddress: h.id, depositMemo: h.meta.memo }
          : { depositAddress: h.id },
        timeout: 20_000,
        headers: this.opts.headers,
      });
      const s = String(res.data?.status ?? "").toUpperCase();
      const state =
        s === "SUCCESS"
          ? "success"
          : s === "FAILED"
            ? "failed"
            : s === "REFUNDED"
              ? "refunded"
              : "pending";
      return { state, detail: s, raw: res.data };
    } catch (e: unknown) {
      return { state: "pending", detail: errMsg(e) };
    }
  }
}

function numOrNull(s: string | undefined): number | null {
  if (s === undefined) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

// Convert a float amount string to an integer string in the token's smallest
// unit, without floating-point drift (string math).
function toSmallestUnit(amountFloat: string, decimals: number): string {
  const neg = amountFloat.trim().startsWith("-");
  const s = neg ? amountFloat.trim().slice(1) : amountFloat.trim();
  const [intPart = "0", fracRaw = ""] = s.split(".");
  const frac = (fracRaw + "0".repeat(decimals)).slice(0, decimals);
  const combined = (intPart + frac).replace(/^0+(?=\d)/, "");
  return (neg ? "-" : "") + (combined.length === 0 ? "0" : combined);
}

function spreadUsd(inUsd: string | undefined, outUsd: string | undefined): number | null {
  const a = numOrNull(inUsd);
  const b = numOrNull(outUsd);
  if (a === null || b === null) return null;
  return Math.max(a - b, 0);
}

function errMsg(e: unknown): string {
  if (axios.isAxiosError(e)) {
    const status = e.response?.status ?? "";
    const body = e.response?.data;
    const bodyStr =
      body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
    return `${status} ${e.message}${bodyStr ? ` | ${bodyStr.slice(0, 500)}` : ""}`.trim();
  }
  return e instanceof Error ? e.message : String(e);
}
