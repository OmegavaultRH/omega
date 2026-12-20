import '../src/platform/polyfills';
import { useEffect, useState } from 'react';
import { Appearance, AppState, StyleSheet, View, type AppStateStatus } from 'react-native';
import { DarkTheme, DefaultTheme, Stack, ThemeProvider as NavThemeProvider } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { ThemeProvider, useTheme } from '../src/theme';
import { initStore, session, setState, useApp } from '../src/state/store';
import { appKV } from '../src/platform/storage';
import { setHapticsEnabled } from '../src/platform/haptics';
import { UnlockScreen } from '../src/screens/Unlock';
import { reconcileWallet } from '../src/wallet/service';
import { Backdrop, Glass } from '../src/ui/glass';
import { OmegaBlocks } from '../src/ui/motion';
import { forgetVaultWords } from '../src/vault/words';
import { lockNotesWithApp } from '../src/privacy/notes';
import { ProverWebView } from '../src/privacy/ProverWebView';

/** App-switcher cover: frosted glass + the mark, so balances never show in the switcher. */
function PrivacyCover() {
  const { g } = useTheme();
  return (
    <View style={[StyleSheet.absoluteFill, { backgroundColor: g.bg, alignItems: 'center', justifyContent: 'center' }]} accessibilityElementsHidden>
      <Glass r={0} level="strong" blurAmount="strong" style={StyleSheet.absoluteFill} />
      <OmegaBlocks size={56} />
    </View>
  );
}

/** Background lock + idle lock (lib/lockTimer) and a privacy cover in the app switcher. */
function LockGate({ children }: { children: React.ReactNode }) {
  const hasKey = useApp((s) => !!s.vault || !!s.wallet);
  const locked = useApp((s) => s.locked);
  const [appState, setAppState] = useState<AppStateStatus>((AppState.currentState as AppStateStatus | null) ?? 'active');

  // New vault backup words, and the key of the privacy notes, are kept in memory only while the app is unlocked.
  useEffect(() => {
    if (locked) {
      forgetVaultWords();
      lockNotesWithApp();
    }
  }, [locked]);

  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      const now = Date.now();
      if (next === 'background') session.background(now);
      if (next === 'active') session.foreground(now);
      setAppState(next);
      const unlocked = session.check(now);
      setState({ locked: !unlocked, lockReason: session.lockReason }, false);
    });
    const t = setInterval(() => {
      const unlocked = session.check(Date.now());
      if (!unlocked) setState((s) => (s.locked ? {} : { locked: true, lockReason: session.lockReason }), false);
    }, 10_000);
    return () => {
      sub.remove();
      clearInterval(t);
    };
  }, []);

  return (
    <View style={{ flex: 1 }} onTouchStart={() => session.activity(Date.now())}>
      {children}
      {hasKey && locked ? <UnlockScreen /> : null}
      {appState !== 'active' ? <PrivacyCover /> : null}
    </View>
  );
}

const sheet = { presentation: 'modal' as const, animation: 'slide_from_bottom' as const };

function Shell() {
  const { dark, g } = useTheme();
  // Navigation surfaces stay transparent so the Glass backdrop (light pools, grid, Ω) shows through every screen.
  const base = dark ? DarkTheme : DefaultTheme;
  const nav = { ...base, colors: { ...base.colors, background: 'transparent', card: 'transparent', text: g.text, border: g.hair, primary: g.text } };
  return (
    <NavThemeProvider value={nav}>
      <StatusBar style={dark ? 'light' : 'dark'} />
      <Backdrop>
        <LockGate>
          <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: 'transparent' }, animation: 'fade_from_bottom' }}>
            <Stack.Screen name="(tabs)" options={{ animation: 'fade' }} />
            <Stack.Screen name="send" options={sheet} />
            <Stack.Screen name="receive" options={sheet} />
            <Stack.Screen name="risk" options={sheet} />
            <Stack.Screen name="vault/protect" options={sheet} />
            <Stack.Screen name="wallet/create" options={sheet} />
            <Stack.Screen name="wallet/import" options={sheet} />
          </Stack>
          {/* Privacy-pool proofs: a hidden WebView, open only while a proof runs (src/privacy/ProverWebView.tsx). */}
          <ProverWebView />
        </LockGate>
      </Backdrop>
    </NavThemeProvider>
  );
}

export default function Root() {
  const ready = useApp((s) => s.ready);
  const theme = useApp((s) => s.prefs.theme);
  const haptics = useApp((s) => s.prefs.haptics);
  useEffect(() => {
    initStore(appKV)
      .then(() => reconcileWallet())
      .catch(() => setState({ ready: true }, false));
  }, []);
  useEffect(() => setHapticsEnabled(haptics), [haptics]);
  if (!ready) return <View style={{ flex: 1, backgroundColor: Appearance.getColorScheme() === 'dark' ? '#0a0b0d' : '#f3f4f7' }} />;
  return (
    <SafeAreaProvider>
      <ThemeProvider preference={theme}>
        <Shell />
      </ThemeProvider>
    </SafeAreaProvider>
  );
}
