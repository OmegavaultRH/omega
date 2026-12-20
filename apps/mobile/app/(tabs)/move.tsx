/**
 * Send & receive. Send: public, stealth (a fresh one-time address for the recipient, ERC-5564) and private (needs
 * privacy pools). Labels come from the registry: `mobile-wallet-send` (opens with the store release), combined with
 * the kind's own entry. Receive: QR + address, and the stealth meta-address.
 * Every send is checked (address typos, clipboard swaps, lookalikes of your contacts), simulated, and signed on this
 * phone after a review.
 */
import { useEffect, useMemo, useState } from 'react';
import { Share, Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import { formatUnits, getAddress } from 'viem';
import { getFeature, type AvailabilityLabel } from '@omega/domain';
import { phoneSendAvailability } from '../../src/lib/phoneAvailability';
import { STORE_BUILD_HIDES_UNFINISHED } from '../../src/lib/storeBuild';

import { createStealthApi, type PreparedStealthSend } from '@omega/sdk/stealth';
import { setState, useApp } from '../../src/state/store';
import { readClient, readPortfolio, useLoad } from '../../src/chain/reads';
import { useOmegaFeeText } from '../../src/chain/omegaFeeLive';
import { assessRecipient } from '../../src/lib/clipboard';
import { ADDRESS_ERRORS } from '../../src/lib/address';
import { registryTokens } from '../../src/lib/anyToken';
import { parseSendAmount, planPublicSend, sendApprovalIntent, sendFeeCharger, stealthAnnounceIntent, stealthPaymentIntent, stealthViaOmegaIntent, type SendAsset } from '../../src/lib/sendIntent';
import { readErc20Allowance, resolveOmegaFee } from '@omega/chain';
import { DEMO_ADDR } from '../../src/lib/demoAddresses';
import { gType, radius, space, useTheme } from '../../src/theme';
import { AddressBlock, AmountInput, AvailabilityTag, Badge, Btn, Card, Choice, DemoStamp, Field, Glass, Icon, Note, PressScale, Row, Screen, SectionHeader, T, type IconName } from '../../src/ui';
import { Qr } from '../../src/ui/Qr';
import { NeedWallet, SignSheet } from '../../src/ui/sign';
import { tap } from '../../src/platform/haptics';
import type { TxIntent } from '../../src/wallet/tx';

/**
 * A send from this phone's wallet is only as available as the phone wallet itself (registry `mobile-wallet-send`,
 * treated as Live in the store build: src/lib/storeBuild.ts), and never more available than the kind of send it is.
 */
const phoneSend = phoneSendAvailability;

/**
 * Send kinds the phone offers. "Private" (a payment spent from a privacy-pool note into a receive code) is not part of
 * the phone's privacy-pool screens, which deposit, withdraw and exit; the store build hides it.
 */
const KINDS: readonly Kind[] = STORE_BUILD_HIDES_UNFINISHED ? ['public', 'stealth'] : ['public', 'stealth', 'private'];

type Tab = 'send' | 'receive';
type Kind = 'public' | 'stealth' | 'private';

export default function Move() {
  const p = useLocalSearchParams<{ tab?: string; to?: string; kind?: string }>();
  const [tab, setTab] = useState<Tab>(p.tab === 'receive' ? 'receive' : 'send');
  useEffect(() => {
    if (p.tab === 'receive' || p.tab === 'send') setTab(p.tab);
  }, [p.tab]);
  return (
    <Screen title={tab === 'send' ? 'Send' : 'Receive'} kicker="MOVE MONEY" back={false}>
      <Choice label="Send or receive" value={tab} onChange={setTab} options={[{ key: 'send', label: 'Send' }, { key: 'receive', label: 'Receive' }]} />
      {tab === 'send' ? <SendFlow initialTo={p.to} initialKind={p.kind === 'stealth' || (p.kind === 'private' && KINDS.includes('private')) ? p.kind : 'public'} /> : <ReceivePanel />}
    </Screen>
  );
}

// ---------------------------------------------------------------------------------------------------------------

function KindCard({ k, on, onPress }: { k: Kind; on: boolean; onPress: () => void }) {
  const { g } = useTheme();
  const meta: Record<Kind, { title: string; line: string; icon: IconName; availability: AvailabilityLabel }> = {
    public: { title: 'Public', line: 'A normal transfer.', icon: 'send', availability: phoneSend() },
    stealth: { title: 'Stealth', line: 'Fresh address each time.', icon: 'stealth', availability: phoneSend('stealth-addresses') },
    private: { title: 'Private', line: 'From a privacy pool.', icon: 'privacy', availability: phoneSend('private-sends') },
  };
  const m = meta[k];
  return (
    <PressScale accessibilityRole="radio" accessibilityState={{ selected: on }} accessibilityLabel={`${m.title} send. ${m.availability}`} onPress={() => { tap(); onPress(); }} style={{ flex: 1 }}>
      <Glass level={on ? 'strong' : 'weak'} r={radius.lg} style={{ padding: space[3], gap: 6, minHeight: 112, boxShadow: on ? `inset 0 0 0 1.5px ${g.text}` : undefined } as object}>
        <Icon name={m.icon} size={20} color={on ? g.text : g.text2} />
        <Text style={[gType('headline'), { color: g.text, fontSize: 15 }]}>{m.title}</Text>
        <Text style={[gType('label'), { color: g.text2, fontWeight: '400', fontSize: 11.5, lineHeight: 15 }]}>{m.line}</Text>
        <AvailabilityTag state={m.availability} compact />
      </Glass>
    </PressScale>
  );
}

const tokens = registryTokens().filter((t) => t.symbol === 'USDG');

function SendFlow({ initialTo, initialKind }: { initialTo?: string | undefined; initialKind: Kind }) {
  const { g } = useTheme();
  const router = useRouter();
  const mode = useApp((s) => s.mode);
  const watched = useApp((s) => s.watch);
  const wallet = useApp((s) => s.wallet);
  const book = useApp((s) => s.addressBook);
  const lastCopied = useApp((s) => s.lastCopiedByApp);
  const [kind, setKind] = useState<Kind>(initialKind);
  const [asset, setAsset] = useState<'ETH' | 'USDG'>('ETH');
  const [to, setTo] = useState(initialTo ?? '');
  const [pasted, setPasted] = useState(false);
  const [ack, setAck] = useState(false);
  const [amountText, setAmountText] = useState('');
  const [intent, setIntent] = useState<TxIntent | null>(null);
  const [stealth, setStealth] = useState<{ prep: PreparedStealthSend; step: 1 | 2 } | null>(null);
  /** The intent on the sheet is the exact permission for the Omega send contract; the send follows once it is confirmed. */
  const [approving, setApproving] = useState(false);
  const [prepErr, setPrepErr] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(false);
  const isDemo = mode === 'demo';
  const from = watched?.address as `0x${string}` | undefined;
  const canSign = !!from && !!wallet && wallet.accounts.some((a) => a.address.toLowerCase() === from.toLowerCase());

  const [folio, reloadFolio] = useLoad(mode === 'watch' && from ? `send-folio-${from}` : null, () => readPortfolio(from!, tokens));
  const tokenMeta = tokens[0];
  const decimals = asset === 'ETH' ? 18 : (tokenMeta?.decimals ?? 6);
  const held = folio.status === 'ok' ? folio.data.holdings.find((h) => h.symbol === asset)?.raw ?? null : null;

  const sendAsset: SendAsset = asset === 'ETH' ? { symbol: 'ETH' } : { symbol: asset, address: tokenMeta!.address, decimals };
  const { amount, error: amountErr } = parseSendAmount(amountText, sendAsset, held);

  const isMeta = kind === 'stealth' && /^st:|^0x[0-9a-fA-F]{132}$/.test(to.trim());
  const assessment = useMemo(() => assessRecipient(isMeta ? DEMO_ADDR.placeholder : to, { addressBook: book, lastCopiedByApp: lastCopied, pasted }), [to, book, lastCopied, pasted, isMeta]);
  const recipientOk = isMeta || (assessment.input.ok && assessment.level !== 'block' && (assessment.level !== 'warn' || ack));
  const feeText = useOmegaFeeText(kind === 'stealth' ? 'STEALTH_SEND' : 'PUBLIC_SEND', amount ?? 0n, (v) => `${formatUnits(v, decimals)} ${asset}`);

  const review = async () => {
    if (!from || amount === null || amountErr) return;
    setPrepErr(null);
    setApproving(false);
    setPreparing(true);
    try {
      const rc = readClient();
      // Omega fee, read live from the deployed fee table now (same rule as the extension): a plain transfer while the
      // rate is 0; above 0 the send goes through the Omega send contract. A failed read stops here; nothing is guessed.
      const fee = await resolveOmegaFee(rc, kind === 'stealth' ? 'STEALTH_SEND' : 'PUBLIC_SEND');
      const charger = sendFeeCharger(fee, kind === 'stealth' ? 'STEALTH_SEND' : 'PUBLIC_SEND', amount);
      const token = 'address' in sendAsset ? sendAsset : null;
      const allowance = charger && token ? (await readErc20Allowance(rc, token.address, from, charger)).raw : undefined;
      if (kind === 'public') {
        if (!assessment.input.ok) return;
        const plan = planPublicSend(from, assessment.input.address, sendAsset, amount, fee, allowance);
        setApproving(plan.step === 'approve');
        setIntent(plan.intent);
        return;
      }
      if (kind === 'stealth') {
        const api = createStealthApi(rc);
        const target = isMeta ? { metaAddress: to.trim() } : assessment.input.ok ? { registrant: assessment.input.address } : null;
        if (!target) throw new Error('Enter a stealth meta-address (st:eth:0x…) or the address of someone who registered one.');
        const what = asset === 'ETH' ? ({ kind: 'native', amount } as const) : ({ kind: 'erc20', token: tokenMeta!.address, amount } as const);
        if (charger) {
          if (token && (allowance ?? 0n) < amount) {
            setApproving(true);
            setIntent(sendApprovalIntent(from, token, amount, charger));
            return;
          }
          // One transaction through the Omega send contract: the fee, the payment and the public note together.
          const prep = await api.prepareSendViaOmega(target, what, { maxFeeBps: fee.bps });
          setStealth(null);
          setIntent(stealthViaOmegaIntent(from, prep, sendAsset, amount));
          return;
        }
        const prep = await api.prepareSend(target, what);
        setStealth({ prep, step: 1 });
        setIntent(stealthPaymentIntent(from, prep, sendAsset, amount));
      }
    } catch (e) {
      setPrepErr(e instanceof Error ? e.message.split('\n')[0]!.slice(0, 220) : String(e));
    } finally {
      setPreparing(false);
    }
  };

  return (
    <>
      <View style={{ flexDirection: 'row', gap: space[2] }}>
        {KINDS.map((k) => (
          <KindCard key={k} k={k} on={kind === k} onPress={() => setKind(k)} />
        ))}
      </View>

      {kind === 'private' ? (
        // Never shown in the store build (KINDS has no 'private' there); the guard keeps the hidden Privacy link out of it.
        STORE_BUILD_HIDES_UNFINISHED ? null : (
          <Card>
            <T role="heading">Private send</T>
            <T role="bodySm" muted>{getFeature('private-sends').availabilityText}</T>
            <Note tone="dotted" title="What stays public">The amount and the time. The recipient gets a new private note or a stealth address.</Note>
            <Btn kind="secondary" label="See how it works" onPress={() => router.push('/privacy?step=actions')} />
          </Card>
        )
      ) : (
        <>
          {isDemo ? (
            <Card>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                <T role="label">Demo mode</T>
                <DemoStamp />
              </View>
              <T role="bodySm" muted>The demo has no real wallet, so it can't send. Try the address checks and the review on the demo vault send.</T>
              <Btn kind="secondary" label="Open the demo review" onPress={() => router.push('/send?demo=1')} />
            </Card>
          ) : null}

          <Card>
            <SectionHeader label="To" />
            <Field
              label={kind === 'stealth' ? 'Stealth meta-address or registered address' : 'Robinhood Chain address'}
              placeholder={kind === 'stealth' ? 'st:eth:0x… or 0x…' : '0x…'}
              value={to}
              onChangeText={(t) => {
                setTo(t);
                setPasted(false);
                setAck(false);
                setIntent(null);
              }}
              error={to && !isMeta && !assessment.input.ok ? ADDRESS_ERRORS[assessment.input.reason] : null}
            />
            <View style={{ flexDirection: 'row', gap: space[2] }}>
              <Btn
                kind="secondary"
                size="sm"
                icon="copy"
                label="Paste"
                style={{ flex: 1 }}
                onPress={async () => {
                  const t = (await Clipboard.getStringAsync()).trim();
                  setTo(t);
                  setPasted(true);
                  setAck(false);
                }}
              />
              {book.length ? <Btn kind="secondary" size="sm" icon="wallet" label="Contacts" style={{ flex: 1 }} onPress={() => setTo(book[0]!.address)} /> : null}
            </View>
            {!isMeta && assessment.input.ok ? <AddressBlock label={assessment.known ? `Saved contact · ${assessment.known.label}` : 'New address · not in your contacts'} address={assessment.input.address} /> : null}
            {isMeta ? <Badge tone="info" icon="stealth">Stealth meta-address</Badge> : null}
            {!isMeta
              ? assessment.messages.map((m, i) => (
                  <Note key={i} tone={assessment.level === 'notice' ? 'dotted' : 'signal'} n={assessment.level === 'notice' ? undefined : i + 1} title={assessment.level === 'block' ? 'Stop' : assessment.level === 'warn' ? 'Looks like one of your contacts' : 'Check this'}>
                    {m}
                  </Note>
                ))
              : null}
            {assessment.level === 'warn' && !isMeta ? <Btn kind="secondary" label={ack ? 'Checked' : 'I checked: this is the right address'} onPress={() => setAck(true)} /> : null}
          </Card>

          <Card>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
              <SectionHeader label="Amount" />
              <Choice label="Asset" value={asset} onChange={(a) => { setAsset(a); setIntent(null); }} options={[{ key: 'ETH', label: 'ETH' }, { key: 'USDG', label: 'USDG' }]} />
            </View>
            <AmountInput
              value={amountText}
              onChange={(v) => {
                setAmountText(v);
                setIntent(null);
              }}
              symbol={asset}
              token={{ address: asset === 'ETH' ? 'native' : tokenMeta?.address ?? null, name: asset === 'ETH' ? 'Ether' : tokenMeta?.name ?? null }}
              error={amountText ? amountErr : null}
              sub={held !== null ? `You have ${formatUnits(held, decimals)} ${asset}` : folio.status === 'error' ? "Couldn't read your balance" : mode === 'watch' ? 'Reading balance…' : 'No wallet connected'}
              {...(held !== null && asset !== 'ETH' ? { onMax: () => setAmountText(formatUnits(held, decimals)) } : {})}
            />
            <Row label="Network" value="Robinhood Chain · 4663" />
            <Row label="Omega fee" value={feeText} last />
          </Card>

          {kind === 'stealth' ? (
            <Note tone="info" title="What a stealth send hides">Which account the payment is for. The sender, token and amount stay public. It takes two signatures: the payment, then a public note so the recipient can find it.</Note>
          ) : null}
          {prepErr ? <Note tone="bad" title="Could not prepare the send">{prepErr}</Note> : null}

          {canSign ? (
            <Btn label={preparing ? 'Preparing…' : 'Review'} busy={preparing} icon="eye" size="lg" disabled={!recipientOk || amount === null || !!amountErr} onPress={review} />
          ) : !isDemo ? (
            <NeedWallet action="send" />
          ) : null}
          {folio.status === 'error' ? <Btn kind="quiet" size="sm" label="Read balance again" onPress={reloadFolio} /> : null}
        </>
      )}

      <SignSheet
        visible={!!intent}
        onClose={() => {
          setIntent(null);
          setStealth(null);
          setApproving(false);
        }}
        intent={intent}
        omegaFee={feeText}
        summary={[
          { label: 'You send', value: amount !== null ? `${formatUnits(amount, decimals)} ${asset}` : '—', strong: true },
          { label: kind === 'stealth' ? 'To (one-time address)' : 'To', value: stealth ? stealth.prep.stealthAddress : assessment.input.ok ? getAddress(assessment.input.address) : to },
          ...(approving ? [{ label: 'Step', value: `Permission for the Omega send contract to move exactly this ${asset}, never more (1 of 2)` }] : []),
          ...(stealth ? [{ label: 'Step', value: stealth.step === 1 ? 'Payment (1 of 2)' : 'Public note so they can find it (2 of 2)' }] : []),
        ]}
        onDone={(r) => {
          // Permission confirmed: plan the send again (fresh fee read and allowance), which now opens the send itself.
          if (approving && r.stage === 'confirmed') {
            setApproving(false);
            setTimeout(() => void review(), 400);
            return;
          }
          if (stealth && stealth.step === 1 && r.stage === 'confirmed' && from) {
            setStealth({ prep: stealth.prep, step: 2 });
            setIntent(stealthAnnounceIntent(from, stealth.prep));
          }
          if (r.stage === 'confirmed') reloadFolio();
        }}
      />
    </>
  );
}

// ---------------------------------------------------------------------------------------------------------------

function ReceivePanel() {
  const { g } = useTheme();
  const router = useRouter();
  const mode = useApp((s) => s.mode);
  const watched = useApp((s) => s.watch);
  const wallet = useApp((s) => s.wallet);
  const [copied, setCopied] = useState(false);
  const demo = mode === 'demo';
  const address = demo ? DEMO_ADDR.vault : mode === 'watch' && watched ? watched.address : null;
  const own = !!wallet && !!watched && wallet.accounts.some((a) => a.address.toLowerCase() === watched.address.toLowerCase());
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 2500);
    return () => clearTimeout(t);
  }, [copied]);

  if (!address) {
    return <NeedWallet action="receive" />;
  }
  return (
    <>
      <Card hero style={{ alignItems: 'center', gap: space[4] }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, alignSelf: 'stretch', justifyContent: 'space-between' }}>
          <View>
            <Text style={[gType('label'), { color: g.text2 }]}>{demo ? 'Demo address' : own ? 'Your address' : 'Watched address'}</Text>
            <Text style={[gType('headline'), { color: g.text }]}>Robinhood Chain · 4663</Text>
          </View>
          {demo ? <DemoStamp /> : null}
        </View>
        <Qr value={address} size={220} label={`QR code of address ${address}`} />
        <AddressBlock address={address} />
        <View style={{ flexDirection: 'row', gap: space[2], alignSelf: 'stretch' }}>
          <Btn
            style={{ flex: 1 }}
            label={copied ? 'Copied' : 'Copy'}
            icon={copied ? 'check' : 'copy'}
            onPress={async () => {
              await Clipboard.setStringAsync(address);
              setState({ lastCopiedByApp: address }, false);
              setCopied(true);
            }}
          />
          <Btn style={{ flex: 1 }} kind="secondary" label="Share" icon="link" onPress={() => Share.share({ message: address }).catch(() => undefined)} />
        </View>
      </Card>
      <Note tone="signal" title="Only on Robinhood Chain">Money sent from another network to this address can be lost. The QR code holds just the address: no amount, no secret.</Note>
      {demo ? <Note tone="dotted">This is a demo address, not a real vault. Don't send money here.</Note> : null}
      <Card onPress={() => router.push('/stealth')} label="Stealth address">
        <View style={{ flexDirection: 'row', gap: space[3], alignItems: 'center' }}>
          <View style={{ width: 40, height: 40, borderRadius: 13, backgroundColor: g.fill2, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name="stealth" size={20} />
          </View>
          <View style={{ flex: 1, gap: 2 }}>
            <T role="label">Receive privately</T>
            <T role="bodySm" muted>Share a stealth meta-address: each payer sends to a fresh one-time address only you can link.</T>
          </View>
          <Icon name="chevron" size={16} color={g.text3} />
        </View>
      </Card>
      {STORE_BUILD_HIDES_UNFINISHED ? null : (
      <Card onPress={() => router.push('/privacy?step=code')} label="Private receive code">
        <View style={{ flexDirection: 'row', gap: space[3], alignItems: 'center' }}>
          <View style={{ width: 40, height: 40, borderRadius: 13, backgroundColor: g.fill2, alignItems: 'center', justifyContent: 'center' }}>
            <Icon name="privacy" size={20} />
          </View>
          <View style={{ flex: 1, gap: 2 }}>
            <T role="label">Private receive code</T>
            <T role="bodySm" muted>For payments from a privacy pool. Coming soon.</T>
          </View>
          <Icon name="chevron" size={16} color={g.text3} />
        </View>
      </Card>
      )}
    </>
  );
}
