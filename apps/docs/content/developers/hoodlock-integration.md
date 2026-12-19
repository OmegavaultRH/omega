---
title: HoodLock integration
section: developers
order: 6
summary: How OMEGA reads HoodLock, the locksByOwner quirk, and how reward eligibility is reconstructed.
status: Live
---

# HoodLock integration

HoodLock is a separate project with its own contracts and `$LOCK` token. OMEGA **reads** HoodLock. It never
modifies HoodLock contracts and never replicates HoodLock's custody logic.

| | |
| --- | --- |
| Contract | `RobinhoodLocker` |
| Network | Robinhood Chain mainnet, chain id 4663 |
| Address | `0xd0f7d8c6e9f6d80c297bebe4f7fd1b9c8125c32f` |
| Source / ABI | `reference/RobinhoodLocker.sol`, `reference/locker-abi.json` (copied from the HoodLock repo) |
| Read on chain | bytecode present, 843 locks created (2026-12-15), `fee()` = 0.005 ETH (2026-12-15) |

Status: Live. The lock explorer reads HoodLock directly, and lock, extend and withdraw call HoodLock's own deployed
locker on Robinhood Chain mainnet, signed by your own wallet.

## The contract in brief

- One contract holds many ERC-20 locks. Each lock: `owner`, `token`, `amount`, `unlockTime`, `withdrawn`.
- Only the lock owner can withdraw, and only at or after `unlockTime`. Unlock time can only be extended.
- The HoodLock admin can change only the flat lock fee, the fee collector and the admin key. No admin function
  moves locked tokens.
- Fee-on-transfer tokens are handled by recording the amount actually received.

### Events

```solidity
event Locked(uint256 indexed id, address indexed owner, address indexed token, uint256 amount, uint256 unlockTime);
event Withdrawn(uint256 indexed id, address indexed owner, uint256 amount);
event Extended(uint256 indexed id, uint256 newUnlockTime);
event LockOwnershipTransferred(uint256 indexed id, address indexed from, address indexed to);
event FeeChanged(uint256 fee);
```

### Views

`locks(id)`, `getLock(id)`, `lockedAmount(id)`, `isUnlocked(id)`, `timeRemaining(id)`, `locksByOwner(owner)`,
`locksByToken(token)`, `totalLocks()`, `fee()`, `feeCollector()`, `admin()`.

## The `locksByOwner` quirk

**`locksByOwner(owner)` is append-only.** On `transferLockOwnership`, the id is added to the new owner's list but
**not removed** from the previous owner's list. Withdrawn locks also stay listed. A lock can appear in several lists,
or twice in one list.

Never trust `locksByOwner` alone. For every id, re-read `locks(id).owner` and `withdrawn`, and count each id once.

## Reward eligibility

A lock is eligible **at a given moment** when: `token == $OMEGA`, not withdrawn, `unlockTime` is in the future, and
owner is not zero. Its amount counts for its **current** owner. A lock past its unlock time that has not been
withdrawn is **not** eligible.

HoodLock has no historical-balance API, so time-weighted eligibility per epoch is reconstructed from events:

1. Index `Locked`, `Withdrawn`, `Extended` and `LockOwnershipTransferred` from the locker's deployment block. Keep
   ids whose `Locked.token` is `$OMEGA`.
2. Build per-lock intervals of (owner, amount). Eligibility ends at the earlier of unlock time and withdrawal.
   `Extended` moves the unlock time forward from that block onward only.
3. Weight(account, epoch) = Σ amount × seconds while the account owns an eligible lock inside the epoch.
4. Use only finalized blocks. On reorg, re-run from the last finalized checkpoint.
5. Cross-check the end-of-epoch state against `HoodLockEligibilityAdapter.eligibleByOwner` at the boundary block.
6. Publish all inputs, the code version and outputs with the root.

The `$OMEGA` token address is configurable: its official address is published only on
[omegavault.tech/token](https://omegavault.tech/token), and live settlement runs only once it is set and the rewards
plan is signed. The remaining policy parameters and their proposed defaults are listed in `docs/reward-policy.md`.

## Lock, extend and withdraw from OMEGA (Live)

OMEGA builds lock, extend and withdraw calls for HoodLock's own deployed locker. Before your wallet signs, OMEGA
reads the HoodLock fee and your allowance, simulates the call with `eth_call`, decodes it independently and shows the
exact terms: asset, amount, unlock date and the HoodLock fee. Approvals are exact-amount only. The lock itself is a
normal HoodLock lock owned by you. OMEGA does not claim that locks gain any quantum protection.

A new lock made through OMEGA also pays the Omega HoodLock lock fee (0.10% of the locked amount, a separate transfer
in the same confirmation), charged and collected on chain. Extending and withdrawing have no Omega fee.

Live counts are served by the public API: `https://api.omegavault.tech/v1/hoodlock/stats`.
