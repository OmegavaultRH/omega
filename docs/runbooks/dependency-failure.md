# Dependency failure

RPC backoff and page-size adaptation are implemented in `services/indexer`.

## RPC provider (most likely failure)

The default RPC is the public, rate-limited `https://rpc.mainnet.chain.robinhood.com` (4663). `INDEXER_RPC_URL`
and `INDEXER_WITNESS_RPC_URL` (`infra/railway/env/api.env.example`) can point at other providers; a dedicated paid
provider is not recorded as set up.

Symptoms: monitoring `rpc[].health` = `degraded`/`down`, latency alerts, indexer `job_runs` errors (HTTP 429,
timeouts, "range too large").

What the indexer already does:
- token-bucket limit `INDEXER_MAX_RPS` (default 4, keep <= 5 on the public RPC);
- exponential backoff with jitter on 429/timeouts;
- halves the `eth_getLogs` block range on range/size errors down to `INDEXER_MIN_PAGE_SIZE`, grows it again on
  success up to `INDEXER_MAX_PAGE_SIZE`;
- only advances the checkpoint after a page fully succeeds, so failures never create gaps.

Operator actions:
1. Confirm with an independent read (`cast block finalized --rpc-url <other provider>` or the explorer).
2. If the provider is down: leave the indexer retrying; API keeps serving last data with freshness headers
   showing the age. Post a status update if lag exceeds the warning threshold.
3. If the provider returns inconsistent data (hash mismatch vs another provider): stop settlement; treat as
   SEV-1 until explained. Never propose a root from a single unverified provider during an inconsistency.
4. Switching providers: set `INDEXER_RPC_URL`, restart. The reorg check compares stored hashes, so a provider
   on a different fork is detected.

## `finalized` tag unavailable

`finalizedCutoff` falls back to `latest - 1000` blocks and records `depth_fallback`. Settlement must not propose
roots while the source is `depth_fallback` unless explicitly approved (reward-policy item 12).

## Chain halt / sequencer outage

Robinhood Chain is an Arbitrum Orbit chain. If the sequencer stops, no new blocks arrive; indexer lag grows in
time but not in blocks. Monitoring reports finalized lag in seconds. Epoch timing follows block timestamps, so an
epoch cannot close until a block past `epochEnd` is finalized. Communicate; do nothing onchain.

## Explorer (Blockscout) down

Only used for links. Transparency keeps working; links may 404. No action beyond a status note if prolonged.

## Package / supply-chain issue

- Dependencies are pinned in `pnpm-lock.yaml`; CI (`.github/workflows/ci.yml`) installs with
  `--frozen-lockfile`.
- On an advisory: assess reachability, bump in a branch, `pnpm install --frozen-lockfile`, full test run,
  release. If a malicious version was installed anywhere, treat as SEV-1 (rotate credentials in that
  environment).
- Foundry / solc: contracts are built with the pinned compiler in `contracts/foundry.toml`.

## Price data

Not used in production today. If added, it is cached separately from chain-derived data, always labelled with
source and timestamp, and its failure only hides fiat values; raw unit amounts remain.
