/**
 * Store build switches for Omega Wallet (App Store and Google Play, app id tech.omegavault.app).
 *
 * Every screen that hides or changes something for the store build reads it from here, so one file shows what the
 * store build leaves out and why (store/review-checklist.md section 5). Nothing here changes what the code can do;
 * it only changes what the phone app shows.
 */
import type { FeatureId } from '@omega/domain';

/** The name the app has in the stores and in its own text, when it names the app (not the $OMEGA token). */
export const APP_NAME = 'Omega Wallet';

/**
 * Hide token promotion in the phone app: no "Get / Buy $OMEGA" button, no Pons link, no "who earns" or fee-split
 * (revenue share) text, no $OMEGA prefilled in the HoodLock form. Apple 3.1.5(iv) and Google Play's
 * blockchain-content policy treat a team token with a fee share as a crypto-security. HoodLock lock, extend and
 * withdraw stay: they are ordinary on-chain actions on the user's own tokens.
 */
export const STORE_BUILD_HIDES_TOKEN_PROMOTION = true;

/**
 * Hide features the phone app cannot do (Apple 2.1): no "Coming soon" buttons, no greyed-out teasers, no tab that only
 * points to the website. Today that means the private actions built on the pools that the phone does not run (the
 * "Private" send kind, the private receive code, shielded swaps and bridge-out), WalletConnect, notifications and the
 * demo-only approve buttons. The Privacy tab stays: privacy pools (deposit, private withdrawal, emergency exit, notes
 * backup) and stealth addresses work on the phone, and so does the official bridge.
 */
export const STORE_BUILD_HIDES_UNFINISHED = true;

/**
 * Phone-signed features that are implemented and tested in this app, so the store build shows them as available.
 *
 * Why an override: the shared registry (packages/domain/src/maturity.ts) keeps `mobile-wallet-send` and
 * `mobile-wallet-swap` at "Coming soon" because the app is not in the stores yet, and the website and the
 * extension read that entry. The store build is the release those entries wait for, so inside it the features
 * below are available. Each one is listed with where it is built and tested on the phone:
 * - mobile: this app (the store release the entry waits for)
 * - mobile-wallet-send: app/(tabs)/move.tsx, src/lib/sendIntent.ts (test/sendPlan.test.ts)
 * - mobile-wallet-swap: app/(tabs)/swap.tsx, src/lib/omegaRouterSwap.ts (test/omegaRouterSwap.test.ts, test/omegaSwap.test.ts)
 * - pq-vault: app/vault/create.tsx and manage.tsx, src/lib/vaultCreate.ts and vaultPhone.ts (test/vaultPhone*.test.ts)
 * - vault-recovery: app/vault/recover.tsx and words.tsx, src/lib/vaultWords.ts (test/vaultWords.test.ts)
 * - device-authorization: app/pair, app/devices.tsx, src/lib/pairingFlow.ts (test/pairing.test.ts, test/vaultPhone.fork.test.ts)
 * - partner-bridges: app/bridge.tsx, src/lib/bridgeRoutes.ts (test/bridgeRoutes.test.ts)
 * - public-swap: the same swap code as mobile-wallet-swap
 * - hoodlock-actions: app/hoodlock.tsx, src/lib/hoodlockPlan.ts (test/parity.test.ts)
 * - stealth-addresses: app/stealth.tsx and the Stealth send kind, src/lib/stealthReceive.ts and sendIntent.ts
 *   (test/claims.test.ts, test/parity.test.ts)
 * - public-bridge, public-bridge-deposits: the official bridge, ETH both ways (withdraw through the Omega
 *   official-bridge contract, waiting period followed on the phone, claim on Ethereum signed by the phone): app/bridge.tsx,
 *   src/lib/officialBridge.ts (test/officialBridge.test.ts, test/officialBridge.fork.test.ts)
 * - privacy-pools: app/(tabs)/privacy.tsx and app/pool/*, src/privacy/* (notes file, key cache, prover page in a hidden
 *   WebView, deposit / withdraw / exit flows) (test/privacyProver.test.ts, test/privacyNotes.test.ts,
 *   test/privacyPhone.fork.test.ts: deposit and emergency exit with a proof made through the app's prover path)
 * - quantum-privacy-pools: the same screens and code (deposit with a one-time ML-DSA key, exit signed with it)
 *   (test/privacyNotes.test.ts, test/privacyPhone.fork.test.ts)
 * Not listed, so never shown as available by this override: the private actions built on the pools that the phone
 * does not run (private sends, shielded swaps, private bridge-out), protected liquidity and WalletConnect. Adding an id here needs the screen and its test first (test/storeBuild.test.ts checks the list).
 */
export const STORE_BUILD_READY_ON_PHONE: ReadonlySet<FeatureId> = new Set<FeatureId>([
  'mobile',
  'mobile-wallet-send',
  'mobile-wallet-swap',
  'pq-vault',
  'vault-recovery',
  'device-authorization',
  'partner-bridges',
  'public-swap',
  'hoodlock-actions',
  'stealth-addresses',
  // Official bridge (ETH): send, follow the waiting period, collect on Ethereum.
  'public-bridge',
  'public-bridge-deposits',
  'privacy-pools',
  'quantum-privacy-pools',
]);

/** Tabs the store build leaves out of the tab bar. None: the Privacy tab (pools and stealth addresses) works on the phone. */
export const STORE_BUILD_HIDDEN_TABS: ReadonlySet<string> = new Set<string>([]);

/**
 * Routes the store build leaves out of More: the demo-only vault send (a real vault withdrawal is on Your vault).
 * /rewards stays, as "Your HoodLock locks" without the token and fee-share sections.
 */
export const STORE_BUILD_HIDDEN_ROUTES: ReadonlySet<string> = new Set(STORE_BUILD_HIDES_UNFINISHED ? ['/send'] : []);

/** Public pages the app links to (Apple 5.1.1(i): a privacy policy link inside the app). */
export const PRIVACY_POLICY_URL = 'https://omegavault.tech/privacy-policy';
export const TERMS_URL = 'https://omegavault.tech/terms';
