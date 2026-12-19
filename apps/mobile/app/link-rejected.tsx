import { useLocalSearchParams, useRouter } from 'expo-router';
import { DEEP_LINK_ERROR_TEXT, type DeepLinkError } from '../src/lib/deeplink';
import { Btn, Note, Screen, Stamp, T } from '../src/ui';

export default function LinkRejected() {
  const router = useRouter();
  const p = useLocalSearchParams<{ reason?: string }>();
  const reason = (p.reason && p.reason in DEEP_LINK_ERROR_TEXT ? p.reason : 'malformed') as DeepLinkError;
  return (
    <Screen title="Link not opened" kicker="LINK SAFETY CHECK">
      <Stamp tone="dotted">BLOCKED</Stamp>
      <T role="body">{DEEP_LINK_ERROR_TEXT[reason]}</T>
      <Note tone="dotted">Omega Wallet opens only a short list of link types, never acts on a link without your confirmation, and never accepts keys, phrases or passphrases in a link.</Note>
      <Btn label="Go home" onPress={() => router.replace('/')} />
    </Screen>
  );
}
