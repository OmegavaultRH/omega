# @omega/relayer — privacy relay and ASP postman

**Status: Live** at `https://relay.omegavault.tech` (Railway, live mode, chain 4663, with the ASP postman) for the
Omega privacy pools deployed on 2026-12-17. Design, trust model, metadata disclosure and the founder's
key runbook: `docs/relayer.md`. Railway: `infra/railway/README.md` "Relayer", variables
`infra/railway/env/relayer.env.example`.

Two modes (`RELAYER_MODE`):

- `anvil` (default): local anvil 31337 only (4663 / 46630 refused), sends with `eth_sendTransaction` from an anvil
  unlocked account, holds no key. Used by the devnet web build; behaviour unchanged.
- `live`: exactly one chain (`RELAYER_CHAIN_ID`, e.g. 4663) whose RPC `eth_chainId` must match; signs locally with
  the secret `RELAYER_SIGNER_KEY` (address must equal `RELAYER_PROCESSOR`, else no start), sends raw, waits for
  receipts; nonce lock, gas price cap, per-transaction gas cap, per-hour spend cap, balance floor; CORS default
  `https://app.omegavault.tech`. Works the same against a local anvil started with `--chain-id 4663`.

Optional in both: public jobs (`RELAYER_PUBLIC_JOBS=true`) and the ASP postman (`RELAYER_ASP=true`).

## HTTP API

Errors: `{ error: { code, message, requestId } }` (+ `Retry-After` on 429/503 where useful). Header
`x-omega-maturity`: `live` in live mode (anvil mode keeps the value the devnet web build expects).

| Route | Answer |
| --- | --- |
| `GET /v1/health` | `200 { status: "ok"\|"degraded", maturity, mode, chainId, publicJobs, balances: [{ role: "signer"\|"postman", address, status: "ok"\|"low"\|"empty"\|"unknown", balanceWei, checkedAt }], spentLastHourWei?, asp: null \| { lastTickOk, lastError, cursor, pools: [{ pool, postmanOk, published: { root, count, txHash, at } \| null, counts: { pending, approved, denied, rejected } }] } }` — always 200 |
| `GET /v1/quote?pool=0x…` | `{ quoteId, chainId, pool, minFee, actionMinFee, networkFee: null \| { withdraw, action, baseFeeWei }, feeRecipient, processor, expiresAt, relayFeeCovers: "network_cost_only", omegaFee: { product: "RELAY_MARGIN", bps, source, appliesTo, paidTo }, maturity }` (TTL 5 min) |
| `POST /v1/jobs` | `Authorization: Bearer <token>` (omit in public mode), optional `Idempotency-Key`; body `{ chainId, pool, withdrawal: { processor, recipient, feeRecipient, relayFee, data? }, proof: { a, b, c }, publicSignals: [6 decimal strings], quoteId? }` → `202 { jobId, status: "submitted", txHash, replayed: false, receipt?: "success"\|"pending", maturity }` (`200` + `replayed: true` for a repeated idempotency key) |
| `GET /v1/jobs/{jobId}` | `{ jobId, status: "reserved"\|"submitted"\|"confirmed"\|"reverted", txHash }` (a `submitted` job whose receipt timed out is re-checked every `RELAYER_RECONCILE_S`) |
| `GET /v1/asp?pool=0x…` | `{ pool, root, labels: [decimal strings], policy }` — the set behind the pool's on-chain `aspRoot` (`root: "0"`, `labels: []` before the first publish); `404 asp_disabled` / `unknown_pool` |

Error codes: `unauthenticated`, `token_expired`, `scope_denied`, `pool_not_allowed`, `adapter_not_allowed`,
`chain_refused`, `rpc_refused`, `processor_mismatch`, `fee_recipient_mismatch`, `fee_below_quote`,
`fee_exceeds_value`, `fee_below_network_cost` (relayFee < this job's gas estimate × min(2 × base fee, gas price cap) ×
1.2, live mode), `fee_unavailable` / `pool_asset_unknown` / `fee_price_unset` (503), `deadline_too_soon` (swap action
deadline < now + `RELAYER_MIN_ACTION_DEADLINE_S`), `invalid_action_data`, `revert_budget` (429: this client IP or
scope had `RELAYER_MAX_REVERTS_PER_HOUR` reverted jobs in the last hour), `quote_unknown`, `quote_expired`, `quote_capacity`, `fee_not_bound` (pub[5] ≠ recomputed
context), `asp_root_stale` (pub[4] ≠ the pool's current ASP root), `replay`, `nullifier_spent`, `simulation_failed`,
`relay_balance_low` (503: signer below `RELAYER_BALANCE_MIN_WEI`), `gas_price_too_high` (503),
`spend_cap_reached` (503), `gas_limit_too_high` (422), `submit_failed` (502), `tx_reverted` (502: mined but
reverted; the note is not spent), `recently_reverted` (409: that note's last transaction reverted less than 10 minutes
ago; re-prove, then retry later or submit it yourself), `job_unknown`, `rate_limited` (429), `payload_too_large` (413,
16 KiB), `invalid_json`, `invalid_request`, `unsupported_media_type`, `method_not_allowed`, `not_found`.

Public mode: a job **without** an `Authorization` header (or with an empty `Bearer`) is a public job: per-IP bucket
`RELAYER_PUBLIC_JOB_RATE_LIMIT_PER_MIN` (6), all allowlisted classical pools, shielded actions to allowlisted
adapters (per-IP action bucket). A present but unknown token is still `401`. Tokens keep their per-token buckets.

Quantum pools are watched by the ASP but not relayed (their `withdraw` has a different signature: ML-DSA key +
signature, 7 public signals); users submit those themselves.

## Configuration (exact names)

Secrets (set with `railway variable set --service relayer --stdin <NAME>`; never in files): `RELAYER_SIGNER_KEY`
(live, required), `RELAYER_ASP_KEY` (required with `RELAYER_ASP=true`: the postman's own key and balance; reusing the
signer key, or leaving it unset in live mode, needs `RELAYER_ASP_SHARE_SIGNER=true`; in anvil mode an anvil dev key), `RELAYER_ALERT_WEBHOOK_URL` (optional), and `RELAYER_RPC_URL` if it contains an API key.

| Variable | Default | Meaning |
| --- | --- | --- |
| `RELAYER_MODE` | `anvil` (`start.sh`: `live`) | `anvil` or `live` |
| `RELAYER_CHAIN_ID` | — | live: the one accepted chain id |
| `RELAYER_RPC_URL` | `http://127.0.0.1:8545` | RPC; anvil mode accepts only localhost |
| `RELAYER_PROCESSOR` / `RELAYER_FEE_RECIPIENT` | — | relay address (= signer address in live mode) / fee address |
| `RELAYER_MIN_FEES` | — | JSON `{"<pool address or deployment key, e.g. privacyPoolEth>":"<fee>"}`: minimum relay fee per pool, in that pool asset's base units. **Required in live mode with public jobs** (every relayed pool, fee > 0) |
| `RELAYER_MIN_FEE` | `0` | fallback minimum fee for pools not in `RELAYER_MIN_FEES` (token-only relays) |
| `RELAYER_POOL_ASSETS` | from deployment keys `privacyPoolEth` (eth) / `privacyPoolUsdg` (usd:6, Robinhood Chain) / `privacyPoolUsdc` (usd:6, Base) | JSON `{"<pool>":"eth"\|"usd:<decimals>"}`: fee asset per relayed pool; **required in live mode** for every relayed pool |
| `RELAYER_ETH_USD_PRICE` | — | USD per ETH (set at or above the market price) for USD pools' gas-indexed fee; **required in live mode** when a USD pool is relayed |
| `RELAYER_FEE_MARGIN_PCT` / `RELAYER_QUOTE_GAS_WITHDRAW` / `RELAYER_QUOTE_GAS_ACTION` | 120 / 600000 / 1500000 | live gas-indexed floor: margin, gas assumed by `/v1/quote` |
| `RELAYER_ACTION_FEE_PCT` | 300 | shielded actions' minimum fee, percent of the pool minimum |
| `RELAYER_SWAP_ADAPTERS` | deployment `shieldedSwapAdapter` | swap adapters whose action deadline is checked |
| `RELAYER_MIN_ACTION_DEADLINE_S` / `RELAYER_MAX_REVERTS_PER_HOUR` / `RELAYER_RECONCILE_S` | 120 / 2 / 30 | swap deadline headroom, revert budget per client IP and per scope, pending-receipt re-check |
| `RELAYER_ASP_SHARE_SIGNER` | `false` | live: allow the postman to use the signer key |
| `RELAYER_ALLOW_DEV_KEYS` | `false` | live: allow the public anvil/hardhat keys, only with a loopback `RELAYER_RPC_URL` (local tests) |
| `RELAYER_FEE_CONFIG` | — | OmegaFeeConfig, for the quote's `omegaFee` |
| `RELAYER_DEPLOYMENT_FILE` | (`start.sh`: `/repo/contracts/deployments/$RELAYER_CHAIN_ID/privacy.json`, else `omega.json`) | flat or `{contracts:{…}}` JSON: pools `privacyPool<Name>` (classical) / `quantumPool<Name>` (quantum), optional `privacyPools: [{address, kind}]`, adapters `shieldedSwapAdapter`, `shieldedSendAdapter`, `shieldedBridgeAdapter`, `shieldedBatchSwap` (zero = not deployed) |
| `RELAYER_POOL_ALLOWLIST` / `RELAYER_QUANTUM_POOLS` / `RELAYER_ACTION_ADAPTERS` / `RELAYER_BATCH_SWAP` | — | comma-separated additions to the file |
| `RELAYER_PUBLIC_JOBS` | `false` | accept tokenless jobs |
| `RELAYER_AUTH_TOKEN_HASHES` | `[]` | JSON `[{hash, pools, action: "withdraw", actions?, expiresAt}]` (sha256 of tokens); required unless public |
| `RELAYER_PUBLIC_JOB_RATE_LIMIT_PER_MIN` / `RELAYER_RATE_LIMIT_PER_MIN` / `RELAYER_ACTION_RATE_LIMIT_PER_MIN` | 6 / 30 (per IP ×2) / 10 | buckets |
| `RELAYER_CORS_ORIGINS` | live: `https://app.omegavault.tech` | exact origins (https allowed in live mode only) |
| `RELAYER_CLIENT_IP_HEADER` | — | header the edge overwrites (`x-real-ip`); **required with public jobs in live mode**; run the edge test (`infra/railway/README.md`) first |
| `RELAYER_MAX_GAS_PRICE_WEI` / `RELAYER_MAX_GAS_PER_TX` / `RELAYER_MAX_SPEND_PER_HOUR_WEI` | 1 gwei / 5,000,000 / 0.005 ETH | caps |
| `RELAYER_RECEIPT_TIMEOUT_MS` | 60000 | wait for a receipt before answering `receipt: "pending"` |
| `RELAYER_BALANCE_WARN_WEI` / `RELAYER_BALANCE_MIN_WEI` / `RELAYER_BALANCE_POLL_S` | 0.005 ETH / 0.0005 ETH / 60 | balance status thresholds |
| `RELAYER_ASP` | `false` | run the ASP postman |
| `RELAYER_ASP_START_BLOCK` | lowest `transactions[].block` of the deployment file | backfill start |
| `RELAYER_ASP_DELAY_S` / `RELAYER_ASP_DENYLIST` | 300 / — | policy |
| `RELAYER_ASP_CONFIRMATIONS` / `RELAYER_ASP_LOG_RANGE` / `RELAYER_ASP_POLL_S` / `RELAYER_ASP_PUBLISH_INTERVAL_S` | 2 / 50000 / 15 / 60 | ASP loop |
| `RELAYER_DB_PATH` | memory (`start.sh`: `/data/relayer.sqlite`) | replay store + ASP state |
| `RELAYER_PORT` / `RELAYER_HOST` | 3502 / 127.0.0.1 | listen |

## Run

Local devnet (anvil mode, unchanged):

```
anvil &   # chain 31337
RELAYER_RPC_URL=http://127.0.0.1:8545 RELAYER_POOL_ALLOWLIST=<pool> \
RELAYER_PROCESSOR=0x70997970C51812dc3A010C7d01b50e0d17dc79C8 RELAYER_FEE_RECIPIENT=<addr> RELAYER_MIN_FEE=0 \
RELAYER_AUTH_TOKEN_HASHES='[{"hash":"<sha256 hex of token>","pools":["<pool>"],"action":"withdraw","expiresAt":<unix s>}]' \
pnpm --filter @omega/relayer start
```

Live mode against a local test chain (a throwaway key made for this run; live mode refuses the public anvil/hardhat
keys, and a local test chain uses its own chain id, not 4663):

```
anvil --chain-id 31338 --port 8545 &
read -s RELAYER_SIGNER_KEY && export RELAYER_SIGNER_KEY   # paste a throwaway key from `cast wallet new`
read -s RELAYER_ASP_KEY && export RELAYER_ASP_KEY         # a second throwaway key for the postman
cast rpc anvil_setBalance <signer address> 0x56BC75E2D63100000 --rpc-url http://127.0.0.1:8545   # 100 ETH, local only
cast rpc anvil_setBalance <postman address> 0x56BC75E2D63100000 --rpc-url http://127.0.0.1:8545
RELAYER_MODE=live RELAYER_CHAIN_ID=31338 RELAYER_RPC_URL=http://127.0.0.1:8545 \
RELAYER_PROCESSOR=<signer address> RELAYER_FEE_RECIPIENT=<signer address> \
RELAYER_DEPLOYMENT_FILE=<local deployment json> RELAYER_PUBLIC_JOBS=true RELAYER_CLIENT_IP_HEADER=x-real-ip \
RELAYER_MIN_FEES='{"<pool>":"1"}' RELAYER_POOL_ASSETS='{"<pool>":"eth"}' \
RELAYER_ASP=true RELAYER_ASP_START_BLOCK=0 RELAYER_ASP_DELAY_S=0 RELAYER_ASP_CONFIRMATIONS=0 \
RELAYER_ASP_PUBLISH_INTERVAL_S=0 RELAYER_ASP_POLL_S=2 RELAYER_CORS_ORIGINS=http://127.0.0.1:3214 \
RELAYER_PORT=3502 node services/relayer/src/main.ts
```

The pools must have been created with `aspPostman = <postman address>` for the postman to publish (otherwise
`/v1/health` shows `postmanOk: false` for that pool). Live mode refuses chain id 31337 (use `RELAYER_MODE=anvil`).

## Files

`src/main.ts` (CLI), `src/boot.ts` (env → wiring, start-up refusals), `src/relayer.ts` (job checks), `src/server.ts`
(node:http, CORS, public mode), `src/chain.ts` (`anvilChain`, `liveChain`), `src/wallet.ts` (local signer, nonces,
caps), `src/balance.ts` (thresholds, alerts, webhook), `src/asp.ts` (postman: watch, policy, RT2-P-04 trace,
publish, `/v1/asp`), `src/asptree.ts` (Poseidon depth-20 root), `src/aspstore.ts` (ASP state, memory / sqlite),
`src/deployments.ts` + `src/adapters.ts` (allowlists), `src/store.ts` (replay store), `src/ratelimit.ts`,
`src/log.ts` (redacting logger), `src/context.ts` (TS mirror of `computeContext`).
Test vectors: `test-vectors/context.json` (cast), `test-vectors/asp-root.json` (circomlibjs + the devnet `Tree`),
`test-vectors/MockAspPool.sol` + `mock-asp-pool.json` (test double used only by `anvil.live.test.ts`).

## Tests

`npx vitest run services/relayer` (12 files; `redteam4.test.ts`: swap deadline, revert budget, pending-receipt
reconciliation, gas-indexed fee, start-up refusals for the client IP header / fee assets / postman key / dev keys): anvil-mode suite (unchanged), live mode with an injected chain
(chain refusal, receipts, reverted tx frees the note, wallet errors, balance gate, `asp_root_stale`), public mode,
CORS, wallet (EIP-1559 signing for the configured chain, sequential nonces under concurrency, nonce resync, gas price
cap/clamp, gas and hourly spend caps), key handling (consumed from env, never echoed, masked in every log), balance
thresholds and alerts, deployment-file parsing, ASP root vectors, RT2-P-04 tracing, ASP policy / publish interval /
postman mismatch / sqlite restart, and `anvil.live.test.ts`: a real anvil `--chain-id 4663` (start-up refusals,
ASP publishes the root on chain, a public job is signed, sent raw and mined, `/v1/asp`, health, balance floor).
