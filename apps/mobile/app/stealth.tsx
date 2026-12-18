import { useEffect, useRef, useState } from 'react';
import { getFeature } from '@omega/domain';
import { ActivityIndicator, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import type { StealthKeys } from '@omega/crypto';
import { useApp, recordError } from '../src/state/store';
import { readClient, useLoad } from '../src/chain/reads';
import { checkAddressInput } from '../src/lib/address';
import { defaultScanFrom, demoStealthKeys, forgetKeys, keySetupMessage, lookupRegistered, receiveView, scanIncoming, STEALTH_PRIVACY_NOTES, type IncomingScan } from '../src/lib/stealthReceive';
import { useTheme, space } from '../src/theme';
import { AvailabilityTag, Btn, DemoStamp, Field, Note, Row, Screen, Section, Stamp, T } from '../src/ui';
import { Qr } from '../src/ui/Qr';
import { FeatureTag, HandOff, stepFrom } from '../src/ui/review';
import { AuthSheet } from '../src/ui/walletKit';
import { withSigner } from '../src/wallet/service';
import { createStealthApi } from '@omega/sdk/stealth';

const short = (a: string, n = 6) => `${a.slice(0, n + 2)}…${a.slice(-n)}`;
const errText = (e: unknown) => (e instanceof Error ? e.message.split('\n')[0]!.slice(0, 220) : String(e));

export default function Stealth() {
  const { c } = useTheme();
  const router = useRouter();
  const p = useLocalSearchParams<{ demo?: string }>();
  const mode = useApp((s) => s.mode);
  const watched = useApp((s) => s.watch);
  const isDemo = mode === 'demo' || p.demo === '1';
  const account = mode === 'watch' && watched ? (watched.address as `0x${string}`) : null;
  const [registered, reloadRegistered] = useLoad(!isDemo && account ? `stealth-reg-${account}` : null, () => lookupRegistered(readClient(), account!));

  // Demo keys: synthetic, memory only, wiped when this screen closes.
  const keysRef = useRef<StealthKeys | null>(null);
  const [demoMeta, setDemoMeta] = useState<`0x${string}` | null>(null);
  useEffect(() => () => forgetKeys(keysRef.current), []);

  const [scan, setScan] = useState<IncomingScan | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [lookup, setLookup] = useState('');
  const [lookupRes, setLookupRes] = useState<{ addr: string; meta: string | null } | null>(null);
  const [lookupErr, setLookupErr] = useState<string | null>(null);

  const wallet = useApp((s) => s.wallet);
  const canSign = !!account && !!wallet && wallet.accounts.some((a) => a.address.toLowerCase() === account.toLowerCase());
  const [ownMeta, setOwnMeta] = useState<`0x${string}` | null>(null);
  const [ask, setAsk] = useState(false);
  const meta = isDemo ? demoMeta : (ownMeta ?? (registered.status === 'ok' ? registered.data : null));
  const view = meta ? receiveView(meta) : null;

  return (
    <Screen title="Private addresses" kicker="GET PAID AT A NEW ADDRESS EVERY TIME" right={isDemo ? <DemoStamp /> : <FeatureTag id="stealth-addresses" />}>
      <Section label="WHAT IT HIDES" n="01">
        <T role="bodySm">{STEALTH_PRIVACY_NOTES.hides}</T>
        <T role="micro" muted>
          EVERYONE CAN STILL SEE
        </T>
        {STEALTH_PRIVACY_NOTES.doesNotHide.map((l) => (
          <T key={l} role="bodySm" muted>
            · {l}
          </T>
        ))}
        <Row label="Technical standard" value="ERC-5564 scheme 1 · ERC-6538 registry" mono={false} />
        <Row label="Where" value="Standard contracts already on Robinhood Chain (we checked)" mono={false} last />
      </Section>

      <Section label="YOUR PRIVATE ADDRESS CODE" n="02">
        {isDemo ? (
          demoMeta ? null : (
            <>
              <T role="bodySm">The demo makes pretend keys on this phone. They don't come from any wallet and are deleted when you leave this screen.</T>
              <Btn
                label="Create demo keys"
                onPress={() => {
                  forgetKeys(keysRef.current);
                  const k = demoStealthKeys();
                  keysRef.current = k;
                  setDemoMeta(k.stealthMetaAddress);
                  setScan(null);
                }}
              />
            </>
          )
        ) : !account ? (
          <>
            <Note tone="dotted" title="No wallet">Look up an address to find its private address code, or try the demo.</Note>
            <Btn kind="secondary" label="Try in demo" onPress={() => router.replace('/stealth?demo=1')} />
          </>
        ) : registered.status === 'loading' || registered.status === 'idle' ? (
          <T role="bodySm" muted>
            Looking it up…
          </T>
        ) : registered.status === 'error' ? (
          <>
            <Note tone="signal" title="Read failed">{registered.error}</Note>
            <Btn kind="secondary" label="Retry" onPress={reloadRegistered} />
          </>
        ) : !registered.data ? (
          <Note tone="dotted" title="No private address code yet">{`${short(account, 4)} hasn't published a private address code. Publishing is optional, and it publicly links this account to the code.`}</Note>
        ) : null}

        {view ? (
          <>
            <Qr value={view.uri} label={`QR code of private address code ${view.uri}`} />
            <View style={{ borderRadius: 16, backgroundColor: c.lens, boxShadow: `inset 0 0 0 1px ${c.rule}`, padding: space[3], gap: 4 } as object}>
              <T role="micro" muted>
                {isDemo ? 'DEMO CODE · PRETEND KEYS · DON’T USE FOR REAL PAYMENTS' : ownMeta ? 'YOUR CODE · SAFE TO SHARE' : 'YOUR PUBLISHED CODE · SAFE TO SHARE'}
              </T>
              <T role="data" selectable keepCase style={{ fontSize: 12, lineHeight: 16 }}>
                {view.uri}
              </T>
            </View>
            <Btn
              kind="secondary"
              label={copied ? 'Copied' : 'Copy code'}
              hint="Safe to share: it holds no secrets. Whoever pays you uses it to make a brand-new address for each payment. (Technical: stealth meta-address.)"
              onPress={async () => {
                await Clipboard.setStringAsync(view.uri);
                setCopied(true);
              }}
            />
          </>
        ) : null}

        {!isDemo && account ? (
          <View style={{ gap: space[2] }}>
            <T role="micro" muted>
              SET UP YOUR KEYS · YOUR WALLET SIGNS THIS MESSAGE
            </T>
            {(() => {
              const m = keySetupMessage(account);
              return (
                <View style={{ borderRadius: 14, backgroundColor: c.paperSunk, padding: space[3], gap: 4 }}>
                  <Row label="Domain" value={m.domain} mono={false} />
                  <Row label="Account" value={short(m.account, 4)} />
                  <Row label="Scheme · version" value={`${m.schemeId} · ${m.keyVersion}`} last />
                  <T role="bodySm">{m.purpose}</T>
                </View>
              );
            })()}
            <Note tone="signal" title="Never paste or share this signature">Anyone who has it can see and take every private payment sent to you. Omega only asks for it during its own key setup, straight from your wallet.</Note>
            {canSign ? (
              ownMeta ? (
                <>
                  <Note tone="good" title="Keys ready on this phone">Your viewing key is in memory for this screen only. Check for payments below.</Note>
                  {registered.status === 'ok' && registered.data?.toLowerCase() !== ownMeta.toLowerCase() ? (
                    <HandOff
                      ready
                      signLabel="Publish my code (optional)"
                      steps={[stepFrom('Publish private address code', 'approve', account, (({ chainId, to, data, value }) => ({ chainId, to, data, value }))(createStealthApi(readClient()).buildRegisterTx(ownMeta)), { chainId: 4663, assetId: '4663:native', amountRaw: '0' })]}
                      omegaFee="None"
                    />
                  ) : null}
                </>
              ) : (
                <Btn label="Set up with my wallet" icon="key" hint="Your wallet on this phone signs the message above. The signature never leaves the phone." onPress={() => setAsk(true)} />
              )
            ) : (
              <>
                <AvailabilityTag state={getFeature('mobile').availability} />
                <Btn label="Sign in wallet" disabled hint="Set up a wallet on this phone to sign this here. Signing with another wallet app (WalletConnect) is coming soon." />
              </>
            )}
            <AuthSheet
              visible={ask}
              onClose={() => setAsk(false)}
              title="Set up private addresses"
              cta="Sign and set up"
              action={async (auth) => {
                const api = createStealthApi(readClient());
                const sig = await withSigner(auth, account, (a) => a.signTypedData(api.keySetupTypedData(account) as Parameters<typeof a.signTypedData>[0]));
                forgetKeys(keysRef.current);
                const k = await api.keysFromSignature(account, sig);
                keysRef.current = k;
                setOwnMeta(k.stealthMetaAddress);
                setScan(null);
              }}
            />
          </View>
        ) : null}
      </Section>

      <Section label="PAYMENTS TO YOU" n="03" right={<FeatureTag id="stealth-addresses" />}>
        <T role="bodySm">Looks through every private payment on Robinhood Chain since block {defaultScanFrom().toString()} and checks, on this phone only, which ones are yours. The service we load data from only sees that the public list was read.</T>
        <Btn
          kind="secondary"
          label={busy ? 'Checking…' : scan ? 'Check again' : 'Check for payments'}
          disabled={busy || !keysRef.current}
          hint={keysRef.current ? 'View only. We only count confirmed payments, so one we show can\'t disappear.' : isDemo ? 'Create demo keys first.' : 'This needs your viewing key, which comes from the wallet signature above.'}
          onPress={async () => {
            setBusy(true);
            setErr(null);
            try {
              setScan(await scanIncoming(readClient(), keysRef.current!));
            } catch (e) {
              recordError(e);
              setErr(errText(e));
            } finally {
              setBusy(false);
            }
          }}
        />
        {busy ? <ActivityIndicator color={c.inkMuted} /> : null}
        {err ? <Note tone="signal" title="Check failed">{`${err}. We show nothing rather than a half answer.`}</Note> : null}
        {scan ? (
          <View>
            <Row label="Payments to you" value={String(scan.payments.length)} />
            <Row label="Private payments checked" value={String(scan.total)} />
            <Row label="Blocks covered" value={`${scan.scannedFrom} → ${scan.scannedTo}`} />
            <Row label="Finished" value={scan.complete ? 'Yes' : 'No, stopped early'} last />
            {scan.payments.map((pm) => (
              <Row key={`${pm.transactionHash}-${pm.logIndex}`} label={`Block ${pm.blockNumber}`} value={short(pm.stealthAddress, 4)} sub={`sent by ${short(pm.caller, 4)}`} />
            ))}
            {scan.errors.length ? <Note tone="dotted" title="Stopped early">{scan.errors.join(' · ')}</Note> : null}
            {isDemo && scan.payments.length === 0 ? (
              <T role="bodySm" muted>
                Nobody ever paid these pretend keys, so nothing is found. That's expected.
              </T>
            ) : null}
            <Stamp tone="dotted">MOVING A PAYMENT ISN’T AVAILABLE ON THE PHONE APP YET</Stamp>
          </View>
        ) : null}
      </Section>

      <Section label="LOOK UP SOMEONE'S PRIVATE ADDRESS CODE" n="04" right={<FeatureTag id="stealth-addresses" />}>
        <Field label="ADDRESS ON ROBINHOOD CHAIN" placeholder="0x…" autoCapitalize="none" value={lookup} onChangeText={(t) => { setLookup(t); setLookupRes(null); setLookupErr(null); }} />
        <Btn
          kind="quiet"
          label="Look up"
          disabled={!checkAddressInput(lookup).ok}
          onPress={async () => {
            const a = checkAddressInput(lookup);
            if (!a.ok) return;
            try {
              setLookupErr(null);
              setLookupRes({ addr: a.address, meta: await lookupRegistered(readClient(), a.address) });
            } catch (e) {
              setLookupErr(errText(e));
            }
          }}
        />
        {lookupErr ? <Note tone="signal" title="Couldn't look it up">{`${lookupErr}. Try again in a moment.`}</Note> : null}
        {lookupRes ? <Row label={short(lookupRes.addr, 4)} value={lookupRes.meta ? short(lookupRes.meta, 8) : 'Not registered'} last /> : null}
        <T role="bodySm" muted>
          {STEALTH_PRIVACY_NOTES.recommendation}
        </T>
      </Section>
    </Screen>
  );
}
