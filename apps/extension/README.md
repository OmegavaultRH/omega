# @omega/extension — OMEGA for Chromium (MV3)

Status: **Live** as a direct download from the GitHub release `extension-v0.1.4` (Chrome and Firefox zips with SHA256SUMS);
Chrome Web Store and Firefox Add-ons: version 0.1.4 is the store package; listing text, images and the step-by-step
upload guide are in `store/` (`store/submit.md`). The optional built-in wallet
signs only what the user approved in an Omega window: sends (ETH and tokens), swaps through the Omega swap contract
(OmegaSwapRouter, exact-amount approvals), HoodLock actions and requests from sites the user allowed.

## E2E

```sh
node e2e/run.mjs                 # Chromium: the whole product (live 4663 reads; OMEGA_FORK_RPC=<anvil fork> to read from a fork)
node e2e/fork.mjs                # Chromium on an anvil fork of 4663: import a test key, swap ETH→USDG and USDG→ETH through
                                 # the Omega swap router, send ETH and USDG, $LOCK search, dApp connect + decoded approval, lock
node e2e/baseFork.mjs            # Chromium on an anvil fork of Base (8453) with the REAL deployed Omega contracts: choose
                                 # Base, Base balances, receive, swap ETH→USDC and USDC→ETH through the deployed swap
                                 # router (0.30% to the Base payments sink), send ETH and USDC; every gas limit ≤ 2^24
node e2e/firefox.mjs             # real Firefox (Marionette)
```

## Base (8453)

Choose **Base** in the network sheet (tap the account on Home) or in Settings. On Base the extension shows ETH, USDC and
WETH balances, receives, sends and swaps through Omega's swap contract on Base (`OmegaSwapRouter`
`0x8d8C…46C3`, Omega fee 0.30%, 0.10% between stablecoins; no plain Uniswap route), signed in the built-in wallet after
the usual review. Sends get a test run (eth_call), a gas estimate and Base's data fee before the review; the sign sheet's
maximum network fee includes the data fee (read from the GasPriceOracle), and the worker refuses to sign above it. No
Base transaction is signed with a gas limit above 2^24 (16,777,216). Websites and WalletConnect apps stay on Robinhood
Chain. A Base job can also be signed with "My other wallet" (the web app handoff) in builds that offer Base jobs: the
web app's `/handoff` page test-runs it from the reviewed sender and gives the wallet an explicit gas limit below 2^24;
the hash comes back for chain 8453 and the extension tracks it like any Base job. Bridge, vaults, privacy, HoodLock and permission checks say they are not
on Base and offer to switch back.

What a build offers comes from the capability matrix (`packages/domain/src/networks.ts`, client `extension`): dev and
e2e builds show Base; release builds show it once the extension's Base cells are `live` (they follow the extension's
own release state, like its Robinhood Chain cells). Code: `src/shared/baseNetwork.ts`, `src/shared/walletRpc.ts`
(gas cap, data fee), `src/background/wallet.ts` (`jobChains`), `src/ui/lib/networks.ts`; tests:
`src/test/base.test.ts`, `e2e/baseFork.mjs`.

Base RPC: the public `https://mainnet.base.org`, or a dedicated provider URL given at build time as
`OMEGA_EXT_BASE_RPC_URL` (or the web app's `VITE_OMEGA_BASE_RPC_URL`), from the environment or an untracked
`apps/extension/.env*` file. It is used only when it is https on `base-mainnet.g.alchemy.com` (`src/shared/csp.ts`
`baseRpcOverride`); the key is never committed.

## Install (unpacked)

```sh
pnpm install --prefer-offline
pnpm --filter @omega/extension build          # release flavour → dist/ + omega-extension-0.1.4.zip (+ .sha256)
pnpm --filter @omega/extension build:dev      # dev flavour: allows the localhost web-app handoff origin
```

Chrome → `chrome://extensions` → Developer mode → **Load unpacked** → `apps/extension/dist`. Chrome ≥ 116.

Firefox (≥ 140): see [Firefox](#firefox) below.

The zip is deterministic (fixed timestamps, sorted entries): two clean builds gave the same SHA-256
`87b6dc18…e34a`. `dist.SHA256SUMS` lists every file.

## Firefox

Same features, same code, a second build target. Built with `--browser firefox`:

```sh
pnpm --filter @omega/extension build:firefox     # → apps/extension/dist-firefox/ + omega-extension-firefox-0.1.4.zip (+ .sha256)
pnpm package:extension:firefox                   # same build, then `web-ext lint` on the exact zip; fails on any lint error
pnpm --filter @omega/extension e2e:firefox       # real Firefox, headless (below)
```

What differs from the Chromium build (everything is decided at build time; the Chromium output does not change):

| Area | Chromium | Firefox |
| --- | --- | --- |
| Background | `background.service_worker` (ES module) | `background.scripts` event page (same ES module bundle). The worker was already stateless, so nothing else changed. |
| Side view | `side_panel` + `sidePanel` permission | `sidebar_action` (no extra permission); "Open in sidebar" calls `sidebarAction.open()` inside the click |
| Add-on id | derived from the store key | fixed `omega@omegavault.tech` in `browser_specific_settings.gecko` (+ `strict_min_version` 140.0, `data_collection_permissions` required `financialAndPaymentInfo`) |
| Site access | per-site pattern `https://host:port/*` | per-site pattern without port (Firefox match patterns cannot carry one); the worker still checks the exact origin with port on every message |
| "Sign with my other wallet" (web-app handoff) | Live | **Not available in Firefox yet.** It needs `externally_connectable`, which Firefox does not have. The sign sheet says so and offers the Omega wallet. |
| `storage.session` | `setAccessLevel(TRUSTED_CONTEXTS)` | no `setAccessLevel`; Firefox never exposes `storage.session` to content scripts |
| CSP, `windows.create` approval popups, `scripting.registerContentScripts` (ISOLATED + MAIN world), EIP-6963, alarms, permissions | same | same |

Code: `scripts/build.mjs` (manifest branch, `__OMEGA_BROWSER__` define), `src/ui/lib/compat.ts` (sidebar, texts),
`src/shared/matchPattern.ts`, `src/background/app.ts` (`handoffAvailable` needs a handoff origin). Unit tests:
`src/test/firefoxCompat.test.ts`.

### Try it without signing (temporary add-on)

Firefox → `about:debugging#/runtime/this-firefox` → **Load Temporary Add-on…** → pick `apps/extension/dist-firefox/manifest.json`
(or the zip). It works in every Firefox edition, needs no signature and is removed when Firefox restarts.

### Firefox E2E (`e2e/firefox.mjs`)

Runs the installed Firefox (`/Applications/Firefox.app`, override with `OMEGA_FIREFOX_BIN`) headless with a throw-away
profile, driven over Marionette by a small built-in client (`e2e/marionette.mjs`, no extra dependency). Playwright is not
used here: neither its patched Firefox nor stock Firefox over WebDriver BiDi can open `moz-extension://` pages (Mozilla bug
1755014). The test profile sets `MOZ_REMOTE_ALLOW_SYSTEM_ACCESS=1` so Marionette may script extension pages; Marionette
listens on 127.0.0.1 only. Needs Foundry's `anvil` (local chain 31337).

Steps (14/14 on Firefox 162, 2026-12-15; `shots/firefox/e2e-results.json` and screenshots): install as a temporary
add-on, event page answers, Firefox manifest → onboarding → create wallet (24 words hidden until tapped) → backup quiz
(wrong word refused) → lock / unlock (wrong password refused, auto-lock alarm) → allow the dApp site (the run clicks
**Allow in Firefox's own permission prompt**; release permission flow, nothing pre-granted) → dApp finds "Omega" via
EIP-6963, `window.ethereum` untouched, connect in the approval window → `personal_sign` approved, signature recovers to
the account → `eth_sendTransaction` on local anvil shows the maximum fee and is **rejected** (nonce and block unchanged,
nothing broadcast) → same host on another port and an ungranted host get no wallet and no window → swap live quote →
review with every field → sign sheet shows the Firefox reason → HoodLock → bridge with route comparison → settings dark
and light → sidebar page → storage scan.

### Publishing on addons.mozilla.org (founder)

Release Firefox (and Beta) installs only add-ons **signed by Mozilla**. To ship:

1. Sign in at <https://addons.mozilla.org/developers/> with a Mozilla account and accept the Firefox Add-on Distribution
   Agreement. Free.
2. Pick a channel:
   - **Listed** (public page on addons.mozilla.org, users install and update from there). Automated checks first, a human
     review can follow, before or after it goes public. Needs listing details (summary, category, privacy policy, screenshots).
   - **Unlisted** (self-distribution, e.g. from omegavault.tech). Signed after the automated checks, usually within
     minutes; you host the signed `.xpi` yourself. Firefox will only update it automatically if the manifest gets a
     `browser_specific_settings.gecko.update_url` pointing to an HTTPS update manifest (not set today).
3. Upload `omega-extension-firefox-<version>.zip` in the Developer Hub, or from the command line with API keys from
   Developer Hub → Tools → Manage API Keys:
   `pnpm --filter @omega/extension exec web-ext sign --channel=unlisted --source-dir dist-firefox --api-key=$AMO_JWT_ISSUER --api-secret=$AMO_JWT_SECRET`
   (run `pnpm package:extension:firefox` first so `dist-firefox/` is the release build)
   (`--channel=listed` for AMO; a first listed submission also needs `--amo-metadata <json>`). Keep the keys secret.
4. **Source code.** The package is bundled and minified (Vite), so Mozilla's policy requires the readable source and build
   steps with each version: upload a source archive (in the Developer Hub, or `--upload-source-code <archive>`), with
   these steps: `pnpm install` at the repo root, then `pnpm --filter @omega/extension build:firefox`. The build is
   deterministic, so a reviewer gets the same files. Exact archive command and reviewer notes: `store/submit.md`.
5. The add-on id `omega@omegavault.tech` becomes permanent with the first signed upload, and each upload needs a new
   `version` in `apps/extension/package.json`.
6. Linter: `pnpm package:extension:firefox` runs the same linter AMO runs. Today: 0 errors, 5 warnings, all expected:
   `data_collection_permissions` is newer than the Firefox-for-Android version implied by `strict_min_version` (we do not
   target Android); two `innerHTML` uses inside React DOM; `Function("")` in zod's feature probe, in two bundles (blocked
   by our CSP; zod falls back).

Without signing, users of release Firefox can only load it temporarily (above). Developer Edition, Nightly and ESR can
install unsigned builds after setting `xpinstall.signatures.required` to `false` in `about:config`; do not ask users to.

## What it does

| Surface | Maturity |
| --- | --- |
| Watch an address (EIP-55 checked): ETH, $OMEGA, USDG and WETH balances with source and age | Live |
| Swap quotes: Uniswap v3 QuoterV2 on 4663, min received, fees, price impact, expiry countdown, verified-token list | Live |
| Transaction review (`TxReview`): every field, re-review on material change, stale-quote block, reject | Live |
| Built-in wallet: 24-word BIP-39 phrase (m/44'/60'/0'/0/i, multiple accounts), import phrase or private key, encrypted at rest (Argon2id + AES-256-GCM), backup quiz, auto-lock | Live |
| Signing: built-in wallet (reviewed job only, binding maximum network fee) **or** job handed to the Omega web app with a single-use token so your own wallet signs there | Live |
| Site wallet: EIP-6963 "Omega" on sites you add; every connection / transaction / message opens an approval window | Live |
| WalletConnect v2: pair an app on another device by link or QR image; its connection, messages, typed data and transactions open the same approval window; session list and disconnect | Coming soon (needs the project id; Live in builds that have one) |
| Job tracking: idempotent jobs, read-only receipt polling by alarm, survives popup close and worker restart | Live |
| Bridge: canonical ArbSys withdrawal job with challenge-period recovery steps; Across and Relay route comparison to the partner destinations (`PARTNER_DESTINATIONS`) for ETH, WETH and USDG (exact-amount approval first), each deposit checked before signing | Live |
| Privacy: private address (stealth keys from the wallet, spending key never leaves the worker), privacy pool deposit / withdraw, private send and receive codes, shielded swap, private bridge-out, emergency exit. PLONK proofs are made in the extension (`'wasm-unsafe-eval'` only; the circuit wasm ships in the package under `privacy/circuits/`, and only the proving keys, which are data, are downloaded, each pinned by sha256 at build time; one curve thread). Browser tests: `e2e/proveSelfTest.mjs`, `e2e/privacyFork.mjs` (deposit and emergency exit on a Robinhood Chain fork) | Live |
| Security center: allowance scan (source + block), revoke job, decoded calls (confirmed vs heuristic), sites, activity log | Live |
| Site review provider: EIP-6963 "Omega (review only)" on sites you add (when no built-in wallet exists) | Live |
| Device key: ML-DSA-65 in an OMGK container, unlock, auto-lock, self-test, typed wipe. Signs only typed vault actions (`vault.signAction`) and possession proofs (`vault.signPossession`), never arbitrary bytes | Live |
| Vault backup: 24 words (the wallet's own or new ones, 3 typed back), no file; recovery with the words; new backup words. Older vaults keep their recovery kit file | Live |
| Rewards & proof: HoodLock locks for the watched address; the official $OMEGA (full address with copy, verified logo, Pons and explorer links, Buy $OMEGA through Omega's swap); weekly rewards wording from the shared economics state | Live |
| $OMEGA in the wallet: official $OMEGA in the balances and token picker by address (`packages/domain/src/omegaToken.ts`); any other token that calls itself OMEGA gets the shared scam warning in the picker, the swap check and approval windows | Live |
| Vaults (Robinhood Chain): create through the factory, put ETH / USDG / WETH in, take money out (device-signed TRANSFER, plus the Omega fee step), link a device by code, remove a device. Fork test: `e2e/vaultFork.mjs` | Live |
| Demo mode: isolated synthetic fixtures, every block stamped DEMO, nothing can be authorized | Demo |

## Permissions (and why)

Install: `storage`, `sidePanel`, `alarms`. Nothing else. No host permissions.
Optional: `scripting` and `https://<site>/*`, requested one site at a time from **Sites**, after an explanation page,
and removed on revoke (the last revoke also removes `scripting`). RPC reads need no host permission: the Robinhood Chain
RPCs answer with `access-control-allow-origin: *`, and `connect-src` allows only the hosts in `src/shared/csp.ts`
(RPCs, Across, Relay, `https://api.omegavault.tech` for creator token pictures, and `https://app.omegavault.tech` /
`https://relay.omegavault.tech` for the privacy proving keys and relayer; the first private action asks for host access to
exactly those two).
Full table: `store/permissions.md`.

CSP (extension pages): `script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; img-src 'self' data:; connect-src 'self' <RPCs, partner APIs, Omega API>`.

## Token pictures

Every token picture is the shared `TokenIcon` from `@omega/tokens` (`src/ui/tokens.tsx`; the provider wraps every page
in `src/ui/entries/mount.tsx`):

- **Verified logos** ship inside the extension: the build emits `packages/tokens/logos` into `dist/token-logos/`
  (content-addressed, sha256-pinned; `src/test/tokenLogos.test.ts` checks the build output). Same origin, no
  third-party request.
- **Other tokens** may show the picture their creator chose, but only through the Omega server
  (`GET https://api.omegavault.tech/v1/token-logo/:chain/:address`; token address only, no wallet address, no cookies).
  The server re-encodes it; the page shows it from a `data:` URL with an amber mark and the tag "from the creator · not
  verified".
- **Look-alikes** (a name or symbol that copies a verified token, a well-known asset or $OMEGA) get a warning sign
  and "looks like X · picture hidden"; their picture is never shown.
- Everything else gets an identicon made from the address. The contract address is always printed next to the token.

Dev/e2e builds can point creator pictures at a local server with `OMEGA_API_URL` (added to `connect-src` in dev only).

## Architecture

```
popup.html / sidepanel.html / dashboard.html / onboarding.html  (React 19 + @omega/design)
      │  chrome.runtime.sendMessage({v:1,id,type,payload})            ▲ chrome.storage.onChanged
      ▼                                                                │
background.js (MV3 service worker, stateless-resumable) ── BackgroundApp(env)
      ├─ sender classification → rate limit → zod parse → request ledger (storage.session) → handler
      ├─ VaultSession (OMGK container in local; seed re-wrapped under a session key in storage.session)
      ├─ JobStore (@omega/domain lifecycle; idempotency keys; single-use handoff tokens; read-only receipt polling)
      ├─ Grants (optional permissions + registerContentScripts per origin)
      └─ alarms: omega.autolock · omega.poll (30 s while jobs are pending) · omega.prune (30 min)
content.js (ISOLATED, granted origins, top frame) ⇄ inpage.js (MAIN: EIP-6963 announce, review only)
Omega web app /handoff ── chrome.runtime.sendMessage(extId, handoff.*) ── externally_connectable (one origin)
```

- Everything the worker knows is in storage; a restarted worker builds a new `BackgroundApp` over the same storages.
  The E2E stops the worker through CDP (`ServiceWorker.stopAllWorkers`) and checks in-memory state is gone but the
  pending job, the request ledger and the alarms continue.
- `src/platform/ext.ts` is the injectable environment; unit tests run the real `BackgroundApp` on in-memory storage.
- UI screens other than Home/Onboarding are lazy chunks, prefetched when the browser is idle.
- Surfaces: the popup (380×600) and side panel show one column (header, Core, balance rows, primary action, quick
  strip). The full page (`dashboard.html`) is a workspace: section rail · Core + balances column · the active task
  at full width (swap, review, security, …) · a right column with jobs in transit, site requests and the proof tape.
- Swap assets are picked with the design system `AssetPicker` (monogram, verification badge, contract address,
  balance) in a sheet, from the chain registry only.

### Message schema (`src/shared/messages.ts`)

Envelope (strict): `{ v: 1, id: /^[A-Za-z0-9_-]{8,64}$/, type, payload }`, ≤ 64 KiB serialized. Parse order:
size → version → envelope → known type → allowed on this channel → payload schema. Errors:
`too_large | bad_version | bad_envelope | unknown_type | forbidden | bad_payload | forbidden_sender | rate_limited |
in_progress | locked | bad_passphrase | weak_kdf | not_found | conflict | expired | unavailable | internal`.

| Channel | Who | Types |
| --- | --- | --- |
| internal | `sender.id === runtime.id` and an extension page URL | `state.get`, `onboarding.complete`, `demo.set`, `watch.set/clear`, `chain.select`, `vault.create/unlock/reencrypt/lock/touch/selfTest/wipe`, `recovery.recordKit/recordVerified`, `jobs.list/create/event/handoff/dismiss`, `permissions.list/grant/revoke`, `review.get/decide`, `settings.update`, `missions.mark`, `diagnostics.preview`, `audit.list`, `addressBook.list/add/remove` (local only; `add` needs `confirmed: true`) |
| content | granted origin, `frameId 0`, has `tab.id`; origin from `sender`, never from payload | `dapp.hello`, `dapp.review` |
| external | the configured web-app origin | `handoff.get`, `handoff.report`, `handoff.reject` (32-hex single-use token) |

There is no "sign" message. Mutating requests go through the request ledger: a repeated `id` returns the stored
response and never runs twice (passphrase-bearing responses are stored without data).

## Tests (run)

```sh
npx vitest run apps/extension          # from the repo root
node apps/extension/e2e/run.mjs        # builds the e2e flavour, runs the real extension in Chromium
```

- Unit: **34 passed** in 6 files — message validation (spoofed sender, wrong origin, iframe, oversized, unknown type,
  wrong channel, rate limit), dedupe/no re-submit across a simulated worker restart, lock timers, permission
  grant/revoke, storage never holding plaintext secrets, phishing heuristics.
- E2E (Playwright 1.65.2, Chromium headless new mode, real unpacked extension): **24/24 steps passed, 0 page errors**
  (`shots/e2e-results.json`). Includes a live QuoterV2 quote and live balances/locks on chain 4663, review → handoff
  to a local stand-in for the web app (synthetic hash, never broadcast), worker kill and resume, ledger replay after
  restart, vault create/unlock/self-test, recovery kit create + verify, site grant, EIP-6963 review from a dApp,
  ungranted origin gets nothing, reduced motion, lock, storage scan in the real browser.
- The E2E build (`OMEGA_E2E=1`, dev only) pre-grants `http://127.0.0.1/*` + `scripting`, because Playwright cannot
  click Chrome's permission bubble. The release manifest never contains it (see the release manifest check above).

## Measured performance (2026-12-14, Apple Silicon, headless Chromium)

`omega:interactive` is marked after the first state snapshot renders (time from navigation start).

| Measure | Result |
| --- | --- |
| Popup, first open on a fresh profile | 58 ms |
| Popup, worker stopped first ("cold", 3 runs) | 75 / 57 / 59 ms (median 59) |
| Popup, warm (7 runs) | median 29 ms (23–42) |
| Device key create (Argon2id 64 MiB + ML-DSA keygen + self-test) | 315 ms |
| Unlock | 349 ms |
| Recovery kit (Argon2id 256 MiB) | 1.86 s |
| Bundle | dist 1.4 MB; initial JS ≈ 785 kB (shared 471 kB + app 314 kB, uncompressed); lazy screens 7–33 kB each |

## Screenshots

Redesign ("Omega Glass", `packages/design/GLASS.md`): every screen in light and dark, popup (380×600), side panel
(420×860) and full page, in `shots/redesign/` (`node e2e/shots-redesign.mjs`).

`shots/` (from the E2E run): onboarding (01–03), demo + risk (04–05), command palette (06), watch (07–08),
swap quote (09), review (10), handoff stub (11), activity pending (12), privacy (13), HoodLock proof (14),
reduced motion (15), vault setup / unlocked (16–17), recovery (18), site grant (19–20), site review risk (21),
settings lock (22), side panel (23), dashboard workspace (24, 24b), onboarding tab (25), asset picker (09b), and `omega-navigation.webm`.

## Honest limits

- The built-in wallet is a software hot wallet: keys are encrypted at rest and decrypted only in the worker while
  unlocked.
- "My other wallet" signing uses the Omega web app `/handoff` page; a release build without `OMEGA_WEB_APP_URL` has no
  `externally_connectable` and hides that option (the built-in wallet still signs).
- WalletConnect v2 (wallet side) is built only with a project id: `VITE_WALLETCONNECT_PROJECT_ID` (or
  `OMEGA_WC_PROJECT_ID`), 32 hex, in the environment or `apps/extension/.env*`. Without one (today's release) the
  screen says "Coming soon", no WalletConnect code is bundled and the relay is not in `connect-src`.
- Vaults are Live on Robinhood Chain and are created on the Omega website; in the extension the device key authorizes
  nothing on chain yet, and pairing is launching soon, with vaults in the extension.
- The site provider cannot see or block other wallets; it reviews only what a site sends to it.
- Software key storage is not an enclave; malware on an unlocked machine can read the session.
- Live data depends on the public RPC; failures show as unknown/stale, never 0.
- Chromium and Firefox tested (Firefox: section above; Mozilla signing is the next step). Firefox has no web-app handoff ("sign with my other wallet"). Safari: assessment in `store/other-browsers.md`, no support claimed.
