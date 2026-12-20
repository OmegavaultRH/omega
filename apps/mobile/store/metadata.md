# Store metadata: Omega Wallet

App id (iOS bundle id and Android package): `tech.omegavault.app`. It cannot change after the first upload.
Checked against the code in `apps/mobile` on 2026-12-19. Before you paste any of this into a store console, check every
line against the build you upload: the vault screens on the phone were still changing on that date (see "Before you
submit" at the end).

## Rules for all store text

- Say only what the build does. No "coming soon", "launching soon" or roadmap lines in store text: Apple (2.3, 2.1) and
  Google (metadata policy) reject listings that describe features the reviewer cannot find.
- No price, return, yield, APR or APY claims, and nothing about earning from a token. Do not mention $OMEGA in store text.
- Never: "quantum-proof", "unhackable", "safe" without qualification, "bank-grade", "guaranteed".
- No other company's trademark in the name, subtitle, short description or keywords (Apple 2.3.7, Play metadata policy).
  Robinhood Chain, Uniswap, Across, Relay and HoodLock are named only in the description, only to say what the app
  works with.
- Plain English, short sentences, no em dashes.

## Apple App Store

| Field | Limit | Text |
| --- | --- | --- |
| Name | 30 | `Omega Wallet` (12) |
| Subtitle | 30 | `Check every transaction first` (29) |
| Keywords | 100 | `crypto,ethereum,self-custody,swap,bridge,stealth,post-quantum,vault,approvals,revoke,send,eth,defi` (98) |
| Promotional text | 170 | `Your keys stay on this phone. Every send, swap and bridge is simulated and shown in full before you sign, with checks for look-alike addresses and risky tokens.` (160) |

Name and subtitle words are already indexed, so the keywords leave out "omega" and "wallet".

- Primary category: Finance. Secondary: Utilities.
- Price: free. No in-app purchases.
- Support URL and privacy policy URL: `https://omegavault.tech/privacy-policy` for the policy; a support page or support
  email address must exist before submission (see `review-checklist.md`).

### Description (Apple and Google)

Omega Wallet is a self-custody wallet for Robinhood Chain that checks every transaction before you sign it.

Your keys stay on your phone
- Create a wallet with a 24-word (or 12-word) recovery phrase, or import one you already have.
- The phrase and keys are encrypted with your password and kept in the phone's secure storage. They never leave the
  phone and are never backed up to a cloud.
- Unlock with your password, or with Face ID or your fingerprint if you turn it on.
- Back up your words at any time, with a short check that you wrote them down correctly.

See exactly what you sign
- Before you sign, each transaction is simulated and shown in full: what leaves your wallet, what arrives, the fees and
  the network.
- Sends check for typos, look-alike addresses and a clipboard that was changed behind your back.
- You hold to sign, then follow the transaction until the network confirms it.

Swap and bridge
- Swap tokens on Robinhood Chain through the Omega swap contract, routed over Uniswap and Pons pools. A risk check
  reads the token first and blocks tokens that cannot be sold or that copy a well-known token.
- Approvals are for the exact amount only. The Omega fee is shown on the review before you sign.
- Compare bridges (the official bridge, Across and Relay) by amount received, fee and time. Bridge through Across or
  Relay after the deposit is checked against your request, or with the official bridge: the app follows the waiting
  period and tells you when your ETH is ready to collect on Ethereum.

Stay in control
- Find the spending permissions you gave to apps and take them away.
- Stealth addresses: share a private address code, receive at fresh one-time addresses and find payments sent to you.
  The sender, token and amount stay public on the chain.
- HoodLock: lock, extend and withdraw on HoodLock's own contract, with the exact terms shown first.
- Watch any Robinhood Chain address, read-only, without adding a wallet.
- A demo mode with clearly labeled sample data lets you look around before you create a wallet.

What it does not do
- Omega never holds your keys or your money, and cannot move them or get them back for you. If you lose your phone and
  your recovery phrase, nobody can restore your wallet.
- No account, no sign-up, no email. There is no analytics or tracking in the app.
- It does not make an ordinary wallet private.

### What's New (1.0.0)

First release.

## Google Play

| Field | Limit | Text |
| --- | --- | --- |
| App name | 30 | `Omega Wallet` (12) |
| Short description | 80 | `A self-custody crypto wallet that checks every transaction before you sign it.` (78) |
| Full description | 4000 | The description above. |

- Category: Finance. Tags: Crypto wallet, Finance.
- Contains ads: No. In-app purchases: No.
- Target audience: 18 and over only.
- Financial features declaration: "Cryptocurrency wallet: non-custodial (software wallet)". Omega has no custody of keys
  or funds, runs no exchange order book and holds no customer money.

## Before you submit

1. Install the exact build you upload and check each description line on it. Remove any line the build cannot show.
2. If the vault screens are switched on in that build, you may add this section to the description (and only then):

   > Omega vault on your phone
   > - Link this phone to your Omega vault. The phone makes its own post-quantum key (ML-DSA-65), and both screens show
   >   the same 6-digit code before the link is approved.
   > - Approve vault actions from the phone, and make and check a separate recovery kit.
   > - Vaults are created on the Omega website.

3. Screenshots: `screenshots.md`. Privacy answers: `privacy-label.md`. Review notes and risks: `review-checklist.md`.
