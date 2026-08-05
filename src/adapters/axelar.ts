// Axelar adapter (mainnet). BSC <-> Stellar via the Interchain Token Service
// (ITS) / General Message Passing. Verified SDK surface of
// @axelar-network/axelarjs-sdk:
//   AxelarQueryAPI.estimateGasFee               -> source-native gas cost (wei)
//   AxelarQueryAPI.getNativeGasBaseFee          -> BaseFeeResponse incl.
//                                                  sourceToken.token_price.usd
//                                                  (Axelar's OWN price feed; the
//                                                  same one it uses internally to
//                                                  convert fees -> USD)
//   AxelarGMPRecoveryAPI.queryTransactionStatus -> status (+ timeSpent)
//   AxelarGMPRecoveryAPI.manualRelayToDestChain -> retry / re-drive
//   AxelarAssetTransfer.getDepositAddress       -> deposit-address transfer model
//
// Canonical ITS transfers are lock/mint (~1:1), so amountOut == amountIn in token
// units; gas is paid separately in the source native token (BNB). We convert that
// gas to USD using Axelar's own token price so the aggregator can rank bridges on
// a like-for-like net-USD basis. We never invent an exchange rate or a price: if
// Axelar does not return a USD price we leave gasFeeUsd null AND withhold the net
// USD valuation (amountOutUsd null) so this bridge cannot rank high on un-costed
// gas. ETA is config-or-measured (timeSpent).

import {
  AxelarQueryAPI,
  AxelarGMPRecoveryAPI,
  AxelarAssetTransfer,
  Environment,
  GMPStatus,
  loadAssets,
} from "@axelar-network/axelarjs-sdk";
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

export interface AxelarOptions {
  environment: string;
  /** Maps operator chain key -> Axelar mainnet chain name (e.g. "binance", "stellar"). */
  chainMap: Record<string, string>;
  /** Destination gas limit used for the gas estimate (operator-configured, not invented). */
  destGasLimit: string;
  /** Optional per-route ETA seconds keyed "src>dst", from Axelar published durations. */
  etaSeconds: Record<string, number>;
  /** Axelar chain names that run ITS in GMP Hub mode and are NOT nexus transfer
   *  chains (e.g. "stellar"). For these there is no fixed relayer fee, and the
   *  EVM-style gasLimit fed to estimateGasFee does not map to the destination's
   *  execution units — so we report the route but withhold a (fictitious) USD gas
   *  rather than rank on it. Lower-cased. */
  gmpOnlyDests: Set<string>;
  /** Operator chain keys the direct adapter must not serve (Stellar is
   *  covered through Squid / Axelar ITS Hub instead). Lower-cased. */
  skipChains?: Set<string>;
}

function toEnv(s: string): Environment {
  if (s === "mainnet") return Environment.MAINNET;
  if (s === "devnet-amplifier") return Environment.DEVNET;
  return Environment.TESTNET;
}

export class AxelarAdapter implements BridgeAdapter {
  readonly id = "axelar" as const;
  private readonly env: Environment;
  // Lazily constructed: the Axelar SDK fetches remote chain/asset config when
  // these clients are built, so we defer construction to first use (inside the
  // try/catch of the calling method) rather than crash the whole CLI at wiring.
  private _query?: AxelarQueryAPI;
  private _recovery?: AxelarGMPRecoveryAPI;
  private _transfer?: AxelarAssetTransfer;
  private _assets?: Awaited<ReturnType<typeof loadAssets>>;

  constructor(private opts: AxelarOptions) {
    this.env = toEnv(opts.environment);
  }

  private query(): AxelarQueryAPI {
    return (this._query ??= new AxelarQueryAPI({ environment: this.env }));
  }
  private recovery(): AxelarGMPRecoveryAPI {
    return (this._recovery ??= new AxelarGMPRecoveryAPI({ environment: this.env }));
  }
  private transfer(): AxelarAssetTransfer {
    return (this._transfer ??= new AxelarAssetTransfer({ environment: this.env }));
  }

  // loadAssets hits Axelar's remote config; cache it for the adapter's lifetime
  // so quote() (asset-existence check) and listTokens() share one fetch.
  private async assets(): Promise<Awaited<ReturnType<typeof loadAssets>>> {
    return (this._assets ??= await loadAssets({ environment: this.env }));
  }

  supports(req: BridgeRequest): boolean {
    // Stellar legs are served through Squid (Axelar ITS Hub); the direct
    // adapter has no Stellar gateway asset and would only emit noise.
    const skip = this.opts.skipChains;
    if (skip && (skip.has(req.from.chain.toLowerCase()) || skip.has(req.to.chain.toLowerCase()))) {
      return false;
    }
    return (
      this.opts.chainMap[req.from.chain] !== undefined &&
      this.opts.chainMap[req.to.chain] !== undefined
    );
  }

  // Discovery: Axelar Gateway assets available on this operator chain key. An
  // asset is listable on a chain when its chain_aliases include that chain name.
  // These are gateway/nexus assets (e.g. axlUSDC); Axelar moves them same-asset
  // across every chain that lists them. (ITS-registered tokens are a separate
  // registry not enumerated here; gateway assets are the reliable discoverable
  // set.) bridgeTokenId carries Axelar's common_key.
  async listTokens(chainKey: string): Promise<TokenInfo[]> {
    try {
      const chainName = this.opts.chainMap[chainKey];
      if (!chainName) return [];
      const assets = await this.assets();
      const out: TokenInfo[] = [];
      for (const a of assets) {
        const onChain = a.chain_aliases?.[chainName.toLowerCase()];
        if (!onChain) continue;
        out.push({
          symbol: onChain.assetSymbol ?? a.id,
          address: onChain.tokenAddress ?? onChain.assetAddress,
          decimals: onChain.decimals ?? a.decimals,
          bridgeTokenId: a.common_key?.[this.env] ?? a.id,
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  async quote(req: BridgeRequest): Promise<QuoteResult> {
    try {
      const srcName = this.opts.chainMap[req.from.chain]!;
      const dstName = this.opts.chainMap[req.to.chain]!;

      // Axelar ITS bridges the SAME asset across chains (lock/mint). A cross-asset
      // pair (e.g. ETH -> USDC) is not an ITS route at all; quoting it 1:1 would be
      // nonsense. Decline cleanly — cross-asset needs a swap+bridge router (Squid),
      // which this adapter does not wire.
      if (req.from.symbol.toUpperCase() !== req.to.symbol.toUpperCase()) {
        return {
          bridge: this.id,
          ok: false,
          reason: `axelar ITS is same-asset only — cross-asset ${req.from.symbol}->${req.to.symbol} not supported (needs a swap+bridge router)`,
        };
      }

      // Axelar's classic gateway/nexus (what axelarjs-sdk speaks) must actually
      // list the asset on BOTH chains for a transfer to exist. Stellar is NOT in
      // this registry (loadAssets returns no Stellar assets, and getDepositAddress
      // rejects "Invalid destination address for chain stellar"): Stellar is only
      // reachable through Axelar's newer ITS Hub / Amplifier, which this SDK does
      // not cover. Without this check the adapter would return a fictitious 1:1
      // quote for a route that cannot be executed. So we verify the asset is
      // listed on both chains and decline cleanly otherwise.
      const assets = await this.assets();
      const srcAlias = srcName.toLowerCase();
      const dstAlias = dstName.toLowerCase();
      const sym = req.from.symbol.toUpperCase();
      const listedOn = (alias: string): boolean =>
        assets.some((a) => {
          const onChain = a.chain_aliases?.[alias];
          if (!onChain) return false;
          const aSym = (onChain.assetSymbol ?? a.id ?? "").toUpperCase();
          // match the requested symbol, allowing Axelar's axl-prefixed wrapper
          // (e.g. USDC requested -> axlUSDC listed) and the bare id.
          return aSym === sym || aSym === `AXL${sym}` || aSym.replace(/^AXL/, "") === sym;
        });
      if (!listedOn(srcAlias) || !listedOn(dstAlias)) {
        const missing = !listedOn(srcAlias) ? srcName : dstName;
        return {
          bridge: this.id,
          ok: false,
          reason: `axelar: no gateway asset ${req.from.symbol} on ${missing} — Axelar classic/nexus (axelarjs-sdk) does not cover this chain (Stellar needs ITS Hub / Squid)`,
        };
      }

      const etaSeconds = this.opts.etaSeconds[`${srcName}>${dstName}`] ?? null;

      // Raw GMP gas estimate (source native token wei). Kept for reference.
      const feeRaw = await this.query().estimateGasFee(srcName, dstName, this.opts.destGasLimit);
      const gasNativeWei =
        typeof feeRaw === "string"
          ? feeRaw
          : String((feeRaw as { baseFee?: string }).baseFee ?? "");

      const gmpOnly = this.opts.gmpOnlyDests.has(dstName.toLowerCase());

      let gasFeeUsd: number | null = null;
      let usdPerNative: number | null = null;
      let nativeDecimals = 18;
      let note: string | undefined;

      if (gmpOnly) {
        // No nexus transfer fee exists for this destination (proven: nexus reports
        // it as not a registered chain), and estimateGasFee here bills an EVM-style
        // gasLimit whose units do not map to Soroban execution. Reporting that USD
        // would be fictitious, so we withhold it and explain why.
        note =
          `axelar: ITS GMP (Hub mode) to ${dstName}; not a nexus transfer chain, so no fixed relayer fee. ` +
          `Off-chain gas via estimateGasFee uses EVM gas units that do not map to Soroban — not calibrated. ` +
          `Confirm gas empirically on first live transfer.`;
      } else {
        // EVM destination: convert source-native gas -> USD via Axelar's own price
        // AND the source gas token's own decimals. The native gas token differs per
        // source chain (BNB/ETH = 18 dp, XLM = 7 dp); dividing by a hardcoded 1e18
        // would zero out a 7-dp token (the Stellar-source bug). Both the price and
        // the decimals come from the same getNativeGasBaseFee response (sourceToken).
        try {
          const base = await this.query().getNativeGasBaseFee(srcName, dstName);
          const st = (
            base as { sourceToken?: { token_price?: { usd?: string | number }; decimals?: number } }
          ).sourceToken;
          const px = Number(st?.token_price?.usd);
          if (Number.isFinite(px) && px > 0) usdPerNative = px;
          if (typeof st?.decimals === "number" && st.decimals > 0) nativeDecimals = st.decimals;
        } catch {
          usdPerNative = null;
        }
        gasFeeUsd =
          usdPerNative !== null && gasNativeWei !== "" && Number.isFinite(Number(gasNativeWei))
            ? (Number(gasNativeWei) / Math.pow(10, nativeDecimals)) * usdPerNative
            : null;
      }

      // Gross output USD asserted only when a USD gas is known, so un-priced gas
      // can never let this bridge rank as if the transfer were free.
      const amountOutUsd =
        isUsdStable(req.to.symbol) && gasFeeUsd !== null ? Number(req.amount) : null;

      return {
        bridge: this.id,
        ok: true,
        // Canonical ITS lock/mint is 1:1 in token units; gas is separate native.
        amountIn: req.amount,
        amountOut: req.amount,
        amountInUsd: isUsdStable(req.from.symbol) ? Number(req.amount) : null,
        amountOutUsd,
        bridgeFeeUsd: null,
        gasFeeUsd,
        etaSeconds,
        liquidityUsd: null, // ITS is lock/mint, not pool-bounded
        liquidityOk: true,
        note,
        raw: {
          srcName,
          dstName,
          gmpOnly,
          gasNativeWei,
          destGasLimit: this.opts.destGasLimit,
          usdPerNative,
          nativeDecimals,
          gasFeeUsd,
          gmpGasEstimateNote: gmpOnly
            ? "gasNativeWei is an EVM-gasLimit estimate, not Soroban-accurate; not used for ranking"
            : undefined,
          usdSource: "axelar.getNativeGasBaseFee.sourceToken.token_price.usd",
        },
      };
    } catch (e: unknown) {
      return { bridge: this.id, ok: false, reason: errMsg(e) };
    }
  }

  // Deposit-address transfer model (verified getDepositAddress). The operator
  // sends the source token to the returned address; Axelar relays to Stellar.
  async initiate(quote: BridgeQuote, req: BridgeRequest): Promise<TransferHandle> {
    const { srcName, dstName } = quote.raw as { srcName: string; dstName: string };
    const asset = req.from.symbol.toLowerCase(); // e.g. "uusdc"/symbol per Axelar asset config
    const depositAddress = await this.transfer().getDepositAddress(
      srcName,
      dstName,
      req.recipient,
      asset
    );
    return { bridge: this.id, id: depositAddress, meta: { srcName, dstName } };
  }

  async status(h: TransferHandle): Promise<TransferStatus> {
    try {
      const txHash = h.srcTxHash ?? h.id;
      const r = await this.recovery().queryTransactionStatus(txHash);
      const s = r.status;
      const elapsedSeconds = sumTimeSpent(r.timeSpent);

      if (s === GMPStatus.DEST_EXECUTED || s === GMPStatus.EXPRESS_EXECUTED) {
        return { state: "success", detail: String(s), elapsedSeconds, raw: r };
      }
      if (s === GMPStatus.DEST_EXECUTE_ERROR || s === GMPStatus.UNKNOWN_ERROR) {
        return { state: "failed", detail: String(s), elapsedSeconds, raw: r };
      }
      return { state: "pending", detail: String(s), elapsedSeconds, raw: r };
    } catch (e: unknown) {
      return { state: "pending", detail: errMsg(e) };
    }
  }

  // Re-drive a stuck GMP transfer (manual relay to destination).
  async retry(h: TransferHandle): Promise<TransferHandle> {
    const txHash = h.srcTxHash ?? h.id;
    await this.recovery().manualRelayToDestChain(txHash);
    return h;
  }
}

function sumTimeSpent(t: Record<string, number> | undefined): number | null {
  if (!t) return null;
  const vals = Object.values(t).filter((v) => typeof v === "number");
  if (vals.length === 0) return null;
  return vals.reduce((a, b) => a + b, 0);
}

function isUsdStable(symbol: string): boolean {
  const s = symbol.toUpperCase();
  return s === "USDC" || s === "USDT" || s === "USD" || s === "AXLUSDC";
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
