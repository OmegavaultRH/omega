/**
 * Extension Bridge: route comparison (canonical vs Across vs Relay) for ETH from Robinhood Chain. Quotes are read-only
 * API calls. Choosing a partner route prepares a reviewed job whose deposit is decoded and checked here
 * (@omega/security verifyPartnerDeposit); signing is handed off to the web app like every other job. Token routes
 * (which need an approval step) are reviewed on the web app's Bridge page.
 */
import { useState } from 'react';
import { AmountInput, Button, Field, Row, RuledList, Stamp } from '@omega/design';
import { buildAcrossDeposit, omegaFeeLine, PARTNER_DESTINATIONS, quoteAcross, quoteRelay, resolveOmegaFee, type AcrossQuote, type RelayQuote, type ResolvedOmegaFee } from '@omega/chain';
import { rc } from '../lib/chain.ts';
import { verifyPartnerDeposit } from '@omega/security';
import { formatUnits, type Job } from '@omega/domain';
import { getAddress, keccak256 } from 'viem';
import { newId, send } from '../lib/client.ts';
import { IS_FIREFOX } from '../lib/compat.ts';
import { Note, Section, useNav } from '../parts.tsx';
import { TokenMark } from '../tokens.tsx';

type Row = { id: 'canonical' | 'across' | 'relay'; name: string; trust: string; eta: string; receive: bigint | null; fee: bigint | null; ok: boolean; reason?: string; refused?: boolean; across?: AcrossQuote; relay?: RelayQuote; omegaFeeText?: string };

const secs = (s: number) => (s < 90 ? `~${Math.max(1, Math.round(s))} s` : s < 5400 ? `~${Math.round(s / 60)} min` : `~${(s / 86_400).toFixed(1)} days`);
const fmt = (x: bigint) => `${formatUnits(x, 18)} ETH`;

export function BridgeRoutes({ watch, demo, challengeSeconds, handoffAvailable }: { watch: string | undefined; demo: boolean; challengeSeconds: number; handoffAvailable: boolean }) {
  const nav = useNav();
  const [dest, setDest] = useState(1);
  const [text, setText] = useState('');
  const [raw, setRaw] = useState<bigint | null>(null);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const compare = async () => {
    if (!watch || !raw) return;
    setErr(null);
    setRows(null);
    setBusy(true);
    const req = { originChainId: 4663, destinationChainId: dest, asset: 'ETH' as const, amount: raw, depositor: getAddress(watch), recipient: getAddress(watch) };
    // Omega fee on Across (BRIDGE_ACROSS) and the official bridge (BRIDGE_OFFICIAL): read live from the deployed fee table.
    const none = (p: 'BRIDGE_ACROSS' | 'BRIDGE_OFFICIAL'): Promise<ResolvedOmegaFee | null> => resolveOmegaFee(rc(4663), p).catch(() => null);
    const [fa, fo] = await Promise.all([none('BRIDGE_ACROSS'), none('BRIDGE_OFFICIAL')]);
    const acrossFee = fa && fa.deployed && fa.bps > 0 && fa.charger ? { wrapper: fa.charger, bps: fa.bps } : undefined;
    const lineFor = (f: ResolvedOmegaFee | null, p: 'BRIDGE_ACROSS' | 'BRIDGE_OFFICIAL') => (f ? omegaFeeLine({ product: p, amount: raw, bps: f.bps, deployed: f.deployed, format: fmt }) : null);
    const la = lineFor(fa, 'BRIDGE_ACROSS');
    const lo = lineFor(fo, 'BRIDGE_OFFICIAL');
    const [a, r] = await Promise.allSettled([quoteAcross(req, acrossFee ? { omegaFee: acrossFee } : {}), quoteRelay(req)]);
    const fail = (id: 'across' | 'relay', e: unknown): Row => ({ id, name: id === 'across' ? 'Across' : 'Relay', trust: 'Middleman pays you first (intent relayer)', eta: 'n/a', receive: null, fee: null, ok: false, reason: String((e as Error)?.message ?? e).slice(0, 200), refused: (e as { code?: string })?.code === 'target_mismatch' });
    setRows([
      dest === 1 ? { id: 'canonical', name: 'Official bridge', trust: 'No middleman (canonical rollup bridge)', eta: `${secs(challengeSeconds)} + claim`, receive: lo?.net ?? raw, fee: lo?.fee ?? 0n, ok: true, omegaFeeText: lo?.text ?? 'Could not read the fee table' } : { id: 'canonical', name: 'Official bridge', trust: 'No middleman (canonical rollup bridge)', eta: 'n/a', receive: null, fee: null, ok: false, reason: 'Only goes to Ethereum' },
      a.status === 'fulfilled' ? { id: 'across', name: 'Across', trust: 'Middleman pays you first (intent relayer)', eta: secs(a.value.estimatedFillTimeSec), receive: a.value.outputAmount, fee: a.value.totalFee, ok: true, across: a.value, omegaFeeText: a.value.viaOmega ? `${(a.value.viaOmega.bps / 100).toFixed(2)}% (${fmt(a.value.omegaFee)}), included in the fee` : (la?.text ?? 'Could not read the fee table') } : fail('across', a.reason),
      r.status === 'fulfilled' ? { id: 'relay', name: 'Relay', trust: 'Middleman pays you first (intent relayer)', eta: secs(r.value.timeEstimateSec), receive: r.value.expectedOutput, fee: r.value.totalFee, ok: true, relay: r.value, omegaFeeText: r.value.omegaFee > 0n ? `${fmt(r.value.omegaFee)}, included in the fee` : 'None on Relay routes yet' } : fail('relay', r.reason),
    ]);
    setBusy(false);
  };

  const prepare = async (row: Row) => {
    if (!watch || !row.ok || row.id === 'canonical') return;
    setErr(null);
    try {
      const q = (row.across ?? row.relay)!;
      const call = row.across ? buildAcrossDeposit(row.across) : row.relay!.deposit;
      const now = Date.now();
      const v = verifyPartnerDeposit(
        { chainId: call.chainId, to: call.to, data: call.data, value: call.value },
        row.across
          ? { provider: 'across', chainId: 4663, from: getAddress(watch), recipient: q.request.recipient, destinationChainId: dest, inputToken: 'native', outputToken: row.across.outputToken, amount: row.across.inputAmount, minOutput: row.across.outputAmount, nowSec: Math.floor(now / 1000), ...(row.across.viaOmega ? { viaOmega: { wrapper: row.across.viaOmega.wrapper, maxFeeBps: row.across.viaOmega.bps } } : {}) }
          : { provider: 'relay', chainId: 4663, from: getAddress(watch), recipient: q.request.recipient, destinationChainId: dest, inputToken: 'native', outputToken: row.relay!.outputCurrency, amount: q.request.amount, minOutput: row.relay!.minimumOutput, relayOrder: { orderId: row.relay!.orderId, recipient: q.request.recipient, destinationChainId: dest, outputCurrency: row.relay!.outputCurrency, minimumAmount: row.relay!.minimumOutput }, nowSec: Math.floor(now / 1000) },
      );
      if (!v.ok) throw new Error(`Refused: ${v.checks.filter((c) => !c.ok).map((c) => c.label).join('; ')}`);
      const destName = PARTNER_DESTINATIONS.find((d) => d.chainId === dest)?.name ?? `chain ${dest}`;
      const r = await send<{ job: Job }>('jobs.create', {
        kind: 'bridge',
        idempotencyKey: newId(`${row.id}_x`),
        material: { chainId: 4663, destinationChainId: dest, from: getAddress(watch), to: getAddress(call.to), recipient: getAddress(q.request.recipient), assetId: '4663:native', amountRaw: q.request.amount.toString(), valueRaw: call.value.toString(), calldataHash: keccak256(call.data), providerId: row.id },
        tx: { to: getAddress(call.to), data: call.data, value: call.value.toString(), chainId: 4663 },
        quote: { quoteId: (row.across?.quoteId ?? row.relay?.orderId ?? `${row.id}:${now}`).slice(0, 300), expiresAt: q.expiresAt, providerId: row.id },
        summary: `${fmt(q.request.amount)} → ${destName} via ${row.name}`,
        display: {
          amount: fmt(q.request.amount),
          balanceChange: `−${fmt(q.request.amount)} on Robinhood Chain; +~${fmt(row.receive ?? 0n)} on ${destName} (${row.eta})`,
          permissions: 'None requested',
          feeProvider: `${fmt(row.fee ?? 0n)} (${row.name}, middleman fee)`,
          feeNetwork: 'Robinhood Chain network fee, set by your wallet',
          feeOmega: row.omegaFeeText ?? 'Could not read the fee table',
          slippage: row.relay ? `Minimum received ${fmt(row.relay.minimumOutput)}` : 'Fixed output from the quote',
          minReceived: fmt(row.relay ? row.relay.minimumOutput : (row.receive ?? 0n)),
          route: `${row.name} deposit to its known contract (${row.across?.viaOmega ? 'Omega Across contract, which deposits into the Across SpokePool' : row.across ? 'SpokePool' : 'depository'}); ${v.checks.length} safety checks passed`,
        },
      });
      if (r.job.state !== 'review') await send('jobs.event', { jobId: r.job.id, event: { type: 'OPEN_REVIEW' } });
      nav.go({ name: 'job', param: r.job.id });
    } catch (e) {
      setErr((e as Error).message.slice(0, 300));
    }
  };

  return (
    <Section title="Compare ways to move ETH">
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
          <span className="x-tchip" data-testid="x-bridge-asset"><TokenMark chainId={4663} address="native" symbol="ETH" name="Ether" size={22} /><b>ETH</b><span className="x-micro">native asset on Robinhood Chain</span></span>
          <AmountInput value={text} onChange={(t, p) => { setText(t); setRaw(p.error ? null : p.raw); setRows(null); }} decimals={18} symbol="ETH" isNativeGasAsset />
          <div className="x-actions">
            <Button variant="outline" disabled={!raw || busy} onClick={() => void compare()}>
              {busy ? 'Getting prices…' : 'Compare prices'}
            </Button>
          </div>
        </>
      )}
      {rows ? (
        <div data-testid="x-route-compare">
          {rows.map((r) => (
            <RuledList dense key={r.id}>
              <Row label={r.name} value={r.ok ? `${r.receive !== null ? fmt(r.receive) : 'n/a'} · ${r.eta}` : r.refused ? <Stamp kind="blocked" size="sm" detail="refused" /> : 'not available'} data={false} />
              <Row label="How it works" value={r.trust} data={false} />
              {r.ok ? <Row label="Fee" value={r.fee === 0n ? '0 (network fee only)' : fmt(r.fee ?? 0n)} data={false} /> : <Row label="Why" value={r.reason ?? ''} data={false} />}
              {r.ok ? <Row label="Omega fee" value={r.omegaFeeText ?? 'Could not read the fee table'} data={false} /> : null}
              {r.ok && r.id !== 'canonical' ? (
                <div className="x-actions">
                  <Button size="sm" variant="ink" arrow disabled={demo} onClick={() => void prepare(r)}>
                    Review {r.name} on the Omega website
                  </Button>
                </div>
              ) : null}
            </RuledList>
          ))}
          {r0(rows) ? <Note tone="signal">A provider asked us to send money to a contract we don't recognise. We refused that option; nothing was prepared.</Note> : null}
          <Note tone="dotted">For the official bridge, use “Move ETH to Ethereum” below. For Across or Relay, we check the transaction here, then you sign it with your Omega wallet or your own wallet on the Omega website{handoffAvailable ? '' : IS_FIREFOX ? ' (in Firefox, only your Omega wallet for now)' : ' (this build cannot open the website)'}. To move other tokens, use the Bridge page on the Omega website.</Note>
        </div>
      ) : null}
      {err ? <Note tone="signal">{err}</Note> : null}
    </Section>
  );
}

const r0 = (rows: Row[]) => rows.some((r) => r.refused);
