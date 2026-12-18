---
title: Troubleshooting
section: user
order: 18
summary: Every error and status screen in OMEGA, what it means, and how to recover.
status: Live
---

# Troubleshooting

OMEGA uses the same states everywhere in the web app at https://app.omegavault.tech. Find the message you see.

**General rule:** if money may already have moved (anything after "Submitted"), do not resend. Check the transaction
on the explorer first.

## Data and connection

| You see | What it means | What to do |
| --- | --- | --- |
| **Loading** | Data is being fetched | Wait. If it takes long, see "Slow network" |
| **Nothing here yet** (empty) | There is no data. For example, no vault yet, or no published earnings | Nothing is wrong. Empty is the honest answer |
| **Partial data** | Some sources answered, some did not. Missing parts are marked | Use what is shown with care. Retry later for the rest |
| **Wallet disconnected** | No wallet is connected, or the wallet locked itself | Choose Connect, or unlock your wallet |
| **Unsupported network** | Your wallet is on a chain OMEGA does not support | Use the Switch network button, or switch in your wallet. See [Supported networks](supported-networks-and-wallets.md) |
| **Slow network / RPC not responding** | The RPC node is slow, rate-limited or down | Wait and retry. Data shows its last update time so you can judge freshness |
| **Something went wrong** (error) | An unexpected error. It has a code | Retry. If it persists, export a diagnostic (below) and contact support |

## Quotes and prices

| You see | What it means | What to do |
| --- | --- | --- |
| **Quote expired** | The quote is too old to use safely | Choose Refresh quote, then review again |
| **Quote changed** | The new quote differs materially from what you reviewed | Review the new numbers before confirming |
| **Price is stale** | The price source has not updated recently. The time is shown | Treat fiat values as approximate. Token amounts are unaffected |

## Signing and sending

| You see | What it means | What to do |
| --- | --- | --- |
| **Insufficient gas** | Your wallet does not have enough ETH for network gas | Add ETH to the paying wallet. Vault funds are not used for gas unless the action says so |
| **Rejected in wallet** | You (or your wallet) declined the request | Nothing was sent. Start again if you meant to proceed |
| **Keys locked** | Your OMEGA device key is locked | Unlock with your passphrase or OS authentication |
| **Device revoked** | This device was removed from the vault | It can no longer authorize. Use another enrolled device, or pair this one again |
| **Submitted / Confirming** | The transaction is sent and waiting | Wait. Do not resend |
| **Failed** | The transaction was included but reverted | Read the reason shown. Gas was still spent. Fix and start a new action |
| **Replaced** | Your wallet sent a different transaction with the same nonce | Check the replacement on the explorer |
| **Dropped** | The network discarded the transaction before inclusion | Nothing moved. You can start again |

## Vaults and recovery

| You see | What it means | What to do |
| --- | --- | --- |
| **Recovery unavailable** | No recovery key, recovery not supported on this network, or one already pending | Read the reason on screen. See [Recovery](recovery.md) |
| **Recovery pending** | A recovery has been started on your vault | If it was not you, cancel it from an enrolled device now |

## Bridges

| You see | What it means | What to do |
| --- | --- | --- |
| **Relaying** | Waiting for the bridge (about 10 minutes in, about 6.4 days out) | Wait. You can close OMEGA; progress is saved |
| **Claim required** | You must claim on Ethereum, or redeem a deposit ticket | Use the Claim button. Ticket redemption must happen within 7 days |
| **Refunded** | The bridge returned your funds | Check the source-chain balance |
| **Unknown** | OMEGA cannot read the bridge state | Do not resend. Check both explorer links. Retry later |

See [Bridges](bridges.md).

## Interrupted flows

If you close the app or the browser in the middle of an action, OMEGA restores it when you return. It keeps only
non-sensitive details (status, hashes), never keys. It never signs or resends anything automatically. You decide
whether to continue.

## Motion and accessibility

If animations bother you, turn on **Reduce motion** in Settings, or in your operating system. OMEGA respects the
system setting. Every animated element has a text equivalent. Nothing depends on color, motion or sound alone.

## Diagnostic export

**Help → Export diagnostics** creates a file for support. You see a preview first. It removes keys, seeds, note
secrets and viewing keys, and lets you remove addresses. Share it only through official support channels.
