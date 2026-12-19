import { isAllowedWebOrigin } from '../../shared/sender.ts';
import { matchPattern } from '../../shared/matchPattern.ts';
import { useState } from 'react';
import { Address, Button, Field, FindingNote, ProofTape, Receipt, Row, RuledList, Stamp, type Evidence, type TapeEvent } from '@omega/design';
import { Empty } from '../kit.tsx';
import { explorerAddressUrl, getChain, simulateCall } from '@omega/chain';
import { analyzeTransaction, buildRevokeTx, counterparties, describePlan, envelopeSimulation, NO_KNOWN_RISK_CAVEAT, type AddressBookEntry, type AllowanceScan, type AnalysisReport, type Counterparty, type Finding } from '@omega/security';
import type { Job } from '@omega/domain';
import { getAddress, isAddress, keccak256, type Hex } from 'viem';
import { useApp, useLive } from '../lib/state.tsx';
import { allowances, rc } from '../lib/chain.ts';
import { newId, send } from '../lib/client.ts';
import { DEMO } from '../lib/demo.ts';
import { DemoBand, ExtLink, Maturity, Note, ScreenHeader, Section, Source, age, featureLevel, useNav } from '../parts.tsx';
import { TokenCallRows, TokenMark } from '../tokens.tsx';
import { knownToken } from '../lib/tokenCall.ts';

const EV: Record<string, Evidence> = { evidence: 'confirmed', heuristic: 'heuristic', unknown: 'unknown' };
const LOCK_WORD: Record<string, string> = { unlocked: 'Unlocked', locked: 'Locked', no_key: 'No device key' };
const VERDICT_LEAD: Record<AnalysisReport['verdict'], string> = {
  high_risk: 'Be careful. We found signs that this could cost you money. If you are not sure, reject it in your wallet.',
  review: 'Look closely before you sign. Something here needs your attention.',
  no_known_risk: 'We did not find anything wrong.',
  unable_to_analyze: "We couldn't check this transaction. Only sign it if you fully trust the site.",
};
const SEV = (s: Finding['severity']): 'info' | 'warning' | 'high' => (s === 'high' || s === 'critical' ? 'high' : s === 'medium' || s === 'low' ? 'warning' : 'info');

// ---------------------------------------------------------------------------------------------------- Security center
export function Security() {
  const { snap } = useApp();
  const nav = useNav();
  const s = snap!;
  const chainId = s.profile.chainId;
  const watch = s.profile.watch?.address;
  const [scanKey, setScanKey] = useState<string | null>(null);
  const [scan] = useLive<AllowanceScan>(scanKey, () => allowances(chainId, watch!));
  const [audit] = useLive(`audit:${s.jobs.length}:${s.lock}:${s.grants.length}`, () => send<{ at: number; kind: string; text: string; basis: string }[]>('audit.list'));
  const [err, setErr] = useState<string | null>(null);

  const revoke = async (token: `0x${string}`, spender: `0x${string}`, kind: 'erc20' | 'operator') => {
    if (!watch) return;
    setErr(null);
    try {
      const tx = buildRevokeTx(chainId, { token, spender, kind });
      const r = await send<{ job: Job }>('jobs.create', {
        kind: 'revoke',
        idempotencyKey: newId('revoke_x'),
        material: { chainId, from: getAddress(watch), to: getAddress(tx.to), assetId: `${chainId}:${token.toLowerCase()}`, amountRaw: '0', valueRaw: '0', calldataHash: keccak256(tx.data as Hex) },
        tx: { to: getAddress(tx.to), data: tx.data, value: '0', chainId },
        summary: `Remove spending permission for ${spender.slice(0, 6)}…${spender.slice(-4)} on ${token.slice(0, 6)}…`,
        display: { amount: 'Permission to spend → 0', balanceChange: 'Your token balance does not change', permissions: `Removes ${kind === 'operator' ? 'permission to move all your items' : 'permission to spend'} for ${spender}`, feeProvider: 'Not applicable', feeNetwork: 'Set by your wallet', feeOmega: '0', slippage: 'Not applicable', minReceived: 'Not applicable' },
      });
      if (r.job.state !== 'review') await send('jobs.event', { jobId: r.job.id, event: { type: 'OPEN_REVIEW' } });
      nav.go({ name: 'job', param: r.job.id });
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const tape: TapeEvent[] = (audit.status === 'ok' ? audit.data : []).slice(0, 8).map((e, i) => ({ id: String(i), stage: e.kind === 'review' || e.kind === 'site' ? 'info' : e.basis === 'chain' ? 'pending' : 'info', label: e.text, time: new Date(e.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }));
  const unlimited = scan.status === 'ok' ? scan.data.entries.filter((e) => e.unlimited) : [];

  return (
    <div className="x-screen">
      <ScreenHeader title="Security" kicker="Checks for your address" />
      {s.profile.demo ? (
        <>
          <DemoBand />
          <FindingNote
            n={1}
            title={DEMO.finding.label}
            severity="warning"
            evidence={[
              { kind: 'confirmed', text: 'It can spend an unlimited amount of your USDC (read from the chain at block 1,284,402; demo)' },
              { kind: 'heuristic', text: "The app's code is not published on the block explorer, so nobody can easily check it" },
              { kind: 'unknown', text: 'Whether the app is harmful' },
            ]}
            source="Permission check · demo"
            actions={[{ label: 'Remove permission', kind: 'primary', onClick: () => undefined }, { label: 'Look up the app', onClick: () => undefined }]}
            note="Removing a permission is a small transaction you sign in your wallet. In the demo nothing is sent."
          />
        </>
      ) : null}

      {s.reviews.length ? (
        <Section title="Websites asking you to check something">
          <ul className="x-jobs">
            {s.reviews.map((r) => (
              <li key={r.id}>
                <button type="button" className="x-jobrow" onClick={() => nav.full({ name: 'review', param: r.id })}>
                  <span>{r.origin}</span>
                  <span className="x-micro">{r.findings ? `${r.findings} warning${r.findings === 1 ? '' : 's'} about this site` : 'Open'}</span>
                </button>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}

      <Section title="Who can spend your tokens" aside={<Maturity feature="allowance-review" />}>
        <p className="x-fine">Apps you used may still have permission to spend your tokens. Remove the ones you don't use anymore.</p>
        {!watch ? (
          <Note tone="dotted">Add your address first, then we can check its spending permissions.</Note>
        ) : scan.status === 'idle' ? (
          <div className="x-actions x-actions--inline">
            <Button variant="outline" onClick={() => setScanKey(`scan:${chainId}:${watch}:${Date.now()}`)}>
              Check spending permissions
            </Button>
            <p className="x-fine">Looks at roughly the last 100,000 blocks. The public server we ask can see your address.</p>
          </div>
        ) : scan.status === 'loading' ? (
          <p className="x-loading">Checking spending permissions…</p>
        ) : scan.status === 'error' ? (
          <Note tone="signal">The check didn't work: {scan.error}</Note>
        ) : (
          <>
            {scan.data.entries.length === 0 ? (
              <p className="x-empty">No app can spend your tokens (in the recent activity we checked).</p>
            ) : (
              <RuledList dense>
                {scan.data.entries.map((e, i) => (
                  <Row
                    key={`${e.token}-${e.spender}`}
                    label={e.unlimited ? <span className="x-flag">{unlimited.indexOf(e) + 1} Can spend all</span> : e.kind === 'operator' ? 'Can move all items' : 'Can spend some'}
                    value={
                      <span className="x-stack">
                        <span className="x-tchip">
                          <TokenMark chainId={chainId} address={e.token} size={18} /> {knownToken(chainId, e.token)?.symbol ?? 'token'} <ExtLink href={explorerAddressUrl(chainId, e.token) ?? '#'}>{`${e.token.slice(0, 6)}…${e.token.slice(-4)}`}</ExtLink>
                        </span>
                        <span>app <ExtLink href={explorerAddressUrl(chainId, e.spender) ?? '#'}>{`${e.spender.slice(0, 6)}…${e.spender.slice(-4)}`}</ExtLink></span>
                        <span className="x-micro">given at block {e.lastApproval.block.toString()}</span>
                      </span>
                    }
                    end={
                      e.unlimited ? (
                        <Button variant="signal" finding={unlimited.indexOf(e) + 1} size="sm" onClick={() => void revoke(e.token, e.spender, e.kind)} key={i}>
                          Remove
                        </Button>
                      ) : (
                        <Button variant="outline" size="sm" onClick={() => void revoke(e.token, e.spender, e.kind)} key={i}>
                          Remove
                        </Button>
                      )
                    }
                  />
                ))}
              </RuledList>
            )}
            <Source provider={scan.data.provider} block={scan.data.stateBlock} at={scan.data.observedAt} extra={`blocks ${scan.data.scannedFrom}–${scan.data.scannedTo}${scan.data.complete ? '' : ' · not complete'}`} />
            <Note>We only checked recent activity. Older permissions may still exist even if none show up here.</Note>
          </>
        )}
        {err ? <Note tone="signal">{err}</Note> : null}
      </Section>

      <AddressBookSection />

      <Section title="Your key and backup">
        <RuledList dense>
          <Row label="This device" value={s.vault ? `${s.vault.label} · ${s.vault.keyHash.slice(0, 10)}…${s.vault.keyHash.slice(-8)}` : 'No device key'} end={<Button variant="quiet" size="sm" onClick={() => nav.full('vault')}>Manage</Button>} />
          {featureLevel('device-authorization') === 'live' ? (
            <Row label="Other devices" value="Link another device to your vault by code" end={<Button variant="quiet" size="sm" onClick={() => nav.full('vaults')}>Open</Button>} data={false} />
          ) : (
            <Row label="Other devices" value="None yet (linking other devices is launching soon)" data={false} />
          )}
          <Row label="Recovery kit" value={s.recovery.verifiedAt ? `Verified ${age(s.recovery.verifiedAt)}` : s.recovery.recoveryKeyHash ? 'Created, not verified' : 'Not set up'} end={<Button variant="quiet" size="sm" onClick={() => nav.full('recovery')}>Open</Button>} />
          <Row label="Lock" value={`${LOCK_WORD[s.lock] ?? s.lock} · locks after ${s.settings.idleLockMinutes} min away (30 min at most)`} data={false} />
        </RuledList>
      </Section>

      <Section title="Websites you allowed" aside={<Button variant="quiet" size="sm" onClick={() => nav.full('sites')}>Manage</Button>}>
        {s.grants.length === 0 ? <Empty icon="globe">No website has access. Omega can't see the pages you visit.</Empty> : (
          <RuledList dense>
            {s.grants.map((g) => (
              <Row key={g.origin} label={g.findings.length ? <span className="x-flag">!</span> : 'Site'} value={g.origin} hint={`allowed ${age(g.grantedAt)}`} />
            ))}
          </RuledList>
        )}
      </Section>

      <Section title="What happened">
        <ProofTape events={tape} title="Security history · this device" emptyText="Nothing here yet." />
      </Section>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- Site review (dApp-provided transaction)
type Review = { id: string; origin: string; tabId: number; receivedAt: number; tx: { from?: string; to: string; data?: string; value?: string; chainId?: number }; originFindings: { code: string; severity: string; message: string; resembles?: string }[]; decision: string };

export function SiteReview({ reviewId }: { reviewId: string }) {
  const { snap } = useApp();
  const nav = useNav();
  const [rev] = useLive<Review>(`rev:${reviewId}`, () => send<Review>('review.get', { reviewId }));
  const chainId = rev.status === 'ok' ? (rev.data.tx.chainId ?? snap!.profile.chainId) : snap!.profile.chainId;
  const [analysis] = useLive<{ report: AnalysisReport; sim: ReturnType<typeof envelopeSimulation>; parties: Counterparty[]; book: AddressBookEntry[] }>(rev.status === 'ok' ? `an:${reviewId}` : null, async () => {
    const r = (rev as { data: Review }).data;
    // The address book stays on this device: it is read from local storage and only compared here.
    const book = toBook(await send<BookView>('addressBook.list'));
    const from = (r.tx.from ?? snap!.profile.watch?.address ?? '0x0000000000000000000000000000000000000000') as `0x${string}`;
    const txi = { from, to: r.tx.to as `0x${string}`, ...(r.tx.data ? { data: r.tx.data as Hex } : {}), value: BigInt(r.tx.value ?? '0') };
    let sim;
    try {
      sim = getChain(chainId) ? await simulateCall(rc(chainId), { chainId, ...txi }) : undefined;
    } catch {
      sim = undefined;
    }
    const env = envelopeSimulation(sim, Date.now());
    const report = analyzeTransaction(txi, { chainId, ...(snap!.profile.chainId !== chainId ? { walletChainId: snap!.profile.chainId } : {}), simulation: env, addressBook: book, now: Date.now() });
    return { report, sim: env, parties: report.decoded ? counterparties(report.decoded, from) : [], book };
  });
  const decide = async (d: 'dismissed' | 'acknowledged') => {
    await send('review.decide', { reviewId, decision: d });
    if (nav.surface === 'dashboard' && window.opener === null && history.length <= 1) window.close();
    else nav.go('home');
  };
  if (rev.status !== 'ok') return <div className="x-screen"><ScreenHeader title="Check this request" />{rev.status === 'error' ? <Note tone="signal">{rev.error}</Note> : <p className="x-loading">Loading…</p>}</div>;
  const r = rev.data;
  const findings = analysis.status === 'ok' ? analysis.data.report.findings : [];
  let n = 0;
  // Finding numbers, so a counterparty row can point at its numbered poisoning finding.
  const numbered = new Map<string, number>();
  {
    let k = r.originFindings.length;
    for (const f of findings) {
      k++;
      if (f.category === 'address_poisoning' && f.evidence.address && !numbered.has(f.evidence.address)) numbered.set(f.evidence.address, k);
    }
  }
  return (
    <div className="x-screen x-screen--review">
      <ScreenHeader title="Check this request" kicker="A website asked · Omega checks, it never signs" />
      <Receipt title="Website (as your browser reports it)" risk={r.originFindings.length > 0} stamp={r.originFindings.length ? <Stamp kind="unknown" size="sm" detail="look closely" /> : undefined}>
        <p className="x-origin">{r.origin}</p>
        {r.originFindings.map((f) => (
          <FindingNote key={f.code} n={++n} title={f.message} severity={f.severity === 'high' ? 'high' : f.severity === 'medium' ? 'warning' : 'info'} evidence={[{ kind: 'heuristic', text: `${f.resembles ? `Looks like ${f.resembles} · ` : ''}code ${f.code}` }]} source="Website check on this device" />
        ))}
      </Receipt>
      {analysis.status === 'ok' ? (
        <Receipt title={`Our check · ${analysis.data.report.verdictText}`} risk={analysis.data.report.verdict === 'high_risk' || analysis.data.report.verdict === 'review'}>
          <p className="x-body" data-testid="x-verdict-lead"><b>{VERDICT_LEAD[analysis.data.report.verdict]}</b> {analysis.data.report.verdict === 'no_known_risk' ? NO_KNOWN_RISK_CAVEAT : 'This check is not a guarantee.'}</p>
          {findings.map((f) => (
            <FindingNote key={f.id} n={++n} title={f.title} severity={SEV(f.severity)} evidence={[{ kind: EV[f.basis] ?? 'unknown', text: f.explanation }, ...Object.entries(f.evidence).slice(0, 3).map(([k, v]) => ({ kind: EV[f.basis] ?? ('unknown' as Evidence), text: `${k}: ${v}` }))]} source={`Checked on this device · confidence ${f.confidence}`} />
          ))}
          <RuledList dense>
            <Row label="Network" value={`${getChain(chainId)?.name ?? 'Unknown'} · ${chainId}`} />
            <Row label="To" value={<Address address={r.tx.to} full copy={false} {...(explorerAddressUrl(chainId, r.tx.to) ? { explorerHref: explorerAddressUrl(chainId, r.tx.to)! } : {})} />} />
            <Row label="Value" value={`${r.tx.value ?? '0'} wei`} />
            <TokenCallRows chainId={chainId} tx={r.tx} />
            {analysis.data.parties.length ? (
              <Row
                label="Addresses"
                value={
                  <span className="x-stack">
                    {analysis.data.parties.map((p) => {
                      const known = analysis.data.book.find((e) => e.address.toLowerCase() === p.address);
                      const fn = numbered.get(p.address);
                      return (
                        <span key={`${p.role}|${p.address}|${p.via}`} className="x-party">
                          <span className="x-micro">
                            {fn ? <span className="x-flag">{fn}</span> : null} {PARTY_ROLE[p.role]} · {p.via}
                            {p.sentinel === 'MSG_SENDER' ? ' · you (the sender)' : p.sentinel === 'ADDRESS_THIS' ? ' · the router itself' : ''}
                          </span>
                          <Address address={p.address} full copy={false} />
                          <span className="x-party__status">{known ? `In your address book: ${known.label}` : fn ? 'Looks like an address-book entry; not the same address' : 'Not in your address book'}</span>
                        </span>
                      );
                    })}
                  </span>
                }
                data={false}
              />
            ) : null}
            <Row label="What it calls" value={analysis.data.report.decoded?.functionName ? `${analysis.data.report.decoded.functionName} (${analysis.data.report.decoded.kind}), the usual name for this action; it doesn't prove what the contract really does` : `Unknown action ${r.tx.data?.slice(0, 10) ?? '0x'}`} data={false} />
            {analysis.data.report.decoded?.kind === 'router_execute' ? <Row label="Router steps" value={describePlan(analysis.data.report.decoded) || 'none'} hint="“?” = allowed to fail without stopping the transaction" /> : null}
            <Row label="Test run" value={`${analysis.data.sim.status}${'blockNumber' in analysis.data.sim && analysis.data.sim.blockNumber ? ` at block ${analysis.data.sim.blockNumber}` : ''} · can't show balance changes`} data={false} />
          </RuledList>
          <ul className="x-limits">
            {analysis.data.report.limitations.slice(0, 4).map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </Receipt>
      ) : analysis.status === 'error' ? (
        <Note tone="signal">The check didn't work: {analysis.error}</Note>
      ) : (
        <p className="x-loading">Checking on this device…</p>
      )}
      <Note tone="dotted">Omega can't stop or change what your wallet signs. If anything looks wrong, reject the request in your wallet.</Note>
      <div className="x-actions x-actions--row">
        <Button variant="outline" onClick={() => void decide('dismissed')}>
          Dismiss
        </Button>
        <Button variant="ink" onClick={() => void decide('acknowledged')}>
          Done
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- Address book (local only)
type BookView = {
  entries: { address: string; label: string; addedAt: number; source: 'user' }[];
  recent: { address: string; label: string; lastUsedAt: number; source: 'history' }[];
  own: { address: string; label: string; source: 'user' } | null;
};

const PARTY_ROLE: Record<Counterparty['role'], string> = { to: 'Contract called', spender: 'Gets permission to spend', recipient: 'Receives', source: 'Tokens from', verifying_contract: 'Checking contract' };

/** Saved entries, the watched address (your own) and recent counterparties from this device's own submitted jobs. */
function toBook(v: BookView): AddressBookEntry[] {
  return [...(v.own ? [v.own] : []), ...v.entries, ...v.recent].map((e) => ({ address: e.address, label: e.label, source: e.source }));
}

export function AddressBookSection() {
  const [key, setKey] = useState('book:0');
  const [book] = useLive<BookView>(key, () => send<BookView>('addressBook.list'));
  const [addr, setAddr] = useState('');
  const [label, setLabel] = useState('');
  const [confirming, setConfirming] = useState<{ address: string; label: string } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const reload = () => setKey(`book:${Date.now()}`);
  const valid = isAddress(addr.trim(), { strict: true }) && label.trim().length > 0;
  const save = async () => {
    if (!confirming) return;
    setErr(null);
    try {
      await send('addressBook.add', { address: confirming.address, label: confirming.label, confirmed: true });
      setConfirming(null);
      setAddr('');
      setLabel('');
      reload();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const remove = async (address: string) => {
    await send('addressBook.remove', { address });
    reload();
  };
  return (
    <Section title="Address book" aside={<Maturity feature="address-risk" detail="this device only" />}>
      <p className="x-fine">Save addresses you trust. When a website asks you to sign, we warn you if an address only looks like one of these (a common scam). Saved only in this browser, never sent anywhere.</p>
      {book.status === 'ok' ? (
        <>
          {book.data.entries.length ? (
            <RuledList dense>
              {book.data.entries.map((e) => (
                <Row key={e.address} label={e.label} value={<Address address={e.address} full copy={false} />} data={false} end={<Button variant="quiet" size="sm" onClick={() => void remove(e.address)}>Remove</Button>} />
              ))}
            </RuledList>
          ) : (
            <Empty icon="doc">No saved addresses yet.</Empty>
          )}
          {book.data.recent.length ? (
            <>
              <p className="x-micro">Also checked: addresses you sent to from this device (never addresses that sent to you)</p>
              <RuledList dense>
                {book.data.recent.slice(0, 10).map((e) => (
                  <Row key={e.address} label={e.label} value={<Address address={e.address} full copy={false} />} hint={age(e.lastUsedAt)} data={false} />
                ))}
              </RuledList>
            </>
          ) : null}
        </>
      ) : book.status === 'error' ? (
        <Note tone="signal">{book.error}</Note>
      ) : null}
      {confirming ? (
        <Receipt title="Save this address?">
          <RuledList dense>
            <Row label="Label" value={confirming.label} data={false} />
            <Row label="Address" value={<Address address={confirming.address} full copy={false} />} />
          </RuledList>
          <Note>Check every character, not just the start and end. Don't copy an address from your transaction history: scammers plant lookalike addresses there.</Note>
          <div className="x-actions x-actions--row">
            <Button variant="outline" onClick={() => setConfirming(null)}>
              Cancel
            </Button>
            <Button variant="ink" onClick={() => void save()}>
              Save address
            </Button>
          </div>
        </Receipt>
      ) : (
        <form
          className="x-addsite"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) setConfirming({ address: getAddress(addr.trim()), label: label.trim() });
          }}
        >
          <Field label="Address to save" {...(addr && !isAddress(addr.trim(), { strict: true }) ? { error: 'Not a valid address, or it has a typo' } : {})}>
            {(p) => <input {...p} className="om-input om-data" value={addr} onChange={(e) => setAddr(e.target.value)} placeholder="0x…" spellCheck={false} autoComplete="off" />}
          </Field>
          <Field label="Label for it">
            {(p) => <input {...p} className="om-input" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={40} />}
          </Field>
          <Button variant="outline" type="submit" disabled={!valid}>
            Continue
          </Button>
        </form>
      )}
      {err ? <Note tone="signal">{err}</Note> : null}
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- Sites (connected origins)
export function Sites() {
  const { snap } = useApp();
  const s = snap!;
  const [origin, setOrigin] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const norm = (() => {
    try {
      const u = new URL(origin.trim().includes('://') ? origin.trim() : `https://${origin.trim()}`);
      return u.origin;
    } catch {
      return null;
    }
  })();
  const grant = async (o: string) => {
    setErr(null);
    // Same rule the worker applies (red team EXT-05): only real https host names (http://localhost in dev builds).
    // Checked before the browser prompt so a typo like "*" or "https://*.site" never reaches permissions.request.
    if (!isAllowedWebOrigin(o, __OMEGA_BUILD__.flavour === 'dev')) return setErr('That is not a website address Omega can allow. Use the full https:// address of one site, for example https://app.example.com.');
    try {
      // Must run in this page, from the click: the browser shows its own prompt for exactly this site.
      const ok = await chrome.permissions.request({ permissions: ['scripting'], origins: [matchPattern(o)] });
      if (!ok) return setErr('You said no. Nothing changed.');
      await send('permissions.grant', { origin: o });
      setOrigin('');
      setConfirming(null);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <div className="x-screen">
      <ScreenHeader title="Websites" kicker="Sites that can ask Omega for a check" />
      <p className="x-lede">A website you allow here can ask Omega to check a transaction before your wallet signs it. It can't read your data, use your keys or sign anything. Your other wallets keep working as before.</p>
      {s.grants.length ? (
        <RuledList>
          {s.grants.map((g) => (
            <Row
              key={g.origin}
              label={g.findings.length ? <span className="x-flag">!</span> : 'Site'}
              value={
                <span className="x-stack">
                  <span>{g.origin}</span>
                  {g.findings.map((f) => (
                    <span key={f.code} className="x-warnline">{f.message}</span>
                  ))}
                </span>
              }
              hint={`allowed ${new Date(g.grantedAt).toLocaleDateString()}`}
              end={
                <Button variant="outline" size="sm" onClick={() => void send('permissions.revoke', { origin: g.origin })}>
                  Remove access
                </Button>
              }
            />
          ))}
        </RuledList>
      ) : (
        <p className="x-empty">No website has access.</p>
      )}
      <form
        className="x-addsite"
        onSubmit={(e) => {
          e.preventDefault();
          if (!norm) return;
          if (!isAllowedWebOrigin(norm, __OMEGA_BUILD__.flavour === 'dev')) return setErr('That is not a website address Omega can allow. Use the full https:// address of one site, for example https://app.example.com.');
          setErr(null);
          setConfirming(norm);
        }}
      >
        <label className="om-field__label" htmlFor="site-origin">
          Add a site
        </label>
        <div className="x-inline">
          <input id="site-origin" className="om-input om-data" value={origin} onChange={(e) => setOrigin(e.target.value)} placeholder="https://app.example.org" spellCheck={false} autoComplete="off" />
          <Button variant="outline" type="submit" disabled={!norm}>
            Continue
          </Button>
        </div>
      </form>
      {confirming ? (
        <Receipt title="Before the browser asks">
          <RuledList dense>
            <Row label="Site" value={confirming} />
            <Row label="What it allows" value="This site sees an extra wallet called “Omega (review only)”. It can only ask Omega to check a transaction." data={false} />
            <Row label="What it does not allow" value="Reading pages, forms, clipboard or history. Replacing your wallet. Signing." data={false} />
            <Row label="Undo" value="Remove access here or in your browser's extension settings, any time." data={false} />
            <Row label="Details" value="Omega adds a small script to this one site, in the main page only (not in embedded frames)." data={false} />
          </RuledList>
          <div className="x-actions x-actions--row">
            <Button variant="outline" onClick={() => setConfirming(null)}>
              Cancel
            </Button>
            <Button variant="ink" onClick={() => void grant(confirming)}>
              Ask the browser
            </Button>
          </div>
        </Receipt>
      ) : null}
      {err ? <Note tone="signal">{err}</Note> : null}
    </div>
  );
}

