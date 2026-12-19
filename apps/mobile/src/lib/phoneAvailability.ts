import { AVAILABILITY_LABELS, getFeature, type AvailabilityLabel, type FeatureId } from '@omega/domain';
import { STORE_BUILD_READY_ON_PHONE } from './storeBuild';

/**
 * Features the phone app performs by signing with its own built-in wallet. On the phone they can never be more
 * available than that wallet (registry `mobile-wallet-send`), even when the same feature is Live in the web app or
 * the extension.
 */
// device-authorization, vault-recovery, protected-liquidity: vault actions the phone signs.
// (The phone can still be the NEW device in linking: that needs no transaction from the phone.)
export const PHONE_SIGNED: ReadonlySet<FeatureId> = new Set<FeatureId>(['hoodlock-actions', 'partner-bridges', 'public-bridge', 'public-bridge-deposits', 'public-swap', 'pq-vault', 'device-authorization', 'vault-recovery', 'protected-liquidity', 'stealth-addresses']);

/** Registry entries that describe this app's store release itself: inside the store build they are Live. */
const STORE_RELEASE_ENTRIES: ReadonlySet<FeatureId> = new Set<FeatureId>(['mobile', 'mobile-wallet-send', 'mobile-wallet-swap']);

const rank = (l: AvailabilityLabel) => AVAILABILITY_LABELS.indexOf(l);
const lessAvailable = (a: AvailabilityLabel, b: AvailabilityLabel): AvailabilityLabel => (rank(a) > rank(b) ? a : b);

/**
 * Availability of the phone's own wallet. The registry keeps `mobile-wallet-send` at "Coming soon" until the app is in
 * the stores; this app IS the store build, so it treats it as Live (src/lib/storeBuild.ts explains the override).
 */
export function phoneWalletAvailability(): AvailabilityLabel {
  return phoneAvailability('mobile-wallet-send');
}

/**
 * Availability shown on the phone. A feature on the store build's ready list is as available as its own registry
 * entry (it is built and tested in this app); any other phone-signed feature is capped by the phone wallet's
 * registry entry; everything else uses its registry entry unchanged.
 */
export function phoneAvailability(id: FeatureId): AvailabilityLabel {
  const own = getFeature(id).availability;
  if (STORE_BUILD_READY_ON_PHONE.has(id)) return STORE_RELEASE_ENTRIES.has(id) ? 'Live' : own;
  if (!PHONE_SIGNED.has(id)) return own;
  return lessAvailable(own, getFeature('mobile-wallet-send').availability);
}

/** A send kind from this phone's wallet: never more available than the phone wallet or the kind itself. */
export function phoneSendAvailability(kind?: FeatureId): AvailabilityLabel {
  const wallet = phoneWalletAvailability();
  return kind ? lessAvailable(phoneAvailability(kind), wallet) : wallet;
}
