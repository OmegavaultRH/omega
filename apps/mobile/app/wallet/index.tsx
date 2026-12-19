import { useState } from 'react';
import { Text, View } from 'react-native';
import { useRouter } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import { setState, useApp } from '../../src/state/store';
import { WALLET_STORAGE_KIND } from '../../src/wallet/keystore';
import { addAccount, removeWallet, selectAccount, setBiometric } from '../../src/wallet/service';
import { gType, space, useTheme } from '../../src/theme';
import { Badge, Btn, Card, EmptyState, Field, Icon, IconButton, ListItem, Note, Row, Rise, Screen, Section, Sheet, Toggle } from '../../src/ui';
import { AuthSheet, useBiometrics } from '../../src/ui/walletKit';

export default function WalletHome() {
  const { g } = useTheme();
  const router = useRouter();
  const wallet = useApp((s) => s.wallet);
  const watched = useApp((s) => s.watch);
  const bio = useBiometrics();
  const [adding, setAdding] = useState(false);
  const [bioAsk, setBioAsk] = useState(false);
  const [bioPw, setBioPw] = useState('');
  const [bioErr, setBioErr] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [typed, setTyped] = useState('');
  const [ack, setAck] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);

  if (!wallet) {
    return (
      <Screen title="Wallet" kicker="ON THIS PHONE">
        <EmptyState icon="wallet" title="No wallet yet" body="Create a new wallet or import the one you have. Keys stay encrypted on this phone." />
        <Btn label="Create a new wallet" icon="plus" size="lg" onPress={() => router.push('/wallet/create')} />
        <Btn kind="secondary" label="Import a recovery phrase or key" icon="download" onPress={() => router.push('/wallet/import')} />
        <Btn kind="quiet" label="Watch an address instead" onPress={() => router.push('/connect')} />
      </Screen>
    );
  }

  return (
    <Screen title="Wallet" kicker="ON THIS PHONE">
      {!wallet.backedUp ? (
        <Card tone="warn" onPress={() => router.push('/wallet/backup')} label="Back up now">
          <View style={{ flexDirection: 'row', gap: space[3], alignItems: 'center' }}>
            <Icon name="alert" size={22} color={g.warn} />
            <View style={{ flex: 1 }}>
              <Text style={[gType('headline'), { color: g.text }]}>Not backed up yet</Text>
              <Text style={[gType('callout'), { color: g.text2 }]}>Write down your recovery phrase before you put money in.</Text>
            </View>
            <Icon name="chevron" size={16} color={g.text3} />
          </View>
        </Card>
      ) : null}

      <Rise style={{ gap: space[2] }}>
        <Section label="Accounts" right={wallet.hasMnemonic ? <Btn kind="quiet" size="sm" icon="plus" label="Add" onPress={() => setAdding(true)} /> : undefined}>
          {wallet.accounts.map((a, i) => {
            const on = watched?.address === a.address;
            return (
              <ListItem
                key={a.address}
                icon={on ? 'check' : 'wallet'}
                tint={on ? g.goodBg : undefined}
                title={a.label}
                subtitle={`${a.address.slice(0, 10)}…${a.address.slice(-8)}${a.kind === 'hd' ? ` · m/44'/60'/0'/0/${a.index ?? 0}` : ' · imported key'}`}
                right={
                  <IconButton
                    size={32}
                    icon={copied === a.address ? 'check' : 'copy'}
                    label={`Copy ${a.label} address`}
                    onPress={async () => {
                      await Clipboard.setStringAsync(a.address);
                      setState({ lastCopiedByApp: a.address }, false);
                      setCopied(a.address);
                    }}
                  />
                }
                onPress={() => {
                  selectAccount(a.address as `0x${string}`);
                  router.replace('/');
                }}
                last={i === wallet.accounts.length - 1}
              />
            );
          })}
        </Section>
      </Rise>

      <Rise index={1}>
        <Section label="Security">
          <ListItem icon="doc" title="Recovery phrase" subtitle={wallet.hasMnemonic ? (wallet.backedUp ? 'Backed up and checked' : 'Not backed up yet') : 'Imported from a private key'} right={wallet.backedUp ? <Badge tone="good">OK</Badge> : <Badge tone="warn">TO DO</Badge>} onPress={() => router.push('/wallet/backup')} />
          <Toggle
            label={bio?.available ? `Sign with ${bio.label === 'Face' ? 'Face ID' : bio.label.toLowerCase()}` : 'Sign with Face ID / fingerprint'}
            hint={bio?.available ? 'Your phone checks it is you before each signature. Changing your enrolled face or fingers turns this off; the password still works.' : (bio?.reason ?? 'Checking…')}
            value={wallet.biometric}
            disabled={!bio?.available}
            onChange={(v) => {
              if (!v) setBiometric(false).catch(() => undefined);
              else setBioAsk(true);
            }}
          />
          <Row label="Stored in" value={WALLET_STORAGE_KIND} />
          <Row label="Encryption" value={`XChaCha20-Poly1305 · ${wallet.kdf}`} />
          <Row label="Created" value={new Date(wallet.createdAt).toISOString().slice(0, 10)} last />
        </Section>
      </Rise>

      <Note tone="dotted" title="What Omega Wallet can and can't do">Your keys are made and kept on this phone. Omega has no copy and no server that can sign. If you lose the phone and the recovery phrase, nobody can get the money back.</Note>

      <Btn kind="quiet" icon="trash" label="Remove wallet from this phone" onPress={() => setRemoving(true)} />

      <AuthSheet visible={adding} onClose={() => setAdding(false)} title="Add an account" cta="Add account" action={async (auth) => { await addAccount(auth); }} />

      <Sheet visible={bioAsk} onClose={() => { setBioAsk(false); setBioPw(''); setBioErr(null); }} title="Turn on Face ID">
        <Field label="Wallet password" secureTextEntry value={bioPw} onChangeText={setBioPw} mono={false} autoComplete="off" importantForAutofill="no" />
        {bioErr ? <Note tone="bad">{bioErr}</Note> : null}
        <Btn
          label="Turn on"
          disabled={bioPw.length < 10}
          onPress={async () => {
            try {
              await setBiometric(true, bioPw);
              setBioAsk(false);
              setBioPw('');
            } catch (e) {
              setBioErr(e instanceof Error ? e.message : String(e));
            }
          }}
        />
      </Sheet>

      <Sheet visible={removing} onClose={() => { setRemoving(false); setTyped(''); setAck(false); }} title="Remove wallet">
        <Note tone="signal" n={1} title="This deletes the keys from this phone">Without your recovery phrase the money in these accounts is lost for good. Omega can't bring it back.</Note>
        <Toggle label="I have my recovery phrase written down" value={ack} onChange={setAck} />
        <Field label='Type REMOVE to confirm' value={typed} onChangeText={setTyped} autoCapitalize="characters" />
        <Btn
          kind="signal"
          label="Remove wallet"
          disabled={!ack || typed.trim() !== 'REMOVE'}
          onPress={async () => {
            await removeWallet();
            setRemoving(false);
            router.replace('/');
          }}
        />
      </Sheet>
    </Screen>
  );
}
