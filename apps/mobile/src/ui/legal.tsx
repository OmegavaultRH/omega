/**
 * Links to the privacy policy and the terms (Apple 5.1.1(i): the privacy policy must be easy to find inside the app).
 * They open in the phone's browser; the app has no web view.
 */
import { Linking, Pressable, Text, View } from 'react-native';
import { PRIVACY_POLICY_URL, TERMS_URL } from '../lib/storeBuild';
import { gType, space, useTheme } from '../theme';
import { ListItem } from './index';

export const LEGAL_LINKS = [
  { title: 'Privacy policy', url: PRIVACY_POLICY_URL, line: 'What the app keeps on this phone and what it sends where.' },
  { title: 'Terms', url: TERMS_URL, line: 'The terms of use for Omega.' },
] as const;

const open = (url: string) => void Linking.openURL(url).catch(() => undefined);

/** Rows for Settings. */
export function LegalRows({ last = true }: { last?: boolean }) {
  return (
    <>
      {LEGAL_LINKS.map((l, i) => (
        <ListItem key={l.url} icon="doc" title={l.title} subtitle={l.line} accessibilityLabel={`${l.title}, opens in your browser`} onPress={() => open(l.url)} last={last && i === LEGAL_LINKS.length - 1} />
      ))}
    </>
  );
}

/** A small footer line ("Privacy policy · Terms") for onboarding. */
export function LegalFooter() {
  const { g } = useTheme();
  return (
    <View style={{ flexDirection: 'row', justifyContent: 'center', gap: space[4], paddingTop: space[2] }}>
      {LEGAL_LINKS.map((l) => (
        <Pressable key={l.url} accessibilityRole="link" accessibilityLabel={`${l.title}, opens in your browser`} hitSlop={10} onPress={() => open(l.url)}>
          <Text style={[gType('label'), { color: g.text2, textDecorationLine: 'underline' }]}>{l.title}</Text>
        </Pressable>
      ))}
    </View>
  );
}
