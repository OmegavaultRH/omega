# Store listing: Chrome Web Store and Firefox Add-ons

Text to paste into the Chrome Web Store dashboard and the addons.mozilla.org (AMO) Developer Hub. Every claim here is
backed by the code in `apps/extension/src`; do not add claims the code does not support. Upload steps, the order of
the tabs and answers for reviewers: `store/submit.md`. Images: `store/assets/` (`node apps/extension/scripts/store-shots.mjs`).

Package: version 0.1.2 or later. Earlier packages download the privacy circuit programs at run time; from 0.1.2 they
ship inside the package (see "Remote code" below), so submit 0.1.2 or later only.

Links
- Website (homepage URL): https://omegavault.tech
- Support URL: https://docs.omegavault.tech/user/browser-extension
- Privacy policy URL: https://omegavault.tech/privacy-policy (its extension section lists every server and storage key
  below; `tests/legal/privacy-policy.test.ts` holds it against the code)

## Name

OMEGA

(5 characters. Chrome shows the manifest `name`; AMO prefills it from the manifest. Limit: 45 on Chrome, 50 on AMO.)

## Summary

Chrome ("Summary from package", read from the manifest `description`, max 132; not editable in the dashboard):

    Omega: checked wallet, transaction review and proof for Robinhood Chain.

(73 characters.)

AMO summary (max 250):

    A wallet for Robinhood Chain: swap, send, bridge and connect to sites, with every transaction checked in plain language before you sign. Keys stay encrypted on this computer.

(174 characters.)

## Description (Chrome "Description", AMO "Description"; plain text)

    OMEGA is a wallet for Robinhood Chain that checks every transaction before you sign it.

    It shows what your address holds and what it has approved, compares swap and bridge routes, and explains a transaction in plain language before anything is signed. Sign with OMEGA's built-in wallet, or keep using the wallet you already have.

    WHAT IT DOES
    - Balances: ETH, stablecoins and tokens for your wallet or any address you choose to watch. Every number shows where it came from and how recent it is.
    - Transaction check: amount, the least you receive, fees, route and expiry, with each finding marked as checked, best guess or unknown.
    - Approvals: see which apps can spend your tokens and remove a permission in one step.
    - Look-alike warnings: a warning when an address looks like one in your address book but is different, and when a token copies the name of a verified token.
    - Swap and send: swap tokens on Robinhood Chain through the Omega swap contract and send ETH or tokens. Each swap shows the price, the least you get and the Omega fee first. Spending permissions are for the exact amount only.
    - Bridge: the official bridge between Ethereum and Robinhood Chain, and faster routes from Across and Relay, side by side with time and cost.
    - Privacy pools: private sends and withdrawals on Robinhood Chain. Proofs are made on this computer.
    - Vaults: an Omega vault on Robinhood Chain moves money only when your own devices approve, with a device key kept encrypted on this computer.
    - Built-in wallet (optional): create a wallet with a 24-word recovery phrase, or import a phrase or private key. Keys are encrypted with your password on this computer and never leave it. The wallet locks after the time you choose and when the browser closes.
    - Sites you allow: on a site you add, OMEGA appears as "Omega" in the site's wallet list. Every connection, message and transaction from the site opens an OMEGA window, and nothing is signed until you approve it there. OMEGA never replaces other wallets.

    YOUR DATA
    - No account, no analytics, no tracking, no ads.
    - Your keys, recovery phrase and passwords never leave this computer.
    - To show blockchain data, the extension talks directly to public blockchain servers (Robinhood Chain, and PublicNode for Ethereum). Transactions you approve are sent to the same public servers. Bridge quotes come from Across and Relay, only when you compare routes.
    - Token pictures for verified tokens are built in. For other tokens, the extension may ask the OMEGA server for the picture the token's creator chose, sending only the token's contract address.
    - For a private send or withdrawal, the extension downloads the published proving keys from the OMEGA web app and, if you choose the relayer, sends the proof to the OMEGA relayer. The browser asks your permission first.
    - Full privacy policy: https://omegavault.tech/privacy-policy

    PERMISSIONS
    Storage, side panel and alarms at install. Access to a website is asked only when you add that site, after an explanation, and can be removed at any time.

    Turn on Settings, Show demo data to see every screen with example numbers, each marked DEMO.

Length check: about 3,100 characters (Chrome allows 16,000; AMO has no practical limit).

## Category

- Chrome Web Store: **Tools** (group Productivity). Alternative if a reviewer asks: Privacy & Security.
- AMO: **Privacy & Security** and **Other**. Tags: wallet, robinhood chain, ethereum, swap, bridge.
- Language: English. Mature content: no. AMO "requires payment, non-free services or software": no.

## Single purpose (Chrome, Privacy practices tab)

    OMEGA is a wallet for Robinhood Chain that lets the user check a transaction before signing it. It shows the user's balances and approvals, explains proposed transactions (swaps, sends, bridges, privacy pool and vault actions, and requests from sites the user allowed) in plain language, and signs only what the user approves in an OMEGA window. Every feature serves that purpose.

## Permission justifications (Chrome, Privacy practices tab, one box each)

`storage`

    Saves the user's settings, the address they chose to watch, their address book, the status of transactions they started, the sites they allowed, and, if they create them, their wallet and device key encrypted with their password. Everything stays on this computer; nothing is synced. While unlocked, keys are kept in session storage, which only the extension can read and which is cleared when the browser closes or the wallet locks.

`sidePanel`

    Lets the user keep OMEGA open beside a website while checking a transaction that site proposes. The panel opens only when the user clicks.

`alarms`

    Locks the wallet and the device key after the inactivity time the user chose, checks the status of transactions the user started (read-only), and removes expired requests. A Manifest V3 service worker cannot keep timers otherwise.

`scripting` (optional permission, requested at the first site the user adds)

    Requested only when the user adds a website, and only for that site. It registers two small scripts on that site so the site can find OMEGA in its wallet list (EIP-6963) and send it requests. Every connection, message and transaction request opens an OMEGA window for the user's approval. The scripts do not read page content and never replace other wallets. They are removed when the user removes the site.

Host permissions (optional, declared as `https://*/*` in `optional_host_permissions`; granted one origin at a time)

    Nothing is granted at install. When the user adds a site, the extension asks the browser for that one origin (https://<site>/*), after an explanation, and the browser shows its own prompt. The first time the user makes a private send or withdrawal, it asks the same way for https://app.omegavault.tech/* (to download the published proving keys) and https://relay.omegavault.tech/* (the relayer the user may choose). Access is never requested for all sites and can be removed at any time.

Chrome only, `externally_connectable` (not a permission box; mention in the reviewer note if asked)

    Only https://app.omegavault.tech can send messages to the extension, and only to read a transaction the user started (with a single-use token) and report its hash after the user's own wallet signed it on the website.

## Remote code (Chrome: "Are you using remote code?")

Answer: **No, I am not using remote code.**

Justification text, if a box is shown:

    All JavaScript and WebAssembly is in the package. The content security policy is "script-src 'self' 'wasm-unsafe-eval'": no eval, no new Function, no remote scripts. 'wasm-unsafe-eval' is needed to run the privacy prover's WebAssembly, which ships in the package (assets/ and privacy/circuits/*.wasm). For a private send or withdrawal the extension downloads proving keys (.zkey) and verification keys (.vkey.json) from https://app.omegavault.tech/privacy/keys/. These are data, not code: they are inputs to the bundled prover. The list of files with their sha256 is inside the package (privacy/keys-manifest.json, itself pinned by sha256 at build time), and every downloaded file is used only if its sha256 matches. The prover refuses to load any .wasm from the network.

Precise facts behind the answer (for questions):
- Bundled code: every `.js` file and the three circuit programs `privacy/circuits/{withdraw_main,withdraw_pq_main,ragequit_main}.<hash>.wasm`, copied at build time from `apps/web/public/privacy/keys/` and checked against the pinned list (`scripts/build.mjs`).
- Downloaded data: `withdraw_main.*.zkey` (76 MB), `withdraw_pq_main.*.zkey` (81 MB), `ragequit_main.*.zkey` (4 MB) and the three `.vkey.json` files, only when a proof is needed.
- Code: `src/ui/privacy/circuits.ts` (package-only wasm), `src/ui/privacy/setup.ts` (pinned key list), `packages/privacy/src/keys.ts` and `proverWorker.ts` (sha256 check before use). Browser test: `node apps/extension/e2e/proveSelfTest.mjs` fails if any `.wasm` is requested from the network.

## Data usage (Chrome, Privacy practices tab)

"What user data do you plan to collect from users now or in the future?" Tick only:

| Chrome category | Tick? | Why |
| --- | --- | --- |
| Personally identifiable information | No | No name, email, phone or account. |
| Health information | No | |
| Financial and payment information | **Yes** | Transactions the user approves are sent, signed, to public blockchain servers (RPCs), and the addresses and amounts the user asks about are sent to those servers and, for bridge quotes, to Across and Relay. This is the wallet's single purpose. Nothing is sent to the developer except a token contract address (for token pictures) and, if the user chooses the relayer, a private withdrawal's proof and public details, which are published on chain anyway. |
| Authentication information | No | Passwords, recovery phrase and keys never leave the computer; keys are stored only encrypted. |
| Personal communications | No | |
| Location | No | |
| Web history | No | No `tabs`, `history` or `webRequest` permission. |
| User activity | No | No analytics, no click or keystroke logging. The activity list stays on the computer. |
| Website content | No | On a site the user allowed, the extension receives only the requests that site sends to the wallet. It does not read pages. |

Certifications (tick all three):
- I do not sell or transfer user data to third parties, outside of the approved use cases.
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- I do not use or transfer user data to determine creditworthiness or for lending purposes.

## Firefox data collection (manifest `data_collection_permissions`)

The Firefox build declares `"required": ["financialAndPaymentInfo"]` (`scripts/build.mjs`, `GECKO_DATA`), matching the
Chrome answer above: Firefox counts data handled outside the add-on, including by third parties, and names
transactions under that category. Firefox shows it in the install prompt. No optional categories are declared, so the
extension never asks for more. Packages up to 0.1.1 declared `none`; 0.1.2 corrects that.

## Note for the reviewer (Chrome "Additional information" / AMO "Notes to reviewers")

    No account or login is needed.

    Quick look: install, then choose "Explore the demo" on the first screen. Every screen fills with example numbers marked DEMO, and nothing can be signed in demo mode.

    Wallet: choose "Create a new wallet" with any password of 10 or more characters. You may skip the backup quiz; a reminder stays until it is done. No funds are needed to see the flows.

    Site connection: open More, then Connected websites, add https://app.uniswap.org (or any https site), allow access in the browser prompt, open that site and choose "Omega" in its wallet list. The connection opens an OMEGA window; nothing is signed until you approve there.

    Network: blockchain reads and approved transactions go to the public RPC servers listed in the content security policy (Robinhood Chain, PublicNode for Ethereum). Bridge quotes go to Across (app.across.to) and Relay (api.relay.link) when the user compares routes. The developer's servers: api.omegavault.tech (token pictures; only the token contract address is sent), app.omegavault.tech (proving keys for privacy pools, data checked by sha256) and relay.omegavault.tech (optional relayer for private withdrawals). The last two need host access, which the extension asks for at the first private action.

    Remote code: none. The privacy prover's WebAssembly is in the package (privacy/circuits/). Only proving keys, which are data, are downloaded and each is checked against a sha256 list built into the package.

    Source and build: https://github.com/OmegavaultRH/omega, tag extension-v<version>. The build is deterministic; see apps/extension/README.md.
