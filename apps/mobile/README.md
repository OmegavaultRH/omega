# OMEGA mobile (iOS + Android)

Status: **Coming soon** (store release). Connecting another wallet app (WalletConnect) is not available in the phone app; WalletConnect is live only in the web app. The app is written and type-checks. The JS bundles compile to Hermes bytecode for both platforms (`npx expo export`, checked 2026-12-17). Sends and swaps are signed on the phone; swaps go through the Omega swap contract (OmegaSwapRouter) with the same shared builder and calldata check as the extension (`src/lib/omegaRouterSwap.ts`).

Native builds: the manual workflow `.github/workflows/mobile-build.yml` (Actions → Mobile build) builds the Android APK/AAB and iOS simulator/device builds without any secrets.

Native binaries come from that workflow; on-device testing and store publishing come with the store release. The local build host has no Xcode or Android SDK, so it builds the JS bundles only.

Standalone Expo project: Expo SDK 58.1.3, React Native 0.88.2, React 19.3, expo-router with typed routes. npm with its own `package-lock.json`; it is not part of the pnpm workspace (D-002). Shared logic comes from `packages/*` through Metro.

## Run

```sh
cd apps/mobile
npm install                 # one install, ~640 MB node_modules
npm run typecheck           # tsc --noEmit
npm test                    # vitest: deep links, pairing, clipboard, lock timer, job store, redaction, crypto runtime, bridge routes, HoodLock plans, swap comparison, stealth, receive codes
npm run export:ios          # Hermes bytecode bundle → dist-ios/
npm run export:android      # Hermes bytecode bundle → dist-android/
npm run export:web          # web PREVIEW only → dist-web/
node scripts/shots.mjs      # screenshots of the web preview → shots/  (needs Playwright's Chromium)
```

`npx expo start` works with a development build (below). Expo Go is not supported: the app needs `expo-secure-store`
options, fonts and permissions that are configured at build time.

## Build a binary (needs a Mac with Xcode, or the Android SDK, or EAS)

No `eas.json` is committed, because no Expo account or Apple/Google team has been approved. With approval:

```sh
npx expo prebuild                       # generates ios/ and android/ (git-ignored)
npx expo run:ios --device               # local dev client on a physical iPhone (Xcode version per Expo SDK 58 docs)
npx expo run:android --device           # local dev client on a physical Android phone (Android SDK + JDK per Expo SDK 58 docs)
# or, with an EAS project:
npx eas build --profile development --platform ios|android
```

Development bundle id: `space.omega.mobile.dev` (iOS and Android). Universal links and app links use the omegavault.tech domain; they are switched on together with the AASA / assetlinks files and the https link allowlist (`associatedDomains` and the allowlist are empty in this build).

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

| Area | State |
| --- | --- |
| Home | Glass hero with the balance (tabular, hide toggle), vault and wallet split, live chain head (block number polled every 4 s), quick actions, the honest status line with its next step, assets read at one block (ETH, USDG, WETH), shortcuts with registry availability, recent activity. States: welcome (no wallet), demo, own wallet, watched address, loading, error (never shown as zero), risk. |
| Watch address | **Live**: balance, HoodLock locks and approvals via `@omega/chain` on 4663. EIP-55 checks. Failed reads show `unknown`, never 0. |
| Device key | **Launching soon** (opens with vaults): ML-DSA-65 created on the phone, sealed in an OMGK container, wrapped and stored with expo-secure-store (biometrics optional). Unlock and lock timers. |
| Recovery kit | **Launching soon** (opens with vaults): separate ML-DSA-65 key, Argon2id 256 MiB t=4, encrypted kit as a QR code, verify without revealing. |
| Vault creation / deposit / send | **Launching soon** on the phone: payloads and receipts are built and reviewed; submit is disabled in the app. Vaults are Live on Robinhood Chain and are created on the website. |
| Pairing | **Launching soon** (opens with vaults): QR offer, proof of possession, matching 6-digit code on both screens, expiry countdown, single-use session, animated response frames, camera on both sides. Tested in unit tests only. |
| Approvals | Scan of spending permissions. Revoke builds `approve(spender, 0)` / `setApprovalForAll(false)` and signs it with the built-in wallet after a review. |
| Swap | Live read-only quote (Uniswap v3 QuoterV2 on 4663): min received, fees, expiry. Compared with Uniswap v4, KyberSwap and ParaSwap, which are **quotes only** (never prepared for signing). The built-in wallet signs the swap through the Omega swap contract (`OmegaSwapRouter`, `src/lib/omegaRouterSwap.ts`; exact-amount approval first when paying with a token); "Continue on the Omega website" stays as a second option. |
| Bridge | Canonical vs Across vs Relay compared (amount received, fee, time, trust model). A partner deposit is built (Across) or accepted (Relay) and decoded and checked against the request; one failed check blocks the hand-off. Canonical withdrawals: claim status read from both chains, claim built from a checked Outbox proof. Canonical deposits: ETH credit and retryable-ticket tracking, manual redeem built if needed. Each step (exact-amount approval, deposit, claim on Ethereum, redeem) is signed with the built-in wallet after its review. |
| Privacy | **Coming soon**: pool choice (incl. Quantum Privacy Pools), visibility table, shielded actions (swap, private send, bridge out) with what stays public, receive-code inspection (omega-rc2), note inspection. The pools are Live on Robinhood Chain and used on the website (app.omegavault.tech/privacy); this app cannot deposit yet. |
| Stealth addresses | **Live** (read-only scan on the phone): registered meta-address lookup (ERC-6538, read-only) with QR, key setup signed by the built-in wallet (EIP-712, on the phone), optional registry publish, stealth sends (payment + announcement) from the Send tab, read-only scan of every announcement matched on the phone with the viewing key. Demo uses synthetic keys in memory only. |
| HoodLock | **Live** (per `@omega/domain`): lock / extend / withdraw on HoodLock's own locker. Fee, allowance and balances read at one block, eth_call simulation, independent decode, exact-amount approvals, exact terms printed. Each step is signed with the built-in wallet. |
| Rewards & proof | HoodLock locks for the watched address. $OMEGA launches on Pons. "Where the money goes" reads the live public API (api.omegavault.tech /v1/revenue/summary) and shows an empty state when the API reports no fees. |
| Activity | Persisted jobs (schema-checked, sensitive text refused), redacted by default, survive restart. |
| Profile | Lock and session timeouts, biometrics (only if hardware is present), motion and haptics, notification preference (no notification module is shipped), chains, version, diagnostics preview with secret scan, local wipe with typed confirmation. |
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
app/            expo-router screens ((tabs)/ = Home · Swap · Send (move) · Privacy · More)
src/core/       RN-SVG Core + model
src/lib/        pure logic with tests (deeplink, pairingFlow, clipboard, lockTimer, jobStore, redaction, vaultSetup, qr)
src/platform/   polyfills, secure storage, biometrics, haptics, screen capture
src/state/      persisted app state (zod-validated)
src/ui/         printed UI kit (stamps, rules, receipts, quick strip)
store/          store listing drafts (not submitted)
test/           vitest
```

Fonts: Archivo and IBM Plex Mono (OFL-1.1, licences in `assets/fonts/`). They are static instances generated from the `@fontsource` variable files with fontTools (D-MOB-05).
