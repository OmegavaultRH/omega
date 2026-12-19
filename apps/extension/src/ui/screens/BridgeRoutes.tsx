/**
 * Extension Bridge: route comparison (official bridge vs Across vs Relay) from Robinhood Chain, for ETH, WETH and
 * USDG. Quotes are read-only API calls. The comparison and the reviewed steps come from @omega/security
 * (compareRoutes, planAcross, planRelay), the same code the web app uses: every approval and deposit is decoded and
 * checked there (verifyPartnerApproval / verifyPartnerDeposit) and one failed check blocks it. A token route needs an
 * exact-amount approval first; it becomes its own reviewed job, then the deposit. Signing happens here (Omega
 * wallet) or, where the browser allows it, with your own wallet on the Omega website.
 */
import { useState } from 'react';
import { AmountInput, Button, Field, Row, RuledList, Stamp } from '@omega/design';
import { bridgeTokenPair, PARTNER_DESTINATIONS, readErc20Allowance, relayFeeWrapperAddress, resolveOmegaFee, type ResolvedOmegaFee } from '@omega/chain';
import { assetDecimals, assetsFor, compareRoutes, partnerSpender, planAcross, planRelay, type PartnerStep, type RouteRow } from '@omega/security';
import { formatUnits, type Job } from '@omega/domain';
import { decodeFunctionData, erc20Abi, getAddress } from 'viem';
import { rc } from '../lib/chain.ts';
import { newId, send } from '../lib/client.ts';
import { Note, Section, useNav } from '../parts.tsx';
import { TokenMark } from '../tokens.tsx';

type Asset = 'ETH' | 'WETH' | 'USDG' | 'USDC';
const ORIGIN = 4663;

export function BridgeRoutes({ watch, demo, challengeSeconds, handoffAvailable }: { watch: string | undefined; demo: boolean; challengeSeconds: number; handoffAvailable: boolean }) {
  const nav = useNav();
  const [dest, setDest] = useState(1);
  const offered = assetsFor(ORIGIN, dest);
  const [asset, setAsset] = useState<Asset>('ETH');
  const a: Asset = offered.includes(asset) ? asset : (offered[0] ?? 'ETH');
  const dec = assetDecimals(a);
  const [text, setText] = useState('');
  const [raw, setRaw] = useState<bigint | null>(null);
  const [rows, setRows] = useState<RouteRow[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const fmt = (x: bigint, sym: string = a) => `${formatUnits(x, dec)} ${sym}`;

  const compare = async () => {
    if (!watch || !raw) return;
    setErr(null);
    setNote(null);
    setRows(null);
    setBusy(true);
    try {
      // A contract account's address on the other chain may not be the same owner: no Relay route for it (web app M2).
      const code = await rc(ORIGIN).client.getCode({ address: getAddress(watch) }).catch(() => undefined);
      const smartAccount = !!code && code !== '0x' && !/^0xef0100/i.test(code);
      // Omega fees, read live from the deployed fee table; none is added where the fee contract does not exist yet.
      const fee = (p: 'BRIDGE_ACROSS' | 'BRIDGE_OFFICIAL' | 'BRIDGE_FAST'): Promise<ResolvedOmegaFee | null> => resolveOmegaFee(rc(ORIGIN), p).catch(() => null);
      const [fa, fo, ff] = await Promise.all([fee('BRIDGE_ACROSS'), fee('BRIDGE_OFFICIAL'), fee('BRIDGE_FAST')]);
      const acrossFee = fa && fa.deployed && fa.bps > 0 && fa.charger ? { wrapper: fa.charger, bps: fa.bps } : undefined;
      const relayWrapper = relayFeeWrapperAddress(ORIGIN);
      const relayFee = ff && ff.table.source === 'onchain' && relayWrapper && ff.bps > 0 ? { wrapper: relayWrapper, bps: ff.bps } : undefined;
      const officialFeeBps = fo && fo.deployed ? fo.bps : undefined;
      const r = await compareRoutes(
        { originChainId: ORIGIN, destinationChainId: dest, asset: a, amount: raw, depositor: getAddress(watch), recipient: getAddress(watch) },
        { challengeSeconds, ...(acrossFee ? { acrossFee } : {}), ...(relayFee ? { relayFee } : {}), ...(officialFeeBps !== undefined ? { officialFeeBps } : {}) },
      );
      setRows(smartAccount ? r.filter((x) => x.id !== 'relay') : r);
    } catch (e) {
      setErr((e as Error).message.slice(0, 300));
    } finally {
      setBusy(false);
    }
  };

  const prepare = async (row: RouteRow) => {
    if (!watch || row.status !== 'ok' || row.id === 'canonical') return;
    const q = row.across ?? row.relay;
    if (!q) return;
    setErr(null);
    setNote(null);
    setBusy(true);
    try {
      const account = getAddress(watch);
      const spender = partnerSpender(row);
      const pair = bridgeTokenPair(q.request);
      const allowance = spender ? (await readErc20Allowance(rc(ORIGIN), pair.inputToken, account, spender)).raw : undefined;
      const steps: PartnerStep[] = row.across ? planAcross(row.across, account, allowance) : planRelay(row.relay!, account, allowance, Date.now(), row.relayOmega);
      const failed = steps.flatMap((s) => s.checks.filter((c) => !c.ok).map((c) => c.label));
      if (failed.length) throw new Error(`Refused: ${failed.join('; ')}`);
      const step = steps[0]!;
      const destName = PARTNER_DESTINATIONS.find((d) => d.chainId === dest)?.name ?? `chain ${dest}`;
      const outSym = pair.outputSymbol === 'WETH' && a === 'ETH' ? 'ETH' : pair.outputSymbol;
      const min = row.relay ? row.relay.minimumOutput : (row.receive ?? 0n);
      const omegaFee = row.omegaFee && row.omegaFee > 0n ? `${fmt(row.omegaFee)}, included in the fee` : 'None on this route yet';
      const common = {
        chain: `Robinhood Chain · ${ORIGIN}`,
        analysis: `${step.analysis.verdictText}: ${step.analysis.findings.map((f) => f.title).join('; ') || 'no findings'}`.slice(0, 400),
        checks: step.checks.map((c) => `${c.ok ? '✓' : '✗'} ${c.label}`).join(' · ').slice(0, 400),
      };
      const display: Record<string, string> =
        step.id === 'approve'
          ? {
              ...common,
              amount: `Permission to spend exactly ${fmt(decodeFunctionData({ abi: erc20Abi, data: step.tx.data }).args[1] as bigint)}`,
              permissions: `${step.title} (${step.material.recipient}); exact amount, never unlimited`,
              feeProvider: 'None for this step',
              feeOmega: `None for this step. On the bridge: ${omegaFee}`,
              route: `Step 1 of 2 · then: deposit with ${row.name} to ${destName}`,
            }
          : {
              ...common,
              amount: fmt(q.request.amount),
              balanceChange: `−${fmt(q.request.amount)} on Robinhood Chain; +~${fmt(row.receive ?? 0n, outSym)} on ${destName} (${row.eta})`,
              permissions: pair.native ? 'None requested' : `Uses the exact permission you already gave for ${fmt(q.request.amount)}`,
              feeProvider: `${fmt(row.fee ?? 0n)} (${row.name}, middleman fee)`,
              feeNetwork: 'Robinhood Chain network fee',
              feeOmega: omegaFee,
              slippage: row.relay ? `Minimum received ${fmt(row.relay.minimumOutput, outSym)}` : 'Fixed output from the quote',
              minReceived: fmt(min, outSym),
              route: `${step.title}; ${step.checks.length} safety checks passed`,
            };
      const r = await send<{ job: Job }>('jobs.create', {
        kind: step.kind,
        idempotencyKey: newId(`${row.id}_${step.id}_x`),
        material: { ...step.material, from: getAddress(step.material.from), to: getAddress(step.material.to), ...(step.material.recipient ? { recipient: getAddress(step.material.recipient) } : {}) },
        tx: { to: getAddress(step.tx.to), data: step.tx.data, value: step.tx.value.toString(), chainId: step.tx.chainId },
        ...(step.id === 'partner_deposit' ? { quote: { quoteId: (row.across?.quoteId ?? row.relay?.orderId ?? `${row.id}:${Date.now()}`).slice(0, 300), expiresAt: q.expiresAt, providerId: row.id } } : {}),
        summary: step.id === 'approve' ? `Allow ${row.name} to move exactly ${fmt(q.request.amount)}` : `${fmt(q.request.amount)} → ${destName} via ${row.name}`,
        display,
      });
      if (r.job.state !== 'review') await send('jobs.event', { jobId: r.job.id, event: { type: 'OPEN_REVIEW' } });
      if (step.id === 'approve') setNote(`Step 1 of 2: the exact permission. Once it has gone through, tap Review ${row.name} again for the deposit.`);
      nav.go({ name: 'job', param: r.job.id });
    } catch (e) {
      setErr((e as Error).message.slice(0, 300));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title="Compare ways to move money">
      {!watch ? (
        <Note tone="dotted">Add your address first. We compare prices for that address.</Note>
      ) : (
        <>
          <Field label="To">
            {(p) => (
              <select {...p} className="om-input" value={dest} onChange={(e) => (setDest(Number(e.target.value)), setRows(null))}>
                {PARTNER_DESTINATIONS.map((d) => (
                  <option key={d.chainId} value={d.chainId}>
                    {d.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <div className="x-slip" role="radiogroup" aria-label="What to move" data-testid="x-bridge-asset">
            {offered.map((s) => (
              <button key={s} type="button" role="radio" aria-checked={s === a} className="x-seg" onClick={() => { setAsset(s); setText(''); setRaw(null); setRows(null); }} data-testid={`x-bridge-asset-${s}`}>
                {s === 'ETH' ? <TokenMark chainId={ORIGIN} address="native" symbol="ETH" name="Ether" size={16} /> : null} {s}
              </button>
            ))}
          </div>
          <AmountInput key={a} value={text} onChange={(t, p) => { setText(t); setRaw(p.error ? null : p.raw); setRows(null); }} decimals={dec} symbol={a} {...(a === 'ETH' ? { symbolIcon: <TokenMark chainId={ORIGIN} address="native" symbol="ETH" name="Ether" size={22} /> } : {})} isNativeGasAsset={a === 'ETH'} />
          <div className="x-actions">
            <Button variant="outline" disabled={!raw || busy} onClick={() => void compare()}>
              {busy && !rows ? 'Getting prices…' : 'Compare prices'}
            </Button>
          </div>
        </>
      )}
      {rows ? (
        <div data-testid="x-route-compare">
          {rows.map((r) => (
            <RuledList dense key={r.id}>
              <Row label={r.name} value={r.status === 'ok' ? a === 'ETH' ? <span className="x-tchip"><TokenMark chainId={dest} address="native" symbol="ETH" name="Ether" size={18} />{`${r.receive !== null ? fmt(r.receive) : 'n/a'} · ${r.eta}`}</span> : `${r.receive !== null ? fmt(r.receive) : 'n/a'} · ${r.eta}` : r.status === 'refused' ? <Stamp kind="blocked" size="sm" detail="refused" /> : 'not available'} data={false} />
              <Row label="How it works" value={r.trustText} data={false} />
              {r.status === 'ok' ? <Row label="Fee" value={r.fee === null || r.fee === 0n ? '0 (network fee only)' : fmt(r.fee)} data={false} /> : <Row label="Why" value={r.reason ?? ''} data={false} />}
              {r.status === 'ok' ? <Row label="Details" value={r.feeText} data={false} /> : null}
              {r.status === 'ok' && r.id !== 'canonical' ? (
                <div className="x-actions">
                  <Button size="sm" variant="ink" arrow disabled={demo || busy} onClick={() => void prepare(r)} data-testid={`x-route-${r.id}`}>
                    Review {r.name}
                  </Button>
                </div>
              ) : null}
            </RuledList>
          ))}
          {rows.some((r) => r.status === 'refused') ? <Note tone="signal">A provider asked us to send money to a contract we don't recognise. We refused that option; nothing was prepared.</Note> : null}
          <Note tone="dotted">
            For the official bridge, use “Move ETH to Ethereum” below. For Across or Relay, we check every transaction here and you sign it with your Omega wallet right here{handoffAvailable ? ', or with your own wallet on the Omega website' : ''}. Tokens need an exact permission first: that is its own step.
          </Note>
        </div>
      ) : null}
      {note ? <Note tone="dotted">{note}</Note> : null}
      {err ? <Note tone="signal">{err}</Note> : null}
    </Section>
  );
}
