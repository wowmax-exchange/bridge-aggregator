# WOWMAX Bridge Aggregator

Cross-chain bridge aggregation service for [WOWMAX](https://wowmax.exchange):
quotes **Near Intents**, **Allbridge Core**, **Axelar** and **Squid (Coral V2
RFQ)** on a single net-USD axis, merges direct bridge routes with **composite
routes** (bridge leg + WOWMAX Stellar router leg), and returns non-custodial
execution plans.

Part of the WOWMAX deliverable for the
[Stellar Community Fund (SCF) Build Award](https://communityfund.stellar.org/),
Integration Track (Deliverable 5 — bridge aggregation).

## What it does

- **Four bridge adapters** (`src/adapters/`): Near Intents (1Click),
  Allbridge Core SDK, Axelar (gateway-asset existence is verified on both
  chains before a route is offered — no phantom 1:1 quotes), Squid `/v2/route`
  with Coral RFQ liquidity for Stellar pairs.
- **Honest ranking** (`src/rank.ts`): `netUsd = amountOutUsd − gasFeeUsd`,
  optional ETA time penalty, liquidity-headroom gating. USD-priced routes rank
  first; separately-paid gas (e.g. Axelar) is subtracted rather than hidden.
- **Composite candidates** (`src/composite.ts`, `src/stellarLeg.ts`): a bridge
  leg to/from an intermediate stable plus a Stellar DEX leg quoted on the same
  production router route the WOWMAX web app uses, merged onto the same
  net-USD axis as direct routes.
- **Winner selection for the UI** (`/bridge/quote-compat`): only bridges the
  client can actually execute may win; the full ranked list stays available
  for discovery.
- **Non-custodial execution plans** (`/bridge/execute`): deposit-address model
  or unsigned EVM transactions for the user's wallet to sign. The service
  never holds keys and never signs.

## HTTP surface

| Endpoint                        | Purpose                                    |
| ------------------------------- | ------------------------------------------ |
| `GET  /health`                  | liveness                                   |
| `POST /bridge/quote`            | full ranked list: direct + composite       |
| `POST /bridge/quote-compat`     | single executable winner for the UI        |
| `POST /bridge/execute`          | non-custodial execution plan               |
| `GET  /bridge/status`           | transfer status (generic)                  |
| `POST /bridge/squid/status`     | Squid transfer tracking                    |
| `POST /bridge/allbridge/status` | Allbridge transfer tracking                |
| `GET  /bridge/chains`           | supported chains                           |
| `GET  /bridge/tokens`           | supported tokens                           |
| `GET  /bridge/routes`           | route discovery                            |

The service binds to localhost by default; in production the WOWMAX API
gateway proxies it at
`https://api-gateway.wowmax.exchange/crosschain/v0/bridge/*`.

## Confidential swaps

`POST /bridge/quote`, `/bridge/quote-compat` and `/bridge/execute` accept
`"confidential": true` (a real boolean — anything else is a 400). A
confidential request is served by **near-intents only**, via Aurora Intents'
private shard (`confidentiality: "basic"` upstream): composites are off, and a
request that pins another bridge (`onlyBridge` / `bridge`) is refused rather
than answered with a public route. The flag is echoed back — `request.confidential`
(quote), `quoteRequest.confidential` (quote-compat), `confidential` (execute) —
so clients can verify it. Refunds of a failed confidential swap go back to the
origin wallet (`refundType: ORIGIN_CHAIN`). For Stellar-origin Near deposits,
pass the deposit `memo` to `GET /bridge/status`.

## Configuration

Fully environment-driven — endpoints, chain maps, token maps, ranking policy
and adapter credentials (e.g. the Squid integrator id) all come from env.
Nothing is hard-coded and no credentials live in this repository. See
[`.env.example`](./.env.example) for the operator template.

## Running

```bash
npm ci
npm run typecheck     # tsc --noEmit
npm run test:unit     # vitest: ranking, capacity probe, allowance, stellar leg
npm run serve         # tsx src/server.ts
```

Requires Node 20+. CI (GitHub Actions) runs typecheck + unit tests on every
push.

## Related repositories

- [`wowmax-stellar-contracts`](https://github.com/wowswap-io/wowmax-stellar-contracts) —
  Soroban execution contracts (the on-chain layer).
- [`wowmax-benchmarks`](https://github.com/wowswap-io/wowmax-benchmarks) —
  public black-box test suite and nightly benchmarks exercising this service
  through the production gateway.

## About WOWMAX

[WOWMAX](https://wowmax.exchange) is a non-custodial DEX aggregator and
copy-trading platform: $2B+ cumulative swap volume, 336K+ traders, 20+ EVM
chains. The Stellar integration adds the first non-EVM chain to the network.

## License

[MIT](./LICENSE)
