import { useEffect, useState } from 'react';
import { Platform, Pressable, Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import Constants from 'expo-constants';
import { CHAINS, SUPPORT_MATRIX_VERSION } from '@omega/chain';
import { setPrefs, setState, useApp } from '../src/state/store';
import { biometricStatus, type BiometricStatus } from '../src/platform/biometrics';
import { SECURE_STORAGE_KIND } from '../src/platform/secureKeys';
import { lockNow } from '../src/vault/session';
import { gType, radius, space, useTheme, themeFor } from '../src/theme';
import { Btn, Choice, Glass, Icon, ListItem, Note, Row, Screen, Section, Toggle, type IconName } from '../src/ui';
import { tap } from '../src/platform/haptics';
import { LegalRows } from '../src/ui/legal';
import { APP_NAME, STORE_BUILD_HIDES_UNFINISHED } from '../src/lib/storeBuild';

/** Appearance picker: three live miniatures (Auto, Light, Dark). */
function ThemePicker() {
  const { g } = useTheme();
  const pref = useApp((s) => s.prefs.theme);
  const opts: { key: 'system' | 'light' | 'dark'; label: string; icon: IconName }[] = [
    { key: 'system', label: 'Auto', icon: 'auto' },
    { key: 'light', label: 'Light', icon: 'sun' },
    { key: 'dark', label: 'Dark', icon: 'moon' },
  ];
  return (
    <View accessibilityRole="radiogroup" accessibilityLabel="Appearance" style={{ flexDirection: 'row', gap: space[2] }}>
      {opts.map((o) => {
        const on = pref === o.key;
        const L = themeFor('light').g;
        const D = themeFor('dark').g;
        const half = o.key === 'system';
        const t = o.key === 'dark' ? D : L;
        return (
          <Pressable key={o.key} accessibilityRole="radio" accessibilityState={{ selected: on }} accessibilityLabel={o.label} onPress={() => { tap(); setPrefs({ theme: o.key }); }} style={{ flex: 1, gap: 8, alignItems: 'center' }}>
            <View style={{ width: '100%', height: 96, borderRadius: radius.md, overflow: 'hidden', backgroundColor: t.bg, boxShadow: on ? `0 0 0 2px ${g.text}` : `inset 0 0 0 1px ${g.hairStrong}` } as object}>
              {half ? <View style={{ position: 'absolute', right: 0, top: 0, bottom: 0, width: '50%', backgroundColor: D.bg }} /> : null}
              <View style={{ position: 'absolute', left: 10, right: 10, top: 12, height: 30, borderRadius: 9, backgroundColor: half ? L.glassStrong : t.glassStrong, borderWidth: 1, borderColor: half ? L.hair : t.hair }} />
              <View style={{ position: 'absolute', left: 10, width: '45%', top: 50, height: 8, borderRadius: 4, backgroundColor: half ? L.fill2 : t.fill2 }} />
              <View style={{ position: 'absolute', left: 10, right: 10, bottom: 10, height: 18, borderRadius: 9, backgroundColor: half ? L.accent : t.accent }} />
              {half ? <View style={{ position: 'absolute', right: 10, width: '30%', top: 50, height: 8, borderRadius: 4, backgroundColor: D.fill2 }} /> : null}
            </View>
            <View style={{ flexDirection: 'row', gap: 5, alignItems: 'center' }}>
              <Icon name={o.icon} size={15} color={on ? g.text : g.text2} />
              <Text style={[gType('label'), { color: on ? g.text : g.text2, fontSize: 13 }]}>{o.label}</Text>
            </View>
          </Pressable>
        );
      })}
    </View>
  );
}

export default function Settings() {
  const { g } = useTheme();
  const router = useRouter();
  const prefs = useApp((s) => s.prefs);
  const vault = useApp((s) => s.vault);
  const wallet = useApp((s) => s.wallet);
  const mode = useApp((s) => s.mode);
  const watched = useApp((s) => s.watch);
  const [bio, setBio] = useState<BiometricStatus | null>(null);
  useEffect(() => {
    biometricStatus().then(setBio).catch(() => setBio({ available: false, label: 'Unknown' }));
  }, []);
  const version = Constants.expoConfig?.version ?? '0.1.0';
  const build = Platform.OS === 'ios' ? (Constants.expoConfig?.ios?.buildNumber ?? '1') : String(Constants.expoConfig?.android?.versionCode ?? 1);
  const own = !!wallet && !!watched && wallet.accounts.some((a) => a.address === watched.address);

  return (
    <Screen title="Settings" kicker="THIS PHONE">
      <Section label="Appearance" plain>
        <ThemePicker />
      </Section>

      <Section label="Account">
        <Row label="Mode" value={mode === 'demo' ? 'Demo (made-up numbers)' : own ? 'Your wallet on this phone' : mode === 'watch' ? 'Watching an address (view only)' : 'Not set up'} />
        {watched ? <Row label="Address" value={`${watched.address.slice(0, 6)}…${watched.address.slice(-4)}`} /> : null}
        <Row label="Device key (vault)" value={vault ? `${vault.deviceKeyHash.slice(0, 10)}…` : 'None'} sub={vault ? vault.deviceLabel : undefined} last />
        <ListItem icon="wallet" title="Wallet & accounts" subtitle={wallet ? `${wallet.accounts.length} account${wallet.accounts.length === 1 ? '' : 's'} · ${wallet.backedUp ? 'backed up' : 'not backed up yet'}` : 'Create or import a wallet'} onPress={() => router.push(wallet ? '/wallet' : '/wallet/create')} />
        <ListItem icon="eye" title="Watch an address" subtitle="See any address without sending from it." onPress={() => router.push('/connect')} last={mode === 'none'} />
        {mode !== 'none' ? <Btn kind="quiet" size="sm" label={mode === 'demo' ? 'Leave demo' : 'Stop showing this address'} onPress={() => setState({ mode: 'none', watch: null })} /> : null}
      </Section>

      <Section label="Locking">
        {vault || wallet ? <Btn kind="secondary" icon="lock" label="Lock now" onPress={lockNow} /> : <Note tone="dotted">No wallet or device key on this phone, so there is nothing to lock.</Note>}
        <Text style={[gType('label'), { color: g.text2 }]}>Lock after inactivity</Text>
        <Choice label="Idle timeout" value={String(prefs.idleMinutes) as '1' | '2' | '5'} options={[{ key: '1', label: '1 min' }, { key: '2', label: '2 min' }, { key: '5', label: '5 min' }]} onChange={(k) => setPrefs({ idleMinutes: Number(k) as 1 | 2 | 5 })} />
        <Text style={[gType('label'), { color: g.text2 }]}>When you leave the app</Text>
        <Choice label="Background lock" value={String(prefs.backgroundGraceSec) as '0' | '30' | '60'} options={[{ key: '0', label: 'At once' }, { key: '30', label: '30 s' }, { key: '60', label: '60 s' }]} onChange={(k) => setPrefs({ backgroundGraceSec: Number(k) as 0 | 30 | 60 })} />
        <Row label="Always locks after" value="30 min" />
        <Toggle
          label={`${bio?.available ? bio.label : 'Biometrics'} for the vault device key`}
          hint={bio?.available ? 'Adds a face or fingerprint check before your device key opens. You still need your passphrase. It never approves payments by itself.' : `${bio?.reason ?? 'Checking your phone…'} This option shows up only if your phone supports it.`}
          value={prefs.biometrics && !!bio?.available}
          disabled={!bio?.available}
          onChange={(v) => setPrefs({ biometrics: v })}
        />
        <Row label="Key storage" value={SECURE_STORAGE_KIND} sub="Your phone's secure storage protects the key files. Signing happens in the app." last />
      </Section>

      <Section label="Motion & feedback">
        <Toggle label="Motion" hint="Glass light, block assembly and live pulses. Your phone's Reduce Motion setting always wins." value={prefs.motion} onChange={(v) => setPrefs({ motion: v })} />
        <Toggle label="Haptics" hint="Small taps when you press things. A success tap only after a transaction is confirmed on chain." value={prefs.haptics} onChange={(v) => setPrefs({ haptics: v })} />
      </Section>

      {/* Notifications aren't built yet: the store build hides the switches (src/lib/storeBuild.ts). */}
      {STORE_BUILD_HIDES_UNFINISHED ? null : (
      <Section label="Notifications">
        <Toggle label="Updates about your transactions" hint="Off by default. Amounts and addresses stay hidden unless you allow them below." value={prefs.notifications} onChange={(v) => setPrefs({ notifications: v, ...(v ? {} : { notificationDetails: false }) })} />
        <Toggle label="Include amounts in notifications" value={prefs.notificationDetails} disabled={!prefs.notifications} onChange={(v) => setPrefs({ notificationDetails: v })} />
        <Note tone="dotted">Notifications aren't built yet. We save your choice, but nothing is sent and we don't ask for permission.</Note>
      </Section>
      )}

      <Section label="Networks">
        {STORE_BUILD_HIDES_UNFINISHED ? null : (<Row label="Connected sites" value="Not applicable" sub="The phone app has no built-in browser. Connecting to sites with WalletConnect is coming soon." />)}
        {CHAINS.map((ch, i) => (
          <Row key={ch.id} label={`${ch.name} · ${ch.id}`} value={ch.status.replace(/_/g, ' ')} last={i === CHAINS.length - 1} />
        ))}
        <Text style={[gType('label'), { color: g.text3, fontWeight: '400' }]}>Network list v{SUPPORT_MATRIX_VERSION}</Text>
      </Section>

      <Section label="About & support">
        <Row label="App" value={APP_NAME} mono={false} />
        <Row label="Version" value={`${version} (${build})`} />
        <Row label="Runtime" value={`${Platform.OS} · ${(globalThis as { HermesInternal?: unknown }).HermesInternal ? 'Hermes' : 'JS'}`} last />
        <ListItem icon="doc" title="Diagnostics" subtitle="A report with private info removed, before you share it." onPress={() => router.push('/diagnostics')} />
        <ListItem icon="flag" title="Setup checklist" subtitle="A few steps to set things up safely." onPress={() => router.push('/missions')} />
        <ListItem icon="sparkle" title="Replay introduction" onPress={() => router.push('/onboarding')} />
        <LegalRows />
      </Section>

      <Section label="Erase">
        <Glass level="weak" r={radius.md} style={{ padding: 2 }}>
          <ListItem icon="trash" title="Erase local data" subtitle={`Deletes everything ${APP_NAME} saved on this phone. We warn you and ask you to type a word first.`} onPress={() => router.push('/wipe')} last />
        </Glass>
      </Section>
    </Screen>
  );
}
