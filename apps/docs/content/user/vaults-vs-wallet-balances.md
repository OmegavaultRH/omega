---
title: Vaults vs wallet balances
section: user
order: 4
summary: The core distinction. Ordinary wallet balances are not protected. Only assets moved into a vault are.
status: Live
---

# Vaults vs wallet balances

This is the most important page in these docs.

## The rule

**Ordinary wallet balances are NOT protected by OMEGA.**
**Only assets you move into an OMEGA vault get vault protection.**

Connecting your wallet to OMEGA does not change your wallet. If someone steals your wallet's seed phrase, they
can still take everything in that wallet. That is true today, and it would be true against a future quantum
attacker too.

## Side by side

| | Wallet balance | OMEGA vault balance |
| --- | --- | --- |
| Where it lives | Your normal address (an externally owned account) | A separate smart-account contract |
| Who can move it | Anyone with your wallet key | Only a valid ML-DSA signature from one of your enrolled devices |
| Protected by OMEGA? | **No** | Yes, within the limits below |
| Exposed if your wallet key leaks? | Yes | No. A wallet key alone cannot withdraw from the vault |
| Post-quantum authorization? | No. Wallet signatures are classical (ECDSA) | Yes, for vault actions |
| Status today | Your wallet as usual | Live on Robinhood Chain since 15 Dec 2026 |

OMEGA always shows these two balances separately. It never adds them into one "protected" number.

## What the vault protects

- Withdrawals and supported actions need your device's ML-DSA signature.
- Each authorization is bound to the exact chain, vault, action, asset, amount, recipient, fee limit and expiry.
  It cannot be replayed on another chain or reused.
- No OMEGA server, relayer or admin can move vault funds.

## What the vault does not protect

- **Anything outside the vault.** Including the gas money in your wallet.
- **The deposit transaction.** Your classical wallet signs the deposit. That step is classical.
- **The token itself.** A token contract (for example USDG) can have its own admin powers or bugs.
- **The chain.** Robinhood Chain and Ethereum consensus are classically secured.
- **Your device.** Malware on an unlocked device can request signatures. Lock your keys when not in use.
- **Your recovery.** If you lose all devices and your recovery key, nobody can restore access. See
  [Recovery](recovery.md).

## Other kinds of balance

OMEGA keeps these separate too, with no double counting:

- **Private balances** in a privacy pool (Live). See [Privacy and visibility](privacy-visibility.md).
- **Liquidity positions.** See [Liquidity](liquidity.md).
- **Reward amounts owed to you.** See [Rewards and the $OMEGA token](rewards-and-omega-token.md).

:::details Technical detail
A vault is a contract that checks every action with an ML-DSA-65 verifier (FIPS 204) written in Solidity (about
7.2M gas per check). A compromised
classical wallet can pay gas or deposit, but cannot produce the ML-DSA signature. See `docs/architecture.md`
(Vault authorization).
:::
