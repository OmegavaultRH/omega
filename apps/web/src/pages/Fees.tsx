/**
 * Fees (admin). For the Omega multisig signers: see every fee, announced changes with a countdown, and PREPARE the
 * multisig transaction for a change. This page never signs or sends: it builds the call (and a Safe Transaction
 * Builder file) for the signers to review in their own wallet. Rules enforced by the contract, not by this page:
 * 1.00% ceiling, lower = immediate, higher = announced first (timelock), guardian can set everything to 0.
 */
import { useEffect, useMemo, useState } from 'react';
import { Button, Field, useFeedback } from '@omega/design';
import {
  buildApplyFee,
  buildCancelFee,
  buildSetFee,
  buildSetTimelock,
  buildZeroAll,
  FEE_PRODUCTS,
  formatBps,
  formatCountdown,
  parsePercentToBps,
  safeBatchJson,
  type FeeCall,
  type FeeProductKey,
  type FeeTable,
} from '@omega/chain';
import { isAddress, getAddress } from 'viem';
import { PageHeader, Section, Note, QueryView, Link } from '../app/ui.tsx';
import { useSettings, useView } from '../app/hooks.ts';
import { teamAccess } from '../app/adminAccess.ts';
import { envChainId } from '../data/clients.ts';
import { useFeeTable, FeeScheduleView } from '../components/FeeSchedule.tsx';
import { feeConfigAddress } from '../flows/fees.ts';

function useNow(ms = 30_000) {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

function save(text: string, name: string) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

export default function Fees() {
  const s = useSettings();
  const team = teamAccess(useView());
  const chainId = envChainId(s.environment);
  const q = useFeeTable(chainId);
  return (
    <div className="w-page">
      <PageHeader
        kicker="System · multisig signers"
        title="Fees"
        lede="Every Omega fee. Changes are signed by the Omega multisig, not here."
      />
      <QueryView q={q} label="fee table" rows={6}>
        {(t) => <FeesAdmin t={t} chainId={chainId} />}
      </QueryView>
      {team ? (
        <p className="w-fresh">
          Founder tools: <Link to="/admin/deploy" data-testid="open-deploy-admin">Deploy contracts</Link>
        </p>
      ) : null}
    </div>
  );
}

function FeesAdmin({ t, chainId }: { t: FeeTable; chainId: number }) {
  const now = useNow();
  const { toast } = useFeedback();
  const deployed = feeConfigAddress(chainId);
  const [cfgInput, setCfgInput] = useState<string>(deployed ?? '');
  const cfg = isAddress(cfgInput, { strict: false }) ? getAddress(cfgInput) : undefined;
  const [product, setProduct] = useState<FeeProductKey>('SWAP_STANDARD');
  const [pct, setPct] = useState('');
  const [calls, setCalls] = useState<FeeCall[]>([]);
  const [error, setError] = useState<string | null>(null);
  const current = t.rows.find((r) => r.product.key === product)!;
  const pending = useMemo(() => t.rows.filter((r) => r.pending), [t]);

  const add = (f: () => FeeCall) => {
    setError(null);
    try {
      if (!cfg) throw new Error('Enter the fee contract address first (it is not deployed on this network yet).');
      const call = f(); // build first: a refused value must land in the catch, not inside a state updater
      setCalls((c) => [...c, call]);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <>
      <Section n="01" title="Fees now">
        <FeeScheduleView t={t} nowSeconds={now} />
      </Section>

      <Section n="02" title="Announced changes">
        {pending.length === 0 ? (
          <p className="w-fresh" data-testid="admin-no-pending">Nothing announced.</p>
        ) : (
          <table className="w-table" aria-label="Announced fee changes">
            <thead>
              <tr>
                <th>Fee</th>
                <th>Change</th>
                <th>Takes effect</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {pending.map((r) => {
                const due = r.pending!.eta <= now;
                return (
                  <tr key={r.product.key}>
                    <td>{r.product.label}</td>
                    <td className="data">
                      {formatBps(r.bps)} → {formatBps(r.pending!.bps)}
                    </td>
                    <td data-testid={`countdown-${r.product.key}`}>{due ? 'Due now: anyone can apply it' : `${new Date(r.pending!.eta * 1000).toUTCString()} (${formatCountdown(r.pending!.eta - now)})`}</td>
                    <td>
                      {due ? (
                        <Button size="sm" variant="outline" onClick={() => add(() => buildApplyFee(cfg!, r.product.key))}>
                          Prepare “apply”
                        </Button>
                      ) : null}{' '}
                      <Button size="sm" variant="quiet" onClick={() => add(() => buildCancelFee(cfg!, r.product.key))}>
                        Prepare “cancel”
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        <p className="w-fresh">
          Notice period for increases: {Math.round(t.timelockSeconds / 3600)} hours
          {t.pendingTimelock ? ` (change to ${Math.round(t.pendingTimelock.seconds / 3600)} hours announced, ${formatCountdown(t.pendingTimelock.eta - now)})` : ''}.
        </p>
      </Section>

      <details className="g-fold" data-testid="fees-signers">
        <summary>For multisig signers: prepare a fee change</summary>
      <Section n="03" title="Prepare a change">
        <form
          className="w-stack"
          onSubmit={(e) => {
            e.preventDefault();
            add(() => buildSetFee(cfg!, product, current.bps, parsePercentToBps(pct), t.timelockSeconds));
          }}
        >
          <Field label="Fee contract (OmegaFeeConfig)" hint={deployed ? 'From the verified deployment list.' : 'Not deployed on this network yet. You can paste an address to preview transactions.'}>
            {(c) => <input {...c} className="om-input" value={cfgInput} onChange={(e) => setCfgInput(e.target.value.trim())} spellCheck={false} data-testid="fee-config-input" />}
          </Field>
          <Field label="Which fee">
            {(c) => (
              <select {...c} className="om-input" value={product} onChange={(e) => setProduct(e.target.value as FeeProductKey)} data-testid="fee-product">
                {FEE_PRODUCTS.map((p) => (
                  <option key={p.key} value={p.key}>
                    {p.label} (now {formatBps(t.rows.find((r) => r.product.key === p.key)!.bps)})
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="New fee, in percent" hint="For example 0.25. Never above 1.00. Lower than now: applies when the multisig executes. Higher: announced first, applies after the notice period.">
            {(c) => <input {...c} className="om-input" value={pct} onChange={(e) => setPct(e.target.value)} inputMode="decimal" placeholder="0.25" data-testid="fee-new" />}
          </Field>
          <div className="w-row">
            <Button type="submit" variant="ink" data-testid="fee-prepare">
              Prepare transaction
            </Button>
            <Button type="button" variant="outline" onClick={() => add(() => buildSetTimelock(cfg!, t.timelockSeconds, Math.max(t.timelockSeconds, 72 * 3600)))}>
              Prepare: notice period 72 h
            </Button>
            <Button type="button" variant="quiet" onClick={() => add(() => buildZeroAll(cfg!))}>
              Prepare: emergency, all fees to 0
            </Button>
          </div>
          {error ? (
            <p role="alert" className="w-note w-note--warn" data-testid="fee-error">
              {error}
            </p>
          ) : null}
        </form>
      </Section>

      <Section n="04" title="Transactions for the multisig" aside={<span className="om-micro">prepared, not sent</span>}>
        {calls.length === 0 ? (
          <p className="w-fresh">Nothing prepared yet.</p>
        ) : (
          <div className="w-stack" data-testid="fee-calls">
            <ol>
              {calls.map((c, i) => (
                <li key={i} className="w-stack">
                  <span data-testid="fee-call-summary">{c.summary}</span>
                  <span className="w-fresh om-data" style={{ wordBreak: 'break-all' }}>
                    to {c.to} · value 0 · data {c.data}
                  </span>
                </li>
              ))}
            </ol>
            <div className="w-row">
              <Button
                variant="outline"
                onClick={() => {
                  void navigator.clipboard?.writeText(safeBatchJson(chainId, calls)).then(() => toast({ title: 'Copied', body: 'Safe Transaction Builder file copied.' }));
                }}
              >
                Copy Safe batch file
              </Button>
              <Button variant="outline" onClick={() => save(safeBatchJson(chainId, calls), `omega-fees-${chainId}.json`)}>
                Download Safe batch file
              </Button>
              <Button variant="quiet" onClick={() => setCalls([])}>
                Clear
              </Button>
            </div>
            <Note k="Next">Import the file in the Safe Transaction Builder of the Omega multisig, check every line, then collect signatures there. Nothing has been sent.</Note>
          </div>
        )}
      </Section>
      </details>
    </>
  );
}
