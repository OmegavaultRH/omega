import { useMemo } from 'react';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { walletCallbacks } from '../src/wallet/adapters';
import { Btn, Note, Screen, Stamp, T } from '../src/ui';
import { STORE_BUILD_HIDES_UNFINISHED } from '../src/lib/storeBuild';

const TEXT = {
  unknown_state: 'This answer doesn\'t match anything this app asked for, so we ignored it.',
  used_state: 'We already handled this answer. Repeats are ignored.',
  expired: 'This request timed out. Please start again in the app.',
  chain_mismatch: 'Your wallet answered for a different network. Nothing was changed.',
  account_mismatch: 'Your wallet answered for a different account. Nothing was changed.',
} as const;

export default function WalletCallback() {
  const router = useRouter();
  const p = useLocalSearchParams<{ state?: string; result?: string; account?: string; chain?: string }>();
  const r = useMemo(() => {
    if (!p.state || (p.result !== 'approved' && p.result !== 'rejected')) return { ok: false as const, error: 'unknown_state' as const };
    return walletCallbacks.consume({ kind: 'wallet_callback', state: p.state, result: p.result, ...(p.account ? { account: p.account } : {}), ...(p.chain ? { chainId: Number(p.chain) } : {}) }, Date.now());
  }, [p.state, p.result, p.account, p.chain]);
  return (
    <Screen title="Wallet response" kicker="ANSWER FROM YOUR WALLET">
      <Stamp tone={r.ok ? 'outline' : 'dotted'}>{r.ok ? 'MATCHED' : 'IGNORED'}</Stamp>
      <T role="body">{r.ok ? 'This matches what we asked. Carry on in the app.' : TEXT[r.error]}</T>
      {STORE_BUILD_HIDES_UNFINISHED ? null : (<Note tone="dotted">Connecting another wallet app (WalletConnect) is coming soon, so nothing is waiting here.</Note>)}
      <Btn label="Go home" onPress={() => router.replace('/')} />
    </Screen>
  );
}
