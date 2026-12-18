/**
 * Bridge route comparison (canonical vs Across vs Relay) and partner-bridge tracking, used by the Bridge page.
 * Quotes are read-only API calls. A partner deposit is built (Across) or accepted (Relay) only for pinned contracts,
 * decoded and checked against the request; the user's own wallet signs.
 */
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { AMOUNT_ERROR_COPY, Button, EmptyState, Field, formatFixed, parseAmountInput, Receipt, Row, RuledList, Stamp, type AmountParse } from '@omega/design';
import { openConnectWallet } from '../state/walletPanel.ts';
import { ETH_TOK, TokenButton, TokenPickerDialog, type BridgeTok } from '../components/TokenPicker.tsx';
import './bridge.css';
import { acrossDepositStatus, BRIDGE_TOKENS, defaultFeeTable, feeProduct, formatBps, explorerTxUrl, readAcrossDeposit, readErc20Allowance, readErc20Balance, relayRequestStatus, bridgeTokenPair, quoteXChainRetryableGas, readXChainEscrow, readXChainFill, xchainIntentsFromLogs, xchainTransferState, XCHAIN_STATE_TEXT, type AcrossStatus, type RelayStatus, type XChainIntent, type XChainTransferState } from '@omega/chain';
import { formatUnits, gasReserveFor } from '@omega/domain';
import { DEFAULT_GAS_RESERVE } from '../flows/amountInput.ts';
import { z } from 'zod';
import { Note, QueryView, ExtLink, Section, StateWord, FeatureStamp, shortHex } from '../app/ui.tsx';
import { useView } from '../app/hooks.ts';
import { useQuery } from '../data/queryCache.ts';
import { readClient } from '../data/clients.ts';
import { chainName, type BridgeStep } from '../flows/bridge.ts';
import { compareRoutes, destinationsFrom, FILL_TEXT, partnerSpender, planAcross, planRelay, type RouteRow, type TrackedPartner } from '../flows/partnerBridge.ts';
import { createStore, useStore } from '../lib/store.ts';
import { acrossOmegaFee, bridgeAppFee, loadFeeTable, officialBridgeFeeBps, relayOmegaFee } from '../flows/fees.ts';
import { load, save } from '../lib/persist.ts';
import { parseMarginPercent, planXChainCancel, planXChainOpen, planXChainRefund, quoteOmegaRoute, xchainSource, XCHAIN_DEFAULT_MARGIN_BPS, type TrackedXChain } from '../flows/xchain.ts';
import { bridgeRecipient } from '../flows/bridgeRecipient.ts';
import { bridgeTracked as tracked, FILL_WORD, fillPlain, usePartnerFill } from '../components/BridgeWatch.tsx';
export { FILL_WORD, fillPlain, usePartnerFill };

type Asset = 'ETH' | 'WETH' | 'USDG' | 'USDC';

const XTrackedSchema = z
  .array(z.object({ originChainId: z.number().int(), endpoint: z.string().regex(/^0x[0-9a-fA-F]{40}$/), txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/), at: z.number().int() }))
  .max(50);
export const xTracked = createStore<TrackedXChain[]>(load('bridgeXChainTracked', XTrackedSchema, []) as TrackedXChain[]);
xTracked.subscribe(() => save('bridgeXChainTracked', xTracked.get()));

export interface PartnerBuilt {
  steps: BridgeStep[];
  summary: string;
  values: (s: BridgeStep) => Record<string, unknown>;
  after: (hash: `0x${string}`, s: BridgeStep) => void;
  /** For the one-click progress card: what moves where, and how to follow it. */
  progress?: BridgeProgressInfo;
}

export interface BridgeProgressInfo {
  provider: 'across' | 'relay' | 'omega';
  routeName: string;
  from: number;
  to: number;
  send: string;
  receive: string;
  eta: string;
  recipient: string;
  requestId?: `0x${string}`;
}

/** Transfers the progress card is showing right now: the trackers below leave them out (no double card). */
export const activeBridgeTx = createStore<string[]>([]);


const name = (id: number) => (id === 4663 ? 'Robinhood Chain' : chainName(id));

const tokOf = (chainId: number, sym: 'WETH' | 'USDG' | 'USDC', logo?: string): BridgeTok | null => {
  const t = BRIDGE_TOKENS[chainId]?.[sym];
  return t ? { address: t.address.toLowerCase() as `0x${string}`, symbol: sym, decimals: t.decimals, verified: true, ...(logo ? { logo } : {}) } : null;
};
/** Chains whose own coin is ETH. On the others (Polygon, BNB, Avalanche, HyperEVM, Monad) "native" is not ETH. */
const ETH_NATIVE = new Set([4663, 1, 8453, 42161, 10, 130, 480, 57073, 59144, 324]);
/** What a new destination starts from: its ETH, else its WETH, else its USDC. */
function defaultOut(dest: number): BridgeTok {
  return ETH_NATIVE.has(dest) ? ETH_TOK : (tokOf(dest, 'WETH') ?? tokOf(dest, 'USDC') ?? ETH_TOK);
}
/** The pinned asset pairs Across (and the Omega bridge) also carry; anything else is Relay any-token. */
function pinnedAsset(origin: number, dest: number, i: BridgeTok, o: BridgeTok): Asset | null {
  const same = (t: BridgeTok, a?: string) => t.address !== 'native' && !!a && t.address.toLowerCase() === a.toLowerCase();
  if (i.address === 'native' && o.address === 'native') return ETH_NATIVE.has(dest) ? 'ETH' : null;
  if (same(i, BRIDGE_TOKENS[origin]?.WETH?.address) && same(o, BRIDGE_TOKENS[dest]?.WETH?.address)) return 'WETH';
  if (origin === 4663 && same(i, BRIDGE_TOKENS[4663]?.USDG?.address) && same(o, BRIDGE_TOKENS[dest]?.USDC?.address)) return 'USDG';
  if (origin === 1 && same(i, BRIDGE_TOKENS[1]?.USDC?.address) && same(o, BRIDGE_TOKENS[4663]?.USDG?.address)) return 'USDC';
  return null;
}


export function RouteCompare({ challengeSeconds, onBuilt, onCanonical }: { challengeSeconds: number; onBuilt: (b: PartnerBuilt) => void; onCanonical: () => void }) {
  const v = useView();
  const [origin, setOrigin] = useState<4663 | 1>(4663);
  const [dest, setDest] = useState(1);
  const [inTok, setInTok] = useState<BridgeTok>(ETH_TOK);
  const [outTok, setOutTok] = useState<BridgeTok>(ETH_TOK);
  const [picking, setPicking] = useState<null | 'in' | 'out'>(null);
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<AmountParse>({ raw: null, error: null });
  const [recipient, setRecipient] = useState('');
  const [marginText, setMarginText] = useState((XCHAIN_DEFAULT_MARGIN_BPS / 100).toFixed(2));
  const [editTo, setEditTo] = useState(false);
  const [rows, setRows] = useState<RouteRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const pinned = pinnedAsset(origin, dest, inTok, outTok);
  const asset: Asset = pinned ?? 'ETH';
  const decimals = inTok.decimals;
  const outDec = outTok.decimals;
  const inSym = inTok.symbol.replace(/^\$+/, '');
  const outSymbol = outTok.symbol.replace(/^\$+/, '');
  const fmt = (x: bigint) => `${formatUnits(x, decimals)} ${inSym}`;
  const fmtOut = (x: bigint) => `${formatUnits(x, outDec)} ${outSymbol}`;
  const reset = () => setRows(null);
  // Same balance line as Swap: the send token on the From chain, read from that chain.
  const balQ = useQuery<bigint>(
    v.account ? `bridge:bal:${origin}:${inTok.address}:${v.account.toLowerCase()}` : null,
    async () => {
      const rc = readClient(origin);
      const raw = inTok.address === 'native' ? await rc.client.getBalance({ address: v.account! }) : (await readErc20Balance(rc, inTok.address as `0x${string}`, v.account!)).raw;
      return { data: raw, source: rc.provider };
    },
    { refetchMs: 30_000, maxAgeMs: 20_000 },
  );
  const balance = balQ.data;
  // Max: everything for a token; for ETH, everything minus the network fee (live gas price ×2, 500k gas, never below the
  // Swap reserve) so the transaction still goes through.
  const [maxBusy, setMaxBusy] = useState(false);
  const setMax = async () => {
    if (balance === undefined) return;
    let spend = balance;
    if (inTok.address === 'native') {
      setMaxBusy(true);
      try {
        const gp = await readClient(origin).client.getGasPrice();
        const live = gasReserveFor(500_000n, gp * 2n);
        const reserve = live > DEFAULT_GAS_RESERVE ? live : DEFAULT_GAS_RESERVE;
        spend = balance > reserve ? balance - reserve : 0n;
      } catch {
        spend = balance > DEFAULT_GAS_RESERVE * 10n ? balance - DEFAULT_GAS_RESERVE * 10n : 0n;
      } finally {
        setMaxBusy(false);
      }
    }
    const t = formatFixed(spend, decimals, decimals).text.replace(/,/g, '');
    setAmount(t.includes('.') ? t.replace(/0+$/, '').replace(/\.$/, '') : t);
  };

  // Only the newest price request may fill the routes (the amount can change while an older one is still loading).
  const quoteSeq = useRef(0);
  const compare = async () => {
    const mine = ++quoteSeq.current;
    setErr(null);
    setRows(null);
    if (!v.account) return setErr('Connect your wallet first. Prices are made for the address that will send.');
    if (!parsed.raw || parsed.error) return setErr('Enter a valid amount.');
    const r = bridgeRecipient(recipient, v.account);
    if ('error' in r) return setErr(r.error);
    const to = r.to;
    setBusy(true);
    // A smart account (a Safe, a contract wallet via WalletConnect) usually has no account at the same address on the
    // destination chain: require an explicit recipient, and leave out Relay, which refunds to the sender's address on
    // the destination chain (audit 2026-12-18, M2). EIP-7702 delegated EOAs keep their key everywhere.
    let smartAccount = false;
    try {
      const code = await readClient(origin).client.getCode({ address: v.account as `0x${string}` });
      smartAccount = !!code && code !== '0x' && !/^0xef0100/i.test(code);
    } catch {
      setBusy(false);
      return setErr('Your account could not be read on this chain. Try again in a moment.');
    }
    if (smartAccount && !recipient.trim()) {
      setBusy(false);
      return setErr('Your account is a smart account (a contract). Its address on the other chain may not be yours, so enter the recipient address there.');
    }
    try {
      // Omega fast-bridge fee: only from the live on-chain fee table (none before it is deployed).
      // Across and official-bridge fees: only once Omega's fee contracts are deployed on the origin chain.
      const table = await loadFeeTable(origin).catch(() => defaultFeeTable(origin));
      const appFee = origin === 4663 ? bridgeAppFee(table) : undefined;
      // From Ethereum, only ETH / WETH go through the Omega Across contract: a USDC fee would arrive on Robinhood Chain
      // as a bridged token the FeeCollector does not list yet, and sit in the sink (contracts audit 2026-12-18, L-01).
      const acrossFee = origin === 1 && asset === 'USDC' ? undefined : acrossOmegaFee(table, origin);
      const relayFee = relayOmegaFee(table, origin);
      const officialFeeBps = officialBridgeFeeBps(table, origin);
      let marginBps: number;
      try {
        marginBps = parseMarginPercent(marginText);
      } catch (e) {
        setBusy(false);
        return setErr((e as Error).message);
      }
      const src = xchainSource(v.env, origin);
      const tokens = pinned ? undefined : { input: { address: inTok.address, symbol: inSym, decimals: inTok.decimals }, output: { address: outTok.address, symbol: outSymbol, decimals: outTok.decimals } };
      const [partners, omega] = await Promise.all([
        compareRoutes({ originChainId: origin, destinationChainId: dest, asset, amount: parsed.raw, depositor: v.account, recipient: to, ...(tokens ? { tokens } : {}) }, { challengeSeconds, ...(appFee ? { appFee } : {}), ...(acrossFee ? { acrossFee } : {}), ...(relayFee ? { relayFee } : {}), ...(officialFeeBps !== undefined ? { officialFeeBps } : {}) }),
        pinned ? quoteOmegaRoute({ originChainId: origin, destinationChainId: dest, asset, amount: parsed.raw, marginBps }, { src, ...(src ? { rc: readClient(origin) } : {}) }) : Promise.resolve(null),
      ]);
      const offered = smartAccount ? partners.filter((x) => x.id !== 'relay') : partners;
      if (mine === quoteSeq.current) setRows(omega ? [...offered, omega] : offered);
    } catch (e) {
      if (mine === quoteSeq.current) setErr((e as Error).message.slice(0, 300));
    } finally {
      if (mine === quoteSeq.current) setBusy(false);
    }
  };
  // Prices load by themselves shortly after the amount (or chains, tokens, recipient) change, like Swap: the
  // "You receive" box never sits at 0.00 for an amount you typed.
  const recipientOk = !!v.account && !('error' in bridgeRecipient(recipient, v.account));
  const autoKey = `${origin}:${dest}:${inTok.address}:${outTok.address}:${parsed.raw ?? ''}:${recipient}:${marginText}:${v.account ?? ''}`;
  useEffect(() => {
    if (!v.account || !parsed.raw || parsed.raw <= 0n || parsed.error || !recipientOk) {
      quoteSeq.current++;
      setBusy(false);
      return;
    }
    const id = window.setTimeout(() => void compare(), 600);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoKey]);

  const choose = async (row: RouteRow) => {
    setErr(null);
    if (row.id === 'canonical') return onCanonical();
    if (!v.account) return;
    if (row.id === 'omega') return chooseOmega(row);
    const q = row.across ?? row.relay;
    if (!q) return;
    try {
      const spender = partnerSpender(row);
      const p = bridgeTokenPair(q.request);
      const allowance = spender ? (await readErc20Allowance(readClient(q.request.originChainId), p.inputToken, v.account, spender)).raw : undefined;
      const steps = row.across ? planAcross(row.across, v.account, allowance) : planRelay(row.relay!, v.account, allowance, Date.now(), row.relayOmega);
      const amt = fmt(q.request.amount);
      const receive = row.receive ?? 0n;
      const minimum = row.relay ? row.relay.minimumOutput : receive;
      // Sending ETH arrives as plain ETH with both Across and Relay: the WETH they route through is unwrapped for the
      // recipient (checked on Across fill 0xb81f…b1a7 on Robinhood Chain: WETH burned, ETH paid out, no WETH left).
      const outSym = pinned ? (p.outputSymbol === 'WETH' && asset === 'ETH' ? 'ETH' : p.outputSymbol) : outSymbol;
      onBuilt({
        steps,
        summary: `${amt} → ${name(q.request.destinationChainId)} via ${row.name}`,
        progress: { provider: row.id as 'across' | 'relay', routeName: row.name, from: q.request.originChainId, to: q.request.destinationChainId, send: amt, receive: `${short(receive, outDec)} ${outSym}`, eta: row.eta.replace(/ \((Across|Relay) estimate\)$/, ''), recipient: q.request.recipient, ...(row.relay?.requestId ? { requestId: row.relay.requestId as `0x${string}` } : {}) },
        after: (h, s) => {
          if (s.id !== 'partner_deposit') return;
          tracked.set((all) => [{ provider: row.id as 'across' | 'relay', originChainId: q.request.originChainId, txHash: h, ...(row.relay?.requestId ? { requestId: row.relay.requestId } : {}), destinationChainId: q.request.destinationChainId, at: Date.now(), send: amt, receive: `${short(receive, outDec)} ${outSym}`, route: row.name }, ...all.filter((x) => x.txHash !== h)].slice(0, 50));
        },
        values: (s) => ({
          origin: 'Omega web (this page)',
          account: v.account ?? '',
          chain: s.id === 'approve' ? `${name(q.request.originChainId)} ${q.request.originChainId}` : `${name(q.request.originChainId)} ${q.request.originChainId} → ${name(q.request.destinationChainId)} ${q.request.destinationChainId}`,
          recipient: s.id === 'approve' ? `Who may spend: ${s.material.recipient} (${row.name}, checked contract)` : `${q.request.recipient} on ${name(q.request.destinationChainId)}`,
          amount: s.id === 'approve' ? `Permission for exactly ${amt}` : amt,
          balanceChange: s.id === 'approve' ? [] : [{ label: `− ${name(q.request.originChainId)}`, value: `${amt} now` }, { label: `+ ${name(q.request.destinationChainId)}`, value: `about ${formatUnits(receive, outDec)} ${outSym} (${row.eta})` }],
          permissions: s.id === 'approve' ? [`${inSym} allowance for ${row.name}: exactly ${amt}`] : [],
          feeProvider: s.id === 'approve' ? 'None' : row.valueLossBps !== undefined ? `${(row.valueLossBps / 100).toFixed(2)}% of the value, fees and price impact together (${row.name}; swap + bridge)` : `${row.fee !== null ? fmt(row.fee) : '?'} (${row.name}; ${row.trustModel})`,
          feeNetwork: `${name(q.request.originChainId)} gas for this transaction, set by your wallet`,
          feeOmega: s.id === 'approve' ? 'None for this step' : row.omegaFee !== null && row.omegaFee > 0n ? `${fmt(row.omegaFee)} (${row.across?.viaOmega ? `${(row.across.viaOmega.bps / 100).toFixed(2)}%, ` : ''}included in the provider fee above)` : row.id === 'relay' ? 'None on this route (Omega adds no fee to Relay transfers yet)' : `None yet. ${formatBps(feeProduct('BRIDGE_ACROSS').startingBps)} once Omega's fee contracts are live on this chain.`,
          slippage: row.relay ? `You get at least ${formatUnits(minimum, outDec)} ${outSym}` : 'Fixed amount from the price shown',
          minReceived: s.id === 'approve' ? 'Not applicable' : `${formatUnits(minimum, outDec)} ${outSym}`,
          expiresAt: q.expiresAt,
        }),
      });
    } catch (e) {
      setErr((e as Error).message.slice(0, 300));
    }
  };

  const chooseOmega = async (row: RouteRow) => {
    const q = row.xchain;
    if (!q || !v.account) return;
    try {
      const r = bridgeRecipient(recipient, v.account);
      if ('error' in r) return setErr(r.error);
      const to = r.to;
      const allowance = q.input ? (await readErc20Allowance(readClient(q.src.chainId), q.input, v.account, q.src.endpoint)).raw : undefined;
      const steps = planXChainOpen({ src: q.src, peer: q.peer, from: v.account, recipient: to, asset: q.asset, input: q.input, output: q.output, amount: q.amount, bps: q.bps, outputAmount: q.outputAmount, ...(allowance !== undefined ? { allowance } : {}) });
      const amt = fmt(q.amount);
      onBuilt({
        steps,
        summary: `${amt} → ${name(q.src.peerChainId)} via the Omega bridge`,
        progress: { provider: 'omega', routeName: 'Omega bridge', from: q.src.chainId, to: q.src.peerChainId, send: amt, receive: fmt(q.outputAmount), eta: row.eta, recipient: to },
        after: (h, s) => {
          if (s.id !== 'xchain_open') return;
          xTracked.set((all) => [{ originChainId: q.src.chainId, endpoint: q.src.endpoint, txHash: h, at: Date.now() }, ...all.filter((x) => x.txHash !== h)].slice(0, 50));
        },
        values: (s) => ({
          origin: 'Omega web (this page)',
          account: v.account ?? '',
          chain: s.id === 'approve' ? `${name(q.src.chainId)} ${q.src.chainId}` : `${name(q.src.chainId)} ${q.src.chainId} → ${name(q.src.peerChainId)} ${q.src.peerChainId}`,
          recipient: s.id === 'approve' ? `Who may spend: ${q.src.endpoint} (Omega bridge contract)` : `${to} on ${name(q.src.peerChainId)}`,
          amount: s.id === 'approve' ? `Permission for exactly ${amt}` : amt,
          balanceChange: s.id === 'approve' ? [] : [{ label: `− ${name(q.src.chainId)}`, value: `${amt} now, held by the Omega bridge contract` }, { label: `+ ${name(q.src.peerChainId)}`, value: `at least ${fmt(q.outputAmount)} once a relayer pays (deadline 1 hour)` }],
          permissions: s.id === 'approve' ? [`${asset} allowance for the Omega bridge: exactly ${amt}`] : [],
          feeProvider: s.id === 'approve' ? 'None' : `${fmt(q.amount - q.fee - q.outputAmount)} relayer margin (${(q.marginBps / 100).toFixed(2)}%), kept by the relayer who pays the recipient`,
          feeNetwork: `${name(q.src.chainId)} gas for this transaction, set by your wallet`,
          feeOmega: s.id === 'approve' ? 'None for this step' : q.fee > 0n ? `${fmt(q.fee)} (${(q.bps / 100).toFixed(2)}%), paid only if your transfer is delivered; refunded transfers pay none` : 'None yet.',
          slippage: 'Fixed: the recipient gets exactly the amount shown, or you get everything back',
          minReceived: s.id === 'approve' ? 'Not applicable' : fmt(q.outputAmount),
          expiresAt: Date.now() + 20 * 60_000,
        }),
      });
    } catch (e) {
      setErr((e as Error).message.slice(0, 300));
    }
  };

  if (v.env !== 'mainnet') {
    return (
      <Note k="Real network only">
        Across and Relay only work on the real Robinhood Chain (4663). Switch to Mainnet in Settings to compare.
      </Note>
    );
  }
  const dests = destinationsFrom(origin);
  const canFlip = dest === 1 || dest === 4663;
  const flip = () => {
    if (!canFlip) return;
    const o = dest as 4663 | 1;
    setOrigin(o);
    setDest(destinationsFrom(o).some((x) => x.chainId === origin) ? origin : destinationsFrom(o)[0]!.chainId);
    // Tokens swap sides too.
    setInTok(outTok);
    setOutTok(inTok);
    setText('');
    setParsed({ raw: null, error: null });
    reset();
  };
  const setAmount = (t: string) => {
    setText(t);
    setParsed(parseAmountInput(t, decimals));
    reset();
  };
  // Only routes that can run now (or that were refused, so the warning stays), best price first.
  const cmp = (a: RouteRow, b: RouteRow) => (a.status === 'ok' ? 0 : 1) - (b.status === 'ok' ? 0 : 1) || ((b.receive ?? 0n) > (a.receive ?? 0n) ? 1 : (b.receive ?? 0n) < (a.receive ?? 0n) ? -1 : 0);
  const shown = (rows ?? []).filter((r) => r.id !== 'canonical' && (r.status === 'ok' || r.status === 'refused')).sort(cmp);
  const best = shown.find((r) => r.status === 'ok' && r.receive !== null);
  // Short amounts on screen (6 decimals, never rounded up); the review shows every digit.
  const short = (x: bigint, dec = decimals) => {
    const t = formatUnits(x, dec);
    const [w, f2 = ''] = t.split('.');
    // Fewer decimals as the whole part grows, so big amounts fit on the card.
    const keep = w!.replace('-', '').length >= 7 ? 0 : w!.replace('-', '').length >= 4 ? 2 : 6;
    const f6 = f2.slice(0, keep).replace(/0+$/, '');
    return f6 ? `${w}.${f6}` : w!;
  };
  const to = recipient.trim() || v.account || '';
  return (
    <div className={`br${rows ? ' has-routes' : ''}`} data-testid="route-compare">
      <TokenPickerDialog
        open={picking !== null}
        chainId={picking === 'out' ? dest : origin}
        chainName={name(picking === 'out' ? dest : origin)}
        account={v.account}
        onClose={() => setPicking(null)}
        onPick={(t) => {
          if (picking === 'in') {
            setInTok(t);
            setText('');
            setParsed({ raw: null, error: null });
          } else setOutTok(t);
          setPicking(null);
          reset();
        }}
      />
      <div className="br-card">
        <div className="br-panel">
          <div className="br-panel__top">
            <span className="br-panel__k">You send</span>
            <ChainPicker
              label="From"
              value={origin}
              options={[{ chainId: 4663, name: 'Robinhood Chain' }, { chainId: 1, name: 'Ethereum' }]}
              onChange={(id) => {
                const o = id as 4663 | 1;
                setOrigin(o);
                setDest(destinationsFrom(o)[0]!.chainId);
                setInTok(ETH_TOK);
                setOutTok(ETH_TOK);
                setText('');
                setParsed({ raw: null, error: null });
                reset();
              }}
            />
          </div>
          {balance !== undefined ? (
            <p className="om-field__aside br-panel__bal" data-testid="bridge-balance">
              Balance {formatFixed(balance, decimals, Math.min(decimals, 6)).text} {inSym}
              <button type="button" className="br-max" onClick={() => void setMax()} disabled={maxBusy || balance === 0n} data-testid="bridge-max">
                Max
              </button>
            </p>
          ) : null}
          <div className="br-panel__amt">
            <input
              className="br-amt"
              aria-label={`Amount (${inSym})`}
              inputMode="decimal"
              autoComplete="off"
              spellCheck={false}
              placeholder="0.00"
              value={text}
              onChange={(e) => setAmount(e.target.value)}
            />
            <TokenButton t={inTok} chainId={origin} label="Send" onClick={() => setPicking('in')} />
          </div>
          {parsed.error && text ? <p className="br-panel__err">Enter a valid amount.</p> : balance !== undefined && parsed.raw !== null && parsed.raw > balance ? <p className="br-panel__err">{AMOUNT_ERROR_COPY.exceeds_balance}</p> : null}
        </div>

        <button type="button" className="br-flip" onClick={flip} disabled={!canFlip} aria-label="Swap direction" title="Swap direction">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M7 4v16M7 20l-4-4M7 20l4-4M17 20V4M17 4l-4 4M17 4l4 4" />
          </svg>
        </button>

        <div className="br-panel">
          <div className="br-panel__top">
            <span className="br-panel__k">You receive</span>
            <ChainPicker
              label="To"
              value={dest}
              options={dests}
              onChange={(id) => {
                setDest(id);
                // A token address belongs to one chain: a new destination starts from its ETH (or WETH / USDC).
                setOutTok(defaultOut(id));
                reset();
              }}
            />
          </div>
          <div className="br-panel__amt">
            <span className={`br-amt br-amt--out${best ? '' : ' is-empty'}${busy && !best ? ' is-loading' : ''}`} data-testid="bridge-receive" aria-busy={busy && !best}>
              {best && best.receive !== null ? short(best.receive, outDec) : busy ? '…' : '0.00'}
            </span>
            <TokenButton t={outTok} chainId={dest} label="Receive" onClick={() => setPicking('out')} />
          </div>
          <div className="br-to">
            <span className="br-to__k">To</span>
            {editTo ? (
              <input className="br-to__in" autoFocus onFocus={(e) => e.currentTarget.scrollIntoView({ block: 'nearest' })} value={recipient} placeholder={v.account ?? '0x…'} onChange={(e) => (setRecipient(e.target.value), reset())} spellCheck={false} aria-label={`Recipient on ${name(dest)}`} />
            ) : (
              <span className={`br-to__v${to ? ' om-data' : ''}`}>{to ? `${to.slice(0, 6)}…${to.slice(-4)}` : 'Your wallet'}</span>
            )}
            <button type="button" className="br-link" onClick={() => setEditTo((x) => !x)}>
              {editTo ? 'Done' : 'Change'}
            </button>
          </div>
        </div>

        {/* The Omega bridge margin only matters once its contracts are deployed; hidden until then. */}
        {pinned && xchainSource(v.env, origin) ? (
          <details className="br-adv">
          <summary>
            Omega bridge relayer margin <b>{marginText}%</b>
          </summary>
          <div className="br-adv__body">
            <input className="om-input" value={marginText} onChange={(e) => (setMarginText(e.target.value), reset())} inputMode="decimal" data-testid="xchain-margin" aria-label="Relayer margin for the Omega bridge (%)" />
            <p>What you offer the relayer who pays first, 0–5%. Too little and nobody may take it; then you get everything back after 1 hour.</p>
          </div>
          </details>
        ) : pinned ? null : (
          <p className="br-adv br-adv--any">Relay swaps and bridges in one step, every call checked.</p>
        )}

        {err ? <p className="br-err" role="alert">{err}</p> : null}

        {v.account ? (
          <Button variant="ink" className="br-go" onClick={() => void compare()} disabled={busy}>
            {busy ? 'Getting prices…' : rows ? 'Refresh prices' : 'Get prices'}
          </Button>
        ) : (
          <Button variant="ink" className="br-go" onClick={openConnectWallet}>
            Connect wallet
          </Button>
        )}
      </div>

      {rows ? (
        <div className="br-routes" role="region" aria-label="Bridge routes">
          {rows.length && !shown.some((r) => r.status === 'ok') ? <p className="br-err">No route can move this right now. Try another amount or token.</p> : null}
          {shown.map((r) => (
            <div key={r.id} className={`br-route${r.status !== 'ok' ? ' is-off' : ''}${best?.id === r.id ? ' is-best' : ''}`} data-testid={`route-${r.id}`}>
              <div className="br-route__head">
                <b>{r.name}</b>
                {best?.id === r.id ? <span className="br-badge">Best price</span> : null}
                {r.status === 'refused' ? <Stamp kind="blocked" size="sm" detail="refused: unknown contract" /> : null}
                <span className="br-route__eta">{r.status === 'ok' ? r.eta.replace(/ \((Across|Relay) estimate\)$/, '') : ''}</span>
              </div>
              {r.status === 'ok' ? (
                <>
                  <div className="br-route__get">
                    <span>You get</span>
                    <b className="om-data" title={r.receive !== null ? fmtOut(r.receive) : undefined}>{r.receive !== null ? `${short(r.receive, outDec)} ${outSymbol}` : 'n/a'}</b>
                  </div>
                  <div className="br-route__fee" title={r.feeText}>
                    <span>Fee</span>
                    <span className="om-data">{r.valueLossBps !== undefined ? `${(r.valueLossBps / 100).toFixed(2)}% (fees + price impact)` : r.fee === null ? 'Network fee only' : `${short(r.fee)} ${inSym}`}</span>
                    <span className="br-route__omega" data-testid={`omega-fee-${r.id}`}>
                      {r.omegaFee !== null && r.omegaFee > 0n ? `Includes Omega fee ${short(r.omegaFee)} ${inSym}` : 'Omega fee: none yet'}
                    </span>
                  </div>
                  <Button size="sm" variant={best?.id === r.id ? 'ink' : 'outline'} className="br-route__go" onClick={() => void choose(r)} disabled={!v.connected} data-testid={`bridge-go-${r.id}`} aria-label={`Bridge with ${r.name}`}>
                    Bridge
                  </Button>
                </>
              ) : (
                <p className="br-route__why" {...(r.status === 'soon' ? { 'data-testid': `route-soon-${r.id}` } : {})}>
                  {r.reason}
                </p>
              )}
            </div>
          ))}
          {rows.some((r) => r.status === 'refused') ? <p className="br-err">A provider asked us to send money to a contract we haven’t checked. We refused that route and built nothing for it.</p> : null}
          <p className="br-fine">Prices last 30–60 seconds. The fee comes out of the amount; the network fee is extra and shown in your wallet.</p>
        </div>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ chain picker
const CHAIN_LOOK: Record<number, { bg: string; fg: string; mark: string }> = {
  4663: { bg: '#00C805', fg: '#0b0b0b', mark: 'R' },
  1: { bg: '#627EEA', fg: '#fff', mark: 'Ξ' },
  8453: { bg: '#0052FF', fg: '#fff', mark: 'B' },
  42161: { bg: '#213147', fg: '#12AAFF', mark: 'A' },
  10: { bg: '#FF0420', fg: '#fff', mark: 'OP' },
};
/** Chain logos, served from /chains/<chainId>.png (Trust Wallet assets / DefiLlama icons, 96 px). */
const CHAIN_LOGOS = new Set([4663, 1, 8453, 42161, 10, 137, 130, 59144, 480, 57073, 324, 56, 43114, 999, 143]);
export function ChainMark({ id, size = 22 }: { id: number; size?: number }) {
  const l = CHAIN_LOOK[id] ?? { bg: 'var(--g-fill-2)', fg: 'var(--g-text)', mark: '?' };
  const [broken, setBroken] = useState(false);
  // Chain logos shipped with the app (/chains/<id>.png); Relay's chain icons for the rest; the letter if both fail.
  if (CHAIN_LOGOS.has(id) && !broken) return <img className="br-cm br-cm--img" src={`/chains/${id}.png`} alt="" width={size} height={size} loading="lazy" decoding="async" onError={() => setBroken(true)} />;
  if (CHAIN_LOOK[id] && !broken) return <img className="br-cm br-cm--img" src={`https://assets.relay.link/icons/${id}/light.png`} alt="" width={size} height={size} referrerPolicy="no-referrer" onError={() => setBroken(true)} />;
  return (
    <span className="br-cm" aria-hidden="true" style={{ width: size, height: size, background: l.bg, color: l.fg, fontSize: l.mark.length > 1 ? size * 0.36 : size * 0.5 }}>
      {l.mark}
    </span>
  );
}

/** A chain menu in the app's own style (the browser's <select> list looked dated). Arrow keys, Enter and Escape work. */
function ChainPicker({ label, value, options, onChange }: { label: string; value: number; options: readonly { chainId: number; name: string }[]; onChange: (id: number) => void }) {
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const cur = options.find((o) => o.chainId === value) ?? options[0];
  useEffect(() => {
    if (!open) return;
    const off = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', off);
    return () => document.removeEventListener('mousedown', off);
  }, [open]);
  const pick = (id: number) => {
    setOpen(false);
    if (id !== value) onChange(id);
  };
  const key = (e: KeyboardEvent) => {
    if (e.key === 'Escape') return setOpen(false);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) {
        setOpen(true);
        setHi(Math.max(0, options.findIndex((o) => o.chainId === value)));
        return;
      }
      setHi((h) => (h + (e.key === 'ArrowDown' ? 1 : options.length - 1)) % options.length);
    }
    if ((e.key === 'Enter' || e.key === ' ') && open) {
      e.preventDefault();
      pick(options[hi]!.chainId);
    }
  };
  return (
    <div className="br-cp" ref={ref} onKeyDown={key}>
      <button
        type="button"
        className="br-cp__btn"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`${label}: ${cur?.name ?? ''}`}
        disabled={options.length < 2 && cur?.chainId === value}
        onClick={() => {
          setHi(Math.max(0, options.findIndex((o) => o.chainId === value)));
          setOpen((x) => !x);
        }}
      >
        {cur ? <ChainMark id={cur.chainId} /> : null}
        <span>{cur?.name}</span>
        {options.length > 1 ? (
          <svg className="br-cp__chev" width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
            <path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ) : null}
      </button>
      {open ? (
        <div className="br-cp__menu" role="listbox" aria-label={label}>
          {options.map((o, i) => (
            <button
              key={o.chainId}
              type="button"
              role="option"
              aria-selected={o.chainId === value}
              className={`br-cp__opt${i === hi ? ' is-hi' : ''}`}
              onMouseEnter={() => setHi(i)}
              onClick={() => pick(o.chainId)}
            >
              <ChainMark id={o.chainId} size={26} />
              <span>{o.name}</span>
              {o.chainId === value ? (
                <svg className="br-cp__tick" width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M3.5 8.5 6.5 11.5 12.5 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

// ------------------------------------------------------------------------------------------------ tracking
export function PartnerTrack() {
  const list = useStore(tracked);
  if (list.length === 0) return null;
  return (
    <>
      {list.map((t) => (
        <PartnerRow key={t.txHash} t={t} onRemove={() => tracked.set((all) => all.filter((x) => x.txHash !== t.txHash))} />
      ))}
    </>
  );
}

/** Arrived transfers leave the list: one seen open fades out, one already settled on load is not shown. */
function useLeaveWhenDone(known: boolean, done: boolean, onRemove: () => void): { hidden: boolean; leaving: boolean } {
  const seenOpen = useRef(false);
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (!known) return;
    if (!done) {
      seenOpen.current = true;
      setLeaving(false);
      return;
    }
    if (!seenOpen.current) return onRemove();
    setLeaving(true);
    const id = window.setTimeout(onRemove, 2600);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [known, done]);
  return { hidden: !known || (done && !seenOpen.current), leaving };
}

function PartnerRow({ t, onRemove }: { t: TrackedPartner; onRemove: () => void }) {
  const q = usePartnerFill(t);
  const url = explorerTxUrl(t.originChainId, t.txHash);
  const st = q.data?.fill.status;
  const w = FILL_WORD[st ?? 'unknown'] ?? FILL_WORD.unknown!;
  const dep = q.data?.onchain?.status === 'ok' ? q.data.onchain.deposits[0] : undefined;
  const dest = q.data?.fill && 'fillTx' in q.data.fill && q.data.fill.fillTx ? q.data.fill.fillTx : q.data?.fill && 'destinationTxHashes' in q.data.fill ? q.data.fill.destinationTxHashes[0] : undefined;
  const destUrl = dest ? explorerTxUrl(t.destinationChainId, dest) : undefined;
  // On its way and arrived are popups (BridgeWatch); only problems (refund, delay, failure) stay listed here.
  if (!q.data || w.tone !== 'warn') return null;
  return (
    <div className={`br-trk is-${w.tone}`} data-testid="partner-track">
      <div className="br-trk__head">
        <span className="br-trk__route">
          <ChainMark id={t.originChainId} size={18} />
          <span aria-hidden="true">→</span>
          <ChainMark id={t.destinationChainId} size={18} />
          <b>{t.provider === 'across' ? 'Across' : 'Relay'}</b>
        </span>
        <span className={`br-pill is-${w.tone}`}>
          {w.word}
        </span>
      </div>
      <p className="br-trk__t">{fillPlain(st)}</p>
      <p className="br-trk__meta">
        {name(t.originChainId)} → {name(t.destinationChainId)}
        {dep ? <> · to <span className="om-data">{shortHex(dep.recipient)}</span></> : null}
        {' · '}
        {fmtAgo(t.at)}
      </p>
      <p className="br-trk__links">
        {url ? <ExtLink href={url}>Sent transaction</ExtLink> : null}
        {destUrl ? <ExtLink href={destUrl}>Arrival transaction</ExtLink> : null}
        <button type="button" className="om-linkbtn" onClick={onRemove}>
          Clear
        </button>
      </p>
    </div>
  );
}

function fmtAgo(at: number): string {
  const m = Math.round((Date.now() - at) / 60_000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : new Date(at).toLocaleDateString();
}

// ------------------------------------------------------------------------------------------------ Omega bridge tracking
/** Transfers sent with the Omega bridge, read from both chains until settled. Refund / cancel open the same review. */
export function XChainTrack({ onBuilt }: { onBuilt: (b: PartnerBuilt) => void }) {
  const active = useStore(activeBridgeTx);
  const list = useStore(xTracked).filter((t) => !active.includes(t.txHash));
  if (list.length === 0) return null;
  return (
    <Section n="08" title="Track Omega bridge transfers" aside={<FeatureStamp id="cross-chain-infra" size="sm" />}>
      {list.length === 0 ? (
        <EmptyState title="Nothing to track yet" body="Transfers you send with the Omega bridge show up here by themselves, until they are delivered or refunded." />
      ) : (
        list.map((t) => <XChainRow key={t.txHash} t={t} onBuilt={onBuilt} onRemove={() => xTracked.set((all) => all.filter((x) => x.txHash !== t.txHash))} />)
      )}
    </Section>
  );
}

interface XChainObs {
  intentId: `0x${string}`;
  intent: XChainIntent;
  state: XChainTransferState;
  fillRead: boolean;
}

function XChainRow({ t, onBuilt, onRemove }: { t: TrackedXChain; onBuilt: (b: PartnerBuilt) => void; onRemove: () => void }) {
  const v = useView();
  const [err, setErr] = useState<string | null>(null);
  const q = useQuery<XChainObs | null>(`bridge:xchain:${t.txHash}`, async () => {
    const rc = readClient(t.originChainId);
    const r = await rc.client.getTransactionReceipt({ hash: t.txHash }).catch(() => null);
    if (!r) return { data: null, source: rc.provider };
    const found = xchainIntentsFromLogs(r.logs, t.endpoint)[0];
    if (!found) return { data: null, source: rc.provider, block: r.blockNumber };
    const escrow = await readXChainEscrow(rc, t.endpoint, found.intentId).catch(() => null);
    const dst = Number(found.intent.dstChainId);
    const fill = await readXChainFill(readClient(dst), found.intent.dstEndpoint, found.intentId).catch(() => null);
    const now = BigInt(Math.floor(Date.now() / 1000));
    return { data: { intentId: found.intentId, intent: found.intent, state: xchainTransferState(escrow, fill, found.intent.fillDeadline, now), fillRead: !!fill }, source: rc.provider, block: r.blockNumber };
  }, { refetchMs: 30_000, timeoutMs: 30_000 });
  const url = explorerTxUrl(t.originChainId, t.txHash);
  const st = q.data?.state;
  const done = st === 'delivered' || st === 'refunded';
  const { hidden, leaving } = useLeaveWhenDone(q.data !== undefined, st === 'delivered', onRemove);
  const open = async (kind: 'refund' | 'cancel') => {
    setErr(null);
    const o = q.data;
    if (!o || !v.account) return setErr('Connect your wallet first.');
    try {
      const dst = Number(o.intent.dstChainId);
      const step = kind === 'refund' ? planXChainRefund(o.intent, v.account) : planXChainCancel(o.intent, v.account, dst === 1 ? await quoteXChainRetryableGas(readClient(1), readClient(4663)) : undefined);
      onBuilt({
        steps: [step],
        summary: step.title,
        after: () => undefined,
        values: () => ({
          origin: 'Omega web (this page)',
          account: v.account ?? '',
          chain: `${name(step.tx.chainId)} ${step.tx.chainId}`,
          recipient: `${o.intent.depositor} (the sender) on ${name(Number(o.intent.srcChainId))}`,
          amount: `${o.intent.inputAmount + o.intent.feeAmount} base units back, the Omega fee included`,
          balanceChange: [],
          permissions: [],
          feeProvider: 'None',
          feeNetwork: kind === 'cancel' && dst === 1 ? 'Ethereum gas, plus the cost of the message back to Robinhood Chain (shown as the ETH sent)' : `${name(step.tx.chainId)} gas for this transaction, set by your wallet`,
          feeOmega: 'None',
          slippage: 'Not applicable',
          minReceived: 'Not applicable',
          expiresAt: Date.now() + 20 * 60_000,
        }),
      });
    } catch (e) {
      setErr((e as Error).message.slice(0, 300));
    }
  };
  if (hidden && !q.error) return null;
  return (
    <div className={leaving ? 'br-trk-wrap is-leaving' : 'br-trk-wrap'}>
    <Receipt title={`Omega bridge · ${shortHex(t.txHash)}`} pending={!done} stamp={st ? <Stamp kind={done ? 'final' : 'pending'} size="sm" detail={st.replace(/_/g, ' ')} /> : undefined}>
      <QueryView q={q} label="Omega bridge transfer status">
        {(o) =>
          !o ? (
            <p data-testid="xchain-state">Waiting for the transaction to be included. If it never is, nothing was sent.</p>
          ) : (
            <>
              <p data-testid="xchain-state">{XCHAIN_STATE_TEXT[o.state]}</p>
              <RuledList dense>
                <Row label="Route" value={`${name(Number(o.intent.srcChainId))} → ${name(Number(o.intent.dstChainId))}`} />
                <Row label="Recipient gets" value={`${o.intent.outputAmount} base units to ${o.intent.recipient}`} />
                <Row label="Held for the relayer" value={`${o.intent.inputAmount} base units + Omega fee ${o.intent.feeAmount}`} />
                <Row label="Deadline" value={new Date(Number(o.intent.fillDeadline) * 1000).toISOString().replace('.000Z', 'Z')} />
                <Row label="Transfer id" value={o.intentId} />
              </RuledList>
              {o.state === 'refund_available' ? <Button size="sm" variant="outline" onClick={() => void open('refund')}>Review full refund</Button> : null}
              {o.state === 'cancel_available' ? <Button size="sm" variant="outline" onClick={() => void open('cancel')}>Review closing it on {name(Number(o.intent.dstChainId))}</Button> : null}
            </>
          )
        }
      </QueryView>
      {err ? <Note k="Please check" tone="warn">{err}</Note> : null}
      <p className="w-row">
        {url ? <ExtLink href={url}>Explorer</ExtLink> : null}
        <button type="button" className="om-linkbtn" onClick={onRemove}>
          Stop tracking
        </button>
      </p>
    </Receipt>
    </div>
  );
}
