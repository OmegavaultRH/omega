/**
 * Privacy → stealth receiving (ERC-5564 / ERC-6538): set up keys by signing OMEGA's fixed message (the only screen
 * that marks that request as OMEGA's own for the analyzer), show and optionally register the meta-address, scan for
 * incoming payments up to the finalized block, and the guidance for moving them without re-linking.
 */
import { useState } from 'react';
import { formatEther, getAddress, type Address, type Hex } from 'viem';
import { Button, Field, QR, Row, RuledList, Stamp } from '@omega/design';
import { stealthDeployment } from '@omega/chain';
import { formatScanKey } from '@omega/sdk';
import { Note, Section, shortHex, StateWord } from '../app/ui.tsx';
import { useView } from '../app/hooks.ts';
import { readClient } from '../data/clients.ts';
import { walletController } from '../state/app.ts';
import { openReview } from '../flows/execute.ts';
import { txMaterial } from '../flows/vault.ts';
import { analyze } from '../flows/security.ts';
import { jobs } from '../jobs/jobStore.ts';
import type { BuiltTx } from '../flows/swap.ts';
import type { Material } from '@omega/domain';
import { TxFlow } from '../components/TxFlow.tsx';
import { AnalysisView } from '../components/Findings.tsx';
import type { ShieldedNetwork } from '../privacy/config.ts';
import { updateNotes } from '../privacy/noteVault.ts';
import { keyRequest, metaUri, registerTx, scanStealth, SCAN_WINDOWS, STEALTH_PRIVACY_NOTES, viewerFromSignature, viewerOfRecord, WITHDRAW_GUIDANCE, type KeyRequest, type ScanWindow, type StealthScanResult } from '../privacy/stealth.ts';
import { useNotes } from './PrivacyShielded.tsx';
import { copySecret } from '../lib/clipboard.ts';

function errText(e: unknown): string {
  const code = (e as { code?: unknown }).code;
  if (code === 4001 || code === 'user_rejected') return 'The wallet declined the signature. Nothing was created.';
  return ((e as Error).message ?? String(e)).slice(0, 240);
}

function KeySetup({ net }: { net: ShieldedNetwork }) {
  const v = useView();
  const [req, setReq] = useState<KeyRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!v.account || v.accountSource !== 'wallet') return <Note k="Keys">Connect your wallet to set up your private address. An address you’re only looking at can’t do this.</Note>;
  const account = getAddress(v.account);
  if (!req)
    return (
      <div className="w-stack">
        <p className="w-fresh">Your wallet signs one fixed OMEGA message, and your private-address keys are made from it on this device. The same account always makes the same keys, so you can set it up again on another device. OMEGA only keeps the key that finds payments to you (locked in your backup file), it can’t spend them.</p>
        <div>
          <Button variant="ink" onClick={() => setReq(keyRequest(account, net.chainId))} data-testid="stealth-setup">
            Set up my private address
          </Button>
        </div>
      </div>
    );
  return (
    <div className="w-stack" data-testid="stealth-request">
      <AnalysisView report={req.analysis} source="Local analyzer · OMEGA’s own key request on this screen" />
      <RuledList dense>
        <Row label="Signer" value={account} />
        <Row label="Message" value="OMEGA Stealth Keys · scheme 1 (secp256k1) · key version 1" data={false} />
        <Row label="What it does" value="No transaction, no spending permission, no fee. Never sign this message for any other site." data={false} />
      </RuledList>
      {err ? <Note k="Error" tone="warn">{err}</Note> : null}
      <div className="w-row">
        <Button
          variant="ink"
          busy={busy}
          disabled={busy}
          data-testid="stealth-sign"
          onClick={async () => {
            setErr(null);
            setBusy(true);
            try {
              const c = walletController();
              const s = c.session();
              if (!s) throw new Error('No wallet session.');
              const sig = await s.signTypedData(c.binding(), req.json);
              const rec = await viewerFromSignature(account, sig);
              await updateNotes((x) => ({ ...x, stealth: rec }));
              setReq(null);
            } catch (e) {
              setErr(errText(e));
            } finally {
              setBusy(false);
            }
          }}
        >
          Sign in wallet
        </Button>
        <Button variant="quiet" onClick={() => setReq(null)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

function Register({ net, meta }: { net: ShieldedNetwork; meta: Hex }) {
  const v = useView();
  const [built, setBuilt] = useState<{ jobId: string; tx: BuiltTx; material: Material } | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const reg = stealthDeployment(net.chainId);
  if (!reg) return <Note k="Directory">There’s no public directory (ERC-6538 registry) on this network. Share your private address code directly instead.</Note>;
  if (!v.account || v.accountSource !== 'wallet') return null;
  const account = getAddress(v.account);
  if (done) return <Note k="Registry">{done}</Note>;
  if (built) {
    const report = analyze({ from: account, to: built.tx.to, data: built.tx.data, value: built.tx.value }, { chainId: net.chainId, now: Date.now() });
    return (
      <div className="w-stack" data-testid="stealth-register-review">
        <AnalysisView report={report} source="Local analyzer" />
        <TxFlow
          jobId={built.jobId}
          kind="stealth"
          tx={built.tx}
          material={built.material}
          action="List your private address code publicly"
          values={{ origin: 'Omega web (this page)', account, chain: `chain ${net.chainId}`, recipient: `ERC-6538 registry ${reg.registry}`, amount: '0', balanceChange: [{ label: 'Gas only', value: 'no assets move' }], permissions: [], feeProvider: 'Not applicable', feeNetwork: 'Network gas', feeOmega: '0', slippage: 'Not applicable', minReceived: 'Not applicable', expiresAt: Date.now() + 10 * 60_000 }}
          onClose={() => setBuilt(null)}
          onSubmitted={(h) => (setBuilt(null), setDone(`Sent ${shortHex(h, 8)}. Once confirmed, anyone can find your private address code from this account.`))}
        >
          <Note k="Public">Listing it publicly links this account to your private address code, so senders can find it. Payments still go to brand-new addresses, but everyone can see this account can receive private payments.</Note>
        </TxFlow>
      </div>
    );
  }
  return (
    <div className="w-stack">
      <p className="w-fresh">Optional. This lists your private address code in a public directory (ERC-6538) under this account, so someone who only knows your normal address can still pay you privately. Or just share the code directly and skip this.</p>
      <div>
        <Button
          variant="outline"
          data-testid="stealth-register"
          onClick={async () => {
            const tx = registerTx(net.chainId, meta)!;
            const b: BuiltTx = { chainId: net.chainId, to: tx.to, data: tx.data, value: 0n };
            const material = txMaterial(account, b, { recipient: tx.to });
            const block = await readClient(net.chainId).client.getBlockNumber();
            const job = openReview(jobs(), { kind: 'transfer', material, meta: { title: 'List private address code', route: '/privacy', summary: 'ERC-6538 registerKeys', environment: v.env }, simulatedAtBlock: block });
            setBuilt({ jobId: job.job.id, tx: b, material });
          }}
        >
          Review listing
        </Button>
      </div>
    </div>
  );
}

function Scan({ net, rec }: { net: ShieldedNetwork; rec: Parameters<typeof viewerOfRecord>[0] }) {
  const [win, setWin] = useState<ScanWindow>('recent');
  const [busy, setBusy] = useState(false);
  const [res, setRes] = useState<(StealthScanResult & { balances: Record<string, bigint> }) | null>(null);
  const [err, setErr] = useState<string | null>(null);
  return (
    <div className="w-stack">
      <div className="w-row">
        <Field label="How far back to look">
          {(c) => (
            <select {...c} className="om-input" value={win} onChange={(e) => setWin(e.target.value as ScanWindow)} data-testid="stealth-window">
              {SCAN_WINDOWS.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.label}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Button
          variant="outline"
          busy={busy}
          disabled={busy}
          data-testid="stealth-scan"
          onClick={async () => {
            setErr(null);
            setBusy(true);
            try {
              const rc = readClient(net.chainId);
              const r = await scanStealth(rc, net, viewerOfRecord(rec), win);
              const balances: Record<string, bigint> = {};
              for (const p of r.payments.slice(0, 50)) balances[p.stealthAddress] = await rc.client.getBalance({ address: p.stealthAddress as Address });
              setRes({ ...r, balances });
            } catch (e) {
              setErr(errText(e));
            } finally {
              setBusy(false);
            }
          }}
        >
          Look for payments to me
        </Button>
      </div>
      {err ? (
        <div data-testid="stealth-scan-error">
          <Note k="Search" tone="warn">{err}</Note>
        </div>
      ) : null}
      {res ? (
        <div className="w-stack" data-testid="stealth-results">
          <p className="w-fresh" role="status">
            Blocks {res.scannedFrom.toString()}–{res.scannedTo.toString()} (up to the finalized block, {res.cutoffSource}) · {res.total} announcement{res.total === 1 ? '' : 's'} checked on this device · {res.payments.length} for you{res.complete ? '' : ' · INCOMPLETE: some ranges failed'} · {res.source}
          </p>
          {res.payments.length ? (
            <RuledList dense>
              {res.payments.map((p) => (
                <Row key={`${p.transactionHash}${p.logIndex}`} label={`Block ${p.blockNumber}`} value={`${p.stealthAddress} · ${formatEther(res.balances[p.stealthAddress] ?? 0n)} ETH now`} end={<Stamp kind="final" size="sm" detail="finalized" />} />
              ))}
            </RuledList>
          ) : (
            <p className="w-fresh">No payments to you in this time range.</p>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** Lets the OMEGA extension scan too. View-only, but it reveals every incoming payment: shown only on request. */
function ScanKeyExport({ rec }: { rec: { viewingKey: string; spendingPublicKey: string } }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  if (!open)
    return (
      <div>
        <Button size="sm" variant="quiet" onClick={() => setOpen(true)} data-testid="scan-key-open">
          Also look for payments in the OMEGA extension…
        </Button>
      </div>
    );
  return (
    <div className="w-stack" data-testid="scan-key">
      <Note k="Finder key">
        The extension can list payments to your private address with a finder key (scanning key). It can’t spend anything, but whoever has it can see every private payment to you, past and future. Paste it only into your own OMEGA extension, it keeps it only while its panel is open and never saves it.
      </Note>
      <div className="w-row">
        <Button
          size="sm"
          variant="outline"
          data-testid="scan-key-copy"
          onClick={async () => {
            await copySecret(formatScanKey({ viewingKey: rec.viewingKey as Hex, spendingPublicKey: rec.spendingPublicKey as Hex }));
            setCopied(true);
          }}
        >
          {copied ? 'Copied for 1 minute: paste it into the extension' : 'Copy scanning key'}
        </Button>
        <Button size="sm" variant="quiet" onClick={() => (setOpen(false), setCopied(false))}>
          Close
        </Button>
      </div>
    </div>
  );
}

export function StealthSection({ net }: { net: ShieldedNetwork }) {
  const st = useNotes();
  const supported = !!stealthDeployment(net.chainId) || (net.chainId === 31337 && !!net.announcer);
  const rec = st.status === 'unlocked' ? st.contents.stealth : null;
  return (
    <Section n="06" title="Private address: get paid privately" id="stealth" aside={supported ? <StateWord label="Live" detail={`chain ${net.chainId}`} /> : <Stamp kind="blocked" size="sm" detail="not on this network" />}>
      <div className="w-split">
        <div className="w-stack">
          <p className="w-fresh">{STEALTH_PRIVACY_NOTES.hides}</p>
          <ul className="w-fresh">
            {STEALTH_PRIVACY_NOTES.doesNotHide.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
          {!supported ? (
            <Note k="Not available">Private addresses don’t work on this network yet (no ERC-5564 announcer).</Note>
          ) : st.status !== 'unlocked' ? (
            <Note k="First">First unlock or create your locked backup file (section 04): the key that finds your payments is kept there.</Note>
          ) : !rec ? (
            <KeySetup net={net} />
          ) : (
            <div className="w-stack" data-testid="stealth-meta">
              <p className="om-micro">Your private address code (stealth meta-address)</p>
              <QR value={metaUri(rec)} caption={`For ${shortHex(rec.account, 4)} · same on every chain`} size={200} />
              <p className="om-data" style={{ wordBreak: 'break-all' }} data-testid="stealth-meta-text">
                {metaUri(rec)}
              </p>
              <div className="w-row">
                <Button size="sm" variant="outline" onClick={() => void navigator.clipboard.writeText(metaUri(rec)).catch(() => undefined)}>
                  Copy code
                </Button>
              </div>
              <Register net={net} meta={rec.metaAddress as Hex} />
              <ScanKeyExport rec={rec} />
            </div>
          )}
        </div>
        <div className="w-stack">
          {rec && supported ? <Scan net={net} rec={rec} /> : <p className="w-fresh">Set up your private address to look for payments to it.</p>}
          <div>
            <p className="om-micro">Moving a private payment without giving yourself away</p>
            <ol className="w-fresh" data-testid="stealth-guidance">
              {WITHDRAW_GUIDANCE.map((g) => (
                <li key={g}>{g}</li>
              ))}
            </ol>
          </div>
        </div>
      </div>
    </Section>
  );
}
