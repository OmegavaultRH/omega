import { useMemo, useState } from 'react';
import { Platform, Share, View } from 'react-native';
import Constants from 'expo-constants';
import { useApp } from '../src/state/store';
import { buildDiagnostics, diagnosticsText, scanForSecrets } from '../src/lib/redaction';
import { SECURE_STORAGE_KIND } from '../src/platform/secureKeys';
import { useTheme, space } from '../src/theme';
import { Btn, Note, Screen, Stamp, T } from '../src/ui';

export default function Diagnostics() {
  const { c } = useTheme();
  const s = useApp((x) => x);
  const [generatedAt] = useState(Date.now());
  const text = useMemo(() => {
    const d = buildDiagnostics(
      {
        appVersion: Constants.expoConfig?.version ?? '0.1.0',
        buildNumber: String(Constants.expoConfig?.ios?.buildNumber ?? Constants.expoConfig?.android?.versionCode ?? '1'),
        platform: Platform.OS,
        osVersion: String(Platform.Version),
        runtime: (globalThis as { HermesInternal?: unknown }).HermesInternal ? 'hermes' : 'js',
        mode: s.mode,
        watchedAddress: s.watch?.address ?? null,
        vault: { hasDeviceKey: !!s.vault, deviceKeyHash: s.vault?.deviceKeyHash ?? null, recoveryKitCreated: !!s.recovery, backupVerified: !!s.recovery?.verifiedAt, enrolledDevices: s.devices.length },
        prefs: s.prefs as unknown as Record<string, unknown>,
        jobs: s.jobs,
        lastErrors: s.errors,
        secureStorage: SECURE_STORAGE_KIND,
        biometrics: s.prefs.biometrics ? 'required' : 'off',
      },
      generatedAt,
    );
    return diagnosticsText(d);
  }, [s, generatedAt]);
  const issues = scanForSecrets(text);

  return (
    <Screen title="Diagnostics" kicker="PRIVATE INFO REMOVED · NOTHING SENT">
      <T role="bodySm">This is the whole report. Addresses are partly hidden. Amounts, keys, passwords, notes and pairing data are never included. Nothing is sent unless you share it.</T>
      <View style={{ backgroundColor: c.paperSunk, borderRadius: 14, padding: space[3] }}>
        <T role="data" selectable>
          {text}
        </T>
      </View>
      {issues.length ? (
        <Note tone="signal" title="Sharing stopped">{`Our last check found: ${issues.join(', ')}. This report won't be shared.`}</Note>
      ) : (
        <Stamp tone="outline">CHECKED: NO SECRETS INSIDE</Stamp>
      )}
      <Btn label="Share report" disabled={issues.length > 0} hint="Opens your phone's share menu. You choose who gets it." onPress={() => Share.share({ message: text, title: 'Omega Wallet diagnostics' }).catch(() => undefined)} />
    </Screen>
  );
}
