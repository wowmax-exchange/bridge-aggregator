import "./loadEnv.js";
// HTTP service for the WOWMAX bridge aggregator (Stage 1b).
//
// Endpoints:
//   GET  /health         -> liveness
//   POST /bridge/quote   -> ranked DIRECT bridge quotes (Near/Allbridge/Axelar)
//                           PLUS composite candidates (WOWMAX Stellar leg + bridge),
//                           merged on one net-USD axis.
//
// Localhost-only by default (mirrors router-v2 on 127.0.0.1:8083); the gateway
// proxies it to the frontend. No execution here — quotes only.

import express, { type Request, type Response } from "express";
import { buildAggregator } from "./factory.js";
import { buildComposites, type CompositeCandidate } from "./composite.js";
import { buildRoutes } from "./routes.js";
import { buildCompatQuote, type CompatWinner } from "./quoteCompat.js";
import { SquidAdapter } from "./adapters/squid.js";
import { env } from "./config.js";
import type { BridgeRequest, RankedQuoteLike, BridgeAdapter } from "./types.js";
import { probeCapacityUsd } from "./capacityProbe.js";
import { CONFIDENTIAL_BRIDGE, confidentialBridgeConflict, parseConfidential } from "./confidential.js";

const PORT = Number(env("BRIDGE_SERVICE_PORT") ?? "8085");
const HOST = env("BRIDGE_SERVICE_HOST") ?? "127.0.0.1";

const INTERMEDIATE_STABLES = (env("CC_COMPOSITE_STABLES") ?? "USDC,USDT")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

// True for symbols treated as ~$1 stables (used to approximate input USD for
// composite quotes whose input is a stable). Derived from the configured list
// plus common stable symbols, case-insensitive.
const STABLE_SET = new Set(
  [...INTERMEDIATE_STABLES, "USDC", "USDT", "USD", "DAI", "USDC.E"].map((s) => s.toUpperCase()),
);
function isStableSymbol(symbol: string): boolean {
  return STABLE_SET.has(symbol.toUpperCase());
}

const ROUTER_LEG_ETA_SECONDS = Number(env("CC_ROUTER_LEG_ETA_SECONDS") ?? "8");

// Bridges whose execution is NOT wired in the client cross-chain UI must not be
// returned as the quote-compat WINNER, or the user's Confirm dies (no deposit
// address, no signing branch). They still appear in /bridge/quote's full ranked
// list for discovery. Squid is no longer hard-excluded here — it is gated by
// CC_COMPAT_SQUID_EXECUTABLE in isClientExecutable (inert until the client can
// sign its DEPOSIT_ADDRESS_CALLDATA route). Axelar stays excluded (deposit-address
// backend down + needs a client wallet-signed one-time code). Override via env.
const COMPAT_EXCLUDE = new Set(
  (env("CC_COMPAT_EXCLUDE_BRIDGES") ?? "axelar")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);
// The bridge leg of a direct id or a "<bridge>+wowmax" composite label.
function legOf(bridgeLabel: string): string {
  return (bridgeLabel.split("+")[0] ?? bridgeLabel).toLowerCase();
}

// Client EXECUTION coverage for the cross-chain UI. Only these can actually be
// signed and submitted today, so they are the only routes allowed to be the
// quote-compat WINNER or to appear in _routes (the picker). Anything else stays
// quote-only (still discoverable via /bridge/quote). Offering a non-executable
// route here is what makes Confirm hang with no wallet prompt: the deposit model
// (useStellar / useEVM Near branch) needs a depositAddress that the server only
// mints for a DIRECT near-intents winner, and useEVM's Allbridge branch matches
// the exact id "allbridge" (not the "allbridge+wowmax" composite label).
//   near-intents (direct): deposit model — works from EVM and Stellar sources.
//   allbridge   (direct): unsigned approve+send — EVM sources only (no Stellar path).
//   composites ("<bridge>+wowmax"): not wired client-side (two legs, no single deposit).
const COMPAT_EXECUTABLE_ONLY =
  (env("CC_COMPAT_EXECUTABLE_ONLY") ?? "true").toLowerCase() !== "false";
// Gate: surface near+wowmax composites (Stellar source) as client-executable.
// Default OFF so deploying the server is inert until the client orchestrator
// (two sequential legs) ships; flip to "true" only once the UI can run them.
const COMPOSITES_EXECUTABLE =
  (env("CC_COMPAT_COMPOSITES_EXECUTABLE") ?? "false").toLowerCase() === "true";
// Gate: surface Squid (Coral V2 RFQ) as client-executable. Squid returns a
// DEPOSIT_ADDRESS_CALLDATA route — one source-chain tx to a deposit address
// (Stellar: a prebuilt payment XDR with the RFQ order-id memo; EVM: token
// transfer calldata). Default OFF so the server deploy is inert until the client
// can sign/submit that route; flip to "true" once the UI wires it.
const SQUID_EXECUTABLE =
  (env("CC_COMPAT_SQUID_EXECUTABLE") ?? "false").toLowerCase() === "true";
function isClientExecutable(bridgeLabel: string, kind: string, fromChain: string): boolean {
  const leg = legOf(bridgeLabel);
  if (kind === "composite") {
    // A composite runs as two existing client primitives: the WOWMAX router
    // /swap (leg 1: non-stable -> stable on Stellar, output to the user's own
    // account) then a client-executable bridge of that stable (leg 2). Only the
    // Near bridge leg is client-executable, and only from a Stellar source (the
    // WOWMAX leg runs on Stellar). The client orchestrates the two legs
    // sequentially; no funds ever touch a WOWMAX/temporary address.
    return COMPOSITES_EXECUTABLE && leg === "near-intents" && fromChain.toLowerCase() === "stellar";
  }
  if (kind !== "direct") return false;
  if (leg === "near-intents") return true;
  if (leg === "allbridge") return true;
  // Squid: deposit-address model, both Stellar and EVM sources, behind the flag.
  if (leg === "squid") return SQUID_EXECUTABLE;
  return false;
}

// Build once at startup; adapters hold their own caches/clients.
const built = buildAggregator();

// ---------------------------------------------------------------------------
// Route-capacity cache for probe-only bridges (Squid / Near publish no limits;
// Allbridge exposes pool depth directly and never needs this). Probes run
// OUTSIDE the quote critical path: a quote-compat response schedules them via
// setImmediate and returns immediately; the next quote for the same pair picks
// the number up from the cache. Serve-stale window is wider than the refresh
// TTL so a badge does not flicker off between refreshes.
const CAP_TTL_MS = 60_000;
const CAP_SERVE_STALE_MS = CAP_TTL_MS * 5;
const capCache = new Map<string, { usd: number | null; ts: number }>();
const capInflight = new Set<string>();
const PROBE_BRIDGES = new Set(["squid", "near-intents"]);

function capKey(bridge: string, req: BridgeRequest): string {
  return `${bridge}|${req.from.chain}:${req.from.symbol}>${req.to.chain}:${req.to.symbol}`;
}

function cachedCapacityUsd(bridge: string, req: BridgeRequest): number | null {
  const hit = capCache.get(capKey(bridge, req));
  if (!hit || Date.now() - hit.ts > CAP_SERVE_STALE_MS) return null;
  return hit.usd;
}

function scheduleCapacityProbe(bridge: string, req: BridgeRequest): void {
  const key = capKey(bridge, req);
  const hit = capCache.get(key);
  if (hit && Date.now() - hit.ts < CAP_TTL_MS) return;
  if (capInflight.has(key)) return;
  const adapter = built.aggregator.adapterById(bridge);
  if (!adapter) return;
  capInflight.add(key);
  setImmediate(() => {
    probeCapacityUsd(adapter, req)
      .then((usd) => capCache.set(key, { usd, ts: Date.now() }))
      .catch(() => capCache.set(key, { usd: null, ts: Date.now() }))
      .finally(() => capInflight.delete(key));
  });
}

// A single bridge SDK failure (e.g. Axelar's async config fetch throwing outside
// our await chain) must NEVER take down the whole service. Log and keep serving;
// the offending request already returned an error to its caller. Without these,
// an unhandled rejection from a third-party SDK crashes the process and kills
// Near + Allbridge routes too.
process.on("unhandledRejection", (reason) => {
  process.stderr.write(`[unhandledRejection] ${reason instanceof Error ? reason.stack : String(reason)}\n`);
});
process.on("uncaughtException", (err) => {
  process.stderr.write(`[uncaughtException] ${err instanceof Error ? err.stack : String(err)}\n`);
});

interface QuoteBody {
  fromChain?: string;
  fromToken?: string;
  amount?: string;
  toChain?: string;
  toToken?: string;
  sender?: string;
  recipient?: string;
  slippageBps?: number;
  confidential?: boolean;
}

function badRequest(res: Response, msg: string): void {
  res.status(400).json({ error: msg });
}

const app = express();
app.use(express.json({ limit: "256kb" }));

app.get("/health", (_req: Request, res: Response) => {
  res.json({ ok: true, service: "bridge-aggregator", port: PORT });
});

app.post("/bridge/quote", async (req: Request, res: Response) => {
  const b = req.body as QuoteBody;
  const missing = ["fromChain", "fromToken", "amount", "toChain", "toToken", "sender", "recipient"].filter(
    (k) => !b[k as keyof QuoteBody],
  );
  if (missing.length > 0) {
    return badRequest(res, `missing fields: ${missing.join(", ")}`);
  }

  const conf = parseConfidential((req.body as Record<string, unknown>).confidential);
  if (!conf.ok) return badRequest(res, conf.error);

  const bridgeReq: BridgeRequest = {
    from: { chain: b.fromChain!, symbol: b.fromToken! },
    to: { chain: b.toChain!, symbol: b.toToken! },
    amount: b.amount!,
    sender: b.sender!,
    recipient: b.recipient!,
    slippageBps: b.slippageBps,
    confidential: conf.value,
  };

  try {
    // Direct ranked quotes + composites in parallel. A confidential request is
    // ranked on near-intents alone and never gets composites (confidential.ts).
    const [direct, composites] = await Promise.all([
      built.aggregator.quoteAll(bridgeReq, conf.value ? [CONFIDENTIAL_BRIDGE] : undefined),
      conf.value
        ? Promise.resolve([] as Awaited<ReturnType<typeof buildComposites>>)
        : buildComposites(bridgeReq, built.aggregator.allAdapters(), {
            routerV2Url: built.routerV2Url,
            stellarNetwork: built.stellarNetwork,
            intermediateStables: INTERMEDIATE_STABLES,
            routerLegEtaSeconds: ROUTER_LEG_ETA_SECONDS,
          }),
    ]);

    // Merge direct ranked quotes and composites on one net-USD axis for display.
    const directRows: RankedQuoteLike[] = direct.ranked.map((r) => ({
      kind: "direct",
      bridge: r.quote.bridge,
      amountOut: r.quote.amountOut,
      amountOutUsd: r.quote.amountOutUsd,
      netUsd: r.netUsd,
      etaSeconds: r.quote.etaSeconds,
      note: r.gatedReason ?? r.quote.note ?? null,
    }));

    const compositeRows: RankedQuoteLike[] = composites.map((c: CompositeCandidate) => ({
      kind: "composite",
      bridge: `${c.bridge}+wowmax`,
      amountOut: c.amountOut,
      amountOutUsd: c.amountOutUsd,
      netUsd: c.netUsd,
      etaSeconds: c.etaSeconds,
      note: c.note,
      via: c.via,
    }));

    const mergedRows = keepComposites(
      [...directRows, ...compositeRows],
      (r) => r.bridge,
      (r) => Number(r.amountOut),
    );
    const merged = mergedRows.sort(rankByOutput(mergedRows) ? byAmountOutDesc : byNetUsdDesc);
    merged.forEach((r, i) => (r.rank = r.netUsd === null ? null : i + 1));

    const winner = merged.find((r) => r.netUsd !== null) ?? null;

    res.json({
      request: bridgeReq,
      merged,
      winner,
      direct: {
        ranked: direct.ranked,
        noQuotes: direct.noQuotes,
        winner: direct.winner,
      },
      composites,
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    res.status(500).json({ error: msg });
  }
});

// POST /bridge/quote-compat — same ranking as /bridge/quote, but the WINNER is
// returned in the 1Click QuoteResponse shape the existing cross-chain UI already
// consumes (variant Y: the front sends symbols+chains, we map only the response).
// The legacy UI keeps rendering unchanged; the quote is now the best of all
// bridges + composites. Returns 404 (like an upstream miss) when no USD-priced
// route exists, so the UI shows "no route" exactly as before.
app.post("/bridge/quote-compat", async (req: Request, res: Response) => {
  const b = req.body as QuoteBody;
  const missing = ["fromChain", "fromToken", "amount", "toChain", "toToken", "sender", "recipient"].filter(
    (k) => !b[k as keyof QuoteBody],
  );
  if (missing.length > 0) {
    return badRequest(res, `missing fields: ${missing.join(", ")}`);
  }

  const conf = parseConfidential((req.body as Record<string, unknown>).confidential);
  if (!conf.ok) return badRequest(res, conf.error);

  const bridgeReq: BridgeRequest = {
    from: { chain: b.fromChain!, symbol: b.fromToken! },
    to: { chain: b.toChain!, symbol: b.toToken! },
    amount: b.amount!,
    sender: b.sender!,
    recipient: b.recipient!,
    slippageBps: b.slippageBps,
    confidential: conf.value,
  };

  // Fast mode: rank Near only and skip composites. The UI calls this first for
  // an instant first quote (Near is the broadest, lowest-latency bridge), then
  // re-requests with fast:false in the background to fold in Allbridge/Axelar
  // and WOWMAX composites, upgrading the displayed quote only if one wins.
  const fast = (req.body as Record<string, unknown>).fast === true;
  const preferRaw = (req.body as Record<string, unknown>).preferBridge;
  const preferBridge = typeof preferRaw === "string" ? preferRaw.toLowerCase() : undefined;
  // onlyBridge: restrict the pass to ONE direct bridge (skip the full multi-bridge
  // ranking + composites). Used by the client at Confirm to re-quote just the route
  // being signed (fast), instead of recomputing every path.
  const onlyRaw = (req.body as Record<string, unknown>).onlyBridge;
  const onlyBridge = typeof onlyRaw === "string" ? legOf(onlyRaw) : undefined;

  // Confidential swaps collapse the whole pass to near-intents. Aurora's private
  // shard is the only path that hides the origin and the route: ranking Squid or
  // Allbridge alongside it could hand a PUBLIC route to a user who asked for a
  // private one, and a composite's Stellar leg settles publicly and would expose
  // the intermediate hop. So confidentiality overrides preferBridge/onlyBridge
  // rather than competing with them, and composites are off unconditionally.
  const confidential = bridgeReq.confidential === true;
  if (confidential && onlyBridge && onlyBridge !== "near-intents") {
    return badRequest(
      res,
      `confidential quotes are served by near-intents only; onlyBridge=${onlyBridge} cannot be honoured`,
    );
  }

  const onlyDirect = confidential
    ? ["near-intents"]
    : fast
      ? ["near-intents"]
      : onlyBridge
        ? [onlyBridge]
        : undefined;
  const skipComposites = confidential || fast || !!onlyBridge;

  try {
    const [direct, composites] = await Promise.all([
      built.aggregator.quoteAll(bridgeReq, onlyDirect),
      skipComposites
        ? Promise.resolve([] as Awaited<ReturnType<typeof buildComposites>>)
        : buildComposites(bridgeReq, built.aggregator.allAdapters(), {
            routerV2Url: built.routerV2Url,
            stellarNetwork: built.stellarNetwork,
            intermediateStables: INTERMEDIATE_STABLES,
            routerLegEtaSeconds: ROUTER_LEG_ETA_SECONDS,
          }),
    ]);

    // Pick the best USD-priced option across direct quotes and composites. Direct
    // quotes carry full amountIn/amountInUsd; composites carry the request amount
    // as input (input USD approximated from the request when the input is a stable).
    type Candidate = { netUsd: number; winner: CompatWinner };
    const candidates: Candidate[] = [];

    for (const r of direct.ranked) {
      if (r.netUsd == null) continue;
      if (COMPAT_EXCLUDE.has(legOf(r.quote.bridge))) continue;
      if (COMPAT_EXECUTABLE_ONLY && !isClientExecutable(r.quote.bridge, "direct", bridgeReq.from.chain))
        continue;
      candidates.push({
        netUsd: r.netUsd,
        winner: {
          bridge: r.quote.bridge,
          kind: "direct",
          note: r.gatedReason ?? r.quote.note ?? null,
          amountIn: r.quote.amountIn,
          amountInUsd: r.quote.amountInUsd,
          amountOut: r.quote.amountOut,
          amountOutUsd: r.quote.amountOutUsd,
          etaSeconds: r.quote.etaSeconds,
          // Depth straight from the bridge when exposed (Allbridge pools);
          // otherwise the probed lower bound for RFQ bridges, if cached.
          maxAmountInUsd:
            r.quote.liquidityUsd ??
            (PROBE_BRIDGES.has(r.quote.bridge) && isStableSymbol(bridgeReq.from.symbol)
              ? cachedCapacityUsd(r.quote.bridge, bridgeReq)
              : null),
        },
      });
    }
    for (const c of composites) {
      if (c.netUsd == null) continue;
      if (COMPAT_EXCLUDE.has(legOf(c.bridge))) continue;
      if (COMPAT_EXECUTABLE_ONLY && !isClientExecutable(`${c.bridge}+wowmax`, "composite", bridgeReq.from.chain))
        continue;
      candidates.push({
        netUsd: c.netUsd,
        winner: {
          bridge: `${c.bridge}+wowmax`,
          kind: "composite",
          via: c.via,
          note: c.note,
          amountIn: bridgeReq.amount,
          amountInUsd: isStableSymbol(bridgeReq.from.symbol) ? Number(bridgeReq.amount) : null,
          amountOut: c.amountOut,
          amountOutUsd: c.amountOutUsd,
          etaSeconds: c.etaSeconds,
          // Composite capacity = the carrying bridge leg's depth (the WOWMAX
          // Stellar leg is a DEX swap, not a capacity bound in this sense).
          maxAmountInUsd:
            c.legs.find((l) => l.kind === "bridge")?.bridgeQuote?.liquidityUsd ?? null,
        },
      });
    }

    if (candidates.length === 0) {
      return res.status(404).json({ error: "no route", message: "No bridge route for this pair" });
    }

    // Hide "[bridge]+wowmax" composites that deliver LESS than the bare bridge, so
    // WOWMAX never appears to worsen a bridge's own result. Composites whose direct
    // bridge produced no quote are kept (only path via that bridge).
    const candKept = keepComposites(
      candidates,
      (c) => c.winner.bridge,
      (c) => Number(c.winner.amountOut),
    );

    const useOutputRank = rankByOutput(
      candKept.map((c) => ({ amountOutUsd: c.winner.amountOutUsd, netUsd: c.netUsd }))
    );
    candKept.sort(
      useOutputRank
        ? (x, y) => {
            const xo = Number(x.winner.amountOut);
            const yo = Number(y.winner.amountOut);
            if (Number.isFinite(xo) && Number.isFinite(yo) && yo !== xo) return yo - xo;
            return y.netUsd - x.netUsd;
          }
        : (x, y) => y.netUsd - x.netUsd
    );
    // Honor an explicit route pick from the UI when it is executable (still in the
    // candidate set after exclusion); otherwise the net-USD best wins.
    const best =
      (preferBridge && candKept.find((c) => legOf(c.winner.bridge) === preferBridge)) ||
      candKept[0]!;

    const compat = await buildCompatQuote(built.aggregator, best.winner, {
      fromChain: b.fromChain!,
      fromToken: b.fromToken!,
      toChain: b.toChain!,
      toToken: b.toToken!,
      slippageBps: b.slippageBps,
      deadline: typeof (req.body as Record<string, unknown>).deadline === "string"
        ? ((req.body as Record<string, unknown>).deadline as string)
        : undefined,
      request: bridgeReq,
    });

    // Execution binding (single-click): on a non-dry request for a Near winner,
    // initiate the deposit now so the UI gets depositAddress/memo IN the quote —
    // exactly how 1Click behaves and how the existing swap() reads it. Non-Near
    // winners (Allbridge/composite) carry no deposit; their execution path is the
    // dedicated /bridge/execute flow and is wired on the client separately.
    const isDry = (req.body as Record<string, unknown>).dry !== false;
    if (!isDry && best.winner.kind === "direct" && best.winner.bridge === "near-intents") {
      const adapter = built.aggregator.adapterById("near-intents");
      if (adapter?.initiate) {
        try {
          const q = await adapter.quote(bridgeReq, { dry: false });
          if (q.ok) {
            const handle = await adapter.initiate(q, bridgeReq, {});
            compat.quote.depositAddress = handle.id;
            const memo = handle.meta?.memo as string | undefined;
            if (memo) compat.quote.depositMemo = memo;
          }
        } catch {
          // Leave the quote without a deposit address; the client surfaces a
          // normal "could not start swap" rather than a hard failure.
        }
      }
    }

    // Squid execute binding (single-click): on a non-dry request for a Squid
    // winner, fetch the quoteOnly=false route now so the UI gets the one source-
    // chain transaction to sign IN the quote. Squid's model is deposit-address
    // (DEPOSIT_ADDRESS_CALLDATA): Stellar source -> a prebuilt payment XDR with
    // the RFQ order-id memo (sign as-is + submit); EVM source -> token transfer
    // calldata (sendTransaction). Exposed under _squidExecution; the client reads
    // it when _winner.bridge === "squid". Fetched only on dry=false (Confirm) so
    // the RFQ order + account sequence are fresh at signing time.
    if (!isDry && best.winner.kind === "direct" && legOf(best.winner.bridge) === "squid") {
      const sq = built.aggregator.adapterById("squid");
      if (sq instanceof SquidAdapter) {
        try {
          const exec = await sq.buildExecution(bridgeReq);
          if (exec.ok) {
            (compat as unknown as { _squidExecution: unknown })._squidExecution = {
              source: exec.sourceKind,
              type: exec.type,
              target: exec.target,
              data: exec.data,
              value: exec.value,
              requestId: exec.requestId,
              amountOut: exec.amountOut,
              approveToken: exec.approveToken,
              approveSpender: exec.approveSpender,
              approveAmount: exec.approveAmount,
            };
            // Persist the Coral RFQ order-id (requestId === quoteId). It is the ONLY
            // key that can later fetch this transfer's status or file a support case,
            // and it lives nowhere on-chain — so log it at build time, every time.
            console.log(
              "[squid.execute]",
              new Date().toISOString(),
              JSON.stringify({
                requestId: exec.requestId,
                source: exec.sourceKind,
                depositTarget: exec.target,
                from: `${bridgeReq.from.chain}:${bridgeReq.from.symbol}`,
                to: `${bridgeReq.to.chain}:${bridgeReq.to.symbol}`,
                amount: bridgeReq.amount,
                amountOut: exec.amountOut,
                sender: bridgeReq.sender,
                recipient: bridgeReq.recipient,
              }),
            );
          } else {
            console.error(
              "[squid.execute] build not ok",
              new Date().toISOString(),
              (exec as { reason?: string }).reason ?? "",
              `${bridgeReq.from.chain}->${bridgeReq.to.chain}`,
            );
          }
        } catch (e: unknown) {
          // Leave the quote without execute data; the client surfaces a normal
          // "could not start swap" rather than a hard failure. Still log it —
          // a silent catch here was why an earlier stuck transfer had no trace.
          console.error(
            "[squid.execute] threw",
            new Date().toISOString(),
            (e as Error)?.name,
            (e as Error)?.message,
          );
        }
      }
    }

    // Expose the executable ranked routes so the UI can offer a route picker.
    // Only routes the client can actually execute (post-exclusion) are listed.
    (compat as unknown as { _routes: unknown })._routes = candKept.map((c) => ({
      bridge: c.winner.bridge,
      kind: c.winner.kind,
      // Intermediate Stellar stable for composites (e.g. "USDC"); null for direct.
      // The client needs it to run leg 1 (-> via) then leg 2 (via -> dest).
      via: c.winner.via ?? null,
      amountOut: c.winner.amountOut,
      amountOutUsd: c.winner.amountOutUsd,
      netUsd: c.netUsd,
      etaSeconds: c.winner.etaSeconds,
      maxAmountInUsd: c.winner.maxAmountInUsd ?? null,
    }));

    // Warm the capacity cache for visible probe-only routes (stable input only:
    // the probe ladder equates input units to USD). Fire-and-forget.
    if (isStableSymbol(bridgeReq.from.symbol)) {
      for (const c of candKept) {
        if (c.winner.kind !== "direct") continue;
        const leg = legOf(c.winner.bridge);
        if (PROBE_BRIDGES.has(leg) && c.winner.maxAmountInUsd == null) {
          scheduleCapacityProbe(leg, bridgeReq);
        }
      }
    }

    res.json(compat);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    res.status(500).json({ error: msg });
  }
});
// POST /bridge/squid/status — proxy Squid's /v2/status for a submitted Squid
// transfer, keeping our integrator-id/origin server-side (out of the browser) and
// avoiding CORS. Body: { transactionId (source tx hash), requestId, fromChain,
// toChain }. Returns Squid's status JSON verbatim; the client polls until
// squidTransactionStatus is a completed state.
app.post("/bridge/squid/status", async (req: Request, res: Response) => {
  const b = req.body as {
    transactionId?: string;
    requestId?: string;
    fromChain?: string;
    toChain?: string;
  };
  const missing = ["transactionId", "requestId", "fromChain", "toChain"].filter(
    (k) => !b[k as keyof typeof b],
  );
  if (missing.length > 0) return badRequest(res, `missing fields: ${missing.join(", ")}`);
  const sq = built.aggregator.adapterById("squid");
  if (!(sq instanceof SquidAdapter)) {
    return res.status(503).json({ error: "squid not configured" });
  }
  try {
    console.log(
      "[squid.status]",
      new Date().toISOString(),
      JSON.stringify({
        requestId: b.requestId,
        transactionId: b.transactionId,
        from: b.fromChain,
        to: b.toChain,
      }),
    );
    const data = await sq.getStatus({
      transactionId: b.transactionId!,
      requestId: b.requestId!,
      fromChainKey: b.fromChain!,
      toChainKey: b.toChain!,
    });
    res.json(data);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    res.status(502).json({ error: msg });
  }
});

// Allbridge transfer status by source tx hash + source chain (used by the
// Stellar-source Soroban execution path; also works for EVM-source). Proxies
// adapter.statusByTx -> sdk.getTransferStatus. state: "success" | "pending".
app.post("/bridge/allbridge/status", async (req: Request, res: Response) => {
  const b = req.body as { txHash?: string; fromChain?: string };
  const missing = ["txHash", "fromChain"].filter((k) => !b[k as keyof typeof b]);
  if (missing.length > 0) return badRequest(res, `missing fields: ${missing.join(", ")}`);
  const ab = built.aggregator.adapterById("allbridge") as
    | { statusByTx?: (fromChainKey: string, txHash: string) => Promise<unknown> }
    | undefined;
  if (!ab || !ab.statusByTx) {
    return res.status(503).json({ error: "allbridge not configured" });
  }
  try {
    const data = await ab.statusByTx(b.fromChain!, b.txHash!);
    res.json(data);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    res.status(502).json({ error: msg });
  }
});

//
// We RE-QUOTE Near here rather than accepting a stale quote.raw from the client:
// a fresh quote yields a fresh one-time deposit address and current pricing, and
// the client never has to round-trip the heavy raw payload. Only the Near
// adapter is wired in 2A; allbridge/axelar/composite execution come in 2B/2C.
app.post("/bridge/execute", async (req: Request, res: Response) => {
  const b = req.body as QuoteBody & { bridge?: string };
  const missing = ["fromChain", "fromToken", "amount", "toChain", "toToken", "sender", "recipient"].filter(
    (k) => !b[k as keyof QuoteBody],
  );
  if (missing.length > 0) return badRequest(res, `missing fields: ${missing.join(", ")}`);

  const bridge = b.bridge ?? "near-intents";

  const conf = parseConfidential((req.body as Record<string, unknown>).confidential);
  if (!conf.ok) return badRequest(res, conf.error);
  const conflict = confidentialBridgeConflict(conf.value, bridge);
  if (conflict) return badRequest(res, conflict);

  const bridgeReq: BridgeRequest = {
    from: { chain: b.fromChain!, symbol: b.fromToken! },
    to: { chain: b.toChain!, symbol: b.toToken! },
    amount: b.amount!,
    sender: b.sender!,
    recipient: b.recipient!,
    slippageBps: b.slippageBps,
    confidential: conf.value,
  };

  // --- Near: deposit + memo model (Stage 2A) ---
  if (bridge === "near-intents") {
    const adapter = built.aggregator.adapterById(bridge);
    if (!adapter || !adapter.initiate) {
      return res.status(501).json({ error: `adapter ${bridge} has no initiate()` });
    }
    try {
      const q = await adapter.quote(bridgeReq, { dry: false });
      if (!q.ok) return res.status(409).json({ error: `no executable route: ${q.reason}` });
      const handle = await adapter.initiate(q, bridgeReq, {});
      return res.json({
        bridge,
        model: "deposit",
        confidential: bridgeReq.confidential === true,
        handle,
        deposit: {
          address: handle.id,
          memo: (handle.meta?.memo as string | undefined) ?? null,
          chain: bridgeReq.from.chain,
          token: bridgeReq.from.symbol,
          amount: bridgeReq.amount,
        },
        quote: {
          amountIn: q.amountIn,
          amountOut: q.amountOut,
          amountOutUsd: q.amountOutUsd,
          etaSeconds: q.etaSeconds,
        },
      });
    } catch (e: unknown) {
      return res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  }

  // --- Allbridge: EVM-source. Return UNSIGNED approve + send for the CLIENT to
  // sign (non-custodial). The frontend handles approve via its existing
  // useApprove/useTokenAllowance (exact vs infinite toggle, allowance skip). ---
  if (bridge === "allbridge") {
    const adapter = built.aggregator.adapterById(bridge) as
      | (BridgeAdapter & {
          buildUnsignedTxs?: (
            r: BridgeRequest,
          ) => Promise<{
            chainSymbol: string;
            spender: string;
            approveTx: unknown;
            approveTxs: unknown[];
            sendTx: unknown;
          }>;
          buildStellarExecution?: (
            r: BridgeRequest,
          ) => Promise<{ chainSymbol: string; needsApprove: boolean; approveXdr: string | null; sendXdr: string }>;
        })
      | undefined;
    if (!adapter || !adapter.buildUnsignedTxs) {
      return res.status(501).json({ error: "allbridge adapter has no buildUnsignedTxs()" });
    }
    try {
      const q = await adapter.quote(bridgeReq);
      if (!q.ok) return res.status(409).json({ error: `no executable route: ${q.reason}` });

      // Stellar source: Soroban invocation. Return XDR strings for the client to
      // sign via the Stellar Soroban submit path (approve first if allowance is
      // insufficient, then send). Status keys on the source Soroban tx hash.
      if (bridgeReq.from.chain.toLowerCase() === "stellar") {
        if (!adapter.buildStellarExecution) {
          return res.status(501).json({ error: "allbridge adapter has no buildStellarExecution()" });
        }
        const st = await adapter.buildStellarExecution(bridgeReq);
        return res.json({
          bridge,
          model: "stellar-sign",
          chainSymbol: st.chainSymbol,
          needsApprove: st.needsApprove,
          approveXdr: st.approveXdr,
          sendXdr: st.sendXdr,
          statusHint: { keyBy: "srcTxHash", chainSymbolForStatus: st.chainSymbol },
          quote: {
            amountIn: q.amountIn,
            amountOut: q.amountOut,
            amountOutUsd: q.amountOutUsd,
            etaSeconds: q.etaSeconds,
          },
        });
      }

      const built2 = await adapter.buildUnsignedTxs(bridgeReq);
      return res.json({
        bridge,
        model: "evm-sign",
        chainSymbol: built2.chainSymbol,
        spender: built2.spender,
        approveTx: built2.approveTx,
        // Ordered list: [reset-to-zero?, approve] or [] when allowance suffices.
        approveTxs: built2.approveTxs,
        sendTx: built2.sendTx,
        // Status keys on the source tx hash the client gets after broadcasting send.
        statusHint: { keyBy: "srcTxHash", chainSymbolForStatus: built2.chainSymbol },
        quote: {
          amountIn: q.amountIn,
          amountOut: q.amountOut,
          amountOutUsd: q.amountOutUsd,
          etaSeconds: q.etaSeconds,
        },
      });
    } catch (e: unknown) {
      console.error("[allbridge/execute]", (e as Error)?.name, (e as Error)?.message, (e as Error)?.stack);
      return res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  }

  // --- Axelar: QUOTE-ONLY here. The deposit-address execution model is not
  // executable from this backend for two independent, Axelar-side reasons:
  //   1) The deposit-address host (nest-server-mainnet.axelar.dev) is returning
  //      HTTP 530 "Origin DNS error" (Cloudflare 1016) mainnet-wide — an outage
  //      on Axelar's side, not ours (axelarscan API stays 200). The axelarjs-sdk
  //      masks it as "body used already" because its node-fetch reads the error
  //      body twice. Verified 2026-06-30.
  //   2) getDepositAddress is gated by an anti-abuse one-time-code that the END
  //      USER must sign with their wallet; it cannot be completed by a headless
  //      service. Even with the host up, deposit-address generation belongs on
  //      the client, not here.
  // So we still confirm Axelar can PRICE the route (quote), then return 501 with
  // a clear reason instead of a masked 500. Axelar stays in /bridge/quote ranking
  // as a quoter; execution is carried by near-intents and allbridge (and Squid
  // once RFQ is activated). Re-enable here only if/when Axelar restores the host
  // AND a client-side signed-OTC deposit flow is wired.
  if (bridge === "axelar") {
    const adapter = built.aggregator.adapterById(bridge);
    if (!adapter) {
      return res.status(501).json({ error: "axelar adapter not wired" });
    }
    try {
      const q = await adapter.quote(bridgeReq);
      if (!q.ok) return res.status(409).json({ error: `no executable route: ${q.reason}` });
      return res.status(501).json({
        bridge,
        executable: false,
        model: "deposit-address",
        reason:
          "axelar is quote-only here: the deposit-address backend is unavailable " +
          "(Axelar-side outage) and the flow requires a client wallet-signed one-time " +
          "code. Execute via near-intents or allbridge.",
        quote: {
          amountIn: q.amountIn,
          amountOut: q.amountOut,
          amountOutUsd: q.amountOutUsd,
          etaSeconds: q.etaSeconds,
        },
      });
    } catch (e: unknown) {
      return res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
    }
  }

  return badRequest(res, `unknown bridge "${bridge}"`);
});

// Poll transfer status for a started route. Client passes the bridge id and the
// tracking id (deposit address for Near). Stateless: we rebuild a minimal handle
// and delegate to the adapter's status().
app.get("/bridge/status", async (req: Request, res: Response) => {
  const bridge = String(req.query.bridge ?? "near-intents");
  const id = req.query.id ? String(req.query.id) : "";
  const srcTxHash = req.query.srcTxHash ? String(req.query.srcTxHash) : undefined;
  const chainSymbolForStatus = req.query.chainSymbolForStatus
    ? String(req.query.chainSymbolForStatus)
    : undefined;
  if (!id) return badRequest(res, "missing id");

  const adapter = built.aggregator.adapterById(bridge);
  if (!adapter || !adapter.status) {
    return res.status(501).json({ error: `adapter ${bridge} has no status()` });
  }

  try {
    // Stellar-origin Near deposits share one address; the memo is the per-swap
    // key. Without it the upstream 404s and the transfer reads "pending" forever.
    const memoRaw = req.query.memo ?? req.query.depositMemo;
    const memo = memoRaw ? String(memoRaw) : undefined;
    const st = await adapter.status({
      bridge: bridge as never,
      id,
      srcTxHash,
      chainSymbolForStatus,
      meta: memo ? { memo } : undefined,
    });
    res.json({ bridge, id, ...st });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    res.status(500).json({ error: msg });
  }
});

// --- Discovery (Stage 2C-1): data-driven token/chain support per bridge. ---

// Operator chain keys the service knows about, derived from env chain maps so it
// reflects exactly what is wired (no hard-coded chain list).
function knownChainKeys(): string[] {
  const keys = new Set<string>();
  for (const v of [
    env("CC_NEAR_CHAINMAP"),
    env("CC_ALLBRIDGE_CHAINMAP"),
    env("CC_AXELAR_CHAINMAP"),
  ]) {
    if (!v) continue;
    for (const pair of v.split(",")) {
      const k = pair.split("=")[0]?.trim();
      if (k) keys.add(k);
    }
  }
  return [...keys];
}

// GET /bridge/chains -> which bridges wire which operator chain keys.
app.get("/bridge/chains", (_req: Request, res: Response) => {
  const chains = knownChainKeys();
  res.json({ chains });
});

// GET /bridge/tokens?chain=bsc -> tokens each bridge can move on that chain,
// discovered live from the bridges (4h cache). Empty arrays mean the bridge
// either does not wire that chain or cannot enumerate it.
app.get("/bridge/tokens", async (req: Request, res: Response) => {
  const chain = req.query.chain ? String(req.query.chain) : "";
  if (!chain) return badRequest(res, "missing chain");
  try {
    const adapters = built.aggregator.allAdapters();
    const byBridge: Record<string, unknown> = {};
    await Promise.all(
      adapters.map(async (a) => {
        byBridge[a.id] = await built.aggregator.listTokensCached(a.id, chain);
      }),
    );
    res.json({
      chain,
      tokens: byBridge,
      notes: {
        axelar:
          "gateway/nexus assets only (e.g. axlUSDC); ITS-registered tokens are a separate registry not enumerated here. Stellar is ITS-only, so its gateway list is empty by design.",
      },
    });
  } catch (e: unknown) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// GET /bridge/routes?fromChain=bsc&toChain=stellar -> data-driven routes built
// from discovery: direct token routes (per bridge) + composite possibilities via
// the WOWMAX Stellar leg. Availability only (no quotes); call /bridge/quote for a
// chosen pair to get live amounts.
app.get("/bridge/routes", async (req: Request, res: Response) => {
  const fromChain = req.query.fromChain ? String(req.query.fromChain) : "";
  const toChain = req.query.toChain ? String(req.query.toChain) : "";
  if (!fromChain || !toChain) return badRequest(res, "missing fromChain or toChain");
  try {
    const result = await buildRoutes(built.aggregator, fromChain, toChain);
    res.json(result);
  } catch (e: unknown) {
    res.status(500).json({ error: e instanceof Error ? e.message : String(e) });
  }
});

// Sort: USD-priced rows first (higher net USD wins); unpriced rows last.
const GAS_NEGLIGIBLE_USD = 1;

// Recover a quote's gas in USD from its own figures (gas = grossUsd - netUsd).
// null when the quote carries no USD valuation.
function gasUsdOf(amountOutUsd: number | null, netUsd: number | null): number | null {
  if (amountOutUsd === null || netUsd === null) return null;
  return amountOutUsd - netUsd;
}

// Within one request every quote delivers the SAME destination token, so amountOut
// is directly comparable in native units. When gas is negligible (<$1) for every
// priced option, rank by amountOut (most tokens received wins) instead of each
// bridge's own USD self-valuation — bridges use different price feeds and can rank
// MORE tokens BELOW fewer (e.g. 101.28 XLM valued under 101.08 XLM). Falls back to
// net-USD when any option carries a material (>=$1) gas cost or lacks a price.
function rankByOutput(rows: { amountOutUsd: number | null; netUsd: number | null }[]): boolean {
  const priced = rows.filter((r) => r.netUsd !== null);
  if (priced.length < 2) return false;
  return priced.every((r) => {
    const g = gasUsdOf(r.amountOutUsd, r.netUsd);
    return g !== null && g < GAS_NEGLIGIBLE_USD;
  });
}

// Most destination tokens first; priced rows ahead of unpriced; eta as tiebreak.
function byAmountOutDesc(a: RankedQuoteLike, b: RankedQuoteLike): number {
  const ap = a.netUsd !== null;
  const bp = b.netUsd !== null;
  if (ap !== bp) return ap ? -1 : 1;
  const ao = Number(a.amountOut);
  const bo = Number(b.amountOut);
  if (Number.isFinite(ao) && Number.isFinite(bo) && bo !== ao) return bo - ao;
  const ea = a.etaSeconds ?? Number.POSITIVE_INFINITY;
  const eb = b.etaSeconds ?? Number.POSITIVE_INFINITY;
  return ea - eb;
}

// A "[bridge]+wowmax" composite should only surface when it delivers at least as
// much of the destination token as the bare bridge — otherwise WOWMAX appears to
// worsen the bridge's own result. Drop underperformers; keep a composite whose
// direct bridge produced no quote (it's the only path via that bridge). Returns
// the input unchanged if filtering would empty it.
function keepComposites<T>(
  items: T[],
  getBridge: (t: T) => string,
  getAmountOut: (t: T) => number,
): T[] {
  const directOut = new Map<string, number>();
  for (const it of items) {
    const b = getBridge(it);
    if (!b.endsWith("+wowmax")) {
      const v = getAmountOut(it);
      if (Number.isFinite(v)) directOut.set(b, v);
    }
  }
  const kept = items.filter((it) => {
    const b = getBridge(it);
    if (!b.endsWith("+wowmax")) return true;
    const d = directOut.get(b.slice(0, -"+wowmax".length));
    if (d === undefined) return true;
    const c = getAmountOut(it);
    return Number.isFinite(c) ? c >= d : true;
  });
  return kept.length > 0 ? kept : items;
}

function byNetUsdDesc(a: RankedQuoteLike, b: RankedQuoteLike): number {
  const an = a.netUsd;
  const bn = b.netUsd;
  if (an !== null && bn !== null) {
    if (bn !== an) return bn - an;
  } else if (an !== null) {
    return -1;
  } else if (bn !== null) {
    return 1;
  }
  const ao = Number(a.amountOut);
  const bo = Number(b.amountOut);
  if (Number.isFinite(ao) && Number.isFinite(bo) && bo !== ao) return bo - ao;
  return 0;
}

app.listen(PORT, HOST, () => {
  process.stdout.write(`bridge-aggregator listening on http://${HOST}:${PORT}\n`);
});
