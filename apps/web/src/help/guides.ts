/**
 * The in-app Help center: short guides with only what a user needs to know. Plain words, no internals.
 * Developer and legal documents live on the docs site, not here.
 *
 * Markdown subset (lib/markdown.tsx): ## headings, lists, tables, **bold**, `code`, > callouts, [links](…).
 * Links: `guide:slug` opens another guide, `/path` opens a page of the app.
 */
import { OMEGA_TOKEN_PAGE, omegaScamWarning, omegaToken } from '@omega/domain';
import type { IconName } from '../glass/icons.tsx';
import { TRANSPARENCY_PAGE_OPEN } from '../app/pageFlags.ts';

/** Set once $OMEGA has launched (OMEGA_TOKEN[4663] in @omega/domain): the token lines below flip with it. */
const OMEGA = omegaToken();

export interface Guide {
  slug: string;
  title: string;
  summary: string;
  icon: IconName;
  group: 'start' | 'use' | 'protect' | 'know';
  /** The app page this guide is about, shown as a button under the guide. */
  open?: { to: string; label: string };
  body: string;
}

export const GROUPS: { id: Guide['group']; title: string }[] = [
  { id: 'start', title: 'Start here' },
  { id: 'use', title: 'Using OMEGA' },
  { id: 'protect', title: 'Protect yourself' },
  { id: 'know', title: 'Good to know' },
];

export const GUIDES: Guide[] = [
  {
    slug: 'getting-started',
    title: 'Getting started',
    summary: 'What OMEGA is, the network it runs on, and your first steps.',
    icon: 'home',
    group: 'start',
    open: { to: '/', label: 'Go to Overview' },
    body: `
## What OMEGA is

OMEGA is an app for your money on **Robinhood Chain**. You can swap tokens, send and receive, bridge to and from
Ethereum, lock tokens, and keep savings in a **vault** that only your own device can open.

OMEGA never holds your money. Every transaction is signed by **your** wallet, and nothing moves until you approve it.

## The network: Robinhood Chain

- OMEGA works on Robinhood Chain (network number **4663**).
- Every transaction needs a little **ETH on Robinhood Chain** to pay the network fee ("gas"). Keep a small amount of ETH
  in your wallet, for example 0.001 ETH.
- If your wallet is on another network, OMEGA asks you to switch. Press the switch button, then approve in your wallet.

## Your first steps

1. **Get a wallet.** Create one in OMEGA, import one you have, or connect a browser wallet. See
   [Your wallet](guide:wallet).
2. **Add ETH on Robinhood Chain.** Bridge it from Ethereum ([Bridge](guide:bridge)) or receive it from someone
   ([Send and receive](guide:send-receive)).
3. **Look around.** The Overview shows what you own. Swap, Send and Bridge are in the menu on the left.
4. **Read [Staying safe](guide:staying-safe).** Five minutes now can save your money later.

> **Just looking?** You can view any address without a wallet: paste it under **Or view any address** on the
> Overview. You see everything but can sign nothing. Press **Stop viewing** to leave.
`,
  },
  {
    slug: 'wallet',
    title: 'Your wallet',
    summary: 'Create, import or connect a wallet, and keep your recovery phrase safe.',
    icon: 'wallet',
    group: 'start',
    open: { to: '/settings', label: 'Open Settings' },
    body: `
## Three ways to start

| Option | What it does |
| --- | --- |
| **Create wallet** | Makes a new wallet in this browser. You get a **recovery phrase** (a list of words) to write down. |
| **Import wallet** | Uses a wallet you already have, from its recovery phrase. |
| **Connect wallet** | Uses a browser wallet you already have installed (for example MetaMask or Rabby). |

You find all three in the wallet box at the bottom of the menu.

## Your recovery phrase

The recovery phrase **is** your wallet. Anyone who has it can take everything in it.

- Write it on paper and keep it somewhere safe and offline. Two places is better than one.
- Never type it into a website, never photograph it, never send it in a chat.
- OMEGA never asks for it. Nobody from OMEGA will ever ask for it.
- Lose it and lose this browser, and the wallet is gone. Nobody can reset it.

## The built-in wallet

A wallet created in OMEGA lives in this browser, locked with your password. Your keys never leave your device and
are never sent to OMEGA. If you clear your browser data, you need the recovery phrase to get the wallet back.

## Wallet balance and vault balance are different

Money in your normal wallet is protected only by your recovery phrase. Money you move into an OMEGA **vault** gets
extra protection. See [Vaults](guide:vaults).
`,
  },
  {
    slug: 'staying-safe',
    title: 'Staying safe',
    summary: 'The few rules that protect you from almost every scam.',
    icon: 'security',
    group: 'start',
    body: `
## The rules

1. **Never share your recovery phrase, passphrase or keys.** Not with support, not with a "helper", not with anyone.
2. **Only use the official site:** \`app.omegavault.tech\`. Check the address bar every time.
3. **Read what your wallet asks you to sign.** If you did not start it, do not sign it.
4. **Check the whole address before you send.** Scammers make addresses that start and end like yours or a friend's.
   Use the address check on [Security](/security).
5. **Remove app permissions you no longer use.** See [Security checks](guide:security).

## What OMEGA will never do

- Ask for your recovery phrase, private key, vault passphrase or recovery kit
- Message you first, or offer help in direct messages
- Ask you to pay a "verification", "unlock" or "gas" fee to get your money back
- Sell you \`$OMEGA\` directly, or run an \`$OMEGA\` airdrop

Anyone doing these things is not OMEGA. Stop, sign nothing, and see [Official links and support](guide:support).

## If something already went wrong

1. Do not sign anything else.
2. Open [Security](/security), press **Check**, and remove every permission you don't recognise.
3. If you shared your recovery phrase, move what is left to a **new** wallet right away. The old wallet can never be
   trusted again.
4. If a vault device may be in the wrong hands, remove it from another device (see [Vaults](guide:vaults)).
`,
  },
  {
    slug: 'swap',
    title: 'Swap',
    summary: 'Trade one token for another in one step, and what the price box tells you.',
    icon: 'swap',
    group: 'use',
    open: { to: '/swap', label: 'Open Swap' },
    body: `
## How to swap

1. Pick the token you pay with and the token you want. Search by name, or paste a contract address.
2. Type the amount. **Max** fills in your whole balance (for ETH it keeps a little back for the network fee).
3. Check the price box, then press **Swap** and approve in your wallet.

Done. The swap shows **Swap done** with a link to the transaction.

## The price box

| Line | Meaning |
| --- | --- |
| **Minimum you get** | The least you can receive. If the price moves more than that, the swap stops and nothing is spent. |
| **Omega fee** | 0.30% of the trade (0.10% between two stablecoins). Shown before you confirm. |

The network fee is paid in ETH from your wallet and shown by your wallet.

## Warnings you may see

- **Not enough ETH for the network fee.** Add a little ETH on Robinhood Chain.
- **Big price impact.** Your trade is large compared with the pool, so you get a worse price. Try a smaller amount.
- **The price just moved against you.** Someone may have pushed the price right before your swap. Wait a few
  minutes and try again.
- **Price changed.** The price moved while you were deciding. Press **Swap at the new price** if it's still fine.

## Token checks

Before a swap, OMEGA checks the token you buy. Tokens that **can't be sold**, that take a **big cut on every
transfer**, or that **copy a well-known token's name** are blocked. Other risks show a warning you must accept.

> A check is not a promise. New and unknown tokens are risky, and anyone can create a token with any name. Always
> compare the **contract address**, not the name or the picture.
`,
  },
  {
    slug: 'send-receive',
    title: 'Send and receive',
    summary: 'Pay someone, get paid, and avoid sending to the wrong address.',
    icon: 'send',
    group: 'use',
    open: { to: '/send', label: 'Open Send' },
    body: `
## Send

1. Open **Send** and pick the token.
2. Paste the address you are paying and type the amount.
3. Check the address **character by character**, then approve in your wallet.

Sending has no Omega fee. You pay only the network fee in ETH.

> A payment can't be undone. If you send to the wrong address, nobody can get it back for you.

## Receive

Open **Receive** to show your address and QR code. Share it with whoever pays you. Your address is public: anyone who
knows it can see your balance and history on the chain.

Only receive tokens **on Robinhood Chain** to this address. Tokens sent on another network don't arrive here.

## Look-alike addresses

A common scam: someone sends you a tiny payment from an address that **starts and ends like one you use**, hoping
you copy it from your history next time. Always copy addresses from a trusted place, and use
**Check an address** on [Security](/security). Save the addresses you pay often, and OMEGA warns you when a
look-alike shows up.
`,
  },
  {
    slug: 'bridge',
    title: 'Bridge',
    summary: 'Move money between Ethereum and Robinhood Chain: which route, how long, what it costs.',
    icon: 'bridge',
    group: 'use',
    open: { to: '/bridge', label: 'Open Bridge' },
    body: `
## How to bridge

1. Choose **From** and **To** network, and the token.
2. Type the amount (**Max** keeps back what the network fee needs).
3. Press **Get prices**. The routes appear next to the card, each with what you receive, the fees and the time.
4. Pick a route and approve in your wallet.

## Which route?

| Route | Time | Good to know |
| --- | --- | --- |
| **Relay** | seconds to minutes | Fast. 0.10% Omega fee from Robinhood Chain. |
| **Across** | seconds to minutes | Fast. 0.10% Omega fee. |
| **Official bridge**, Ethereum to Robinhood Chain | about 10 minutes | Run by the chain itself. |
| **Official bridge**, Robinhood Chain to Ethereum | **about 7 days**, then a claim | Slow but trust-free. You must come back and **claim** on Ethereum (a second transaction, paid in ETH on Ethereum). 0.10% Omega fee. |

Relay and Across use companies that front you the money on the other side. The official bridge needs no one in the
middle, but withdrawals to Ethereum take about a week.

## While it's on its way

Your bridge shows in **Activity** and on the Bridge page, even if you close the app. If it says **ready to collect**,
you need to act: press **Claim on Ethereum** and approve. Never send the same transfer twice because it seems slow:
check its status first.
`,
  },
  {
    slug: 'vaults',
    title: 'Vaults',
    summary: 'A safe for your savings that only your device can open, and how not to lose access.',
    icon: 'vault',
    group: 'use',
    open: { to: '/vaults', label: 'Open Vaults' },
    body: `
## What a vault is

A vault is a separate account for your savings. Only **your enrolled devices** can move money out of it. Even someone
with your wallet's recovery phrase **can't** take money from the vault.

| | Normal wallet | Vault |
| --- | --- | --- |
| Who can move the money | Anyone with your recovery phrase | Only your enrolled devices |
| Safe if your recovery phrase leaks | No | Yes |
| Omega fee | None | 0.10% when you take money out |

Only money you **move into** the vault is protected. Your normal wallet balance stays as it is.

## Create a vault

1. Open **Vaults** and press **Create vault**. (Made an Omega Wallet? Your vault is already set up with it.)
2. Set a **passphrase** for this device's key. You type it every time you approve a vault action.
3. Write down your **24 words** on paper and type 3 of them back. There is no file to download.
4. Press **Activate vault** and approve it in your wallet. You pay only the network fee, once.

## Don't lose access

Nobody can open your vault for you: no email reset, no support, no admin. If you lose **every device** and your
**24 words**, the money in the vault is gone.

- **Add a second device** so one lost phone isn't a problem.
- **Keep the 24 words** safe and offline. With them you can get back in from a new browser.
- A vault **only shows in the browser where you made it**. On another device, open **Vaults → Import vault** and
  type your 24 words.
- Recovering with the words has a **waiting time** you choose (2 to 90 days). During that time, any of your devices
  can cancel it, so a thief with your words can be stopped.

> If your words may have been seen by someone, make new ones in **Vaults → Make new backup words**. The old ones
> stop working.
`,
  },
  {
    slug: 'liquidity-rewards',
    title: 'Liquidity, locks and rewards',
    summary: 'Your Uniswap positions, locking tokens on HoodLock, and the coming $OMEGA rewards.',
    icon: 'rewards',
    group: 'use',
    open: { to: '/rewards', label: 'Open Rewards' },
    body: `
## Liquidity

**Liquidity** shows the Uniswap pool positions of your address. If you provide liquidity, remember: you can end up
with less value than if you had just held the tokens ("impermanent loss"), and fees are never guaranteed.

You can move a Uniswap v3 position into your [vault](guide:vaults) to protect it from a leaked recovery phrase. That
does not protect it from price moves.

## Locks (HoodLock)

On **Rewards** you can lock tokens on HoodLock until a date you choose. Locked tokens can't be moved by anyone,
including you, until the unlock date. Projects lock tokens to show they won't sell.

- Check the token, amount and **unlock date** carefully: a lock can't be undone early.
- HoodLock charges its own lock fee, and OMEGA adds 0.10% of the locked amount. Both are shown before you confirm.

## $OMEGA rewards (coming soon)

${OMEGA ? `\`$OMEGA\` is live on Robinhood Chain: \`${OMEGA.address}\`. **${omegaScamWarning()}**` : `\`$OMEGA\` **has not launched yet.** There is no sale and no airdrop. **${omegaScamWarning()}**`}

People who **lock \`$OMEGA\` on HoodLock** will share weekly rewards from OMEGA's fees once rewards start. Rewards
depend only on real fees: no fees, no rewards. There is no promised yield.
`,
  },
  {
    slug: 'security',
    title: 'Security checks',
    summary: 'See which apps can spend your tokens, remove them, and check an address before you pay.',
    icon: 'security',
    group: 'protect',
    open: { to: '/security', label: 'Open Security' },
    body: `
## App permissions

When you use an app (a swap, a game, a marketplace), you often allow it to **spend a token for you**. That permission
stays after you leave. If the app is hacked or was a scam, it can take that token from your wallet.

1. Open **Security** and press **Check**.
2. You see every app that can spend your tokens right now: the token, who can spend it, and how much
   (**All of it** is the risky one).
3. Press **Remove** next to any you don't use anymore and approve in your wallet. It costs only a small network fee.

> Remove anything you don't recognise. If you need an app again, it simply asks for permission again.

## Check an address

Paste an address before you send, and OMEGA compares it with the addresses you saved and the apps it knows:

- **Green:** it matches exactly.
- **Red, look-alike:** it starts and ends like a saved address but is different. **Don't send.**
- **No look-alike found:** still double-check it with the person you are paying.

Save the addresses you pay often (give each a name), so look-alikes are caught.
`,
  },
  {
    slug: 'privacy',
    title: 'Privacy',
    summary: 'What everyone can see on the chain, and how to keep your money more private.',
    icon: 'privacy',
    group: 'protect',
    body: `
## Everything on the chain is public

Robinhood Chain is a public blockchain. Anyone who knows your address can see:

- your balances,
- every payment you send and receive, with amounts and dates,
- which apps you use and which tokens you trade.

Your name is not on the chain, but once someone links your address to you (for example because you paid them), they
can see all of the above.

## Simple ways to stay more private

- **Use more than one address.** Keep savings in one wallet and everyday spending in another.
- **Don't post your address** next to your name on social media.
- **Be careful who you pay from your savings address.** Everyone you pay learns that address.
- **Your internet address (IP)** can be seen by the services an app talks to. Use a VPN if that matters to you.

## Private payments in OMEGA

OMEGA is building two tools for private payments. They are **not available in the app right now**.

| Tool | What it hides | What stays public |
| --- | --- | --- |
| **Private address** | That a payment is for you: each payment goes to a new one-time address only you can find. | The sender, the token and the amount. |
| **Privacy pool** | Which deposit is yours when you take money out to a new address. | How much goes in and out, and when. |

Privacy pools work like a big shared box: many people put money in, and later you take yours out to a fresh address.
Others can see money going in and out, but not which deposit was yours. Using round amounts and waiting a while
before taking money out makes you harder to spot.

> Private does not mean hidden from everyone. Amounts and timing can still give you away, and the address you deposit from is public.
`,
  },
  {
    slug: 'fees',
    title: 'Fees',
    summary: 'What OMEGA charges, what is free, and where the fees go.',
    icon: 'fees',
    group: 'know',
    ...(TRANSPARENCY_PAGE_OPEN ? { open: { to: '/transparency', label: 'See where fees go' } } : {}),
    body: `
## Free

Security checks, removing permissions (you pay the network fee), creating a vault, vault recovery, adding devices,
and ordinary sends have **no Omega fee**.

## Omega fees

| Action | Omega fee |
| --- | --- |
| Swap | 0.30% |
| Swap between two stablecoins | 0.10% |
| Bridge with Across, or the official bridge to Ethereum | 0.10% |
| Bridge with Relay | none for now |
| Lock on HoodLock through OMEGA | 0.10% of the locked amount |
| Take money out of a vault | 0.10% |

- Every fee is shown **before** you confirm, as its own line.
- No Omega fee can ever be above **1%**. That limit is built into the contract.
- A fee increase is announced at least 48 hours ahead.

## Costs that are not OMEGA's

- **Network fee (gas):** paid in ETH to the network, shown by your wallet.
- **Pool fee:** part of every swap price, goes to the pool's liquidity providers.
- **Bridge provider fee:** for Relay or Across, shown on each route.
- **HoodLock's own lock fee.**

## Where OMEGA's fees go

| Share | Goes to |
| --- | --- |
| 40% | Buying and burning \`$LOCK\` (HoodLock's token) |
| 50% | People who lock \`$OMEGA\` on HoodLock (once rewards start) |
| 10% | The team and running costs |
${TRANSPARENCY_PAGE_OPEN ? '\nYou can follow it live on [Transparency](/transparency).\n' : ''}`,
  },
  {
    slug: 'troubleshooting',
    title: 'Troubleshooting',
    summary: 'Common problems and what to do about them.',
    icon: 'help',
    group: 'know',
    body: `
## "Wrong network"

Your wallet is on another network. Press **Switch** and approve in your wallet. If that doesn't work, open your
wallet and choose Robinhood Chain yourself.

## "Not enough ETH for the network fee"

Every transaction needs a little ETH on Robinhood Chain. Add some by bridging ([Bridge](guide:bridge)) or ask someone
to send you a little.

## "You said no in your wallet"

The wallet request was closed or rejected. Nothing was sent. Try again and approve it.

## "More than your available balance"

The amount is bigger than what you have. Lower it, or press **Max**.

## "Network is slow or not answering"

Robinhood Chain's public connection is busy. Wait a moment and press **Try again**. Nothing you did is lost.

## A transaction seems stuck

Open **Activity**. Most transactions confirm within seconds. If it says **Sent**, it is on its way. **Don't send the
same thing again**: check the transaction link first.

## A bridge is taking long

Relay and Across usually take seconds to minutes. The official bridge to Ethereum takes **about 7 days**, and then
you must **claim** it. See [Bridge](guide:bridge).

## A token I received doesn't show

Tokens on another network don't show here. If it is on Robinhood Chain, search for it by its contract address in Swap
or Send. Be careful with tokens you didn't expect: unknown free tokens are often scams. Don't try to sell them on a
site they point you to.
`,
  },
  {
    slug: 'support',
    title: 'Official links and support',
    summary: 'The only official OMEGA addresses, and how to spot fakes.',
    icon: 'link',
    group: 'know',
    body: `
## Official links

| What | Address |
| --- | --- |
| Website | https://omegavault.tech |
| App | https://app.omegavault.tech |
| Docs | https://docs.omegavault.tech |
| X | https://x.com/OmegaVault_ |
| Telegram | https://t.me/omegavault |

Any other site, app, browser extension or token using the OMEGA name is **not official**. Search ads and social
posts can be fake too.

- **Browser extension and phone apps:** not released yet. Any "OMEGA extension" or app you can download today is fake.
- **\`$OMEGA\` token:** ${OMEGA ? `the official address is \`${OMEGA.address}\`, published on ${OMEGA_TOKEN_PAGE}. Every other token named OMEGA is a fake.` : `not launched yet. The official address will appear on ${OMEGA_TOKEN_PAGE} and in the app when it is.`}
- **Support:** the Telegram group above. Real support will never message you first.

## Common scams

- **Fake token sales and airdrops.** OMEGA runs no \`$OMEGA\` sale or airdrop.
- **"Support" in your messages.** Real support doesn't contact you first and never asks for your recovery phrase.
- **Look-alike websites.** Check the address bar: \`app.omegavault.tech\`.
- **"Your vault needs an upgrade, sign here."** Never sign something you didn't start.
- **Fake "security scan" sites** that ask you to connect and approve. Use [Security](/security) in this app instead.
`,
  },
];

export function guideBySlug(slug: string): Guide | undefined {
  return GUIDES.find((g) => g.slug === slug);
}

/** The ## headings of a guide, for "On this page". */
export function guideHeadings(g: Guide): { id: string; text: string }[] {
  return [...g.body.matchAll(/^##\s+(.+)$/gm)].map((m) => ({ text: m[1]!.replace(/[*`]/g, ''), id: m[1]!.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') }));
}

/** Plain text of a guide for search. */
export function guideText(g: Guide): string {
  return `${g.title} ${g.summary} ${g.body}`.replace(/[#*`|>[\]()_-]+/g, ' ').toLowerCase();
}
