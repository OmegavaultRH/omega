# Omega Wallet: the mobile app (iOS + Android)

Status: **Coming soon** (store release). Connecting another wallet app (WalletConnect) is not available in the phone app; WalletConnect is live only in the web app. The app is written and type-checks. The JS bundles compile to Hermes bytecode for both platforms (`npx expo export`, checked 2026-12-17). Sends and swaps are signed on the phone; swaps go through the Omega swap contract (OmegaSwapRouter) with the same shared builder and calldata check as the extension (`src/lib/omegaRouterSwap.ts`).

Native builds: the manual workflow `.github/workflows/mobile-build.yml` (Actions → Mobile build) builds the Android APK/AAB and iOS simulator/device builds without any secrets.

Native binaries come from that workflow; on-device testing and store publishing come with the store release. The local build host has no Xcode or Android SDK, so it builds the JS bundles only.

Standalone Expo project: Expo SDK 58.1.4, React Native 0.88.2, React 19.3, expo-router with typed routes, TypeScript 6.0 (the version Expo SDK 58 expects; `npx expo install --check` is clean). npm with its own `package-lock.json`; it is not part of the pnpm workspace (D-002). Shared logic comes from `packages/*` through Metro.

## Run

```sh
cd apps/mobile
npm install                 # one install, ~640 MB node_modules
npm run typecheck           # tsc --noEmit
npm test                    # vitest: store config (ids, icons, EAS, link switch), store build (hidden token promotion and teasers, availability override, privacy policy link, app name), deep links, pairing, clipboard, lock timer, job store, redaction, crypto runtime, bridge routes (Relay fee contract), official bridge (plans equal the extension's calls, transfer record pending → waiting period → ready → claimed, persistence), HoodLock plans, swap comparison, sends (Omega send contract), stealth, receive codes, vault (create, activate, withdraw, recovery, backup words), first run (every link opens a screen, no store-build link to a hidden route, onboarding → wallet → Home → vault → Settings reachable, a way back on every screen)
OMEGA_MOBILE_FORK=1 npx vitest run test/vaultPhone.fork.test.ts
                            # opt-in fork test (Foundry's anvil, local fork of 4663 pinned to a recent block): wallet from 24 words,
                            # device key, vault set-up with new words, Activate, deposit, withdraw (fee out of the amount), approve and
                            # remove a device, recovery with the typed words (cancelled once by the linked phone, then finished);
                            # then a vault on the wallet's own words (wait None). OMEGA_FORK_UPSTREAM picks a private RPC to fork
                            # from (never committed), else the public RPC, throttled
OMEGA_MOBILE_FORK=1 npx vitest run test/officialBridge.fork.test.ts
                            # opt-in fork test of the official bridge (anvil forks of 4663 and of Ethereum): the phone wallet
                            # withdraws ETH through the live Omega official-bridge contract (its ArbSys call pointed at a stand-in,
                            # anvil keeps 0x64 for itself), deposits ETH on chain 1 through the live Omega Ethereum contract, then
                            # claims the withdrawal on the Ethereum fork (proof root written into the live Outbox on the fork)
OMEGA_MOBILE_FORK=1 npx vitest run test/privacyPhone.fork.test.ts
                            # opt-in fork test of the privacy pools (same fork set-up, port 8823): ETH deposit and emergency exit
                            # with a proof made through the phone prover path, private withdrawal with change, Quantum Privacy
                            # Pool deposit and exit
npm run build:prover        # rebuild src/privacy/proverPage.generated.ts after changing the prover page or snarkjs
npm run export:ios          # Hermes bytecode bundle → dist-ios/
npm run export:android      # Hermes bytecode bundle → dist-android/
npm run export:web          # web PREVIEW only → dist-web/
node scripts/shots.mjs      # screenshots of the web preview → shots/  (needs Playwright's Chromium)
```

`npx expo start` works with a development build (below). Expo Go is not supported: the app needs `expo-secure-store`
options, fonts and permissions that are configured at build time.

## App identity

| | |
| --- | --- |
| Store name | **Omega Wallet** (App Store and Google Play) |
| iOS bundle id / Android package | `tech.omegavault.app` (both; it cannot change after the first upload) |
| Version | `1.0.0`, iOS build `1`, Android versionCode `1` (`app.json`) |
| URL scheme | `omega://` (allowlisted routes only, `src/lib/deeplink.ts`) |
| Icons | `assets/icon.png` (1024×1024, no alpha), `assets/adaptive-icon*.png`, `assets/splash-icon*.png`. Regenerate with `node scripts/gen-app-icons.mjs`; they are drawn from the official mark in `packages/design/src/glass/mark.ts`. |

`test/storeConfig.test.ts` checks the ids, the icon formats, the EAS profiles (no secrets) and the link switch below.

## Build a binary (needs a Mac with Xcode, or the Android SDK, or EAS)

```sh
npx expo prebuild                       # generates ios/ and android/ (git-ignored)
npx expo run:ios --device               # local dev client on a physical iPhone (Xcode version per Expo SDK 58 docs)
npx expo run:android --device           # local dev client on a physical Android phone (Android SDK + JDK per Expo SDK 58 docs)
```

Or the manual GitHub workflow (`.github/workflows/mobile-build.yml`), or EAS with `eas.json`:

| Profile | What you get | Command |
| --- | --- | --- |
| `development` | Dev client (`expo-dev-client`), internal install: Android APK, iOS ad hoc for registered iPhones | `npx eas-cli build --profile development --platform ios\|android` |
| `development-simulator` | Same, as an iOS Simulator build | `npx eas-cli build --profile development-simulator --platform ios` |
| `preview` | Release build for testers: Android APK, iOS ad hoc | `npx eas-cli build --profile preview --platform ios\|android` |
| `production` | Store build: Android AAB, iOS App Store; build number raised automatically (`autoIncrement`, remote version source) | `npx eas-cli build --profile production --platform ios\|android` |

Then `npx eas-cli submit --profile production --platform ios|android`. The dev launcher is compiled out of release
builds and its Info.plist keys are removed by its own Release build phase.

### What the founder fills in (never in the repo)

1. **Expo account**: create an organization on expo.dev, then `cd apps/mobile && npx eas-cli init`. This writes
   `extra.eas.projectId` and `owner` into `app.json`: commit that change (they are ids, not secrets).
2. **Version numbers**: `appVersionSource` is `remote`, so EAS keeps the build counters. Before the first EAS store build
   run `npx eas-cli build:version:set` for each platform (start at 1). Upload to a store from one pipeline only (EAS or
   the GitHub workflow), or the build numbers collide.
3. **Apple**: Apple Developer Program enrolled **as an organization** (crypto wallets, App Review 3.1.5). Register the
   bundle id `tech.omegavault.app`, create the App Store Connect app "Omega Wallet" (SKU e.g. `omega-wallet-ios`). On the
   first `eas build`/`eas submit` EAS asks for the Apple login and manages certificates and profiles. For non-interactive
   submits, add `ascAppId` (App Store Connect → App Information → Apple ID) and `appleTeamId` to `submit.production.ios`
   in `eas.json`; both are ids, not secrets.
4. **Google Play**: create the app "Omega Wallet" in Play Console with package `tech.omegavault.app`. Create a Google Cloud
   service account with Play Console access ("Release" permissions), download its JSON key to
   `apps/mobile/.secrets/play-service-account.json` (git-ignored; never commit it). The first AAB must be uploaded by hand
   once (Play rule); after that `eas submit` uploads to the internal track as a draft.
5. **Store text and answers**: `store/metadata.md`, `store/privacy-label.md`, `store/review-checklist.md`.

### Universal links / app links (off in 1.0.0)

The app accepts `https://<host>/app/<route>` only for hosts in `VERIFIED_LINK_HOSTS` (`src/lib/deeplink.ts`, empty).
The site files are ready with placeholders:

- `apps/web/public/.well-known/apple-app-site-association` and `assetlinks.json` (app.omegavault.tech)
- `apps/marketing/public/.well-known/…` (omegavault.tech)
- `infra/vercel/omega-app/vercel.json` and `infra/vercel/omega/vercel.json` serve both as `application/json`. Files that
  exist are served before the web app's SPA rewrite, so the rewrite does not swallow them.

Switch on all at once, in one change:

1. Replace `APPLE_TEAM_ID_NOT_SET` with the Apple Team ID (developer.apple.com → Membership) in both AASA files.
2. Replace `PLAY_APP_SIGNING_SHA256_NOT_SET` with the **app signing** key SHA-256 from Play Console → Test and release →
   App integrity (not the upload key) in both `assetlinks.json` files.
3. `app.json`: `ios.associatedDomains` → `["applinks:app.omegavault.tech", "applinks:omegavault.tech"]`, and an
   `android.intentFilters` entry with `"autoVerify": true`, action `VIEW`, categories `BROWSABLE` and `DEFAULT`, data
   `{ "scheme": "https", "host": "<host>", "pathPrefix": "/app/" }` for each host.
4. `src/lib/deeplink.ts`: `VERIFIED_LINK_HOSTS = ['app.omegavault.tech', 'omegavault.tech']`, and extend the link tests.
5. Deploy the sites, check `curl -sI https://app.omegavault.tech/.well-known/apple-app-site-association` shows
   `content-type: application/json`, then build. `test/storeConfig.test.ts` fails while only part of this is done.

## Shared packages (Metro)

`metro.config.js`:
- watches `../../packages`;
- aliases `@omega/domain`, `chain`, `crypto` and `security` to their `src`;
- from `@omega/design`, allows **only** `/tokens`, `/geometry`, `/core` and `/brand-svg`. Any other design import fails the build.

It also:
- blocks `packages/*/node_modules` and `*.test.ts`;
- fails the build on a `node:` import from a shared package;
- resolves the packages' bare imports (viem, zod, @noble/*) from this app's `node_modules`.

A scan of the RN import path found no Node-only imports (only the packages' tests use `node:fs`/`node:crypto`).

## Omega Glass (design)

The app follows the shared Omega Glass spec (`packages/design/GLASS.md`, tokens in `packages/design/src/glass/tokens.ts`).
`theme/glass.ts` maps those tokens to React Native (colours and CSS shadows pass through; blur radii → expo-blur intensity;
cubic-bezier curves → `Easing.bezier`; type → the system face + a monospace face for data). Nothing is hand-tuned in the app:
`test/glassTheme.test.ts` checks the mapping and WCAG contrast of every text role on the most transparent glass.

- White by default, dark on request or with the system (Settings → Appearance: Auto / Light / Dark).
- Backdrop: page colour, three soft light pools, a fine dot grid and the official block Ω as a near-invisible watermark
  that drifts over 60 s. Glass layers blur it (iOS: UIVisualEffectView via expo-blur; Android: expo-blur's Dimezis method
  targeting the backdrop; web preview: CSS `backdrop-filter`).
- Motion (React Native Animated, native driver): the Ω assembles block by block (onboarding, unlock, Home), list items rise
  in, the tab pill glides, live chain states pulse. Everything is skipped with Reduce Motion or Motion off.
- Five tabs: Home, Swap, Send (send/receive), Privacy, More. Reviews open in bottom sheets; every flow has empty, loading
  and error states. Haptics (expo-haptics) on taps; a success tap only after on-chain confirmation.
- Screenshots of the web preview, light and dark: `node scripts/shots-glass.mjs` → `shots/glass/`.

## Built-in wallet

Same design as the extension's built-in wallet, adapted to the phone (`src/wallet/`):

- Create (24 or 12 words, `@scure/bip39`) or import (phrase with checksum, or a raw key). Accounts at m/44'/60'/0'/0/i (`@scure/bip32`).
- Encryption at rest: the secrets are sealed with XChaCha20-Poly1305 under a random 32-byte data key; the data key is wrapped
  under Argon2id(password) (19 MiB, t=2, the mobile floor also used for the device key). The header is authenticated.
  The sealed record lives in expo-secure-store (iOS Keychain / Android Keystore, this device only, no backup).
- Face ID / fingerprint (expo-local-authentication present): optional second slot that stores the data key with
  `requireAuthentication`, so the OS releases it only after a biometric check. The password always works.
- Secrets are decrypted only for one operation (one signature, one reveal) and dropped. Every open re-derives the stored
  addresses and refuses to sign on a mismatch. Screenshots are blocked on phrase screens.
- Signing: prepare (nonce, gas, EIP-1559 fees) → simulate at the latest block → review sheet → hold to sign → broadcast to
  the official RPC (chain id checked) → live status until the receipt; a job in Activity follows each step.
- Backup: words shown on demand, then a three-word check. Remove needs the backup acknowledgement and typing REMOVE.
- Web preview: no secure storage, so the wallet is memory-only and gone on reload.

## What is real, what is not

### Store build switches

`src/lib/storeBuild.ts` is the one place that says what the App Store / Google Play build leaves out, checked by
`test/storeBuild.test.ts`:

- `STORE_BUILD_HIDES_TOKEN_PROMOTION`: no "Buy $OMEGA" button, no Pons link, no earnings or fee-share text, no $OMEGA
  prefilled in HoodLock (Apple 3.1.5(iv), Play blockchain content).
- `STORE_BUILD_HIDES_UNFINISHED`: no "Coming soon" buttons or tabs (Apple 2.1): Private send, private receive
  code, WalletConnect, notifications and demo-only approve buttons.
- `STORE_BUILD_READY_ON_PHONE`: features built and tested in this app (phone wallet sends and swaps, vault, recovery,
  pairing, partner bridges, the official bridge, HoodLock, stealth addresses, privacy pools and Quantum Privacy Pools) show as available, although the shared registry keeps
  `mobile-wallet-send` at "Coming soon" for the website and extension until the app is in the stores. Each entry names
  its screen and test.
- `PRIVACY_POLICY_URL`, `TERMS_URL`: linked from Settings and the onboarding footer (Apple 5.1.1(i)).


| Area | State |
| --- | --- |
| Home | Glass hero with the balance (tabular, hide toggle), vault and wallet split, live chain head (block number polled every 4 s), quick actions, the honest status line with its next step, assets read at one block (ETH, USDG, WETH), shortcuts with registry availability, recent activity. States: welcome (no wallet), demo, own wallet, watched address, loading, error (never shown as zero), risk. |
| Watch address | **Live**: balance, HoodLock locks and approvals via `@omega/chain` on 4663. EIP-55 checks. Failed reads show `unknown`, never 0. |
| Device key | **Live** in the store build: ML-DSA-65 created on the phone, sealed in an OMGK container, wrapped and stored with expo-secure-store (biometrics optional). Unlock and lock timers. |
| Vault backup | **Live**: 24 words, either the wallet's own words or 24 new words, checked before the vault is set up (shared `@omega/security` code). Older vaults may still use a recovery kit file. |
| Vault creation | **Live**: set-up signs both proofs on the phone and keeps them; one tap on "Activate vault" sends the `createVault` call from the built-in wallet after a read-back and a test run (no Omega fee). A recovery wait of None is offered only on `vaultFactoryV2`; any known factory counts as genuine. |
| Vault withdraw | **Live** (Your vault): signed by this phone's key, sent by the built-in wallet after the shared review. The Omega fee comes out of the amount typed (a second signed transfer), so Max works. |
| Vault recovery | **Live**: start a recovery with the 24 words on a new phone, countdown on Your vault, cancel from a linked phone, finish after the wait; "New backup words" replaces the backup (the old words stop working). |
| Vault deposit | Put ETH in by sending it to the vault address from any wallet. The demo deposit and demo vault send are labeled demo and send nothing. |
| Pairing | **Live**: QR offer, proof of possession, matching 6-digit code on both screens, expiry countdown, single-use session, animated response frames, camera on both sides. A linked phone approves and removes devices after the same review. |
| Approvals | Scan of spending permissions. Revoke builds `approve(spender, 0)` / `setApprovalForAll(false)` and signs it with the built-in wallet after a review. |
| Swap | Live read-only quote (Uniswap v3 QuoterV2 on 4663): min received, fees, expiry. Compared with Uniswap v4, KyberSwap and ParaSwap, which are **quotes only** (never prepared for signing). The built-in wallet signs the swap through the Omega swap contract (`OmegaSwapRouter`, `src/lib/omegaRouterSwap.ts`; exact-amount approval first when paying with a token); "Continue on the Omega website" stays as a second option. |
| Bridge | Canonical vs Across vs Relay compared (amount received, fee, time, trust model). A partner deposit is built (Across) or accepted (Relay) and decoded and checked against the request; one failed check blocks the hand-off. Relay goes through the Omega Relay fee contract once it is deployed (the Omega fee on top, shown in the review). Official bridge (ETH, both ways), signed by the built-in wallet: to Ethereum through the Omega official-bridge contract (the Omega fee read live and shown first; ArbSys directly if the rate is 0), from Ethereum through the Omega Ethereum contract (retryable gas quoted live) or Inbox.depositEth; accounts with code on Ethereum are refused for deposits. Every call comes from the shared builders in `@omega/chain` (`src/lib/officialBridge.ts`), the same calls the extension builds. Each transfer sent from the phone is kept as a record (`omega.bridge.v1`): pending → waiting period (time left shown) → ready to collect → collecting → collected, checked again from both chains while the app is open; Home shows "Claim is ready" and Bridge builds the claim (Outbox proof from NodeInterface, checked against the Outbox) for the wallet to sign on Ethereum (chain 1, ethereum-rpc.publicnode.com). No push notification yet: the state shows when the app is open. Tokens through the official bridge stay on the website, as in the extension. Track tabs: claim status for any withdrawal by its hash, ETH credit and retryable-ticket tracking for deposits, manual redeem built if needed. Each step (exact-amount approval, deposit, claim on Ethereum, redeem) is signed with the built-in wallet after its review. |
| Send | **Live**: public and stealth sends from the built-in wallet, checked (typos, clipboard swaps, lookalike contacts), simulated and signed after a review. When the send fee is above 0, the send goes through the Omega send contract (exact-amount approval first for a token). |
| Privacy pools | **Live** on the Privacy tab: deposit into the ETH and USDG privacy pools and the Quantum Privacy Pools (exact-amount approval first for USDG), private withdrawal to any address (sent by the Omega relayer or by this wallet), emergency exit (ragequit) back to the depositing account, private balance, notes backup and restore. The notes file is the website's and the extension's sealed format (`@omega/privacy` NoteVault), at `Documents/privacy/notes.omgs`, locked with the app. Proofs are made on the phone in a hidden WebView (`src/privacy/ProverWebView.tsx`) that loads a page built into the app (`scripts/build-prover-page.mjs`: snarkjs single-threaded, no network); circuit files ship in the bundle, proving keys are downloaded once from app.omegavault.tech and checked against fingerprints built into the app (`src/privacy/keyCache.ts`). Every step reuses the shared pipeline and the wallet's reviewed send. Tested in `test/privacyProver.test.ts`, `test/privacyNotes.test.ts` and on a fork (`test/privacyPhone.fork.test.ts`). The Private send kind and the private receive code stay hidden. |
| Stealth addresses | **Live** (read-only scan on the phone): registered meta-address lookup (ERC-6538, read-only) with QR, key setup signed by the built-in wallet (EIP-712, on the phone), optional registry publish, stealth sends (payment + announcement) from the Send tab, read-only scan of every announcement matched on the phone with the viewing key. Demo uses synthetic keys in memory only. |
| HoodLock | **Live** (per `@omega/domain`): lock / extend / withdraw on HoodLock's own locker. Fee, allowance and balances read at one block, eth_call simulation, independent decode, exact-amount approvals, exact terms printed. Each step is signed with the built-in wallet. |
| Your HoodLock locks (`/rewards`) | HoodLock locks for the watched address and the way to lock, extend or take out. The store build hides the $OMEGA purchase, the Pons link, the earnings and fee-split text, and does not fetch the revenue summary (`STORE_BUILD_HIDES_TOKEN_PROMOTION`). |
| Activity | Persisted jobs (schema-checked, sensitive text refused), redacted by default, survive restart. |
| Settings | Lock and session timeouts, biometrics (only if hardware is present), motion and haptics, chains, app name and version, diagnostics preview with secret scan, Privacy policy and Terms links (also in the onboarding footer), local wipe with typed confirmation. The notification switches are hidden in the store build (no notification module is shipped). |
| Missions | Factual checklist from `@omega/domain`; no points or rewards. |

**Demo mode** uses synthetic, visibly patterned addresses (`src/lib/demoAddresses.ts`), labeled "demo address". It never uses a real protocol, token or locker address.

## Crypto on Hermes

- `crypto.getRandomValues` is polyfilled from `expo-crypto` (OS CSPRNG) in `src/platform/polyfills.ts`, which loads first.
- `TextDecoder` falls back to a strict UTF-8 decoder.
- `@noble/post-quantum` ML-DSA-65 passes the same cross-implementation vectors as the on-chain verifier (`test/crypto-runtime.test.ts`, Node).
- **Hermes execution is unverified.** It needs a device or simulator. The `expo export` step proves the bundle *compiles* with hermesc.

Proxy timings: Node 26 `--jitless`, an interpreter-only proxy for Hermes, on an Apple-silicon Mac.

| Operation | Time |
| --- | --- |
| ML-DSA-65 keygen | 13 ms |
| ML-DSA-65 sign | 69 ms |
| ML-DSA-65 verify | 12 ms |
| Argon2id 19 MiB t=2 (device key) | ≈2.5 s |
| Argon2id 64 MiB t=3 | ≈13 s |
| scrypt N=2^17 | ≈9.2 s |

The recovery kit (256 MiB t=4) will take about a minute or more on a phone. The UI says so, and suggests making the kit on a second device.

## Needs a real device

Before any "works on phone" claim:
- Hermes runtime of the test suite;
- secure-store accessibility class and biometric prompts / invalidation;
- camera permission flow and QR scanning (both pairing directions, animated frames);
- screen-capture prevention and the app-switcher cover;
- haptics;
- AppState lock timing;
- fonts (Archivo / IBM Plex Mono instanced TTFs);
- VoiceOver / TalkBack labels;
- deep links via `omega://`.

## Screenshots

`shots/*.png` are a **web preview of the RN screens** (react-native-web, 390×844 @2x, Chromium). They are not evidence that the mobile app works: native rendering, fonts and the camera differ.

## Layout

```
app/            expo-router screens ((tabs)/ = Home · Swap · Send (move) · More; the Privacy tab file stays but the store build hides it)
src/core/       RN-SVG Core + model
src/lib/        pure logic with tests (deeplink, pairingFlow, clipboard, lockTimer, jobStore, redaction, vaultSetup, qr); storeBuild.ts holds every store-build switch
src/platform/   polyfills, secure storage, biometrics, haptics, screen capture
src/state/      persisted app state (zod-validated)
src/ui/         printed UI kit (stamps, rules, receipts, quick strip)
store/          store listing drafts (not submitted)
test/           vitest
```

Fonts: Archivo and IBM Plex Mono (OFL-1.1, licences in `assets/fonts/`). They are static instances generated from the `@fontsource` variable files with fontTools (D-MOB-05).
