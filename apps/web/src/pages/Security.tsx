import { useState } from 'react';
import { Button, formatFixed, Tabs } from '@omega/design';
import { readErc20Metadata } from '@omega/chain';
import type { AllowanceEntry, AllowanceScan } from '@omega/security';
import { PageHeader, QueryView, shortHex } from '../app/ui.tsx';
import { useJobs, useSettings, useView, useWallet } from '../app/hooks.ts';
import { useQuery } from '../data/queryCache.ts';
import { readClient } from '../data/clients.ts';
import { addressBookStore, checkPoisoning, revokeMaterial, runAllowanceCheckNow } from '../flows/security.ts';
import { knownContract } from '../flows/swap.ts';
import { TOKENS_4663 } from '../flows/tokens.ts';
import { walletPort } from '../components/TxFlow.tsx';
import { authorizeAndSubmit, openReview } from '../flows/execute.ts';
import { evaluateWrite } from '../flows/writeGate.ts';
import { walletController } from '../state/app.ts';
import { openConnectWallet } from '../state/walletPanel.ts';
import { jobs } from '../jobs/jobStore.ts';
import { setFindings } from '../state/findings.ts';
import { markStep } from '../state/missions.ts';
import { useStore } from '../lib/store.ts';
import { TokenChip } from '../components/TokenPicture.tsx';
import { ConnectWalletPrompt } from '../components/ConnectWalletPrompt.tsx';
import { Icon } from '../glass/icons.tsx';
import { cleanTokenText } from '../flows/hoodlockTokens.ts';
import './security.css';

export default function Security() {
  const [tab, setTab] = useState('allowances');
  return (
    <div className="w-page">
      <PageHeader kicker="Check · 07" title="Security" lede="Two quick checks that keep your wallet safe." />
      <Tabs
        label="Security checks"
        value={tab}
        onChange={setTab}
        numbered={false}
        items={[
          { id: 'allowances', label: 'App permissions' },
          { id: 'poisoning', label: 'Check an address' },
        ]}
      >
        {tab === 'allowances' ? <Allowances /> : <Poisoning />}
      </Tabs>
    </div>
  );
}

function tokenLabel(addr: string): string {
  return TOKENS_4663.find((t) => t.address !== 'native' && t.address.toLowerCase() === addr.toLowerCase())?.symbol ?? knownContract(addr as `0x${string}`)?.name ?? shortHex(addr, 4);
}

function Allowances() {
  const v = useView();
  const [run, setRun] = useState(0);
  const key = v.account && run > 0 ? `wallet:allowances-now:${v.chainId}:${v.account}:${run}` : null;
  const q = useQuery<AllowanceScan>(key, async () => {
    const r = await runAllowanceCheckNow(readClient(v.chainId), v.account!);
    const unlimited = r.data.entries.filter((e) => e.unlimited && e.current > 0n);
    setFindings('allowances', unlimited.map((e, i) => ({ id: `allow-${i}-${e.token}-${e.spender}`, severity: 'warning', label: `Can spend all your ${tokenLabel(e.token)}`, source: 'allowances' })));
    markStep('review-approvals', 'scan', 'onchain_read');
    return r;
  }, { timeoutMs: 120_000, slowMs: 8_000, maxAgeMs: 60_000 });
  if (!v.account) return <ConnectWalletPrompt />;
  const canRemove = v.accountSource === 'wallet';
  return (
    <div className="w-stack">
      <div className="sec-hero">
        <span className="sec-hero__ic">
          <Icon name="security" size={26} />
        </span>
        <div className="sec-hero__t">
          <h2>Which apps can spend your tokens?</h2>
          <p>When you use an app, you often allow it to spend a token for you. Old permissions you no longer use are a risk. Check them and remove the ones you don’t need.</p>
        </div>
        <div className="sec-hero__go">
          <Button variant="ink" onClick={() => setRun((x) => x + 1)} busy={q.fetching} data-testid="allowance-check">
            {run ? 'Check again' : 'Check'}
          </Button>
        </div>
      </div>

      {key ? (
        <QueryView q={q} label="permissions" rows={3}>
          {(scan) => {
            const live = scan.entries.filter((e) => e.current > 0n);
            const risky = live.filter((e) => e.unlimited || e.kind === 'operator').length;
            const partial = !scan.complete || scan.errors.length > 0;
            const busy = /^busy:(\d+)$/.exec(scan.errors[0] ?? '');
            return (
              <>
                {busy ? (
                  <div className="sec-result is-info" data-testid="allowance-busy">
                    <span className="sec-result__ic">
                      <Icon name="security" size={22} />
                    </span>
                    <div>
                      <b>Too many checks right now</b>
                      <p>The free service we use to find permissions needs a short break. Try again in {busy[1]} {busy[1] === '1' ? 'minute' : 'minutes'}.</p>
                    </div>
                  </div>
                ) : live.length === 0 && partial ? (
                  <div className="sec-result is-info" data-testid="allowance-partial">
                    <span className="sec-result__ic">
                      <Icon name="security" size={22} />
                    </span>
                    <div>
                      <b>We couldn’t finish the check</b>
                      <p>The network didn’t answer every request, so we can’t say it’s all clear. Press “Check again”.</p>
                    </div>
                  </div>
                ) : live.length === 0 ? (
                  <div className="sec-result is-good" data-testid="allowance-none">
                    <span className="sec-result__ic">
                      <Icon name="check" size={22} />
                    </span>
                    <div>
                      <b>All clear</b>
                      <p>No app can spend your tokens right now.</p>
                    </div>
                  </div>
                ) : (
                  <div className={`sec-result ${risky ? 'is-warn' : 'is-info'}`}>
                    <span className="sec-result__ic">
                      <Icon name="security" size={22} />
                    </span>
                    <div>
                      <b>
                        {live.length} {live.length === 1 ? 'app can' : 'apps can'} spend your tokens right now
                      </b>
                      <p>{risky ? `${risky} of them can spend all of a token. Remove any you don’t use anymore.` : 'Each one has a set limit. Remove any you don’t use anymore.'}</p>
                    </div>
                  </div>
                )}
                {live.length ? (
                  <ul className="sec-list">
                    {live.map((e) => (
                      <PermissionRow key={`${e.token}-${e.spender}`} e={e} canRemove={canRemove} stateBlock={scan.stateBlock} />
                    ))}
                  </ul>
                ) : null}
                {!canRemove && live.length ? <p className="sec-foot">You’re only viewing this wallet. Connect it to remove a permission.</p> : null}
                {partial && live.length ? <p className="sec-foot is-warn">Part of the check didn’t finish. Press “Check again” for a full result.</p> : null}
              </>
            );
          }}
        </QueryView>
      ) : null}
    </div>
  );
}

type RemoveStage = 'idle' | 'switching' | 'wallet' | 'sent';

/** One permission: the token, who can spend it, how much, and Remove (one wallet approval, approve(spender, 0)). */
function PermissionRow({ e, canRemove, stateBlock }: { e: AllowanceEntry; canRemove: boolean; stateBlock: bigint }) {
  const v = useView();
  const s = useSettings();
  const w = useWallet();
  const all_jobs = useJobs();
  const [stage, setStage] = useState<RemoveStage>('idle');
  const [jobId, setJobId] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const listed = TOKENS_4663.find((t) => t.address !== 'native' && t.address.toLowerCase() === e.token.toLowerCase());
  const meta = useQuery<{ symbol: string | null; decimals: number | null }>(
    listed ? null : `security:tokmeta:${v.chainId}:${e.token.toLowerCase()}`,
    async () => {
      const rc = readClient(v.chainId);
      const m = await readErc20Metadata(rc, e.token as `0x${string}`);
      return { data: { symbol: m.symbol ? cleanTokenText(m.symbol, 12) || null : null, decimals: m.decimals }, source: rc.provider };
    },
    { maxAgeMs: 3_600_000 },
  );
  const symbol = listed?.symbol ?? meta.data?.symbol ?? null;
  const decimals = listed?.decimals ?? meta.data?.decimals ?? null;
  const label = symbol ?? tokenLabel(e.token);
  const known = knownContract(e.spender);
  const self = v.account !== null && e.spender.toLowerCase() === v.account.toLowerCase();
  const all = e.unlimited || e.kind === 'operator';
  const limit = all ? 'All of it' : decimals !== null ? `Up to ${formatFixed(e.current, decimals, Math.min(decimals, 6)).text.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')} ${label}` : 'A set amount';
  const jobState = jobId ? all_jobs.find((j) => j.job.id === jobId)?.job.state : undefined;
  const removed = jobState === 'confirming' || jobState === 'finalized';
  const jobFailed = jobState === 'failed' || jobState === 'dropped';

  const remove = async () => {
    setErr(null);
    if (w.status !== 'connected') {
      openConnectWallet();
      return;
    }
    const { tx, material, description } = revokeMaterial(v.account!, v.chainId, e);
    if (w.chainId !== tx.chainId) {
      setStage('switching');
      try {
        await walletController().switchNetwork(tx.chainId);
      } catch {
        setStage('idle');
        setErr('Switch your wallet to Robinhood Chain, then press Remove again.');
        return;
      }
    }
    const gate = evaluateWrite({ kind: 'revoke', environment: s.environment, txChainId: tx.chainId, wallet: { connected: true, chainId: tx.chainId }, liveAck: true });
    if (!gate.allowed) {
      setStage('idle');
      setErr(gate.reason);
      return;
    }
    const job = openReview(jobs(), { kind: 'revoke', material, meta: { title: `Remove ${label} permission`, route: '/security', summary: description, environment: v.env }, simulatedAtBlock: stateBlock });
    setJobId(job.job.id);
    setStage('wallet');
    const r = await authorizeAndSubmit(jobs(), job.job.id, material, tx, walletPort());
    if (r.status === 'rejected') {
      setStage('idle');
      setErr('You said no in your wallet. Nothing was sent.');
    } else if (r.status === 'blocked' || r.status === 'failed') {
      setStage('idle');
      setErr(r.message);
    } else {
      jobs().patchMeta(job.job.id, { environment: s.environment, liveAck: true });
      setStage('sent');
    }
  };

  return (
    <li className={`sec-row${removed ? ' is-removed' : ''}`} data-testid="allowance-token">
      <TokenChip asset={{ chainId: v.chainId, address: e.token.toLowerCase(), symbol }} size={32}>
        <span className="sec-row__tok" title={e.token}>{label}</span>
      </TokenChip>
      <div className="sec-row__who">
        <b>{known ? known.name : self ? 'Your own wallet' : 'Unknown app'}</b>
        <span className="om-data" title={e.spender}>{shortHex(e.spender, 4)}</span>
      </div>
      {removed ? (
        <span className="sec-pill is-good" data-testid="allowance-removed">
          Removed
        </span>
      ) : (
        <span className={`sec-pill${all ? ' is-warn' : ''}`}>{limit}</span>
      )}
      {canRemove && e.kind === 'erc20' && !removed ? (
        <Button variant="outline" size="sm" onClick={() => void remove()} busy={stage === 'switching' || stage === 'wallet' || (stage === 'sent' && !jobFailed)} data-testid="allowance-remove">
          {stage === 'switching' ? 'Switching…' : stage === 'wallet' ? 'Confirm in wallet…' : stage === 'sent' && !jobFailed ? 'Removing…' : 'Remove'}
        </Button>
      ) : null}
      {err || jobFailed ? (
        <p className="sec-row__err" role="alert">
          {err ?? 'It didn’t go through. Nothing changed. Press Remove to try again.'}
        </p>
      ) : null}
    </li>
  );
}

/** A plain name for a saved or known address: the user's own label, a known app or token, or the contract's name in words. */
function niceName(e: { address: string; label: string; source: string }): string {
  if (e.source === 'user') return e.label;
  const tok = TOKENS_4663.find((t) => t.address !== 'native' && t.address.toLowerCase() === e.address.toLowerCase());
  if (tok) return `the ${tok.symbol} token`;
  const known = knownContract(e.address as `0x${string}`);
  if (known) return known.name;
  const words = e.label.replace(/\s*\(registry\)$/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function Poisoning() {
  const book = useStore(addressBookStore);
  const [cand, setCand] = useState('');
  const [label, setLabel] = useState('');
  const [adding, setAdding] = useState(false);
  const res = cand.trim() ? checkPoisoning(cand) : null;
  const saved = res?.valid && book.some((b) => b.address.toLowerCase() === cand.trim().toLowerCase());
  return (
    <div className="w-stack">
      <div className="sec-hero">
        <span className="sec-hero__ic">
          <Icon name="search" size={26} />
        </span>
        <div className="sec-hero__t">
          <h2>Is this the right address?</h2>
          <p>Scammers make fake addresses that start and end like one you know. Paste an address before you send, and we compare it with the ones you saved and the apps we know.</p>
        </div>
      </div>
      <input className="om-input sec-addr" value={cand} onChange={(e) => setCand(e.target.value)} placeholder="Paste an address (0x…)" aria-label="Address to check" spellCheck={false} autoComplete="off" data-testid="poison-input" />

      {res ? (
        !res.valid ? (
          <div className="sec-result is-info">
            <span className="sec-result__ic">
              <Icon name="security" size={22} />
            </span>
            <div>
              <b>That isn’t a full address</b>
              <p>An address starts with 0x and is 42 characters long.</p>
            </div>
          </div>
        ) : res.known ? (
          <div className="sec-result is-good" data-testid="poison-known">
            <span className="sec-result__ic">
              <Icon name="check" size={22} />
            </span>
            <div>
              <b>This is {niceName(res.known)}</b>
              <p>{res.known.source === 'user' ? 'It matches an address you saved, character for character.' : 'It matches a known app or token, character for character.'}</p>
            </div>
          </div>
        ) : res.lookalikes.length ? (
          <div className="sec-result is-bad" data-testid="poison-lookalike">
            <span className="sec-result__ic">
              <Icon name="security" size={22} />
            </span>
            <div>
              <b>Careful: this is a look-alike</b>
              <p>
                It starts and ends like <strong>{niceName(res.lookalikes[0]!.similarTo)}</strong>, but it is a different address. This is a common scam. Don’t send to it.
              </p>
              <p className="sec-compare">
                <span>You pasted</span>
                <code>{cand.trim()}</code>
                <span>Real address</span>
                <code>{res.lookalikes[0]!.similarTo.address}</code>
              </p>
            </div>
          </div>
        ) : (
          <div className="sec-result is-info" data-testid="poison-unknown">
            <span className="sec-result__ic">
              <Icon name="security" size={22} />
            </span>
            <div>
              <b>No look-alike found</b>
              <p>It doesn’t look like any address you saved or any app we know. Still check it with the person you’re paying.</p>
            </div>
          </div>
        )
      ) : null}

      {res?.valid && !saved && !res.lookalikes.length ? (
        <form
          className="sec-save"
          onSubmit={(e) => {
            e.preventDefault();
            const name = label.trim() || (res.known ? niceName(res.known).replace(/^the /, '') : '');
            if (!name) return;
            addressBookStore.set((all) => [...all.filter((x) => x.address.toLowerCase() !== cand.trim().toLowerCase()), { address: cand.trim().toLowerCase(), label: name.slice(0, 40), source: 'user' }]);
            setLabel('');
          }}
        >
          <input className="om-input" value={label} onChange={(e) => setLabel(e.target.value)} placeholder={res.known ? niceName(res.known).replace(/^the /, '') : 'Name, e.g. My exchange'} aria-label="Name for this address" />
          <Button type="submit" variant="outline" disabled={!label.trim() && !res.known}>
            Save address
          </Button>
        </form>
      ) : null}

      <div className="sec-book">
        <div className="sec-book__head">
          <h3>Saved addresses</h3>
          {!adding ? (
            <Button variant="outline" size="sm" onClick={() => setAdding(true)} data-testid="book-add">
              + Add wallet
            </Button>
          ) : null}
        </div>
        {adding ? <AddWallet onDone={() => setAdding(false)} /> : null}
        {book.length ? (
          <ul className="sec-list">
            {book.map((b) => (
              <li key={b.address} className="sec-row sec-row--book">
                <div className="sec-row__who">
                  <b>{b.label}</b>
                  <span className="om-data" title={b.address}>{b.address}</span>
                </div>
                <Button variant="quiet" size="sm" onClick={() => addressBookStore.set((all) => all.filter((x) => x.address !== b.address))}>
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          !adding ? <p className="sec-foot">None yet. Press <b>Add wallet</b> to save the addresses you send to often. Then a check shows them as safe, and we warn you when a look-alike shows up.</p> : null
        )}
      </div>
    </div>
  );
}

/** Save a known wallet directly: name + address. Refuses look-alikes of what is already saved or known. */
function AddWallet({ onDone }: { onDone: () => void }) {
  const [name, setName] = useState('');
  const [addr, setAddr] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const book = useStore(addressBookStore);
  return (
    <form
      className="sec-add"
      data-testid="book-add-form"
      onSubmit={(e) => {
        e.preventDefault();
        const a = addr.trim().toLowerCase();
        const n = name.trim();
        if (!n) return setErr('Give it a name, e.g. My exchange.');
        const res = checkPoisoning(a);
        if (!res.valid) return setErr('That isn’t a full address. An address starts with 0x and is 42 characters long.');
        if (book.some((b) => b.address.toLowerCase() === a)) return setErr('This address is already saved.');
        if (res.lookalikes.length) return setErr(`This address looks like ${niceName(res.lookalikes[0]!.similarTo)} but is different. That is how scam addresses look, so we won’t save it.`);
        addressBookStore.set((all) => [...all, { address: a, label: n.slice(0, 40), source: 'user' }]);
        onDone();
      }}
    >
      <input className="om-input" value={name} onChange={(e) => (setName(e.target.value), setErr(null))} placeholder="Name, e.g. My exchange" aria-label="Wallet name" autoFocus maxLength={40} data-testid="book-add-name" />
      <input className="om-input sec-add__addr" value={addr} onChange={(e) => (setAddr(e.target.value), setErr(null))} placeholder="Address (0x…)" aria-label="Wallet address" spellCheck={false} autoComplete="off" data-testid="book-add-address" />
      {err ? <p className="sec-row__err" role="alert">{err}</p> : null}
      <div className="sec-add__btns">
        <Button type="submit" variant="ink" data-testid="book-add-save">
          Save wallet
        </Button>
        <Button type="button" variant="quiet" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
