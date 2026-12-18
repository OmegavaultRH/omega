import { AVAILABILITY_LABELS, getFeature, type AvailabilityLabel, type FeatureId } from '@omega/domain';

/**
 * Features the phone app performs by signing with its own built-in wallet. On the phone they can never be more
 * available than that wallet (registry `mobile-wallet-send`, which opens with the store release), even when the
 * same feature is Live in the web app or the extension.
 */
// pq-vault: vaults are Live on the website (2026-12-15); creating and using one from the phone opens with the store release.
// device-authorization, vault-recovery, protected-liquidity: vault actions the phone would sign; they work on the website.
// (The phone can still be the NEW device in linking: that needs no transaction from the phone.)
const PHONE_SIGNED: ReadonlySet<FeatureId> = new Set<FeatureId>(['hoodlock-actions', 'partner-bridges', 'public-bridge', 'public-bridge-deposits', 'public-swap', 'pq-vault', 'device-authorization', 'vault-recovery', 'protected-liquidity']);

export function phoneAvailability(id: FeatureId): AvailabilityLabel {
  const own = getFeature(id).availability;
  if (!PHONE_SIGNED.has(id)) return own;
  const wallet = getFeature('mobile-wallet-send').availability;
  return AVAILABILITY_LABELS.indexOf(own) > AVAILABILITY_LABELS.indexOf(wallet) ? own : wallet;
}
