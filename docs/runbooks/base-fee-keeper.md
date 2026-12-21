# Base fee keeper (fees from Base to Robinhood Chain)

Omega fees taken on Base (chain 8453) are split 40 / 50 / 10 only on Robinhood Chain (4663). The Base contracts
(`contracts/deployments/8453/omega.json`) can move fees in exactly one direction: an Across deposit to the Robinhood
Chain payments `OmegaFeeSink` `0xb5f35AA91708c4F545b3510ADAeb8b334f443A69`. Nothing on Base has an owner that could
send them anywhere else. Someone still has to press the buttons; `services/base-fee-keeper` does that.

## What one pass does

1. Reads the fee forwarder `0xa18CD8eb2505fa957Fd4B32a5fB21ca21E0293e2` and stops unless it matches the pins:
   Across SpokePool `0x09ae…EC64`, destination chain 4663, the Robinhood Chain payments sink, and the three routes
   (ETH and WETH arrive as WETH `0x0Bd7…AD73`, USDC as USDG `0x5fc5…1d168`). Across lists all three routes
   (`/available-routes?originChainId=8453&destinationChainId=4663`, checked 2026-12-21).
2. **Flush.** For each Base sink (payments `0x4B0D…78EB`, privacy `0x3420…CBB`) and asset, if the balance is at least
   the flush minimum, it calls `flush(asset)`. That moves the balance into the FeeCollector `0x94A4…CD82` as one
   receipt and starts that receipt's 1-hour refund window.
3. **Find receipts.** Every sink receipt is computed from the sink's `flushCount`, so no log scan is needed. Receipts
   from the shielded swap fee adapter are found from `FeeReceived` logs.
4. **Settle and bridge**, per asset. The keeper takes receipts older than the refund window plus 60 s (oldest
   first, at most 100). If their sum reaches the minimum batch, it fetches an Across quote (depositor = forwarder,
   recipient = the Robinhood Chain sink) and checks it against the forwarder's own limits: Across keeps at most 0.5%,
   the fill deadline is at most 6 h away, and the quote is at most 30 min old. The keeper also applies its own fee
   ceiling and refuses an exclusive-relayer window longer than 10 min. It simulates the call, then calls
   `settleAndBridge(asset, keys, notAfter, settlementId, quote)`. The settlement id is derived from the batch, so a
   retry is recognisable. The FeeCollector never releases a receipt twice.
5. **Refunds.** If no relayer fills a deposit before its deadline, Across refunds it to the forwarder (the forwarder
   is the depositor). The keeper sends that balance again with `bridgeBalance` under the same checks.
6. **Track.** Each bridge (from this keeper or anyone else, read from `Bridged` logs) is followed in the Across
   indexer until it reaches `filled` on Robinhood Chain (or `refunded`, which step 5 handles).

On Robinhood Chain the fill lands in the payments sink. From there the existing process applies: `flush` on 4663
(permissionless), then receipt settlement through the RevenueRouter ([settlement-operations.md](settlement-operations.md)).

## Who pays and what it costs

Every call is **permissionless**. Any funded Base account can be the keeper. It needs no role, it pays only Base
gas, and it never holds fees. Fees go from contract to contract. Use a fresh hot wallet that holds only a little
ETH on Base (0.005 ETH lasts a long time). Do not use the founder wallet or the deployer.

Measured gas on a fork of Base (see Proof below):

| Call | Gas (fork, 2026-12-21) | At 0.01 gwei (typical Base) |
| --- | --- | --- |
| `flush` (per sink and asset; first receipt of an asset writes new storage) | 274k to 307k | ~0.000003 ETH |
| `settleAndBridge` (1 receipt; each extra receipt adds a few thousand) | 153k (ETH), 166k (WETH), 180k (USDC) | ~0.0000018 ETH |

A full cycle for all three assets (three flushes, three bridges) is about 1.4M gas, roughly 0.000014 ETH at
0.01 gwei. Passes that find nothing to do send nothing and cost nothing.

Across keeps a few bps per bridge. Quotes into Robinhood Chain on 2026-12-21: 0.09% for 20 USDC; 7 to 8 bps for
0.02 ETH, 0.015 WETH and 50 USDC. Most of it is a fixed relayer gas fee, so tiny batches lose a larger share. The minimum batch
(defaults 0.01 ETH / 25 USDC) keeps the bridge fee well under the 0.30% ceiling. A smaller amount just waits for the
next pass.

## Run it

From the repo root, after `pnpm install`. Use your own Base RPC (Alchemy or similar). The public
`https://mainnet.base.org` rate-limits log queries.

```sh
# 1. Read only: what is waiting on Base, what is releasable, the last bridges and their fill status.
BASE_RPC_URL=https://base-mainnet.g.alchemy.com/v2/<key> node services/base-fee-keeper/src/cli.ts status

# 2. Dry run (default): simulates every call on Base and prints unsigned transactions (to, data, value).
#    Any wallet can send them as they are.
BASE_RPC_URL=... node services/base-fee-keeper/src/cli.ts run

# 3. Send: one pass signed by the keeper wallet. The key comes from the environment only; never put it in a file
#    in the repo.
BASE_RPC_URL=... KEEPER_MODE=send KEEPER_PRIVATE_KEY=0x... node services/base-fee-keeper/src/cli.ts run

# 4. Schedule: same, every KEEPER_INTERVAL_SEC (default 3600), or call `run` from cron hourly.
BASE_RPC_URL=... KEEPER_MODE=send KEEPER_PRIVATE_KEY=0x... node services/base-fee-keeper/src/cli.ts loop
```

Since a receipt must wait 1 h after its flush, the first pass flushes and a pass about an hour later bridges. On an
hourly schedule, fees reach Robinhood Chain within about 2 h, or later while a batch is below the minimum.

Each pass prints one JSON document with `actions` (what was sent or printed, gas used, the quote and fee in bps, the
Across deposit id), `waiting` (why something was not done) and `tracked` (bridge statuses). Exit codes: 0 ok, 1 error,
2 a call failed simulation or reverted.

| Variable | Default | Meaning |
| --- | --- | --- |
| `BASE_RPC_URL` | `https://mainnet.base.org` | Base RPC (must answer chain id 8453) |
| `KEEPER_MODE` | `dry-run` | `send` to sign with `KEEPER_PRIVATE_KEY` |
| `KEEPER_ADDRESS` | `0x…dEaD` | dry-run: address the simulations run from |
| `KEEPER_MIN_BRIDGE_ETH` / `_USDC` | `0.01` / `25` | smallest batch to bridge (ETH also applies to WETH) |
| `KEEPER_MIN_FLUSH_ETH` / `_USDC` | `0.0005` / `1` | smallest sink balance to flush |
| `KEEPER_MAX_FEE_BPS` | `30` | most Across may keep (1–50; the forwarder refuses more than 50 anyway) |
| `KEEPER_MAX_GAS_GWEI` | `0.5` | skip the pass while Base gas is above this |
| `KEEPER_MAX_KEYS` | `100` | receipts per `settleAndBridge` |
| `KEEPER_STATE_PATH` | `./data/base-fee-keeper.json` | local cache (scan cursor, in-flight txs, bridges); safe to delete |
| `KEEPER_SCAN_FROM_BLOCK` / `KEEPER_LOG_CHUNK` | `73153500` / `2000` | `FeeReceived` / `Bridged` log scan; lower the chunk if the RPC limits ranges |
| `KEEPER_SKIP_LOG_SCAN` | `false` | `true`: sink receipts only (enumerated); shielded-swap receipts are then not found |

## When something is off

- **"does not match the pins"**: the deployments file or the forwarder differs from what the keeper expects. Stop
  and investigate. Do not edit the pins to make it pass.
- **Quote refused** (fee above ceiling, stale, bad deadline): nothing is sent and the next pass retries. If it
  persists for one asset, check Across status for the route.
- **`pending ... not found yet`**: the FeeCollector holds receipts the keeper has not found. Usually the log scan hit
  RPC limits (see `scanError`). Use a better RPC or a smaller `KEEPER_LOG_CHUNK`.
- **Bridge `expired` / `refunded`**: the funds return to the forwarder. The next pass sends them again with
  `bridgeBalance`.
- **Simulation failed with `ReceiptNotReceived`**: someone else settled that batch first. This is harmless; the next
  pass sees it settled.

## Proof

- Unit tests: `pnpm vitest run services/base-fee-keeper`. They cover thresholds, the forwarder quote limits at
  their edges, refund-window batching, settlement-id determinism, idempotency (in-flight and already-settled
  batches), refusing a forwarder with another destination, refund re-bridging, a read-only status, and parsing a real
  Across answer.
- Fork e2e: `node services/base-fee-keeper/e2e/baseFork.e2e.ts` (optional `BASE_FORK_RPC_URL`). It starts its own
  anvil fork of Base about 70 min in the past and puts fees into the real sinks: an ETH→USDC swap through the live
  OmegaSwapRouter, ETH sent to the payments sink, and USDC plus `receivePoolFees` on the privacy sink. It then runs
  the keeper CLI with anvil's dev key: pass 1 flushes, the clock moves to real time, and pass 2 bridges with live
  Across quotes. It checks `FundsDeposited` on the real SpokePool (destination 4663, recipient = the Robinhood Chain
  payments sink, WETH/USDG outputs, whole amount, fee within bounds). Pass 3 is a no-op, and status shows the bridges.
  Result on 2026-12-21: 41/41 checks passed. Across deposit ids 6573656 to 6573658 on the fork, fees 7 to 8 bps.
