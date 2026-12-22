# Railway services (project `omega`)

Status: `api` is live (2026-12-14) and `relayer` is live at `relay.omegavault.tech` (2026-12-17, with the ASP
postman). `settlement` and `monitoring` are defined here; the lead creates them after review with the commands
below. Nothing in this
directory holds a secret, and no command here prints one. Set `RAILWAY_PROJECT_ID` in your shell first (the id of
the Railway project `omega`, from `railway list` or the dashboard).

| Service | Kind | Definition | Volume | Public domain |
| --- | --- | --- | --- | --- |
| `api` | web, always on: public API `/v1` + indexer (+ optional epoch snapshots) | `Dockerfile`, `railway.json`, `start.sh` | `/data` | `api.omegavault.tech` |
| `settlement` | **cron**, hourly (`17 * * * *`), runs and exits | `settlement/` | `/data` (its own index) | none |
| `monitoring` | always on, **internal** (private network only) | `monitoring/` | `/data` (its own index + incidents) | **none, never** |
| `relayer` | web, always on | `relayer/` | `/data` (replay store) | `relay.omegavault.tech` |
| `relayer-base` | web, always on: the Base (8453) relay + ASP, not created yet | `relayer/` (same build) | `/data` | `relay-base.omegavault.tech` |
| `mcp-http` | web, always on: the hosted MCP server (read and unsigned-build tools only), live since 2026-12-22 | `mcp-http/` | none | `mcp.omegavault.tech` |
| `x402-facilitator` | web, always on: x402 verify/settle (USDC on Base, USDG on Robinhood Chain), not created yet | `x402-facilitator/` | `/data` (used direct-transfer hashes) | `x402.omegavault.tech` |

Railway volumes belong to one service, so `settlement` and `monitoring` each keep their own index of the chain on
their own volume. That is deliberate: settlement recomputes every reward root from data the API did not produce and
compares it with `/v1/epochs` (`SETTLEMENT_API_URL`), and monitoring can watch through a different RPC provider.

Env templates (placeholders only): `env/api.env.example`, `env/settlement.env.example`, `env/monitoring.env.example`,
`env/relayer.env.example`, `env/relayer-base.env.example`, `env/mcp-http.env.example`,
`env/x402-facilitator.env.example`.

## How an upload is built

`stage.sh <service>` writes a minimal upload directory: root workspace files, `packages/*`, `services/*` (no `data/`
dirs, databases or `.env` files), each app's `package.json` (pnpm checks every workspace manifest against the frozen
lockfile) and the service's `Dockerfile` + `railway.json` at the root. `railway up <dir> --path-as-root` then
uploads exactly that, and Railway reads the build and deploy settings (Dockerfile, cron schedule, health check,
restart policy) from that `railway.json`. The script refuses to finish if a secret-like file ends up in the directory.

Omega addresses: the services read `packages/chain/src/deployments.<chainId>.ts` (`INDEXER_OMEGA_DEPLOYMENTS=auto`),
which is staged with `packages/*`. `stage.sh` first runs `gen-deployments.mjs --check` for every
`contracts/deployments/<chainId>/omega.json` and refuses to stage if the generated file is stale, then also copies the
published `omega.json` (and `xchain.json` when present) to `contracts/deployments/<chainId>/` in the upload.

No record of how the existing `api` upload was made was found in the repo; `stage.sh api` reproduces its build
context (`Dockerfile` + `railway.json` at the root, repo files below, `start.sh` at `/repo/infra/railway/start.sh`).

## Commands (run by the lead, from the repo root, after review)

```sh
railway login                       # browser; once per machine
railway link                        # choose project "omega", environment "production"

# ---- settlement (cron)
railway add --service settlement
railway service link settlement
railway volume add --mount-path /data
railway variable set --service settlement --skip-deploys \
  OMEGA_DB_PATH=/data/omega.sqlite INDEXER_CHAIN_ID=4663 INDEXER_OMEGA_DEPLOYMENTS=auto INDEXER_MAX_RPS=3 \
  INDEXER_PAGE_SIZE=2000000 INDEXER_MAX_PAGE_SIZE=20000000 INDEXER_MAX_PAGES=40 SETTLEMENT_CHAIN_ID=4663 \
  SETTLEMENT_OUT_DIR=/data/snapshots SETTLEMENT_LIVE_GATED=true SETTLEMENT_API_URL=https://api.omegavault.tech/v1
D=$(infra/railway/stage.sh settlement) && railway up "$D" --path-as-root -p "$RAILWAY_PROJECT_ID" -e production --service settlement --detach -m "settlement cron"

# ---- monitoring (internal: do NOT run `railway domain` for it)
railway add --service monitoring
railway service link monitoring
railway volume add --mount-path /data
railway variable set --service monitoring --skip-deploys \
  OMEGA_DB_PATH=/data/omega.sqlite INDEXER_CHAIN_ID=4663 INDEXER_OMEGA_DEPLOYMENTS=auto INDEXER_MAX_RPS=2 \
  INDEXER_PAGE_SIZE=2000000 INDEXER_MAX_PAGE_SIZE=20000000 MONITOR_ENVIRONMENT=production \
  'MONITOR_RPC_TARGETS=[{"chainId":4663,"url":"https://rpc.mainnet.chain.robinhood.com"}]'
D=$(infra/railway/stage.sh monitoring) && railway up "$D" --path-as-root -p "$RAILWAY_PROJECT_ID" -e production --service monitoring --detach -m "monitoring"

# ---- api: redeploy with the new indexer (Omega contracts from the deployments loader, /v1/fees, /v1/activity)
railway service link api
railway variable set --service api --skip-deploys INDEXER_OMEGA_DEPLOYMENTS=auto INDEXER_INDEX_VAULTS=true
D=$(infra/railway/stage.sh api) && railway up "$D" --path-as-root -p "$RAILWAY_PROJECT_ID" -e production --service api --detach -m "api: omega contracts + fees"

# ---- check
railway service status --service settlement && railway service status --service monitoring
railway logs --service settlement --lines 50      # one JSON line per run: epochs gated, reconcile not_deployed
curl -s https://api.omegavault.tech/v1/fees?chain=4663 | head -c 400
```

Secrets (keyed RPC URLs, the relayer key) are never typed as command arguments. Set them from stdin so they do not
land in shell history, e.g. `pbpaste | railway variable set --service settlement --stdin INDEXER_RPC_URL`.

Reaching monitoring: from another service in the project at `http://monitoring.railway.internal:$PORT/ops/status`,
or from a laptop with `railway ssh --service monitoring` and `curl -s localhost:$PORT/ops/status`. It has no
authentication, so it must never get a public domain; it accepts only its private host name
(`$RAILWAY_PRIVATE_DOMAIN`, set by Railway) and rejects others with 421. `GET /health` (no data) answers any host
for the platform health check. `OPS_DEV_PASSPHRASE` stays unset: incident editing is disabled in production.

## Launch day: "fill in addresses → redeploy"

**Status 2026-12-15:** steps 1–2 are done. The core is deployed on 4663 (plan `0xe5ce27c7…6ea1e9`, first block
138,842,158) and `deployments.4663.ts` is generated; `stage.sh api` includes it. Steps 3–5 are the redeploy and check. Until the redeployed indexer has read the fee contract, `/v1/fees` answers
`source: deployment-start`, `charged: true` (the rates it was deployed with). Buyback executor, burn verifier and
eligibility adapter come with the buyback add-on and $OMEGA; until then the indexer skips their zero addresses and the
settlement reconcile reads them as 0.

1. The founder finishes `/admin/deploy` and downloads `omega.json`; save it as `contracts/deployments/4663/omega.json`.
2. `node packages/chain/scripts/gen-deployments.mjs` (validates it and writes `packages/chain/src/deployments.4663.ts`),
   then `pnpm typecheck && pnpm vitest run`.
3. Re-stage and `railway up` for `api`, `settlement`, `monitoring` (commands above; no variable changes needed:
   `INDEXER_OMEGA_DEPLOYMENTS=auto` reads the regenerated file). Rebuild the Vercel sites (the web app reads the same
   loader for the fee contract).
4. On its next run the indexer registers every Omega contract from the deployment block (lowest block in the file's
   `transactions`) and backfills; vaults are discovered from `VaultCreated` and backfilled from their creation block.
5. Check: `/v1/contracts` shows `status: deployed` with addresses, `/v1/fees` shows `source: onchain-events` (`deployment-start` until the fee contract's events are indexed),
   `/v1/status` lag returns to 0, the settlement log shows `reconcile: ran, discrepancies: 0`.

What is indexed (key in the deployments file → contract): `assetRegistry`, `feeCollector` (receipts), `revenueRouter`
(40/50/10 settlements), `buybackReserve`, `buybackExecutor`, `burnVerifier`, `rewardDistributor` (roots, claims),
`teamTreasuryLedger`, `feeConfig` (fee set/queue/apply/cancel, timelock, stablecoins), `paymentsFeeSink` /
`privacyFeeSink` / `bridgeFeeSink` (flushes), `universalSwapAdapter`, `swapFeeAdapter` (swaps), `acrossFeeWrapper`,
`canonicalWithdrawFeeWrapper`, `transferFeeRouter` (fee-wrapper events), `vaultFactory` + every vault it created.
Mapping: `services/indexer/src/config.ts` `DEPLOYMENT_KEY_CONTRACTS`. Ethereum-side wrappers (`l1*` keys, chain 1)
need a second indexer instance for chain 1 and are not covered yet.

## Client address behind the edge (API_CLIENT_IP_HEADER): test procedure

**Status: `API_CLIENT_IP_HEADER` is unset in production, and stays unset until this test has been run and read.**
Without it the API keys its rate limit on the socket peer, which on Railway is the edge proxy, so all clients
share one bucket. Setting it to a header the edge does *not* overwrite would be worse: every client could choose
its own bucket by sending that header. So the question is only: does Railway's edge overwrite (or strip) a
client-sent `X-Real-IP`, and does it append to `X-Forwarded-For` or pass the client's value through?

Note: the earlier check in `HANDOFF.md` ("send `X-Real-IP` twice, watch `x-ratelimit-remaining`") only works once
the setting is enabled; while it is unset every request falls in the edge's single bucket whatever the headers say.

How the API helps: it writes a `level: "debug"`, `msg: "client_ip_headers"` log line (a) once per process for the
first request that carries any client-IP header (`kind: "traffic"`), and (b) for requests carrying an address from
TEST-NET-1 `192.0.2.0/24` (`kind: "probe"`), at most one line a minute. TEST-NET-1 (RFC 5737) is never a real
client address. The line holds header names and shape only, never an address: per header `entries`, `ips` (how
many entries parse as IP addresses) and `testNet` (per entry, true if it is in 192.0.2.0/24); `peer` (loopback /
private / public: what the API's TCP peer is); `keyedBy` (what the limiter uses now). Code:
`services/api/src/server.ts` `clientIpHeaderReport`; tests: `services/api/src/clientIpHeaders.test.ts`.

Run it after the next normal `api` redeploy (this procedure deploys nothing and changes no variable):

```sh
# 1. Real traffic: one plain request (the platform health check comes from inside and carries no such headers).
curl -s -o /dev/null https://api.omegavault.tech/v1/health

# 2. The probe: forged values from TEST-NET-1 in both headers.
curl -s -o /dev/null https://api.omegavault.tech/v1/health -H 'X-Real-IP: 192.0.2.1' -H 'X-Forwarded-For: 192.0.2.2'

# 3. Read the two lines (no addresses are in them).
railway logs --service api --lines 2000 | grep '"client_ip_headers"'
```

Read the lines (`headers[...]` refers to the `kind: "probe"` line unless noted):

| What the lines show | Meaning | Action |
| --- | --- | --- |
| `traffic` line has `x-real-ip` with `entries: 1, ips: 1`; probe line has `x-real-ip.testNet: [false]` | edge overwrites `X-Real-IP` with the client address | safe: `API_CLIENT_IP_HEADER=x-real-ip` may be set (step 4) |
| probe line has `x-real-ip.testNet: [true]` (or `entries: 2`) | edge passes the client's `X-Real-IP` through | **never** set `API_CLIENT_IP_HEADER=x-real-ip` |
| no probe line within a minute of step 2, and the `traffic` line has `x-real-ip` | edge replaced both forged values | as row 1 for `x-real-ip`; re-run step 2 after 60 s to confirm |
| `x-forwarded-for` `entries: 2, testNet: [true, false]` | edge appends one hop to the client's XFF | `API_TRUST_PROXY=true`, `API_TRUST_PROXY_HOPS=1` is a safe alternative |
| `x-forwarded-for` `entries: 1, testNet: [true]` | edge passes the client's XFF unchanged | never trust XFF |
| a probe line you did not cause (timestamp before step 2) | someone else probed | wait 60 s and repeat step 2 |

4. Only after the table says "safe", and as a separate reviewed change: set the variable with
   `railway variable set --service api API_CLIENT_IP_HEADER=x-real-ip`, then confirm from outside that one client
   lands in one bucket and forged values do not open new ones: send `X-Real-IP: 192.0.2.1` twice, then
   `192.0.2.2`, from one machine; `x-ratelimit-remaining` must keep falling in ONE series. The relayer's `RELAYER_CLIENT_IP_HEADER` follows the
   same answer.

## Relayer

`relayer/` runs `services/relayer` in **live mode** (`RELAYER_MODE=live`): one chain (`RELAYER_CHAIN_ID=4663`), the
RPC's `eth_chainId` must match, transactions are signed in the process with the key from the Railway secret
`RELAYER_SIGNER_KEY` and sent raw, and the service **refuses to start** unless that key's address equals
`RELAYER_PROCESSOR`. It also runs the ASP postman (`RELAYER_ASP=true`) and serves `GET /v1/asp` for the web app.
Variables: `env/relayer.env.example` (exact names; secrets only as commented names). Design and the founder's
key runbook: `docs/relayer.md`. **The service is live (2026-12-17).** The steps below are how it was set up and
how to recreate it:

1. **Postman address first.** Each pool's `ASP_POSTMAN` is immutable and set when the pool is created. The founder
   creates the relay account (runbook in `docs/relayer.md`) and gives the lead only its **address**; the privacy
   add-on creates the pools with that address as `aspPostman`. The postman has its **own key** (`RELAYER_ASP_KEY`,
   own balance) and its address is the one that goes into the pools: live mode refuses to start with
   `RELAYER_ASP=true` and no `RELAYER_ASP_KEY`, or with the signer key reused, unless `RELAYER_ASP_SHARE_SIGNER=true`
   is set explicitly. Public anvil/hardhat dev keys are refused.
2. The add-on deploy writes the pool and adapter addresses into `contracts/deployments/4663/privacy.json` (saved from
   `/admin/deploy`; `stage.sh` ships it; `start.sh` points `RELAYER_DEPLOYMENT_FILE` at it when it exists, and its
   `transactions` give the ASP's first block). Founder runbook: `docs/privacy/go-live.md`.
3. Create the service and set the variables (run by the lead, from the repo root, after review):

```sh
P="-p $RAILWAY_PROJECT_ID -e production"
railway add --service relayer $P
railway service link relayer $P
railway volume add --mount-path /data $P
railway variable set --service relayer --skip-deploys $P \
  RELAYER_MODE=live RELAYER_CHAIN_ID=4663 RELAYER_RPC_URL=https://rpc.mainnet.chain.robinhood.com \
  RELAYER_PROCESSOR=0xd1dB3Eef813b4D7C6c901C8CB7eBe4B0D5ba2964 RELAYER_FEE_RECIPIENT=0xd1dB3Eef813b4D7C6c901C8CB7eBe4B0D5ba2964 \
  'RELAYER_MIN_FEES={"privacyPoolEth":"30000000000000","privacyPoolUsdg":"100000"}' \
  RELAYER_FEE_CONFIG=0x63380b032F05Cfe174beb0e70C843870C8F67aD2 \
  RELAYER_PUBLIC_JOBS=true RELAYER_CORS_ORIGINS=https://app.omegavault.tech RELAYER_CLIENT_IP_HEADER=x-real-ip \
  RELAYER_ETH_USD_PRICE=2000 RELAYER_FEE_MARGIN_PCT=120 RELAYER_ACTION_FEE_PCT=300 \
  RELAYER_PUBLIC_JOB_RATE_LIMIT_PER_MIN=6 RELAYER_RATE_LIMIT_PER_MIN=30 RELAYER_ACTION_RATE_LIMIT_PER_MIN=10 \
  RELAYER_MAX_GAS_PER_TX=5000000 RELAYER_RECEIPT_TIMEOUT_MS=60000 RELAYER_MIN_ACTION_DEADLINE_S=120 \
  RELAYER_MAX_REVERTS_PER_HOUR=2 RELAYER_RECONCILE_S=30 RELAYER_BALANCE_POLL_S=60 \
  RELAYER_MAX_GAS_PRICE_WEI=1000000000 RELAYER_MAX_SPEND_PER_HOUR_WEI=5000000000000000 \
  RELAYER_BALANCE_WARN_WEI=5000000000000000 RELAYER_BALANCE_MIN_WEI=500000000000000 \
  RELAYER_ASP=true RELAYER_ASP_DELAY_S=300 RELAYER_ASP_CONFIRMATIONS=2 RELAYER_ASP_LOG_RANGE=50000 \
  RELAYER_ASP_POLL_S=15 RELAYER_ASP_PUBLISH_INTERVAL_S=60
```

`RELAYER_MIN_FEES` names the pools by their deployments-file keys, so every variable above can be set before the
add-on is deployed; the service only starts usefully once `privacy.json` is staged (otherwise `no_pools`).
`RELAYER_ETH_USD_PRICE`: the Uniswap v3 WETH/USDG pool on Robinhood Chain (the one the app quotes) gave 1 WETH =
1,476.77 USDG on 2026-12-17; 2000 is that rounded up with headroom (a higher value only raises the minimum USDG relay
fee). Raise it if ETH trades above it.

`RELAYER_MIN_FEES` is required with public jobs: one fee > 0 per relayed pool, in that pool asset's base units (ETH
pools in wei, USDG pools in 6-decimal units). Without it the service refuses to start (red team RT3-REL-01: a free
public relay can be drained by splitting one deposit into many tiny withdrawals). The numbers above are examples; the
founder picks them (they must cover one withdrawal's gas). On top of them, each job's fee must cover its own gas
estimate × min(2 × base fee, `RELAYER_MAX_GAS_PRICE_WEI`) × 1.2; USD pools convert with `RELAYER_ETH_USD_PRICE`
(required when a USD pool is relayed). `/v1/quote` returns the current minimum.

**Start-up requirement:** `RELAYER_CLIENT_IP_HEADER=x-real-ip` is required with public jobs in live mode (the service
refuses to start without it). Before the first start, run the edge test in "Client address behind the edge" above
against the relay's domain and confirm Railway's edge overwrites a client-sent `X-Real-IP`; if it does not, do not
start the relay with public jobs.

4. **The founder** sets the secret from their own machine (never typed as an argument, never pasted into a chat,
   never given to anyone, including agents):

```sh
pbpaste | railway variable set --service relayer --stdin RELAYER_SIGNER_KEY -p "$RAILWAY_PROJECT_ID" -e production
pbcopy < /dev/null   # clear the clipboard
# same way: RELAYER_ASP_KEY (key of the postman 0x8768ca6621C2b196017722E570F5E6FD1B6249Cc, required with RELAYER_ASP=true);
# optional RELAYER_ALERT_WEBHOOK_URL
```

5. Deploy and attach the domain:

```sh
D=$(infra/railway/stage.sh relayer) && railway up "$D" --path-as-root --service relayer --detach -m "relayer live" $P
railway domain relay.omegavault.tech --service relayer $P     # DNS per its output
railway logs --service relayer --lines 50 $P                   # expect "configured" then "listening"; never a key
curl -s https://relay.omegavault.tech/v1/health                # status, mode live, chainId 4663, balances, asp
```

If the logs show `refused_start`, the reason says why (`signer_mismatch`: the key's address is not
`RELAYER_PROCESSOR`; `rpc_chain_mismatch`; `no_pools`: the deployment file has no `privacyPool<Name>` key yet;
`client_ip_header_required`; `pool_asset_unknown` / `eth_usd_price_required`; `asp_key_required` / `asp_key_shared`;
`dev_key`). Public jobs and revert budgets are keyed per client IP from `RELAYER_CLIENT_IP_HEADER`.
Keep **one replica** (`railway.json` sets `numReplicas: 1`): the nonce counter and the sqlite store are per process.

Alerts: `/v1/health` always answers 200 (Railway only uses the health check at deploy time), with
`status: "degraded"` and per-role `balances[].status` `ok` / `low` / `empty`. Each status change writes one log line
`"event":"balance_alert"` and, if `RELAYER_ALERT_WEBHOOK_URL` is set, posts it to that webhook (Slack and Discord
incoming webhooks both work). For a second channel, any free uptime checker can watch
`https://relay.omegavault.tech/v1/health` for the keyword `"degraded"`.

> Always pass `-p "$RAILWAY_PROJECT_ID" -e production` (project `omega`). The staged directory is not
> linked, and without `-p` the CLI creates a brand-new project (happened once on 2026-12-15; that project was deleted).

## Relayer on Base (`relayer-base`, relay-base.omegavault.tech)

**Status: not created yet (founder action).** The relay runs one chain per instance, so Base (8453) gets its own
Railway service, `relayer-base`, built from the same `relayer/` definition (`stage.sh relayer`: the same Dockerfile,
`start.sh` and `railway.json`, one replica). `start.sh` picks `contracts/deployments/8453/privacy.json` from
`RELAYER_CHAIN_ID=8453` (staged by `stage.sh`); its `transactions` give the ASP's first block (73,155,731). Variables:
`env/relayer-base.env.example` (differences from Robinhood Chain marked "Base:"). Accounts: the same founder accounts,
funded **on Base**: the relay signer `0xd1dB…2964` (processor and fee recipient) and the privacy operator
`0x8768…49Cc` (the Base pools' immutable `ASP_POSTMAN`). Design and gas numbers: `docs/multichain/base-vaults-privacy.md`.

```sh
P="-p $RAILWAY_PROJECT_ID -e production"
railway add --service relayer-base $P
railway service link relayer-base $P
railway volume add --mount-path /data $P
railway variable set --service relayer-base --skip-deploys $P \
  RELAYER_MODE=live RELAYER_CHAIN_ID=8453 \
  RELAYER_PROCESSOR=0xd1dB3Eef813b4D7C6c901C8CB7eBe4B0D5ba2964 RELAYER_FEE_RECIPIENT=0xd1dB3Eef813b4D7C6c901C8CB7eBe4B0D5ba2964 \
  'RELAYER_MIN_FEES={"privacyPoolEth":"30000000000000","privacyPoolUsdc":"100000"}' \
  RELAYER_FEE_CONFIG=0x89F618A2f0DBa9c1BdF6981Be162390a0B2cd9d2 RELAYER_ETH_USD_PRICE=5000 \
  RELAYER_PUBLIC_JOBS=true RELAYER_CORS_ORIGINS=https://app.omegavault.tech RELAYER_CLIENT_IP_HEADER=x-real-ip \
  RELAYER_FEE_MARGIN_PCT=120 RELAYER_ACTION_FEE_PCT=300 RELAYER_QUOTE_GAS_WITHDRAW=600000 RELAYER_QUOTE_GAS_ACTION=1500000 \
  RELAYER_PUBLIC_JOB_RATE_LIMIT_PER_MIN=6 RELAYER_RATE_LIMIT_PER_MIN=30 RELAYER_ACTION_RATE_LIMIT_PER_MIN=10 \
  RELAYER_MAX_GAS_PER_TX=12000000 RELAYER_MAX_GAS_PRICE_WEI=1000000000 RELAYER_MAX_SPEND_PER_HOUR_WEI=5000000000000000 \
  RELAYER_RECEIPT_TIMEOUT_MS=60000 RELAYER_MIN_ACTION_DEADLINE_S=120 RELAYER_MAX_REVERTS_PER_HOUR=2 RELAYER_RECONCILE_S=30 \
  RELAYER_BALANCE_WARN_WEI=2000000000000000 RELAYER_BALANCE_MIN_WEI=200000000000000 RELAYER_BALANCE_POLL_S=60 \
  RELAYER_ASP=true RELAYER_ASP_DELAY_S=300 RELAYER_ASP_CONFIRMATIONS=5 RELAYER_ASP_LOG_RANGE=10000 \
  RELAYER_ASP_POLL_S=15 RELAYER_ASP_PUBLISH_INTERVAL_S=60
# the founder, from their own machine (keys and the keyed Base RPC are secrets):
pbpaste | railway variable set --service relayer-base --stdin RELAYER_SIGNER_KEY $P   # key of 0xd1dB…2964
pbpaste | railway variable set --service relayer-base --stdin RELAYER_ASP_KEY $P      # key of 0x8768…49Cc
pbpaste | railway variable set --service relayer-base --stdin RELAYER_RPC_URL $P      # keyed Base RPC (getLogs)
pbcopy < /dev/null
D=$(infra/railway/stage.sh relayer) && railway up "$D" --path-as-root --service relayer-base --detach -m "relayer base" $P
railway domain relay-base.omegavault.tech --service relayer-base $P   # DNS: CNAME relay-base → the domain it prints
curl -s https://relay-base.omegavault.tech/v1/health                   # mode live, chainId 8453, balances ok, asp pools
```

Then, on Vercel (project of `app.omegavault.tech`), set `VITE_PRIVACY_RELAYER_URL_8453=https://relay-base.omegavault.tech`
and redeploy the web app: that one variable turns the Base privacy capability cells `live` in the production build
(the host header already allows the origin). Run the client-IP edge test above against `relay-base.omegavault.tech`
first, as for `relay`. Extra refusal on Base: `gas_cap_above_chain_limit` (`RELAYER_MAX_GAS_PER_TX` above Base's
16,777,216 per-transaction limit).

## Hosted MCP server (`mcp-http`, mcp.omegavault.tech)

**Status: live since 2026-12-22** (`/health` answers version 0.3.0, 21 tools). `services/mcp-http` serves the same tools as `@omegavaultrh/mcp` over
MCP Streamable HTTP at `https://mcp.omegavault.tech/mcp`, for MCP clients that connect to remote servers. It offers
**only the read and unsigned-build tools**: the two signing tools of the local server (`omega_agent_key_create`,
`omega_agent_execute`) are never registered, the tools it calls refuse them, and the service refuses to start if any
agent signer variable is set. It holds no key and no secret (unless `OMEGA_RPC_URL` is a keyed RPC URL), and needs no
volume. Stateless (no sessions), so more replicas are possible later; each keeps its own rate-limit buckets.

Bounds (`env/mcp-http.env.example`): 128 KiB request bodies (413), one JSON-RPC message per request (batches 400),
per-client token bucket with tool calls costing 4 (429 + `Retry-After`), 64 requests and 16 tool calls in flight
(503), 30 s per tool call, header and request timeouts, Host allowlist (421; `/health` answers any host), no CORS
unless `MCP_CORS_ORIGINS` names https origins (a browser `Origin` that is not listed gets 403). The access log holds
route, status, duration, request id, the JSON-RPC method and the tool name, never bodies, arguments, results,
addresses or user agents. Red-team tests: `services/mcp-http/src/redteam.test.ts`.

```sh
P="-p $RAILWAY_PROJECT_ID -e production"
railway add --service mcp-http $P
railway service link mcp-http $P
railway variable set --service mcp-http --skip-deploys $P \
  MCP_ALLOWED_HOSTS=mcp.omegavault.tech MCP_MAX_BODY_BYTES=131072 MCP_RATE_LIMIT_RPS=2 MCP_RATE_LIMIT_BURST=60 \
  MCP_TOOL_CALL_COST=4 MCP_MAX_IN_FLIGHT=64 MCP_MAX_TOOL_CALLS_IN_FLIGHT=16 MCP_TOOL_TIMEOUT_MS=30000
# optional, from the founder's machine: a keyed Robinhood Chain RPC (a secret)
# pbpaste | railway variable set --service mcp-http --stdin OMEGA_RPC_URL $P
D=$(infra/railway/stage.sh mcp-http) && railway up "$D" --path-as-root --service mcp-http --detach -m "hosted mcp" $P
railway domain mcp.omegavault.tech --service mcp-http $P   # DNS: CNAME mcp → the domain it prints
curl -s https://mcp.omegavault.tech/health                    # {"status":"ok","version":"0.3.0","tools":21}
```

Check with any MCP client that supports remote servers (URL `https://mcp.omegavault.tech/mcp`, no authentication):
it must list 18 tools and no `omega_agent_*` signing tool. Then run the client-IP edge test above against
`mcp.omegavault.tech` (the same `X-Real-IP` probe) and only after it passes set `MCP_CLIENT_IP_HEADER=x-real-ip`;
until then every client shares the edge's rate-limit bucket.

## x402 facilitator (`x402-facilitator`, x402.omegavault.tech)

**Status: not created yet (founder action).** `services/x402-facilitator` is an x402 facilitator (versions 1 and 2,
scheme `exact`): `POST /verify`, `POST /settle`, `GET /supported`, `GET /health`, for USDC on Base (8453) and USDG on
Robinhood Chain (4663) only. Two transfer methods: `eip3009` (the payer signs a TransferWithAuthorization, EOA or
ERC-1271 contract wallet; the facilitator's settlement account sends it and pays the gas) and `direct-transfer` (the
payer already sent the token; settle marks the transaction hash as used, no key needed). Sellers use it through
`@omega/x402-seller`. Details and the full variable list: `services/x402-facilitator/README.md`,
`env/x402-facilitator.env.example`.

The settlement account needs ETH for gas **on both chains** (Base and Robinhood Chain) and holds nothing else: it
never receives payments (they go from the payer straight to the seller's `payTo`). Its address is printed at start
and listed under `signers` in `/supported`. The used-hash file must be on the volume: without
`X402_CONSUMED_STORE_PATH` the service warns at start and keeps them in memory, so a redeploy would let a recent
direct transfer pay a second time.

Live at `https://x402.omegavault.tech` since 2026-12-22 with `X402_CHAINS=8453,4663,42161` and `X402_SETTLE_TOKEN`
(only Omega's own sellers hold the token for now). Its settlement account holds ETH on Base, Robinhood Chain and Arbitrum
One for gas; a real payment settled on each of the three chains on 2026-12-22.

```sh
P="-p $RAILWAY_PROJECT_ID -e production"
railway add --service x402-facilitator $P
railway service link x402-facilitator $P
railway volume add --mount-path /data $P
railway variable set --service x402-facilitator --skip-deploys $P \
  X402_CHAINS=8453,4663,42161 X402_CONSUMED_STORE_PATH=/data/x402-consumed.jsonl X402_ALLOWED_HOSTS=x402.omegavault.tech \
  X402_MIN_CONFIRMATIONS=1 X402_MAX_TRANSFER_AGE_SECONDS=3600 X402_SETTLE_RECEIPT_TIMEOUT_MS=30000 \
  X402_RATE_LIMIT_RPS=5 X402_RATE_LIMIT_BURST=100 X402_SETTLE_COST=4 X402_MAX_BODY_BYTES=65536
# the founder, from their own machine (secrets: typed without echo, piped on stdin, never in argv or shell history):
read -rs K && printf %s "$K" | railway variable set --service x402-facilitator --stdin X402_FACILITATOR_PRIVATE_KEY $P; unset K
# before public traffic, one of these two (otherwise anyone can spend the settlement account's gas, X402-05):
# railway variable set --service x402-facilitator --skip-deploys $P X402_ALLOWED_PAY_TO=0x<seller payTo>,0x<another>
# only sellers holding this token may call /verify and /settle (at least 24 characters)
# read -rs T && printf %s "$T" | railway variable set --service x402-facilitator --stdin X402_SETTLE_TOKEN $P; unset T
# optional: keyed RPCs
# pbpaste | railway variable set --service x402-facilitator --stdin X402_RPC_8453 $P
# pbpaste | railway variable set --service x402-facilitator --stdin X402_RPC_4663 $P
# without a key yet: run verify-only (direct-transfer settles still work)
# railway variable set --service x402-facilitator --skip-deploys $P X402_VERIFY_ONLY=1
D=$(infra/railway/stage.sh x402-facilitator) && railway up "$D" --path-as-root --service x402-facilitator --detach -m "x402 facilitator" $P
railway domain x402.omegavault.tech --service x402-facilitator $P   # DNS: CNAME x402 → the domain it prints
curl -s https://x402.omegavault.tech/health      # {"status":"ok","version":"0.1.0","verifyOnly":false}
curl -s https://x402.omegavault.tech/supported   # 4 kinds (v1 base/robinhood, v2 eip155:8453/eip155:4663), signers
```

Check: the deploy log line `omega x402 facilitator listening` shows `settlementAddress` (fund it with a little ETH on
Base and on Robinhood Chain) and `consumedStore: "file"`. Then run the client-IP edge test above against
`x402.omegavault.tech` and only after it passes set `X402_CLIENT_IP_HEADER=x-real-ip`.

## Ceremony (not needed: do not create this service)

Since 2026-12-16 the privacy proofs are PLONK over the public Hermez Powers of Tau; there is no ceremony. The files
below are kept for history only.

`ceremony/` runs the Groth16 phase-2 trusted setup for the privacy pool circuits as one always-on web service
(`contracts/circuits/ceremony/host.mjs`): it initialises the ceremony on the empty volume, serves the round files and
`status.json` (CORS `*`, read-only), accepts uploads from the open participant only (CORS
`https://app.omegavault.tech`), verifies and accepts each upload by itself (`coordinator.mjs accept`), and on one
admin call announces the beacon block, waits for finality, applies the beacon, finalizes, runs `verify.mjs` and
publishes `final/` plus `omega-ceremony.tar.gz`. History only: `docs/ceremony.md`.

| Service | Kind | Definition | Volume | Public domain |
| --- | --- | --- | --- | --- |
| `ceremony` | web, always on (only while the ceremony runs, then keep for reading) | `ceremony/` | `/data` (ceremony dir + public bundle) | `ceremony.omegavault.tech` |

`stage.sh ceremony` is different from the workspace services: it stages only `contracts/circuits/{package.json,
package-lock.json,src,ceremony}` and `ceremony/` (no `build/`, no keys, no tokens). The Dockerfile pins circom 2.2.3
by sha256, the npm tree by lockfile, and the phase-1 file by its published blake2b and sha256. Env template:
`env/ceremony.env.example`.

Commands (founder or lead, from the repo root; nothing here prints the admin secret):

```sh
railway link -p "$RAILWAY_PROJECT_ID" -e production
railway add --service ceremony
railway service link ceremony
railway volume add --mount-path /data
openssl rand -base64 32 | tr -d '\n' > ~/.omega-ceremony-admin && chmod 600 ~/.omega-ceremony-admin
railway variable set --service ceremony --skip-deploys --stdin CEREMONY_ADMIN_TOKEN < ~/.omega-ceremony-admin
railway variable set --service ceremony --skip-deploys \
  CEREMONY_PUBLIC_URL=https://ceremony.omegavault.tech CEREMONY_APP_URL=https://app.omegavault.tech
D=$(infra/railway/stage.sh ceremony) && railway up "$D" --path-as-root -p "$RAILWAY_PROJECT_ID" -e production --service ceremony --detach -m "ceremony"
railway domain ceremony.omegavault.tech --service ceremony
curl -s https://ceremony.omegavault.tech/health
```

The web app needs `VITE_CEREMONY_ORIGINS=https://ceremony.omegavault.tech` in its production build (CSP
`connect-src`), otherwise `/ceremony` refuses the link. The volume must stay attached until the archive is saved:
removing it before `final` loses the ceremony (participants would have to start over).
