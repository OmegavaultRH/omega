# Privacy relay

**Status: Live (2026-12-17).** `services/relayer` runs in live mode for Robinhood Chain (4663) at
`https://relay.omegavault.tech` (Railway service `relayer`) with its built-in ASP postman on. Relay signer
`0xd1dB3Eef813b4D7C6c901C8CB7eBe4B0D5ba2964`; ASP postman `0x8768ca6621C2b196017722E570F5E6FD1B6249Cc` (fixed in each
pool). The pools it serves are in `contracts/deployments/4663/privacy.json` (plan `0x2959e5ec…ddf077`). The founder
runbook below is kept for rotating or re-creating the service.

**Base (8453): a second instance, not running yet.** One relay serves one chain. The Base pools
(`contracts/deployments/8453/privacy.json`, USDC instead of USDG) get their own service `relayer-base` at
`https://relay-base.omegavault.tech`, the same build with `RELAYER_CHAIN_ID=8453`, the same founder accounts funded on
Base, and a gas cap below Base's 16,777,216 per-transaction limit. Steps: `infra/railway/README.md` "Relayer on Base";
design: `docs/multichain/base-vaults-privacy.md`.

## Founder runbook: the relay account (read this first)

The relay pays gas for private withdrawals. It needs its own small account. Only you ever hold its key.

1. **Create a fresh account in your own wallet.** In MetaMask: account menu → "Add account" → name it
   "OMEGA relay". Use it for nothing else. It never holds user money; it only pays gas.
2. **Send its address (only the address, `0x…`) to the lead.** It is `RELAYER_PROCESSOR` (and
   `RELAYER_FEE_RECIPIENT`). The ASP postman is a **second**, separate account (`RELAYER_ASP_KEY`): the privacy pools
   are created with the postman's address, which cannot be changed later, so that one is given **before** the pools
   are created. Founder accounts (2026-12-17): relay signer `0xd1dB3Eef813b4D7C6c901C8CB7eBe4B0D5ba2964`, postman
   `0x8768ca6621C2b196017722E570F5E6FD1B6249Cc`. Step-by-step go-live: `docs/privacy/go-live.md`.
3. **Fund it with a small amount of ETH on Robinhood Chain: 0.02 ETH is plenty to start.**
   Why: one private withdrawal or shielded action uses about 1–2.5 million gas. At about 0.02 gwei that is at most
   2.5M × 0.02 gwei = 0.00005 ETH per job. 0.02 ETH covers about 400 of the most expensive jobs, and still about 40
   if gas prices rise tenfold. Publishing the ASP root costs about 50,000 gas (≈ 0.000001 ETH) per update. The relay
   refuses to spend more than 0.005 ETH per hour and never pays a gas price above 1 gwei (both adjustable).
4. **Put the key into Railway yourself, from your own computer.** In MetaMask: the account → "Account details" →
   "Show private key", copy it, then in a terminal in the repo:

   ```sh
   pbpaste | railway variable set --service relayer --stdin RELAYER_SIGNER_KEY -p "$RAILWAY_PROJECT_ID" -e production
   pbcopy < /dev/null   # empty the clipboard
   ```

   Never paste the key into a chat, a file, an email or a command line, and never give it to anyone, including
   agents or the lead. Nobody needs it except Railway. If it ever leaks: move the remaining ETH out, create a new
   account, and repeat steps 1–4 (the pools' postman address cannot change, so a leak of the postman key means new
   pools; see "Postman key" below).
5. **Check it started.** `https://relay.omegavault.tech/v1/health` shows `"mode":"live"`, `"chainId":4663` and your
   address under `balances` with `"status":"ok"`. If the key does not belong to the address set as
   `RELAYER_PROCESSOR`, the relay refuses to start (log line `refused_start`, reason `signer_mismatch`).

**Balance alerts and top-ups.** The relay checks its balance every minute:

| Status | Balance (defaults) | What happens |
| --- | --- | --- |
| `ok` | ≥ 0.005 ETH | normal |
| `low` | 0.0005–0.005 ETH (about 10–100 jobs left) | still works; alert sent; top up soon |
| `empty` | < 0.0005 ETH | new jobs refused with `relay_balance_low`; ASP stops publishing; alert sent |

Each change of status writes a log line `"event":"balance_alert"` in Railway and, if you set a webhook
(`RELAYER_ALERT_WEBHOOK_URL`, a Slack or Discord "incoming webhook" URL, set the same way as the key), posts a message
there such as "OMEGA relay: signer gas balance is LOW (…) at 0x…". `/v1/health` then says `"status":"degraded"`. A
free uptime checker watching that URL for the word `degraded` is a good second channel. **To top up**, send ETH on
Robinhood Chain to the address shown in the alert, from any wallet. Nothing else to do: the relay notices within a
minute and accepts jobs again. Thresholds: `RELAYER_BALANCE_WARN_WEI`, `RELAYER_BALANCE_MIN_WEI`.

## Why a relay exists

A privacy-pool withdrawal must be sent by *some* account that pays gas. If the recipient sends it from a fresh
address, that address needs gas from somewhere, which is itself a link. A relay submits the withdrawal for the
user and is paid a fee out of the withdrawn amount. The user can always skip the relay and submit the same
proof themselves (`processor = msg.sender`).

## How it works

1. The client builds the note, Merkle proofs and PLONK proof **locally**. Public signal 5 is a *context* hash:
   `keccak256(abi.encode(DOMAIN_V1, chainid, pool, SCOPE, processor, recipient, feeRecipient, relayFee,
   keccak256(data))) mod p` (`PrivacyPoolBase.computeContext`). `data` is empty for a plain withdrawal and holds the
   action for a shielded action (`docs/privacy/shielded-actions.md`). Public signal 4 is the pool's ASP root.
2. The client asks `GET /v1/quote?pool=` for the relay's processor address, fee recipient and minimum fee, and
   `GET /v1/asp?pool=` for the approved label set and root, and puts those into the withdrawal **before** proving.
   The quote also states `relayFeeCovers: "network_cost_only"` and the Omega fee on top,
   `omegaFee: { product: "RELAY_MARGIN", bps, source }`, read live from `OmegaFeeConfig` when `RELAYER_FEE_CONFIG` is
   set. That fee (0.10 % at launch) is **not** paid to the relay: the send / bridge adapter takes it on chain and
   pushes it to the privacy `OmegaFeeSink` → FeeCollector (40 / 50 / 10). The client signs `maxFeeBps` ≥ the quoted
   bps into the action data (`docs/economics/fees.md` §3.3).
3. The client sends `{ withdrawal, proof, publicSignals }` to `POST /v1/jobs`, either with a scoped bearer token or,
   when the relay runs with `RELAYER_PUBLIC_JOBS=true`, with no token at all (the public web app cannot hold a
   secret). No note secret, nullifier preimage or viewing key is ever sent.
4. The relay checks: scope → chain id (exactly `RELAYER_CHAIN_ID`) → pool allowlist → for a shielded action, a
   recipient on the adapter allowlist → processor and fee recipient are its own → fee ≥ quote and ≤ withdrawn
   value → its own gas balance is not empty → the RPC is still the configured chain → the recomputed context equals
   `pub[5]` → `pub[4]` is the pool's current `aspRoot` → the nullifier is new (local store and on-chain
   `spentNullifiers`) → `eth_call` simulation. Then it signs the transaction locally, sends it raw and waits for
   the receipt (`receipt: "success"`; `"pending"` if it takes longer than `RELAYER_RECEIPT_TIMEOUT_MS`, then
   `GET /v1/jobs/{jobId}`). A mined-but-reverted transaction answers `tx_reverted` and frees the note for a retry.
5. Replay: nullifier hashes are reserved before sending (SQLite on `/data`). An `Idempotency-Key` returns the
   original result (scoped per token, or per client address in public mode).
6. Logs contain only event names, request ids, status and error codes. Values pass through a redactor that masks
   hex strings, long numbers, bearer tokens, 64-hex strings and every registered secret (signer key, postman key,
   webhook URL, keyed RPC URL). Addresses, proofs and nullifiers are not logged; the only addresses printed are the
   relay's own (alerts, start-up refusals), so you know which account to top up.

### Public mode

With `RELAYER_PUBLIC_JOBS=true`, a job without an `Authorization` header is accepted. It is limited by a per-IP
bucket (`RELAYER_PUBLIC_JOB_RATE_LIMIT_PER_MIN`, default 6), the general per-IP limit, the pool allowlist and, for
shielded actions, the adapter allowlist plus a per-IP action bucket. This is safe for users because the proof binds
recipient, fee, fee recipient and action data: a relay, or anyone abusing it, cannot redirect funds. The relay's
own risk is gas: a job that passes simulation and then reverts costs it gas. The gas price cap, the per-transaction
gas cap, the hourly spend cap and the balance floor bound that loss; swap actions whose deadline is under 120 s away
are refused, each client IP and each scope may cause at most `RELAYER_MAX_REVERTS_PER_HOUR` (2) reverted jobs per
hour, shielded actions pay a higher minimum fee (`RELAYER_ACTION_FEE_PCT`), and every fee must cover the job's own gas
estimate at the current base fee. Tokens keep working and have their own buckets;
a token that is present but unknown is still refused (`unauthenticated`). Per-IP limits only work behind Railway's
edge with `RELAYER_CLIENT_IP_HEADER=x-real-ip`, which public live mode requires at start-up; the edge test in
`infra/railway/README.md` must confirm the edge overwrites `X-Real-IP` first.

Quantum pools (`QuantumAuthPrivacyPool`) are **not relayed**: their `withdraw` takes an extra ML-DSA key and
signature and 7 public signals. Users submit those withdrawals themselves. The ASP still covers quantum pools.

### Live signer

- The key comes only from the env secret `RELAYER_SIGNER_KEY`. It is read once, removed from the process
  environment, registered with the log redactor and never returned by any route. Its derived address must equal
  `RELAYER_PROCESSOR`, or the service refuses to start.
- Exactly one chain id (`RELAYER_CHAIN_ID`); the RPC's `eth_chainId` must equal it at start and is re-checked at most
  every 30 s. Live mode refuses 31337.
- One nonce counter per key, behind a lock (concurrent jobs and the ASP postman never reuse a nonce); after any send
  error the next nonce is re-read from the node.
- Caps: `RELAYER_MAX_GAS_PRICE_WEI` (default 1 gwei; above it jobs get `gas_price_too_high`),
  `RELAYER_MAX_GAS_PER_TX` (default 5,000,000), `RELAYER_MAX_SPEND_PER_HOUR_WEI` (default 0.005 ETH; worst case is
  reserved before sending and replaced by the real cost after the receipt; `spend_cap_reached`).
- Exactly one replica: the nonce counter and the SQLite store belong to one process.
- Anvil mode (`RELAYER_MODE=anvil`, the default) is unchanged for the local devnet: chain 31337 only, an anvil
  unlocked account, no key.

## ASP (association set) postman

Every pool has an immutable `ASP_POSTMAN`; only that address can call `setAspRoot`, and a private withdrawal must
prove its deposit's label is in the pool's **current** ASP root. With `RELAYER_ASP=true` the relay:

1. watches `Deposited` on every official pool (from `RELAYER_ASP_START_BLOCK`, default the lowest block in the
   deployment file), `RELAYER_ASP_CONFIRMATIONS` (default 2) behind the head, and stores each deposit and its
   decision in SQLite on `/data`;
2. applies the policy:
   - **direct deposits** are approved `RELAYER_ASP_DELAY_S` after their block time (default **300 s**: long enough to
     add a depositor to `RELAYER_ASP_DENYLIST` after, say, a public hack report, short enough not to annoy users;
     `0` = at once) unless the depositor is on the denylist;
   - **deposits made by a shielded adapter** (a private send into a note, a swap output, a batch delivery) are
     approved only if the same transaction shows the money left an **official** pool (red team RT2-P-04): for the
     swap / send / bridge adapters, the nearest `Withdrawn(recipient = adapter)` before the deposit was emitted by an
     official pool and that pool's `ShieldedActionExecuted(adapter)` follows it; for `ShieldedBatchSwap`, the
     `Delivered(batchId, i, pool)` after the deposit names this pool and `intents(batchId)[i].sourcePool` is
     official. Otherwise the label is `rejected`. This stops a self-made pool with its own postman from feeding an
     official pool through an adapter.
   - Labels are only appended, never removed.
3. computes the Poseidon Merkle root (depth 20, approval order; identical to the devnet `Tree` and the circuit;
   vectors in `services/relayer/test-vectors/asp-root.json` from circomlibjs) and sends `setAspRoot` from the postman
   key when it changed, at most once per `RELAYER_ASP_PUBLISH_INTERVAL_S` (default 60) per pool. Every new root makes
   proofs against the old root fail (`asp_root_stale`), so updates are batched; the client re-fetches `/v1/asp` and
   re-proves;
4. serves `GET /v1/asp?pool=0x…` → `{ pool, root, labels, policy }` with exactly the set behind the on-chain root.

**What the ASP can and cannot do.** The ASP can delay or refuse **private** withdrawals of a deposit (censorship).
It can never move, freeze or take funds, and it is never needed for **ragequit**: the original depositor can always
take a note back publicly. Notes created by an adapter have the adapter's exit path.

**Postman key.** `RELAYER_ASP_KEY` is a separate key with its own balance by default: in live mode the relay refuses
to start without it, or with the signer key reused, unless `RELAYER_ASP_SHARE_SIGNER=true` is set (one account to
fund and watch, one nonce counter, but job traffic and root publication then draw on one balance). Trade-off: the postman address is fixed per pool at creation,
so it must exist **before** the pools are created, and rotating it means new pools. A separate postman key limits
what a leak of the busy gas key affects (a leaked postman key lets someone publish a different set, i.e. censor or
admit labels for private withdrawals; it still cannot move funds).

## Trust model

| The relay CAN | The relay CANNOT |
| --- | --- |
| refuse, delay or drop your job (censorship) | change the recipient, fee, fee recipient or any byte of a shielded action's data — they are bound in the proof context; any change fails verification onchain |
| see your request metadata (below) | spend your note with a different recipient, or spend it twice (nullifier) |
| front-run by submitting your proof itself — the outcome is identical, because the proof fixes processor, recipient and fee | learn which deposit you are withdrawing from the proof alone (zero-knowledge) |
| as ASP postman, leave your label out of the set (delays private withdrawals) | stop you from submitting the proof yourself, or from `ragequit` as the original depositor |

If the relay refuses, the user's recourse is to submit the same proof directly or use another relay (they must
re-prove, because the processor is in the context).

## Metadata the relay sees

Privacy pools hide the link between a deposit and a withdrawal. Amounts and timing stay public on chain.
For every job the relay operator can observe: your **IP address** and connection timing, the **pool**, the
**recipient address**, the **withdrawn amount**, the **fee**, the **nullifier hash**, the new change commitment,
and which **token** (if any) sent it. Most of this becomes public onchain anyway once the withdrawal lands; the IP
address and request timing do not.

- The relay alone cannot link your withdrawal to your deposit. It *can* contribute to linking if it colludes with,
  or is the same party as, other observers (the RPC provider or website you deposited from, an analytics vendor) by
  correlating IP addresses and timing.
- **Omega does not hide your IP address.** Use Tor or a trusted VPN if your IP address matters to you.
- Few deposits in a pool, unusual amounts and quick deposit → withdraw timing weaken privacy regardless of the relay.

## Not built yet

- Multiple independent relay operators, discoverable by clients.
- An Oblivious HTTP or Tor endpoint so the operator does not see client IPs.
- Gas-price-aware quoting (`RELAYER_MIN_FEE` is one static number in the pool asset's base units, the same for every
  pool) and quote signing.
- Resubmission / fee bumping of a stuck transaction (a job whose receipt times out stays `submitted`; its nullifier
  stays reserved).
- A KMS/HSM for the key; automatic top-ups.
- Relaying quantum-pool withdrawals.
