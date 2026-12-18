---
title: Privacy policy
section: legal
order: 1
summary: Privacy policy describing what OMEGA software and services collect and who can observe what.
status: Coming soon
---

# Privacy policy

Last updated: 18 Dec 2026.

## 1. Summary

- OMEGA is non-custodial software. We do not hold your keys or your funds.
- Your keys are created and stored on your device, encrypted. We never receive them.
- We do not run third-party trackers on financial or privacy screens by default.
- Blockchains are public. Anything you do on chain can be seen by anyone, forever.
- Services you connect to (RPC providers, relayers, our API) can see your IP address and what you request.

## 2. Data that stays on your device

Device keys, the web app's built-in wallet (recovery phrase and keys, encrypted with your password and kept in your
browser's storage for app.omegavault.tech), recovery-key verification data, privacy-pool notes and viewing keys, address book, settings, mission
progress and in-progress transaction status. We do not receive this data. If you lose your device, we cannot
restore it.

## 3. Data we may process

| Data | When | Why | Retention |
| --- | --- | --- | --- |
| IP address, request path, time | When your app or browser calls the OMEGA API or website | Deliver the service, rate limiting, security | The IP address is used in memory for rate limiting and is not logged. API access logs (method, route, status, latency) are kept for 14 days |
| Wallet address you look up | If you request your own reward details | Answer your request | Not stored; the address is redacted from access logs |
| Privacy-pool withdrawal request (recipient, amount, fee) | Only if you choose to use an OMEGA relayer | Submit the transaction | Job status and nullifiers are kept for replay protection; recipients are not logged and note secrets are never received |
| Support messages and diagnostic exports | Only if you send them | Help you | Only as long as needed to help you |

We do not sell personal data. We do not use wallet addresses for analytics or advertising.

## 4. Third parties that can observe you

| Party | What it can see |
| --- | --- |
| RPC providers (default: the public Robinhood Chain RPC; others if configured) | IP, addresses and contracts you query, transactions you submit, timing |
| Your wallet app | Governed by its own policy |
| WalletConnect (Reown) relay, only if you connect a wallet with WalletConnect in the web app | IP, your wallet address and the connection's requests (encrypted between the app and your wallet), timing |
| Partner bridge APIs (Across, Relay), only when you ask for a bridge quote | IP, addresses, amounts, tokens and destination of the quote |
| Transaction simulation or threat-feed providers (if used, with notice) | The transaction checked and your address |
| Blockchain explorers you open from OMEGA | Whatever their own policy says |
| Hosting and infrastructure providers that run OMEGA services | Server logs |

OMEGA does not hide your IP address or network identity from these parties.

## 5. Public blockchain data

Transactions, addresses, amounts and timestamps on Robinhood Chain, Ethereum and other networks are public and
cannot be deleted by us or anyone. Privacy pools reduce some links but do not hide who you are.

## 6. Analytics

None on financial or privacy routes by default. If we add analytics elsewhere, we will use a minimal,
privacy-preserving design and ask for consent where the law requires it.

## 7. Your rights

Most OMEGA data stays on your device, where you control it and can delete it at any time. OMEGA services hold no
accounts, emails or keys. You keep the rights that applicable data-protection law gives you. Data recorded on a
public blockchain cannot be erased by us or anyone.

## 8. Security

Encrypted transport, encrypted backups, least-privilege access, no secrets in logs. See the security documentation.

## 9. Changes

Changes to this policy are posted on this page with a new date.
