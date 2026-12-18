# Chrome Web Store listing (submitted 2026-12-16)

Status: **submitted to the Chrome Web Store on 2026-12-16**. The extension stays "Coming soon"
until the listing is public. This copy follows the honesty rules in `docs/engineering-rules.md`: every claim below is backed by the code in `apps/extension/src`.
Do not add claims the code does not support.

Images: `store/images/` (release build first, then `node store/make-images.mjs`; demo state, Omega Glass look).
Privacy policy URL: **https://omegavault.tech/privacy-policy** (live on the marketing site; its host and storage
lists are tested against this extension's code in `tests/legal/privacy-policy.test.ts`).

## Store item name
OMEGA

## Summary (Chrome "short description", max 132 characters)
A wallet for Robinhood Chain: swap, send and connect to sites, with every transaction checked before you sign.

(110 characters.)

## Description (Chrome "detailed description", plain text)

OMEGA helps you look before you sign on Robinhood Chain.

It shows what an address holds and what it has approved, compares swap and bridge prices, and reads out a
transaction in plain language before it is signed. You can sign with OMEGA's optional built-in wallet, which signs
only what you approve in an OMEGA window, or keep using your own wallet.

WHAT IT DOES
- Watch an address you choose: ETH and stablecoin balances, HoodLock locks and token approvals. Every number shows
  where it came from and how fresh it is.
- Check a transaction before you sign: amount, minimum received, fees, route and expiry, with each finding marked
  as checked, best guess or unknown.
- Spot look-alike addresses: warns when an address looks like one in your address book but is not the same.
- Swap and send: swap any token on Robinhood Chain through the Omega swap contract, and send ETH or tokens. Every
  swap shows the price, the minimum you get and the Omega fee, and its transaction is checked before you sign.
  Spending permissions are for the exact amount only.
- Compare bridge routes from Robinhood Chain to Ethereum and other chains (official bridge to Ethereum; Across and
  Relay to the chains they support), with time and cost side by side.
- Review requests from websites you allow: a site you added can ask OMEGA to review a transaction. OMEGA shows the
  site's real address as the browser reports it.
- Built-in wallet (optional): create a wallet with a 24-word recovery phrase, or import a phrase or private key.
  Keys are encrypted with your password on this computer and never leave it. Every transaction, message signature and
  site connection opens an OMEGA window with the checks above, and nothing is signed until you approve it there. It
  locks after the inactivity time you choose and when the browser closes. Signs on Robinhood Chain, its testnet and
  Ethereum.
- Connect websites you allow: on a site you added, the wallet appears as "Omega" in the site's wallet list (EIP-6963).
  It never replaces other wallets.
- Keep a device key on this computer: a post-quantum signing key (ML-DSA-65), encrypted with your passphrase, with a
  recovery kit you can test. Vaults that use it are on Robinhood Chain; you create one on the Omega website.

WHAT IT DOES NOT DO
- It never signs or sends anything without your approval in an OMEGA window. If you prefer your own wallet, OMEGA
  opens the OMEGA web app and your wallet signs there.
- It cannot recover your wallet without your recovery phrase. Keep it offline; OMEGA never asks for it outside the
  import screen.
- It cannot see or block what other wallet extensions sign.
- It does not read the pages you visit.
- "No known risk found" does not mean "safe".

YOUR DATA
- No account, no analytics, no tracking, no ads.
- Everything is stored on this computer only. Your wallet, addresses and activity are never sent to OMEGA.
- Wallet keys are encrypted on this computer with your password and are never sent anywhere. Signed transactions you
  approve go to the network's public RPC.
- To show blockchain data, the extension talks directly to public blockchain servers (Robinhood Chain, and
  PublicNode for Ethereum) and, only when you compare bridge routes, to Across and Relay.
- Token pictures: logos of verified tokens are built into the extension. For other tokens, the extension may ask the
  OMEGA server (api.omegavault.tech) for the picture the token's creator chose. Only the token's contract address is
  sent, never your wallet address, and no cookies. The server re-encodes the picture, and it is shown marked "from
  the creator · not verified". Tokens that copy a verified token's name get a warning sign instead. The contract
  address is always shown next to the token.
- Full privacy policy: https://omegavault.tech/privacy-policy

PERMISSIONS
Storage, side panel and alarms at install. Access to a website is asked only when you add that site, after an
explanation, and can be removed at any time. The wallet option for websites exists only on sites you added.

Turn on Settings, Show demo data to see every screen filled with clearly marked example numbers.

## Category
Tools (Chrome Web Store category "Tools"; alternatives if the category set changes: "Developer Tools"). The optional
built-in wallet serves the same purpose (check, then sign what you approved).

## Language
English.

## Single purpose (Privacy practices tab, "single purpose description")
OMEGA helps users understand their Robinhood Chain account and check transactions before signing them: it shows
balances, approvals and quotes, reviews proposed transactions, and signs only what the user approved, with an optional
built-in wallet or the user's own wallet. All features serve that single purpose.

## Permission justifications (Privacy practices tab, one box per permission)

`storage`
Saves the user's settings, the address they chose to watch, their address book, the status of transactions they
started, the sites they allowed, their device key encrypted with their passphrase, and, if they create one, their
wallet's recovery phrase and keys encrypted with their password, on this computer only. Unlocked sessions are kept in
session storage and cleared when the browser closes or the extension locks.

`sidePanel`
Lets the user keep OMEGA open beside a website while checking a transaction that site proposes.

`alarms`
Locks the device key and the wallet after the inactivity time the user chose, checks the status of transactions the user started
(read-only), and removes expired review requests. A Manifest V3 service worker cannot keep timers otherwise.

`scripting` (optional permission)
Requested only when the user adds a website. Registers a small relay script on that one site only, so the site can
ask OMEGA to review a transaction and, if the user has a built-in wallet, offer it as "Omega" in the site's wallet
list. Every connection and signature request opens an OMEGA window for the user's approval. The script does not read
page content and never replaces other wallets. It is unregistered when the user removes the site.

Host permissions (optional, `https://*/*` declared as optional; granted one site at a time)
Requested for exactly one site when the user adds it, after an explanation; the browser shows its own prompt. Needed
for the relay script above. Never requested at install, never `<all_urls>`.

Remote code
No. All JavaScript is packaged in the extension. The content security policy is `script-src 'self'`; there is no
`eval`, no `new Function` and no remotely hosted script.

## Data usage (Privacy practices tab)

Does the extension collect or use any of these? Answer: **none of the categories**.

| Chrome category | Collected? | Why the answer is "no" |
| --- | --- | --- |
| Personally identifiable information | No | No name, email or account. |
| Health information | No | |
| Financial and payment information | No | Public blockchain balances are read from public RPCs and shown on screen; they are not collected by, or sent to, the developer. |
| Authentication information | No | The device key, the wallet's recovery phrase and keys, and the passwords never leave the computer; keys are stored only encrypted. |
| Personal communications | No | |
| Location | No | |
| Web history | No | No `tabs`, `history` or `webRequest` permission. |
| User activity | No | No analytics, no click or keystroke logging. The local activity log stays on the computer. |
| Website content | No | The relay script on an allowed site passes only the requests that site sends (a transaction to review, or a wallet request the user then approves or rejects). It does not read pages. |

Certifications (all three checked):
- I do not sell or transfer user data to third parties, outside of the approved use cases.
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- I do not use or transfer user data to determine creditworthiness or for lending purposes.

Note for the reviewer field: blockchain reads go from the user's browser directly to the public RPC endpoints listed
in the extension's CSP `connect-src` (Robinhood Chain RPCs, Ethereum/Sepolia PublicNode RPCs) and, for bridge route
comparison, to Across (app.across.to) and Relay (api.relay.link). Transactions the user approves in the built-in
wallet are sent signed to the same public RPCs. The only developer server the extension contacts is
api.omegavault.tech, for a token creator's picture when a token that is not on the built-in verified list is shown:
the request carries only that token's chain id and contract address (no wallet address, no cookies), and the answer
is a re-encoded PNG shown from a data: URL. Verified token logos are files inside the package (token-logos/).

## Test instructions for the reviewer
1. Install, then choose "Explore the demo" on the first screen. Every screen fills with example numbers marked DEMO.
2. Settings: turn off demo data, choose "Watch an address" and paste any public Robinhood Chain address to see live
   read-only data.
3. No login or test account is needed.
4. Wallet: create a wallet with any password of 10 or more characters (write down the test phrase or skip the backup;
   a warning stays until it is confirmed). Add a site in Sites, open it, choose "Omega" in its wallet list: each
   connection and signature opens an OMEGA window. Use an empty test wallet; no funds are needed to see the flows.
