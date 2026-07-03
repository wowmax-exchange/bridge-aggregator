// Squid (squidrouter.com) adapter — quote source via Squid's v2 /route API.
//
// Squid routes Stellar through its Coral V2 / "Squid Intents" RFQ liquidity
// (provider tokka-v2), reaching Stellar where Near and Allbridge are the only
// other paths. Stellar is NOT listed by Squid's public /v2/chains (which only
// enumerates its 84 EVM/Cosmos/Sui chains); the Stellar chain id is
// "stellar-mainnet" and tokens are addressed by their Soroban contract id
// (XLM = CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA). The public
// chains list therefore cannot be used for discovery here; the chain/token map
// is supplied by the operator (env), the same data-driven pattern the other
// adapters use, just sourced from config instead of a live list.
//
// This adapter provides quotes (ranking). Execution for a Stellar source leg
// needs a quoteOnly=false call to obtain the Stellar transactionRequest and a
// Stellar signer; that is handled by the frontend/execute path, not here.

import axios from "axios";
import type { BridgeAdapter, BridgeRequest, QuoteResult, TokenInfo } from "../types.js";

/** A token Squid can move on one operator chain, from operator config. */
export interface SquidToken {
  /** Token symbol, e.g. "XLM", "USDC", "BNB". */
  symbol: string;
  /** Squid token address: Soroban contract (Stellar) or 0x address (EVM).
   *  For EVM native gas use the 0xeee..eee sentinel Squid expects. */
  address: string;
  decimals: number;
}

export interface SquidOptions {
  /** Squid v2 API base, e.g. "https://v2.api.squidrouter.com/v2". */
  apiUrl: string;
  /** Squid integrator id (x-integrator-id header). */
  integratorId: string;
  /** Maps operator chain key -> Squid chain id ("stellar"->"stellar-mainnet", "bsc"->"56"). */
  chainMap: Record<string, string>;
  /** Maps operator chain key -> token symbol -> token (address+decimals). */
  tokenMap: Record<string, Record<string, SquidToken>>;
  defaultSlippageBps: number;
  /** Browser-like headers Squid's WAF expects (Cloudflare blocks default UAs with 1010).
   *  Squid also validates Origin/Referer against the integrator id (cross-origin
   *  check); set them to the origin the integrator id is registered for. */
  headers: Record<string, string>;
}

/** Execute-shape returned by a quoteOnly=false route: the single source-chain
 *  transaction that moves funds to Squid's Coral deposit address (DEPOSIT_ADDRESS_CALLDATA).
 *  Stellar source: `data` is a base64 TransactionEnvelope XDR (payment to `target`
 *  with the RFQ order-id memo) to sign as-is and submit to Horizon. EVM source:
 *  { target=token/contract, data=calldata, value } to sendTransaction. */
export interface SquidExecution {
  ok: true;
  sourceKind: "stellar" | "evm";
  type: string;
  target: string;
  data: string;
  value: string;
  requestId: string;
  amountOut: string;
  toDecimals: number;
  // EVM sources only: the multicall router (== target) pulls fromToken via
  // transferFrom, so the user must approve fromToken -> target for approveAmount
  // BEFORE the send tx — otherwise it reverts on estimateGas ("gas exceeds block
  // limit"). null on Stellar (Soroban auth is embedded in the send XDR).
  approveToken: string | null;
  approveSpender: string | null;
  approveAmount: string | null;
}
export interface SquidExecutionError {
  ok: false;
  reason: string;
}

// ---- Squid /route response (only the fields we read) ----
interface SquidFeeCost {
  amountUsd?: string;
  name?: string;
}
interface SquidEstimate {
  fromAmount?: string;
  toAmount?: string;
  toAmountMin?: string;
  exchangeRate?: string;
  aggregatePriceImpact?: string;
  aggregateSlippage?: number;
  fromAmountUSD?: string;
  toAmountUSD?: string;
  toAmountMinUSD?: string;
  estimatedRouteDuration?: number;
  feeCosts?: SquidFeeCost[];
  gasCosts?: SquidFeeCost[];
}
interface SquidRoute {
  estimate?: SquidEstimate;
  transactionRequest?: unknown;
  quoteId?: string;
}
interface SquidRouteResponse {
  route?: SquidRoute;
}

export class SquidAdapter implements BridgeAdapter {
  readonly id = "squid" as const;

  constructor(private opts: SquidOptions) {}

  supports(req: BridgeRequest): boolean {
    return (
      this.opts.chainMap[req.from.chain] !== undefined &&
      this.opts.chainMap[req.to.chain] !== undefined &&
      this.resolveToken(req.from.chain, req.from.symbol, req.from.address) !== null &&
      this.resolveToken(req.to.chain, req.to.symbol, req.to.address) !== null
    );
  }

  // Discovery: Squid's Stellar tokens are not enumerable from the public chains
  // list, so this returns the operator-configured tokens for the chain. A chain
  // with no configured tokens yields nothing and is skipped in discovery (the
  // adapter still quotes when called directly).
  async listTokens(chainKey: string): Promise<TokenInfo[]> {
    const m = this.opts.tokenMap[chainKey];
    if (!m) return [];
    return Object.values(m).map((t) => ({
      symbol: t.symbol,
      address: t.address,
      decimals: t.decimals,
    }));
  }

  private resolveToken(chainKey: string, symbol: string, explicit?: string): SquidToken | null {
    const m = this.opts.tokenMap[chainKey];
    if (!m) return null;
    const bySymbol = m[symbol.toUpperCase()];
    if (bySymbol) return bySymbol;
    if (explicit) {
      const hit = Object.values(m).find((t) => t.address.toLowerCase() === explicit.toLowerCase());
      if (hit) return hit;
    }
    return null;
  }

  async quote(req: BridgeRequest): Promise<QuoteResult> {
    try {
      const fromChain = this.opts.chainMap[req.from.chain];
      const toChain = this.opts.chainMap[req.to.chain];
      const fromTok = this.resolveToken(req.from.chain, req.from.symbol, req.from.address);
      const toTok = this.resolveToken(req.to.chain, req.to.symbol, req.to.address);
      if (!fromChain || !toChain || !fromTok || !toTok) {
        return { bridge: this.id, ok: false, reason: "squid: unsupported chain/token pair" };
      }

      const slippageBps = req.slippageBps ?? this.opts.defaultSlippageBps;
      const fromAmount = toSmallestUnit(req.amount, req.from.decimals ?? fromTok.decimals);

      // quoteOnly: a pure price quote, no transactionRequest built (that needs a
      // real fromAddress/signer at execute time). Squid accepts a placeholder
      // Stellar address for quoteOnly; we send the actual sender when present.
      // In quoteOnly mode Squid prices the route without binding it to a wallet.
      // Its own frontend sends a placeholder source address (the all-zero Stellar
      // account GAAA…AWHF), NOT the real sender — and the RFQ provider (tokka-v2)
      // only returns a clean quote for that placeholder. Sending a real Stellar
      // address here makes the RFQ try to reserve liquidity for that specific
      // account and reply "Low liquidity". So for a Stellar source we send the
      // same placeholder Squid uses; the real sender is only needed at execute
      // time (quoteOnly=false), when the Stellar transactionRequest is built.
      const STELLAR_QUOTE_PLACEHOLDER = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
      const fromChainIsStellar = fromChain.toLowerCase().startsWith("stellar");
      const quoteFromAddress = fromChainIsStellar ? STELLAR_QUOTE_PLACEHOLDER : req.sender;

      const body = {
        fromChain,
        toChain,
        fromToken: fromTok.address,
        toToken: toTok.address,
        fromAmount,
        fromAddress: quoteFromAddress,
        toAddress: req.recipient,
        slippage: slippageBps / 100, // Squid expects a percent (e.g. 1.5), bps/100.
        quoteOnly: true,
      };

      const res = await axios.post<SquidRouteResponse>(`${this.opts.apiUrl}/route`, body, {
        timeout: 30_000,
        headers: { ...this.opts.headers, "x-integrator-id": this.opts.integratorId },
      });

      const est = res.data.route?.estimate;
      if (!est || est.toAmount === undefined) {
        return { bridge: this.id, ok: false, reason: "squid: no route" };
      }

      const amountIn = fromUnits(
        est.fromAmount ?? fromAmount,
        req.from.decimals ?? fromTok.decimals
      );
      const amountOut = fromUnits(est.toAmount, toTok.decimals);
      const amountInUsd = numOrNull(est.fromAmountUSD);
      const amountOutUsd = numOrNull(est.toAmountUSD);

      // Squid exposes explicit fee costs (platform + destination execution) in
      // USD; sum them as the bridge fee. gasCosts on a Stellar source are
      // negligible (paid in XLM) and reported separately — kept out of bridgeFee
      // and folded into gasFeeUsd when present.
      const bridgeFeeUsd = sumUsd(est.feeCosts);
      const gasFeeUsd = sumUsd(est.gasCosts);

      const slippagePct = typeof est.aggregateSlippage === "number" ? est.aggregateSlippage : null;
      const note =
        `Squid Intents (Coral V2 RFQ)` +
        (slippagePct !== null ? `, slippage ${slippagePct}%` : "") +
        (est.aggregatePriceImpact ? `, impact ${est.aggregatePriceImpact}%` : "");

      return {
        bridge: this.id,
        ok: true,
        amountIn,
        amountOut,
        amountInUsd,
        amountOutUsd,
        bridgeFeeUsd,
        gasFeeUsd,
        etaSeconds:
          typeof est.estimatedRouteDuration === "number" ? est.estimatedRouteDuration : null,
        liquidityUsd: null,
        liquidityOk: true,
        note,
        raw: res.data.route,
      };
    } catch (e: unknown) {
      return { bridge: this.id, ok: false, reason: errMsg(e) };
    }
  }

  // Execute path: a quoteOnly=false route bound to the REAL sender, returning the
  // single source-chain transaction to sign. Stellar source uses the real sender
  // (NOT the quote placeholder) so Squid builds the Stellar payment XDR with the
  // RFQ order-id memo; EVM source returns the token transfer calldata. Called only
  // at Confirm (server quote-compat, dry=false) — never on a refresh — because it
  // reserves the RFQ order and pins the account sequence into the XDR.
  async buildExecution(req: BridgeRequest): Promise<SquidExecution | SquidExecutionError> {
    try {
      const fromChain = this.opts.chainMap[req.from.chain];
      const toChain = this.opts.chainMap[req.to.chain];
      const fromTok = this.resolveToken(req.from.chain, req.from.symbol, req.from.address);
      const toTok = this.resolveToken(req.to.chain, req.to.symbol, req.to.address);
      if (!fromChain || !toChain || !fromTok || !toTok) {
        return { ok: false, reason: "squid: unsupported chain/token pair" };
      }
      if (!req.sender) {
        return { ok: false, reason: "squid: execute needs a real sender address" };
      }

      const slippageBps = req.slippageBps ?? this.opts.defaultSlippageBps;
      const fromAmount = toSmallestUnit(req.amount, req.from.decimals ?? fromTok.decimals);
      const fromChainIsStellar = fromChain.toLowerCase().startsWith("stellar");

      const body = {
        fromChain,
        toChain,
        fromToken: fromTok.address,
        toToken: toTok.address,
        fromAmount,
        fromAddress: req.sender,
        toAddress: req.recipient,
        slippage: slippageBps / 100,
        quoteOnly: false,
      };

      const res = await axios.post<SquidRouteResponse>(`${this.opts.apiUrl}/route`, body, {
        timeout: 30_000,
        headers: { ...this.opts.headers, "x-integrator-id": this.opts.integratorId },
      });

      const route = res.data.route;
      const tr = route?.transactionRequest as
        | { type?: string; target?: string; data?: string; value?: string }
        | undefined;
      if (!tr || !tr.target || !tr.data) {
        return { ok: false, reason: "squid: no transactionRequest in execute route" };
      }
      const est = route?.estimate;
      const amountOut = est?.toAmount !== undefined ? fromUnits(est.toAmount, toTok.decimals) : "";

      return {
        ok: true,
        sourceKind: fromChainIsStellar ? "stellar" : "evm",
        type: tr.type ?? "",
        target: tr.target,
        data: tr.data,
        value: tr.value ?? "0",
        requestId: route?.quoteId ?? "",
        amountOut,
        toDecimals: toTok.decimals,
        approveToken: fromChainIsStellar ? null : fromTok.address,
        approveSpender: fromChainIsStellar ? null : tr.target,
        approveAmount: fromChainIsStellar ? null : fromAmount,
      };
    } catch (e: unknown) {
      return { ok: false, reason: errMsg(e) };
    }
  }

  // Status of a submitted Squid transfer. For Coral V2 / Squid Intents the quoteId
  // is REQUIRED (RFQ tracking); we pass requestId as quoteId (they coincide in the
  // route response). Chain keys are mapped to Squid ids via the operator chainMap.
  async getStatus(p: {
    transactionId: string;
    requestId: string;
    fromChainKey: string;
    toChainKey: string;
  }): Promise<unknown> {
    const fromChainId = this.opts.chainMap[p.fromChainKey] ?? p.fromChainKey;
    const toChainId = this.opts.chainMap[p.toChainKey] ?? p.toChainKey;
    const res = await axios.get(`${this.opts.apiUrl}/status`, {
      params: {
        transactionId: p.transactionId,
        requestId: p.requestId,
        quoteId: p.requestId,
        fromChainId,
        toChainId,
      },
      timeout: 20_000,
      headers: { ...this.opts.headers, "x-integrator-id": this.opts.integratorId },
    });
    return res.data;
  }
}

function numOrNull(s: string | undefined): number | null {
  if (s === undefined) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function sumUsd(costs: SquidFeeCost[] | undefined): number | null {
  if (!costs || costs.length === 0) return null;
  let total = 0;
  let seen = false;
  for (const c of costs) {
    const n = numOrNull(c.amountUsd);
    if (n !== null) {
      total += n;
      seen = true;
    }
  }
  return seen ? total : null;
}

// Float amount string -> integer string in smallest unit (string math, no drift).
function toSmallestUnit(amountFloat: string, decimals: number): string {
  const neg = amountFloat.trim().startsWith("-");
  const s = neg ? amountFloat.trim().slice(1) : amountFloat.trim();
  const [intPart = "0", fracRaw = ""] = s.split(".");
  const frac = (fracRaw + "0".repeat(decimals)).slice(0, decimals);
  const combined = (intPart + frac).replace(/^0+(?=\d)/, "");
  return (neg ? "-" : "") + (combined.length === 0 ? "0" : combined);
}

// Integer smallest-unit string -> human float string (no floating-point drift).
function fromUnits(amount: string, decimals: number): string {
  const neg = amount.trim().startsWith("-");
  const digits = (neg ? amount.trim().slice(1) : amount.trim()).replace(/^0+(?=\d)/, "");
  const padded = digits.padStart(decimals + 1, "0");
  const intPart = padded.slice(0, padded.length - decimals) || "0";
  const fracPart = decimals > 0 ? padded.slice(padded.length - decimals) : "";
  const trimmedFrac = fracPart.replace(/0+$/, "");
  const out = trimmedFrac.length > 0 ? `${intPart}.${trimmedFrac}` : intPart;
  return (neg ? "-" : "") + out;
}

function errMsg(e: unknown): string {
  if (axios.isAxiosError(e)) {
    const status = e.response?.status ?? "";
    const body = e.response?.data;
    const bodyStr =
      body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
    return `squid: ${status} ${e.message}${bodyStr ? ` | ${bodyStr.slice(0, 500)}` : ""}`.trim();
  }
  return `squid: ${e instanceof Error ? e.message : String(e)}`;
}
