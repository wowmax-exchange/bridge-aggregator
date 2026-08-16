// Allbridge Core adapter. Native ETH<->Stellar(Soroban) stablecoin transfers via
// liquidity pools. All SDK calls below use the verified surface of
// @allbridge/bridge-core-sdk:
//   chainDetailsMap, getAmountToBeReceived, getGasFeeOptions,
//   getAverageTransferTime, getTransferStatus, bridge.rawTxBuilder.{approve,send}.
//
// Cost      = getAmountToBeReceived (output) + getGasFeeOptions (gas)
// Finality  = getAverageTransferTime (ms)
// Liquidity = destination pool depth (poolInfo)

import {
  AllbridgeCoreSdk,
  ChainSymbol,
  Messenger,
  FeePaymentMethod,
  type ChainDetailsMap,
  type TokenWithChainDetails,
  type SendParams,
} from "@allbridge/bridge-core-sdk";
import type {
  BridgeAdapter,
  BridgeRequest,
  QuoteResult,
  BridgeQuote,
  TransferHandle,
  TransferStatus,
  ExecContext,
  TokenInfo,
} from "../types.js";

export interface AllbridgeOptions {
  nodeUrls: Record<string, string>;
  /** Maps operator chain key -> Allbridge ChainSymbol (e.g. "ethereum-sepolia" -> "ETH"). */
  chainMap: Record<string, ChainSymbol | string>;
  /** Optional SDK params (testnet config / coreApiUrl). Undefined → SDK mainnet default. */
  sdkParams?: Record<string, unknown>;
}

interface PoolDepth {
  tokenBalance?: string;
  vUsdBalance?: string;
}

export class AllbridgeAdapter implements BridgeAdapter {
  readonly id = "allbridge" as const;
  private sdk: AllbridgeCoreSdk;
  private mapCache: ChainDetailsMap | null = null;

  constructor(private opts: AllbridgeOptions) {
    // The SDK accepts (nodeUrls, params?). Params left to the operator's config.
    this.sdk = new AllbridgeCoreSdk(opts.nodeUrls as never, opts.sdkParams as never);
  }

  supports(req: BridgeRequest): boolean {
    const from = this.opts.chainMap[req.from.chain];
    const to = this.opts.chainMap[req.to.chain];
    if (from === undefined || to === undefined) return false;
    // 2026-08-02: the Allbridge Core API rejects both pool messengers
    // ("Allbridge and Wormhole messengers are not supported" on /receive-fee)
    // and quotes 0 for every SRB route; CCTP / CCTP_V2 / OFT / xReserve do not
    // cover Stellar (verified on SDK 3.32.0 and 3.32.1, full messenger matrix,
    // both directions). Until Allbridge revives Stellar, SRB legs are disabled
    // so the ranking shows a clean "unsupported route" instead of a 400 —
    // this also stops composite legs (composite.ts gates on supports()).
    // Re-enable with CC_ALLBRIDGE_SRB_ENABLED=true once their side works.
    if (process.env["CC_ALLBRIDGE_SRB_ENABLED"] !== "true" && (String(from) === "SRB" || String(to) === "SRB")) {
      return false;
    }
    return true;
  }

  private async chainMap(): Promise<ChainDetailsMap> {
    if (this.mapCache) return this.mapCache;
    this.mapCache = await this.sdk.chainDetailsMap("swap");
    return this.mapCache;
  }

  private async findToken(chainKey: string, symbol: string, address?: string): Promise<TokenWithChainDetails> {
    const cs = String(this.opts.chainMap[chainKey]);
    const map = await this.chainMap();
    const chain = map[cs];
    if (!chain) throw new Error(`Allbridge has no chain ${cs} for ${chainKey}`);
    const tok = chain.tokens.find((t) =>
      address ? t.tokenAddress.toLowerCase() === address.toLowerCase() : t.symbol.toUpperCase() === symbol.toUpperCase(),
    );
    if (!tok) throw new Error(`Allbridge has no token ${symbol} on ${cs}`);
    return tok;
  }

  // Discovery: every token Allbridge holds in a pool on this operator chain key.
  // Allbridge is a pool bridge, so these are the tokens it can move to any other
  // chain that also pools them. bridgeTokenId carries the pool address.
  async listTokens(chainKey: string): Promise<TokenInfo[]> {
    try {
      const cs = String(this.opts.chainMap[chainKey]);
      const map = await this.chainMap();
      const chain = map[cs];
      if (!chain) return [];
      return chain.tokens.map((t) => ({
        symbol: t.symbol,
        address: t.tokenAddress,
        decimals: t.decimals,
        bridgeTokenId: (t as unknown as { poolAddress?: string }).poolAddress,
      }));
    } catch {
      return [];
    }
  }

  async quote(req: BridgeRequest): Promise<QuoteResult> {
    try {
      const src = await this.findToken(req.from.chain, req.from.symbol, req.from.address);
      const dst = await this.findToken(req.to.chain, req.to.symbol, req.to.address);
      const messenger = Messenger.ALLBRIDGE;

      const amountOut = await this.sdk.getAmountToBeReceived(req.amount, src, dst, messenger);
      const gas = await this.sdk.getGasFeeOptions(src, dst, messenger);
      const avgMs = this.sdk.getAverageTransferTime(src, dst, messenger);

      // Gas in USD: the stablecoin payment option is denominated in the source
      // (USD) token, so its float value is ~USD. Otherwise leave null.
      const gasStable = gas[FeePaymentMethod.WITH_STABLECOIN];
      const gasFeeUsd = gasStable ? Number(gasStable.float) : null;

      // Tokens from the SDK registry do NOT carry poolInfo; it must be fetched
      // explicitly. Fall back to the token property if a future SDK attaches it.
      let depth = ((dst as unknown as { poolInfo?: PoolDepth }).poolInfo as PoolDepth) ?? {};
      if (depth.vUsdBalance === undefined) {
        try {
          depth = (await this.sdk.getPoolInfoByToken(dst)) as unknown as PoolDepth;
        } catch {
          depth = {};
        }
      }
      // Pool balances arrive in Allbridge SYSTEM precision (integer, 3 decimals),
      // NOT human units — the SDK itself converts them via fromSystemPrecision
      // everywhere. Use tokenBalance (the destination-side asset actually paid
      // out; the SDK's own swap math caps output by it), converted to human USD.
      const ALLBRIDGE_SYSTEM_PRECISION = 3;
      const rawDepth = depth.tokenBalance ?? depth.vUsdBalance;
      const liquidityUsd =
        rawDepth !== undefined ? Number(rawDepth) / 10 ** ALLBRIDGE_SYSTEM_PRECISION : null;

      const amountInUsd = isUsdStable(src.symbol) ? Number(req.amount) : null;
      const amountOutUsd = isUsdStable(dst.symbol) ? Number(amountOut) : null;

      return {
        bridge: this.id,
        ok: true,
        amountIn: req.amount,
        amountOut,
        amountInUsd,
        amountOutUsd,
        bridgeFeeUsd:
          amountInUsd !== null && amountOutUsd !== null ? Math.max(amountInUsd - amountOutUsd - (gasFeeUsd ?? 0), 0) : null,
        gasFeeUsd,
        etaSeconds: avgMs !== null ? avgMs / 1000 : null,
        liquidityUsd,
        liquidityOk: liquidityUsd === null || amountOutUsd === null ? true : liquidityUsd >= amountOutUsd,
        raw: { src, dst, messenger, gas },
      };
    } catch (e: unknown) {
      return { bridge: this.id, ok: false, reason: errMsg(e) };
    }
  }

  // Build approve + send raw transactions. The operator signs/broadcasts with the
  // ethers signer in ctx (EVM source side). Returns the source tx hash as handle.
  async initiate(quote: BridgeQuote, req: BridgeRequest, ctx: ExecContext): Promise<TransferHandle> {
    const { src, dst } = quote.raw as { src: TokenWithChainDetails; dst: TokenWithChainDetails };
    const signer = ctx.evmSigner as { sendTransaction: (tx: unknown) => Promise<{ hash: string; wait: () => Promise<unknown> }> };
    if (!signer) throw new Error("Allbridge initiate requires ctx.evmSigner (EVM source)");

    const approveTx = await this.sdk.bridge.rawTxBuilder.approve({
      token: src,
      owner: req.sender,
    } as never);
    const sent = await signer.sendTransaction(approveTx as unknown);
    await sent.wait();

    const sendParams: SendParams = {
      amount: req.amount,
      fromAccountAddress: req.sender,
      toAccountAddress: req.recipient,
      sourceToken: src,
      destinationToken: dst,
      messenger: Messenger.ALLBRIDGE,
      gasFeePaymentMethod: FeePaymentMethod.WITH_NATIVE_CURRENCY,
    };
    const sendTx = await this.sdk.bridge.rawTxBuilder.send(sendParams);
    const sendSent = await signer.sendTransaction(sendTx as unknown);
    await sendSent.wait();

    return {
      bridge: this.id,
      id: sendSent.hash,
      srcTxHash: sendSent.hash,
      chainSymbolForStatus: String(this.opts.chainMap[req.from.chain]),
    };
  }

  // Non-custodial execution: build the UNSIGNED approve + send transactions and
  // return them for the CLIENT to sign with their own wallet (wagmi/viem). The
  // service never holds a signer or broadcasts — exactly like the swap UI's
  // approve flow. Each tx is an EssentialWeb3Transaction { to, data, value, from }.
  //
  // The approve tx is for the bridge contract to spend the source token; the UI
  // decides exact-vs-infinite amount (its existing useApprove toggle) and may
  // skip approve entirely when allowance already suffices (its useTokenAllowance).
  // We therefore return approve as a SEPARATE, OPTIONAL tx the client can drop.
  // Gas is paid in the source native currency (BNB on BSC), matching initiate.
  async buildUnsignedTxs(
    req: BridgeRequest,
  ): Promise<{
    chainSymbol: string;
    spender: string;
    approveTx: unknown;
    approveTxs: unknown[];
    sendTx: unknown;
  }> {
    const src = await this.findToken(req.from.chain, req.from.symbol, req.from.address);
    const dst = await this.findToken(req.to.chain, req.to.symbol, req.to.address);

    // USDT-class tokens revert approve() while the current allowance is
    // non-zero, which also breaks wallet gas estimation (MetaMask falls back to
    // "Inaccurate fee" with a huge default limit and scares the user with
    // "Insufficient funds"). Read the live allowance and build exactly what is
    // needed:
    //   allowance >= amount    -> no approve at all (single-signature UX)
    //   0 < allowance < amount -> reset-to-zero approve FIRST, then approve
    //   allowance == 0/unknown -> plain approve (previous behaviour)
    const allowanceStr = await this.sdk.bridge
      .getAllowance({ token: src, owner: req.sender } as never)
      .catch(() => null);
    const allowanceNum = allowanceStr === null ? null : Number(allowanceStr);
    const amountNum = Number(req.amount);
    const approveTxs: unknown[] = [];
    if (!(allowanceNum !== null && allowanceNum >= amountNum)) {
      if (allowanceNum !== null && allowanceNum > 0) {
        // USDT requires the allowance to pass through zero first. The SDK's
        // approve() takes an explicit amount ("maximum by default"), so the
        // reset tx is built by the SDK itself - no hand-encoded calldata.
        approveTxs.push(
          await this.sdk.bridge.rawTxBuilder.approve({
            token: src,
            owner: req.sender,
            amount: "0",
          } as never),
        );
      }
      approveTxs.push(
        await this.sdk.bridge.rawTxBuilder.approve({
          token: src,
          owner: req.sender,
        } as never),
      );
    }

    const sendParams: SendParams = {
      amount: req.amount,
      fromAccountAddress: req.sender,
      toAccountAddress: req.recipient,
      sourceToken: src,
      destinationToken: dst,
      messenger: Messenger.ALLBRIDGE,
      gasFeePaymentMethod: FeePaymentMethod.WITH_NATIVE_CURRENCY,
    };
    const sendTx = await this.sdk.bridge.rawTxBuilder.send(sendParams);

    return {
      chainSymbol: String(this.opts.chainMap[req.from.chain]),
      // The spender the client approves is the source token's bridge contract.
      spender: (src as unknown as { bridgeAddress?: string }).bridgeAddress ?? "",
      approveTx: approveTxs[0] ?? null,
      approveTxs,
      sendTx,
    };
  }

  // Stellar-source (Soroban) execution. On Stellar the raw tx builder returns an
  // XDR STRING (RawSorobanTransaction = string) — a Soroban InvokeHostFunction
  // envelope. Unlike EVM, Allbridge on Stellar has NO separate approve step:
  // buildRawTransactionApprove()/getAllowance() throw MethodNotSupportedError on
  // SRB because the token-transfer authorization is embedded in the send tx's
  // Soroban auth entries (signed together with the send). So we build send only.
  // The client signs the XDR via the Stellar Soroban submit path (rpc.Server),
  // not the classic payment path. Gas is paid in the source native XLM.
  async buildStellarExecution(
    req: BridgeRequest,
  ): Promise<{ chainSymbol: string; needsApprove: boolean; approveXdr: string | null; sendXdr: string }> {
    const src = await this.findToken(req.from.chain, req.from.symbol, req.from.address);
    const dst = await this.findToken(req.to.chain, req.to.symbol, req.to.address);

    const sendParams: SendParams = {
      amount: req.amount,
      fromAccountAddress: req.sender,
      toAccountAddress: req.recipient,
      sourceToken: src,
      destinationToken: dst,
      messenger: Messenger.ALLBRIDGE,
      gasFeePaymentMethod: FeePaymentMethod.WITH_NATIVE_CURRENCY,
    };
    const sendTx = await this.sdk.bridge.rawTxBuilder.send(sendParams).catch((e: unknown) => {
      throw new Error(`[allbridge send] ${labelErr(e)}`);
    });
    const sendXdr = typeof sendTx === "string" ? sendTx : "";
    if (!sendXdr) throw new Error("Allbridge Stellar send() did not return an XDR string");

    return {
      chainSymbol: String(this.opts.chainMap[req.from.chain]),
      needsApprove: false,
      approveXdr: null,
      sendXdr,
    };
  }

  // Status by raw source tx hash + source chain key. Wraps status() with a
  // synthetic handle so the server can poll without holding the initiate handle.
  async statusByTx(fromChainKey: string, txHash: string): Promise<TransferStatus> {
    return this.status({
      bridge: this.id,
      id: txHash,
      srcTxHash: txHash,
      chainSymbolForStatus: String(this.opts.chainMap[fromChainKey]),
    });
  }

  async status(h: TransferHandle): Promise<TransferStatus> {
    const cs = h.chainSymbolForStatus;
    if (!cs) throw new Error("Allbridge status requires chainSymbolForStatus");
    try {
      const st = await this.sdk.getTransferStatus(cs, h.srcTxHash ?? h.id);
      if (!st) {
        // Allbridge doesn't know this source tx yet (indexing lag right after
        // submit, or an unknown/invalid hash). Report pending so the client keeps
        // polling, but log it so a genuinely stuck or bogus transfer is visible.
        console.log(
          "[allbridge.status]",
          new Date().toISOString(),
          JSON.stringify({ chainSymbol: cs, srcTx: h.srcTxHash ?? h.id, result: "no-status" }),
        );
        return { state: "pending", detail: "not indexed yet" };
      }
      // receive present + enough signatures => delivered on destination.
      const delivered = st.receive !== undefined && st.signaturesCount >= st.signaturesNeeded;
      console.log(
        "[allbridge.status]",
        new Date().toISOString(),
        JSON.stringify({
          chainSymbol: cs,
          srcTx: h.srcTxHash ?? h.id,
          delivered,
          sigs: `${st.signaturesCount}/${st.signaturesNeeded}`,
          destTx: st.receive?.hash,
        }),
      );
      return {
        state: delivered ? "success" : "pending",
        detail: `sigs ${st.signaturesCount}/${st.signaturesNeeded}`,
        destTxHash: st.receive?.hash,
        raw: st,
      };
    } catch (e: unknown) {
      // Keep the client polling (the source tx is already on-chain; a transient
      // status error must not abort a real transfer) but no longer swallow the
      // reason silently — the missing Squid log is exactly what cost us the
      // requestId on the first stuck transfer.
      console.error("[allbridge.status] error", new Date().toISOString(), errMsg(e));
      return { state: "pending", detail: errMsg(e) };
    }
  }
}

function isUsdStable(symbol: string): boolean {
  const s = symbol.toUpperCase();
  return s === "USDC" || s === "USDT" || s === "USD" || s === "DAI" || s === "USDC.E";
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// Richer error string: name + message + axios response body + first stack frame.
// Used to surface empty-message SDK errors from the Soroban tx builders.
function labelErr(e: unknown): string {
  const name = (e as { name?: string })?.name ?? "";
  const msg = e instanceof Error ? e.message : String(e);
  const ax = (e as { response?: { status?: number; data?: unknown } })?.response;
  const axStr = ax ? ` http=${ax.status} body=${JSON.stringify(ax.data)?.slice(0, 300)}` : "";
  const frame = (e as { stack?: string })?.stack?.split("\n")?.[1]?.trim() ?? "";
  return `${name}: ${msg || "(empty)"}${axStr}${frame ? ` @ ${frame}` : ""}`;
}
