---
title: Getting started
section: user
order: 3
summary: Try the demo without a wallet, connect a wallet, and create a vault.
status: Live
---

# Getting started

> **Vaults are live on Robinhood Chain mainnet** (since 15 Dec 2026). Screening, swaps through Uniswap, bridges and
> HoodLock work today with your own wallet too.

## 1. Look around first (no wallet needed)

You can explore OMEGA without connecting anything.

- Open the app. It reads Robinhood Chain **read-only** and shows nothing until you connect or choose a demo.
- Transparency has a **Demo** toggle. Demo data is synthetic, carries a DEMO band and stamps, and is never mixed with real data.
- The Privacy Lab on the public site shows, with fake data, which fields become hidden and which stay public.
- Optional [Missions](missions.md) walk you through the main ideas.

Nothing you look at signs or sends a transaction. Signing always happens in your own wallet, after a review.

## 2. Connect a wallet

1. Choose **Connect**. OMEGA lists the browser wallets it found (EIP-6963). In the web app you can also choose
   WalletConnect and scan the QR code with a phone wallet that accepts Robinhood Chain (4663).
2. Pick one. Your wallet asks you to share an account. OMEGA never sees your wallet's private key.
3. If your wallet is on an unsupported network, OMEGA shows **Unsupported network** and offers to switch.
4. If you change account or network in your wallet, OMEGA drops any open quote or review and reloads balances.

Connecting is read-only. It does not move funds and does not protect your wallet balance.

No wallet yet? Create one right in your browser at https://app.omegavault.tech, with nothing to install. The web app's
built-in wallet gives you a recovery phrase to write down, keeps your keys encrypted with your password in this
browser, and never sends your keys or recovery phrase to OMEGA's servers.

## 3. Create a vault

A vault is a separate smart account. Only your enrolled OMEGA devices can authorize actions from it.

1. Choose **Create vault**.
2. Your device generates a post-quantum (ML-DSA) key locally. You set a passphrase to encrypt it.
3. Create a **recovery key** and store it offline. See [Recovery](recovery.md). Without it, losing your device
   can mean losing access.
4. Review the vault details: network, vault address, your device key fingerprint.
5. Your connected wallet pays the gas to create the vault.

Creating a vault has no Omega fee. Taking money out of it later has a 0.10% Omega fee, shown before you approve.

## 4. Move assets into the vault

Only assets you move into the vault get vault protection. Your wallet balance stays as it was.
Read [Vaults vs wallet balances](vaults-vs-wallet-balances.md) before you do this.

## Next

- [Key custody](key-custody.md)
- [Device pairing](device-pairing.md)
- [Troubleshooting](troubleshooting.md)
