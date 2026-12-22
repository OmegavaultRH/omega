---
title: Browser extension
section: user
order: 20
summary: Install the OMEGA extension for Chrome or Firefox from the official GitHub release, check the files, and see what it does.
status: Live
---

# Browser extension

> **The OMEGA browser extension is live.** Version 0.1.4 is published as an official release on GitHub:
> [github.com/OmegavaultRH/omega/releases/tag/extension-v0.1.4](https://github.com/OmegavaultRH/omega/releases/tag/extension-v0.1.4).
> That page and this guide are the only official download. The Chrome Web Store and Firefox Add-ons listings come next.

## What it does

The extension puts OMEGA beside every site you use, without the website.

- **Post-quantum vault.** Create a vault on Robinhood Chain and back it up with 24 words: your wallet's own words,
  or new words with three typed back. Put money in, take money out with signatures from a post-quantum device key
  (ML-DSA-65), link or remove devices, and recover the vault with the words. See
  [Vaults vs wallet balances](vaults-vs-wallet-balances.md) and [Recovery](recovery.md).
- **Private pools.** Deposit into the Omega privacy pool, withdraw and send privately. The zero-knowledge proofs are
  made inside the extension, in your browser, and the proving keys are checked against a fixed list built into the
  extension before they are used. See [Privacy and visibility](privacy-visibility.md).
- **Wallet.** An optional built-in wallet with a 24-word recovery phrase, encrypted with your password on this
  computer. Send, swap and connect to the sites you allow. Every transaction, signature and site connection opens an
  OMEGA window that shows exactly what happens before you approve it. Spending permissions are for the exact amount
  only. The official `$OMEGA` is shown by its address; any other token that calls itself OMEGA gets a warning.
- **Bridging.** Compare the official bridge, Across and Relay side by side by amount received, fee and time, and
  track each transfer until it arrives. See [Bridges](bridges.md).

You can also keep using your own wallet: the extension can hand a reviewed transaction to the OMEGA web app, where
your wallet signs it.

## Base

Base (chain 8453) is coming to the extension: it is built and tested on a copy of Base with Omega's deployed Base
contracts, and arrives with a later release. Version 0.1.4 does not have it. Once it is in your version:

- Choose **Base** in the network list (tap your account on Home) or in Settings.
- You see your ETH, USDC and WETH on Base, receive on the same address, send, and swap. Swaps on Base always go
  through the Omega swap contract on Base and pay the Omega fee shown (0.30%; 0.10% between stablecoins).
- Every Base transaction is checked before you sign: a test run, the gas, and Base's small Ethereum data fee, which is
  part of the maximum network fee you approve. OMEGA never signs above that maximum.
- Base transactions are signed with the built-in wallet, or with your own wallet (MetaMask, Rabby, …) through the Omega
  website: pick **My other wallet** when you sign. The website test-runs the transaction again before your wallet
  opens. Sites you connect to the extension stay on Robinhood Chain.
- The bridge, vaults, privacy pools and HoodLock stay on Robinhood Chain in the extension; their screens say so and
  switch you back in one tap. Vaults on Base are in the [web app](vaults-vs-wallet-balances.md#vaults-on-base).

See [Supported networks and wallets](supported-networks-and-wallets.md).

## Install

Download the files from the
[release page](https://github.com/OmegavaultRH/omega/releases/tag/extension-v0.1.4). It has three files:

| File | For |
| --- | --- |
| `omega-extension-0.1.4.zip` | Chrome, Brave, Edge and other Chromium browsers (version 116 or later) |
| `omega-extension-firefox-0.1.4.zip` | Firefox (version 140 or later) |
| `SHA256SUMS` | The checksums of both zips |

Check the files first (next section), then install.

### Chrome (Load unpacked)

1. Unzip `omega-extension-0.1.4.zip` into a folder you keep. Chrome loads the extension from that folder, so do not
   delete it.
2. Open `chrome://extensions`.
3. Switch on **Developer mode** (top right).
4. Choose **Load unpacked** and pick the unzipped folder.
5. Pin OMEGA from the puzzle-piece menu and open it. The welcome page walks you through creating or importing a
   wallet, or watching an address.

### Firefox

1. Open `about:debugging#/runtime/this-firefox`.
2. Choose **Load Temporary Add-on…** and pick `omega-extension-firefox-0.1.4.zip`.
3. Open OMEGA from the toolbar.

Firefox keeps an add-on loaded this way until it restarts; load it again after a restart. Your wallet stays
encrypted in the browser profile. The signed listing on Firefox Add-ons installs it permanently once it is published.

## Check the files (SHA256SUMS)

Before you install, check that the zips are exactly the ones OMEGA published. Download `SHA256SUMS` to the same folder
as the zips, then run:

```sh
# macOS
shasum -a 256 -c SHA256SUMS

# Linux
sha256sum -c SHA256SUMS
```

Both lines must say `OK`. On Windows, run `Get-FileHash omega-extension-0.1.4.zip -Algorithm SHA256` in PowerShell
and compare the hash with the line in `SHA256SUMS`. The checksums for 0.1.4 are:

```text
39a2a70499be829cd24260c812a57aaf7f75548c70b5219d6c4d656759ee98fe  omega-extension-0.1.4.zip
94a3a672650ba2cd6d80ab487f78652a6a5dc3423fab7ba87b128273b1af5e86  omega-extension-firefox-0.1.4.zip
```

If a hash does not match, do not install the file. Download it again from the release page, and tell us on the
[official channels](official-support-and-anti-impersonation.md).

## Rebuild it yourself

The build is deterministic: the same source gives byte-for-byte the same zips. To check that the release matches the
public source code, build it on the release tag:

```sh
git clone https://github.com/OmegavaultRH/omega.git
cd omega
git checkout extension-v0.1.4
pnpm install --frozen-lockfile
pnpm --filter @omega/extension build           # Chrome: omega-extension-0.1.4.zip (+ .sha256)
pnpm --filter @omega/extension build:firefox   # Firefox: omega-extension-firefox-0.1.4.zip (+ .sha256)
```

The zips are written to `apps/extension/`, each with a `.sha256` file. Their hashes match the ones above.
`apps/extension/dist.SHA256SUMS` lists the hash of every single file inside the extension.

## Permissions

The extension asks for as little as it can, and asks for the rest only when you use the feature that needs it.

| Permission | When | Why |
| --- | --- | --- |
| `storage` | Install | Keeps your settings, the address you watch, your transactions and your encrypted keys on this computer. Nothing is synced to a cloud. |
| `sidePanel` | Install (Chrome) | Lets you keep OMEGA open beside a site. Firefox uses its sidebar, with no extra permission. |
| `alarms` | Install | Locks the wallet and device key after inactivity and follows pending transactions. |
| `scripting` and access to one site | Only when you add a site | Lets that one site see the "Omega" wallet. Every connection and signature still opens an OMEGA window. Removed again when you remove the site. |
| Access to `app.omegavault.tech` and `relay.omegavault.tech` | Only at your first private action | Downloads the proving keys (checked against the built-in list) and hands a finished proof to the Omega relayer. |

It never asks for `tabs`, `history`, `cookies` or access to every site, and it does not read the pages you visit.
There is no account, no analytics and no tracking. Keys never leave your computer.

## Related

- [Getting started](getting-started.md)
- [Wallet security screening](wallet-security-screening.md)
- [Omega Wallet app](omega-wallet-app.md)
- [Official support and anti-impersonation](official-support-and-anti-impersonation.md)
