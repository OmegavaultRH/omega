/**
 * i18n-ready message catalog. English is the source catalog; other locales provide a partial catalog and fall
 * back to English per key. Placeholders use `{name}`. Keys are stable identifiers; never reuse a key for a
 * different meaning.
 */

export const en = {
  // errors
  'error.disconnected.title': 'Wallet not connected',
  'error.disconnected.body': 'Connect a wallet to continue. Nothing has been sent.',
  'error.unsupportedNetwork.title': 'Unsupported network',
  'error.unsupportedNetwork.body': 'Your wallet is on chain {chainId}. Switch to {expected} to continue.',
  'error.slowRpc.title': 'Network is slow or not answering',
  'error.slowRpc.body': 'Data may be out of date. Last update: {lastUpdated}.',
  'error.expiredQuote.title': 'Price expired',
  'error.expiredQuote.body': 'Prices change. Get a new price and check it before you approve.',
  'error.insufficientGas.title': 'Not enough for network fees',
  'error.insufficientGas.body': 'You need about {required} to cover network fees. You have {available}.',
  'error.userRejected.title': 'Request declined',
  'error.userRejected.body': 'You declined the request in your wallet. Nothing was sent.',
  'error.stalePrice.title': 'Price data is stale',
  'error.stalePrice.body': 'The price source last updated {age} ago. Prices and quotes may be out of date; token amounts are exact.',
  'error.deviceRevoked.title': 'This device was removed',
  'error.deviceRevoked.body': 'This device can no longer authorize vault actions. Use another authorized device or recovery.',
  'error.lockedKeys.title': 'Keys are locked',
  'error.lockedKeys.body': 'Unlock this device to authorize. Your keys never leave this device.',
  'error.recoveryUnavailable.title': 'Recovery is not available',
  'error.recoveryUnavailable.body': 'No recovery method is set up for this vault. Add one from an authorized device.',
  'error.interrupted.title': 'Flow was interrupted',
  'error.interrupted.body': 'We restored where you left off. Check the status before doing anything again.',
  'error.unknown.title': 'Something went wrong',
  'error.unknown.body': 'No funds were moved by this screen. You can check the transaction status on the explorer.',
  // recovery actions
  'action.connect': 'Connect wallet',
  'action.switchNetwork': 'Switch network',
  'action.retryRead': 'Try again',
  'action.useOtherRpc': 'Use another RPC endpoint',
  'action.requote': 'Get a new quote',
  'action.reduceAmount': 'Use a smaller amount',
  'action.addGasFunds': 'Add funds for network fees',
  'action.reviewAgain': 'Review again',
  'action.dismiss': 'Close',
  'action.continueWithoutFiat': 'Continue with token amounts only',
  'action.useOtherDevice': 'Use another device',
  'action.startRecovery': 'Start recovery',
  'action.unlock': 'Unlock',
  'action.setUpRecovery': 'Set up recovery',
  'action.checkStatus': 'Check status',
  'action.openExplorer': 'Open in explorer',
  'action.reject': 'Reject',
  'action.inspect': 'Inspect details',
  'action.revoke': 'Revoke (separate approval)',
  'action.verifyIndependently': 'Verify independently',
  // verdicts
  'verdict.noKnownRisk': 'No known risk found',
  'verdict.noKnownRisk.caveat': 'This is not a guarantee. Checks can miss new or unknown risks.',
  'verdict.review': 'Review before signing',
  'verdict.highRisk': 'High risk indicators found',
  'verdict.unknown': 'Could not analyze this request',
  // missions
  'mission.reviewApprovals.title': 'Check who can spend your tokens',
  'mission.reviewApprovals.summary': 'See which apps can still spend your tokens, and take back permission from ones you don’t use.',
  'mission.deviceKey.title': 'Set up a device key',
  'mission.deviceKey.summary': 'Create a key on this device, back it up and check that the backup works.',
  'mission.balances.title': 'Know where your balances are',
  'mission.balances.summary': 'Learn the difference between your wallet, your vault and your private money.',
  'mission.step.connectWallet': 'Connect a wallet',
  'mission.step.scanAllowances': 'Check your spending permissions',
  'mission.step.understandUnlimited': 'Learn what “spend all” permission means',
  'mission.step.createDeviceKey': 'Create a device key',
  'mission.step.createBackup': 'Create an encrypted backup',
  'mission.step.verifyBackup': 'Verify the backup',
  'mission.step.walletVsVault': 'Read what a vault protects and what it does not',
  'mission.step.openExplorer': 'Open your address in the explorer',
} as const;

export type MessageKey = keyof typeof en;
export type Catalog = Readonly<Record<MessageKey, string>>;
export type PartialCatalog = Readonly<Partial<Record<MessageKey, string>>>;

export type MessageParams = Readonly<Record<string, string | number | bigint>>;

export function translate(key: MessageKey, params: MessageParams = {}, catalog: PartialCatalog = en): string {
  const template = catalog[key] ?? en[key];
  return template.replace(/\{(\w+)\}/g, (m, name: string) => {
    const v = params[name];
    return v === undefined ? m : String(v);
  });
}

/** Keys whose `{placeholders}` differ between a locale catalog and English (for translation QA). */
export function placeholderMismatches(catalog: PartialCatalog): MessageKey[] {
  const ph = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',');
  return (Object.keys(catalog) as MessageKey[]).filter((k) => ph(catalog[k] ?? '') !== ph(en[k]));
}
