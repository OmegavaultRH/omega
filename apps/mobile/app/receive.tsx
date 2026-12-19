import { useState } from 'react';
import { View } from 'react-native';
import { useRouter } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import { useApp, setState } from '../src/state/store';
import { DEMO_ADDR } from '../src/lib/demoAddresses';
import { useTheme, space } from '../src/theme';
import { AddressBlock, Btn, DemoStamp, Note, Row, Screen, Stamp, T } from '../src/ui';
import { Qr } from '../src/ui/Qr';

const DEMO_VAULT = DEMO_ADDR.vault;

export default function Receive() {
  const { c } = useTheme();
  const router = useRouter();
  const mode = useApp((s) => s.mode);
  const watched = useApp((s) => s.watch);
  const [copied, setCopied] = useState(false);
  const address = mode === 'demo' ? DEMO_VAULT : mode === 'watch' && watched ? watched.address : null;

  if (!address) {
    return (
      <Screen title="Receive" kicker="GET PAID">
        <Note tone="dotted" title="No address to show">There is no wallet on this phone yet. Create or import one, or look up an address.</Note>
        <Btn label="Set up a wallet" onPress={() => router.push('/wallet/create')} />
        <Btn kind="secondary" label="Look up an address" onPress={() => router.replace('/connect')} />
      </Screen>
    );
  }
  const demo = mode === 'demo';
  return (
    <Screen title="Receive" kicker="GET PAID" right={demo ? <DemoStamp /> : undefined}>
      <View style={{ borderRadius: 16, backgroundColor: c.lens, boxShadow: `inset 0 0 0 1px ${c.rule}`, padding: space[3], gap: space[1] } as object}>
        <T role="micro" muted>
          ONLY ACCEPT MONEY ON THIS NETWORK
        </T>
        <T role="heading">Robinhood Chain · 4663</T>
        <T role="bodySm" muted>
          Money sent from a different network to this address can be lost.
        </T>
      </View>
      <Qr value={address} label={`QR code of address ${address}`} />
      <AddressBlock label={demo ? 'DEMO ADDRESS · NOT A REAL VAULT · DON’T SEND MONEY HERE' : 'NORMAL WALLET · NOT IN A VAULT'} address={address} />
      {!demo ? <Note tone="dotted">This is a normal wallet address. Money sent here is not in a vault and Omega Wallet doesn't protect it.</Note> : null}
      <Btn
        kind="secondary"
        label={copied ? 'Copied' : 'Copy address'}
        hint="If you later paste a different address, Omega Wallet will warn you."
        onPress={async () => {
          await Clipboard.setStringAsync(address);
          setState({ lastCopiedByApp: address }, false);
          setCopied(true);
        }}
      />
      <Row label="What the QR code holds" value="Just the address (no amount, no secret)" last />
      {copied ? <Stamp tone="outline">COPIED · WE’LL WARN YOU IF IT CHANGES</Stamp> : null}
    </Screen>
  );
}
