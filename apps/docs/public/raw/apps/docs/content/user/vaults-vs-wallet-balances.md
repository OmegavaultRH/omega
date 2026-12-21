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
| Status today | Your wallet as usual | Live on Robinhood Chain since 15 Dec 2026, and on Base in the web app |

OMEGA always shows these two balances separately. It never adds them into one "protected" number.

## Vaults on Base

The web app also offers vaults on Base. Choose **Base** with the network switch on the Vaults page. It is the same vault
as on Robinhood Chain: the same contract, the same quantum-safe device key and 24-word backup, the same withdrawals
and recovery. Two things differ:

- **Activation takes two steps.** Base limits how much work one transaction may do, and checking both of your keys at
  once needs more than that. So after you write down your 24 words, you send two transactions from the same wallet:
  **Step 1 of 2** proves your device key, **Step 2 of 2** proves the key from your 24 words and creates the vault.
  Each step costs a small network fee and moves no money.
- **You can stop between the steps.** If you close the page after step 1, the vault card shows step 2 the next time
  you open it, in that browser with that wallet. Step 1 is kept for one day; after that, send it again. **Cancel
  set-up** drops step 1. Only the wallet that set the vault up can send the steps.

A vault on Base has its own address, different from a Robinhood Chain vault, and holds only Base assets (ETH and tokens
on Base). Withdrawals pay the same Omega fee as on Robinhood Chain (0.10%), shown before you sign. Deposits are plain
sends to the vault address on Base, from any wallet. Make sure you send on Base: the address does not exist on other
networks.

## What the vault protects

- Withdrawals and supported actions need your device's ML-DSA signature.
- Each authorization is bound to the exact chain, vault, action, asset, amount, recipient, fee limit and expiry.
  It cannot be replayed on another chain or reused.
- No OMEGA server, relayer or admin can move vault funds.

## What the vault does not protect

- **Anything outside the vault.** Including the gas money in your wallet.
- **The deposit transaction.** Your classical wallet signs the deposit. That step is classical.
- **The token itself.** A token contract (for example USDG) can have its own admin powers or bugs.
- **The chain.** Robinhood Chain, Base and Ethereum consensus are classically secured.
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
