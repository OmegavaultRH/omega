# @omega/settlement

Maturity: **local implementation**. Live settlement is **Launching soon**: the deployed FeeCollector already
receives fees; the split and buyback start with the economics add-on, and weekly rewards start with the `$OMEGA` token and
the approved reward policy. The service never signs or
submits anything.

| Module | What |
| --- | --- |
| `eligibility.ts` | time-weighted eligibility from indexed HoodLock events: Σ amount × seconds eligible per owner in `[epochStart, epochEnd)`; only `token == $OMEGA`; ineligible from `unlockTime` (policy item 5); ownership transfer splits at the transfer time; withdraw ends weight; extend is prospective; locks summed; exact cutoff at `epochEnd`; UTC weekly epochs from origin 345600 by default (configurable, validated like the contract) |
| `allocation.ts` | `floor(funding × w / W)` per asset, ascending address order, remainder (< recipients) stays in the epoch; zero weight → retained |
| `merkle.ts` | leaf = `keccak256(bytes.concat(keccak256(abi.encode(chainid, distributor, epoch, account, asset, amount))))`, sorted-pair nodes — identical to `RewardDistributor.sol` / `MerkleProofLib.sol` |
| `snapshot.ts` | reproducible bundle (policy, block range + hash, every consumed event, weights, funding, leaves + proofs, root, code-version hash); `snapshotHash` = keccak of canonical JSON |
| `epochs.ts` | job over the DB: only epochs final in indexed data; idempotent; recompute after reorg supersession |
| `reconcile.ts` | settlement-policy §5 checks 1–9: contract views at a finalized block vs event-derived totals; discrepancies persisted (deterministic ids, auto-resolve) |
| `buyback.ts` | proposal-only planner: needs the `$LOCK` market + an allowlisted adapter; cap, slippage floor, TTL ≤ 900 s, impact limit, daily cadence, 15 min→6 h failure backoff, halving after 2 failures; emits unsigned calldata for review |

Vectors: `test-vectors/merkle.json` (`node scripts/vectors.ts` regenerates and cross-checks every leaf and root
with Foundry `cast`, independent of viem).

## Evidence (2026-12-14)

- `pnpm vitest run services/settlement` → 37 passed: epochs (default + non-default), mid-epoch lock / withdraw /
  past-unlock, ownership transfer, multiple locks + token filter, extend before/after expiry, cutoff, orphan
  detection, exact allocation + randomized conservation, zero eligible supply, dust, Merkle trees of 1–33 leaves,
  failed claims (tampered amount/account/epoch/chain), reproducible bundle, not-final refusal, late fees, delayed
  settlement, reorg rollback → superseded → recomputed root, reconciliation checks, buyback planner, config gate,
  committed vectors.
- `pnpm e2e:economics` (local anvil, random port) → **19/19 checks PASS**: forge-script deploy, roles, fees
  (ERC-20 + native, duplicate ignored, refund, settle), index to finalized (anvil finalized = latest − 64),
  idempotent re-run, reconciliation 0 discrepancies, tampered index detected (`9_indexed_received`), weights equal
  the hand-computed values, every leaf equals `RewardDistributor.leafHash` onchain, `proposeRoot` → active after the
  challenge window → claim succeeds → second claim `AlreadyClaimed` → tampered amount `InvalidProof` → native claim,
  final reconciliation 0 discrepancies.
