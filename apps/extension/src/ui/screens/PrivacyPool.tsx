/**
 * Privacy pools and Quantum Privacy Pools in the extension: put money in, take it out, private send (receive codes or
 * private addresses), receive codes, shielded swap, private bridge-out and the emergency exit. Same shared code as the
 * Omega website (@omega/privacy): notes file, proofs made on this device, relayer or self-relay.
 *
 * - The notes (the secrets that prove which money is yours) are sealed in one chrome.storage.local key under a notes
 *   passphrase (ui/privacy/notes.ts). Backups (.omgs) are the website's format.
 * - Every transaction the Omega wallet sends (deposit, allowance, self-relayed withdrawal, emergency exit) is a job:
 *   the usual review, the user's confirmation, then jobs.signLocal. Relayed withdrawals are sent by the relayer: the
 *   wallet signs nothing for them.
 * - Proving takes a while and the popup closes when it loses focus, so the actions run in the side panel or the full
 *   page; the popup shows the balance and opens the full page.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { AmountInput, Button, Field, QR, Row, RuledList, type AmountParse } from '@omega/design';
import { omegaDeployment, SHIELDED_DEFAULT_MAX_FEE_BPS } from '@omega/chain';
import type { Job } from '@omega/domain';
import {
  authKeyHashOfSeed, buildBridgeOut, buildRagequit, buildSendNote, buildSendStealth, buildSwap, buildWithdraw, exitPathOf, FEE_TIERS, isQuantumNote, isSpendable, lookupMetaAddress, NATIVE, needsBackup,
  newPqSeed, newReceiveCode, newSecrets, noteId, parseDestination, poolOf, prepareAction, proveAction, quantumPrecommitment, quoteShieldedSwap, reconcileSpent, refreshIncoming, relayable, secretsRecord,
  SELF_RELAY_WARNING, ServiceError, submitAction, swapDeadline, type BuiltAction, type FeeTier, type Note, type PoolInfo, type Prepared, type Proved, type RelayMode, type Settled, type ShieldedNetwork, type VaultContents,
} from '@omega/privacy';
import { formatUnits, getAddress, isAddress, parseAbi, parseUnits, type Address, type Hex } from 'viem';
import { useApp, useLive, shortErr } from '../lib/state.tsx';
import { rc } from '../lib/chain.ts';
import { send } from '../lib/client.ts';
import { Segmented } from '../kit.tsx';
import { Maturity, Note as Hint, Section, useNav } from '../parts.tsx';
import { ensureServiceAccess, loadNetwork, privacyBuild } from '../privacy/setup.ts';
import { notes, notesStore, saveNotes, SEALED_RE, useNotes, watchNotesFile } from '../privacy/notes.ts';
import { sendPrefill } from '../privacy/prefill.ts';
import { approveJob, deadDeposits, depositJob, exitJob, selfRelayJob, type PrivacyJobInput } from '../privacy/jobs.ts';

const ERC20_ALLOWANCE = parseAbi(['function allowance(address owner, address spender) view returns (uint256)']);
const ROUTER_ENABLED = parseAbi(['function routerEnabled(address) view returns (bool)']);
const amt = (v: bigint | string, p: Pick<PoolInfo, 'decimals' | 'symbol'>) => `${formatUnits(BigInt(v), p.decimals)} ${p.symbol}`;
const short = (a: string, n = 4) => `${a.slice(0, 2 + n)}…${a.slice(-n)}`;
const NO_PARSE: AmountParse = { raw: null, error: null };

/** Open a review for a prepared transaction (the Omega wallet signs it after the user confirms). */
async function openJob(input: PrivacyJobInput): Promise<string> {
  const r = await send<{ job: Job }>('jobs.create', input);
  if (r.job.state !== 'review') await send('jobs.event', { jobId: r.job.id, event: { type: 'OPEN_REVIEW' } });
  return r.job.id;
}

function useOwnAccount(): Address | null {
  const { snap } = useApp();
  const s = snap!;
  const watch = s.profile.watch?.address;
  const own = s.wallet?.accounts.find((a) => !!watch && a.address.toLowerCase() === watch.toLowerCase());
  return own ? getAddress(own.address) : null;
}

// ---------------------------------------------------------------------------------------------------- entry
export function PrivacyPool() {
  const { snap } = useApp();
  const nav = useNav();
  const s = snap!;
  const chainId = s.profile.chainId;
  const compact = nav.surface === 'popup';
  const [netL] = useLive(s.profile.demo ? null : `privacyNet:${chainId}`, () => loadNetwork(chainId));
  const vs = useNotes();
  useEffect(() => {
    void notes.load();
    return watchNotesFile();
  }, []);
  const net = netL.status === 'ok' ? netL.data.net : null;
  const balance = vs.status === 'unlocked' && net ? balances(net, vs.contents) : [];
  if (compact)
    return (
      <Section title="Private balance" aside={<Maturity feature="privacy-pools" />}>
        <RuledList dense>
          <Row label="Notes file" value={vs.status === 'unlocked' ? (balance.length ? balance.join(' · ') : 'Empty') : vs.status === 'locked' ? 'Locked' : vs.status === 'none' ? 'Not set up on this device' : '…'} data={false} />
        </RuledList>
        <div className="x-actions">
          <Button variant="outline" onClick={() => nav.full('privacy')} data-testid="x-pool-full">
            Open private balance
          </Button>
        </div>
        <Hint tone="dotted">Proofs take a while to make and the popup closes when you click away, so private actions open in the full page.</Hint>
      </Section>
    );
  return (
    <Section title="Private balance" aside={<Maturity feature="privacy-pools" />}>
      {s.profile.demo ? <Hint tone="dotted">Not in demo mode.</Hint> : netL.status === 'loading' ? <p className="x-micro">Reading the pools…</p> : netL.status === 'error' ? <Hint tone="signal">Could not read the pools: {shortErr(netL.error)}</Hint> : net ? <PoolBody net={net} keysError={netL.status === 'ok' ? netL.data.keysError : null} /> : null}
    </Section>
  );
}

function balances(net: ShieldedNetwork, c: VaultContents): string[] {
  const sums = new Map<string, bigint>();
  for (const n of c.notes) if (n.chainId === net.chainId && n.status === 'unspent') sums.set(n.pool, (sums.get(n.pool) ?? 0n) + BigInt(n.value));
  return [...sums].flatMap(([p, v]) => {
    const pool = poolOf(net, p);
    return pool ? [`${amt(v, pool)}${pool.kind === 'quantum' ? ' (quantum)' : ''}`] : [];
  });
}

const usePrefill = () => useSyncExternalStore(sendPrefill.subscribe, sendPrefill.get, sendPrefill.get);

type Tab = 'deposit' | 'withdraw' | 'send' | 'receive' | 'swap' | 'bridge' | 'exit';
const TABS: readonly (readonly [Tab, string])[] = [['deposit', 'Put in'], ['withdraw', 'Take out'], ['send', 'Send'], ['receive', 'Receive'], ['swap', 'Swap'], ['bridge', 'Bridge'], ['exit', 'Exit']];

function PoolBody({ net, keysError }: { net: ShieldedNetwork; keysError: string | null }) {
  const vs = useNotes();
  const [tab, setTab] = useState<Tab>('deposit');
  const prefill = usePrefill();
  useEffect(() => {
    if (prefill) setTab('send');
  }, [prefill]);
  if (!net.deployed) return <Hint tone="dotted">{keysError ? `${net.notDeployedReason} (${keysError})` : net.notDeployedReason}</Hint>;
  return (
    <div className="x-pstack" data-testid="x-pool">
      <NotesFile net={net} />
      {vs.status === 'unlocked' ? (
        <>
          <Sync net={net} c={vs.contents} />
          <Segmented label="Private action" value={tab} onChange={setTab} options={TABS} testId="x-pool-tab" />
          {tab === 'deposit' ? <Deposit net={net} /> : null}
          {tab === 'withdraw' ? <Withdraw net={net} c={vs.contents} /> : null}
          {tab === 'send' ? <SendPrivately net={net} c={vs.contents} /> : null}
          {tab === 'receive' ? <ReceiveCodes net={net} c={vs.contents} /> : null}
          {tab === 'swap' ? <Swap net={net} c={vs.contents} /> : null}
          {tab === 'bridge' ? <BridgeOut net={net} c={vs.contents} /> : null}
          {tab === 'exit' ? <Exit net={net} c={vs.contents} /> : null}
        </>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- notes file
function NotesFile({ net }: { net: ShieldedNetwork }) {
  const vs = useNotes();
  const [pass, setPass] = useState('');
  const [pass2, setPass2] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [restore, setRestore] = useState<string | null>(null);
  const run = (f: () => Promise<void>) => async () => {
    setBusy(true);
    setErr(null);
    try {
      await f();
      setPass('');
      setPass2('');
      setRestore(null);
    } catch (e) {
      setErr(shortErr(e));
    } finally {
      setBusy(false);
    }
  };
  const passField = (label: string, v: string, set: (s: string) => void, testId: string) => (
    <Field label={label}>{(p) => <input {...p} type="password" className="om-input" value={v} onChange={(e) => set(e.target.value)} autoComplete="off" data-testid={testId} />}</Field>
  );
  if (vs.status === 'loading') return <p className="x-micro">Opening your notes file…</p>;
  if (vs.status === 'error') return <Hint tone="signal">Your notes file could not be read: {vs.error}</Hint>;
  if (vs.status === 'unlocked') {
    const c = vs.contents;
    const pending = c.notes.filter((n) => n.chainId === net.chainId && n.status === 'pending').length;
    return (
      <div className="x-pstack" data-testid="x-notes-open">
        <RuledList dense>
          <Row label="Private balance" value={balances(net, c).join(' · ') || 'Nothing yet'} />
          {pending ? <Row label="Waiting to land" value={`${pending} note${pending === 1 ? '' : 's'}`} data={false} /> : null}
          <Row label="Backup" value={c.backedUpAt === null ? 'Never downloaded' : needsBackup(c) ? 'Out of date: download a new one' : 'Up to date'} data={false} unknown={needsBackup(c)} />
        </RuledList>
        <div className="x-actions">
          <Button
            size="sm"
            variant={needsBackup(c) ? 'ink' : 'outline'}
            data-testid="x-notes-backup"
            onClick={run(async () => {
              const sealed = await notes.exportSealed();
              const a = document.createElement('a');
              a.href = URL.createObjectURL(new Blob([sealed], { type: 'application/octet-stream' }));
              a.download = `omega-notes-${new Date().toISOString().slice(0, 10)}.omgs`;
              a.click();
              setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
              await saveNotes((x) => ({ ...x, backedUpAt: Date.now() + 1 }), Date.now());
            })}
          >
            Download backup
          </Button>
          <Button size="sm" variant="quiet" onClick={() => notes.lock()} data-testid="x-notes-lock">
            Lock notes
          </Button>
        </div>
        {err ? <Hint tone="signal">{err}</Hint> : null}
      </div>
    );
  }
  const restoreBox = (
    <div className="x-pstack">
      <label className="om-btn om-btn--quiet om-btn--sm">
        Restore from a backup file (.omgs)
        <input
          type="file"
          accept=".omgs"
          style={{ position: 'absolute', width: 1, height: 1, opacity: 0 }}
          data-testid="x-notes-file"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            if (!f) return;
            const t = (await f.text()).trim();
            if (!SEALED_RE.test(t)) return setErr('Not an Omega notes backup (.omgs).');
            setErr(null);
            setRestore(t);
          }}
        />
      </label>
      {restore ? (
        <>
          {passField('Passphrase of that backup', pass, setPass, 'x-notes-restore-pass')}
          <Button variant="ink" busy={busy} disabled={!pass} onClick={run(() => notes.restore(restore, pass))} data-testid="x-notes-restore">
            Restore {vs.status === 'locked' ? 'and replace this device’s file' : ''}
          </Button>
        </>
      ) : null}
    </div>
  );
  if (vs.status === 'locked')
    return (
      <div className="x-pstack" data-testid="x-notes-locked">
        <Hint>Your notes file is locked. It holds the secrets that prove which money in the pools is yours.</Hint>
        {passField('Notes passphrase', pass, setPass, 'x-notes-pass')}
        <div className="x-actions">
          <Button variant="ink" busy={busy} disabled={!pass} onClick={run(() => notes.unlock(pass))} data-testid="x-notes-unlock">
            Unlock notes
          </Button>
        </div>
        {err ? <Hint tone="signal">{err}</Hint> : null}
        {restoreBox}
      </div>
    );
  return (
    <div className="x-pstack" data-testid="x-notes-none">
      <Hint>To use the pools, make a notes file on this device. It holds the secrets that prove which money is yours, sealed with a passphrase only you know. Lose both the file and its backup and the money in the pool is lost (apart from the public emergency exit).</Hint>
      {passField('New notes passphrase (at least 10 characters)', pass, setPass, 'x-notes-new')}
      {passField('Type it again', pass2, setPass2, 'x-notes-new2')}
      <div className="x-actions">
        <Button variant="ink" busy={busy} disabled={pass.length < 10 || pass !== pass2} onClick={run(() => notes.create(pass))} data-testid="x-notes-create">
          Make my notes file
        </Button>
      </div>
      {err ? <Hint tone="signal">{err}</Hint> : null}
      {restoreBox}
    </div>
  );
}

/** Catch up with the chain: deposits and incoming payments that landed, withdrawals sent from the wallet. */
function Sync({ net, c }: { net: ShieldedNetwork; c: VaultContents }) {
  const { snap } = useApp();
  const privacyJobs = snap!.jobs.map((j) => j.job).filter((j) => j.kind.startsWith('privacy'));
  const key = privacyJobs.map((j) => `${j.id}:${j.state}`).join(',');
  const [msg, setMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const dead = deadDeposits(c.notes, privacyJobs);
      if (dead.length) await saveNotes((x) => ({ ...x, notes: x.notes.filter((n) => !dead.includes(n.id)) }));
      const st = notesStore.get();
      if (st.status !== 'unlocked') return;
      const a = await refreshIncoming(rc(net.chainId), net, st.contents, saveNotes);
      const st2 = notesStore.get();
      const b = st2.status === 'unlocked' ? await reconcileSpent(rc(net.chainId), net, st2.contents, saveNotes) : 0;
      setMsg(a + b + dead.length ? `Updated ${a + b + dead.length} note${a + b + dead.length === 1 ? '' : 's'} from the chain.` : `Checked ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`);
    } catch (e) {
      setMsg(`Could not check the chain: ${shortErr(e)}`);
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    void run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, net.chainId]);
  return (
    <p className="x-micro" role="status" data-testid="x-pool-sync">
      {busy ? 'Checking the pools for your notes…' : msg}{' '}
      {!busy ? (
        <button type="button" className="x-linkbtn" onClick={() => void run()}>
          Check now
        </button>
      ) : null}
    </p>
  );
}

// ---------------------------------------------------------------------------------------------------- shared bits
function NotePicker({ net, c, value, onChange, filter, allowQuantum = false }: { net: ShieldedNetwork; c: VaultContents; value: string; onChange: (id: string) => void; filter?: (n: Note) => boolean; allowQuantum?: boolean }) {
  const list = c.notes.filter((n) => n.chainId === net.chainId && isSpendable(n) && (allowQuantum || !isQuantumNote(net, n)) && (!filter || filter(n)));
  if (!list.length) return <Hint tone="dotted">No private money to use for this on this network. Put some in first, or wait for a deposit to land.</Hint>;
  return (
    <Field label="Pay from">
      {(p) => (
        <select {...p} className="om-input" value={value} onChange={(e) => onChange(e.target.value)} data-testid="x-note-pick">
          <option value="">Choose which money to use…</option>
          {list.map((n) => {
            const pool = poolOf(net, n.pool);
            return (
              <option key={n.id} value={n.id}>
                {pool ? `${amt(n.value, pool)} · ${pool.label}` : n.value} · {n.id.slice(2, 10)}
              </option>
            );
          })}
        </select>
      )}
    </Field>
  );
}

function ExitOwner({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const account = useOwnAccount();
  const [other, setOther] = useState(false);
  useEffect(() => {
    if (!other && account) onChange(account);
  }, [other, account, onChange]);
  return (
    <fieldset className="x-pstack" style={{ border: 0, padding: 0, margin: 0 }}>
      <legend className="x-micro">Who can use the emergency exit for this money (works even if the pool never approves it)</legend>
      <label className="x-check">
        <input type="radio" checked={!other} onChange={() => setOther(false)} disabled={!account} />
        <span>This account{account ? ` (${short(account)})` : ''} · simplest, but using the exit later shows it was yours</span>
      </label>
      <label className="x-check">
        <input type="radio" checked={other} onChange={() => (setOther(true), onChange(''))} />
        <span>Another address I control</span>
      </label>
      {other ? <Field label="Emergency exit address">{(p) => <input {...p} className="om-input om-data" value={value} onChange={(e) => onChange(e.target.value.trim())} placeholder="0x…" spellCheck={false} />}</Field> : null}
    </fieldset>
  );
}

function NeedWallet() {
  const nav = useNav();
  return (
    <div className="x-pstack">
      <Hint>Use an account of your Omega wallet for this (it signs the transaction here).</Hint>
      <div className="x-actions">
        <Button size="sm" variant="outline" onClick={() => nav.go('wallet')}>
          Open wallet
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- deposit
function Deposit({ net }: { net: ShieldedNetwork }) {
  const nav = useNav();
  const account = useOwnAccount();
  const [poolAddr, setPoolAddr] = useState(net.pools[0]?.address ?? '');
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<AmountParse>(NO_PARSE);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const pool = poolOf(net, poolAddr) ?? net.pools[0]!;
  const native = pool.asset === NATIVE;
  if (!account) return <NeedWallet />;
  const fee = (a: bigint) => (a * BigInt(pool.vettingFeeBps)) / 10_000n;
  const review = async () => {
    const amount = parsed.raw;
    if (!amount || parsed.error) return;
    if (amount < pool.minDeposit) return setMsg(`The pool’s minimum deposit is ${amt(pool.minDeposit, pool)}.`);
    setBusy(true);
    setMsg(null);
    try {
      if (!native) {
        const allowance = await rc(net.chainId).client.readContract({ address: pool.asset, abi: ERC20_ALLOWANCE, functionName: 'allowance', args: [account, pool.address] });
        if (allowance < amount) {
          const id = await openJob(approveJob(net.chainId, account, pool, amount, amt(amount, pool)));
          setMsg('First allow the pool to take this amount. When that is confirmed, come back and review the deposit.');
          return nav.go({ name: 'job', param: id });
        }
      }
      const base = newSecrets();
      // Quantum Privacy Pool: a one-time ML-DSA key per note, committed in its precommitment.
      const pqSeed = pool.kind === 'quantum' ? newPqSeed() : null;
      const sec = pqSeed ? { ...base, precommitment: quantumPrecommitment(base.nullifier, base.secret, authKeyHashOfSeed(pqSeed)) } : base;
      const id = noteId();
      const value = amount - fee(amount);
      // The secrets are sealed before the wallet sees anything, so a crash after signing never loses the note.
      await saveNotes((c) => ({ ...c, notes: [...c.notes, { id, chainId: net.chainId, pool: pool.address, asset: pool.asset, value: value.toString(), ...secretsRecord(sec), ...(pqSeed ? { pq: { seed: pqSeed } } : {}), status: 'pending', origin: { kind: 'deposit' }, depositor: account, createdAt: Date.now() }] }));
      const jobId = await openJob(depositJob(net.chainId, account, pool, { id, precommitment: sec.precommitment.toString() }, amount, amt(amount, pool), amt(value, pool)));
      nav.go({ name: 'job', param: jobId });
    } catch (e) {
      setMsg(shortErr(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="x-pstack" data-testid="x-deposit">
      <Field label="Pool">
        {(p) => (
          <select {...p} className="om-input" value={pool.address} onChange={(e) => setPoolAddr(e.target.value)} data-testid="x-deposit-pool">
            {net.pools.map((x) => (
              <option key={x.address} value={x.address}>
                {x.label} · min {amt(x.minDeposit, x)}
              </option>
            ))}
          </select>
        )}
      </Field>
      <AmountInput label={`Deposit (${pool.symbol})`} value={text} onChange={(t, p) => (setText(t), setParsed(p))} decimals={pool.decimals} symbol={pool.symbol} isNativeGasAsset={native} />
      <RuledList dense>
        <Row label="Pool deposit fee" value={`${(pool.vettingFeeBps / 100).toFixed(2)}% (kept by the pool, then sent to Omega’s fee collector)`} data={false} />
        {pool.kind === 'quantum' ? <Row label="Spending key" value="Each deposit gets its own one-time post-quantum key (ML-DSA), kept in your locked notes file. Withdrawals from this pool are sent from your own wallet." data={false} /> : null}
      </RuledList>
      <Hint tone="dotted">Putting money in is public: it shows your account, the pool and the amount. What stays private is which later payment uses this money.</Hint>
      {msg ? <Hint tone="signal">{msg}</Hint> : null}
      <div className="x-actions">
        <Button variant="ink" arrow busy={busy} disabled={!parsed.raw || !!parsed.error} onClick={() => void review()} data-testid="x-deposit-review">
          Review deposit
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- the action runner
/**
 * Review → prove on this device → send: by the relayer (it pays the network fee from the private money, the wallet
 * stays out of it) or by the Omega wallet (self-relay: a job, reviewed and signed like any other).
 */
function ActionRunner({ net, note, built, onCancel, submitBlocked }: { net: ShieldedNetwork; note: Note; built: BuiltAction; onCancel: () => void; submitBlocked?: string }) {
  const nav = useNav();
  const account = useOwnAccount();
  const canRelay = relayable(net, note);
  const [mode, setMode] = useState<RelayMode>(canRelay ? 'relayer' : 'self');
  const [relayProblem, setRelayProblem] = useState<string | null>(null);
  const [prep, setPrep] = useState<Prepared | null>(null);
  const [proved, setProved] = useState<Proved | null>(null);
  const [settled, setSettled] = useState<Settled | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [ack, setAck] = useState(false);
  const [selfAck, setSelfAck] = useState(false);
  const r = rc(net.chainId);
  const step = async (f: () => Promise<void>) => {
    setErr(null);
    try {
      await f();
    } catch (e) {
      setErr(shortErr(e));
    } finally {
      setBusy(null);
    }
  };
  const access = async () => {
    const b = privacyBuild();
    if (!b || !(await ensureServiceAccess(b))) throw new Error('Omega needs access to the Omega proving keys and relayer for private actions. Allow it in the browser prompt and try again.');
  };
  const prepare = (m: RelayMode) =>
    step(async () => {
      await access();
      setBusy(m === 'relayer' ? 'Asking the relayer for a quote and reading the pool…' : 'Reading the pool…');
      try {
        setPrep(await prepareAction(r, net, note, built, { mode: m, account }));
      } catch (e) {
        // No relayer answer: the action still works from the wallet (with the self-relay warning).
        if (m === 'relayer' && e instanceof ServiceError) {
          setRelayProblem(shortErr(e));
          setMode('self');
          if (account) setPrep(await prepareAction(r, net, note, built, { mode: 'self', account }));
          return;
        }
        throw e;
      }
    });
  const modePicker = (
    <fieldset className="x-pstack" style={{ border: 0, padding: 0, margin: 0 }} data-testid="x-relay-mode">
      <legend className="x-micro">Who sends it</legend>
      <label className="x-check">
        <input type="radio" checked={mode === 'relayer'} disabled={!canRelay || !!proved} onChange={() => (setRelayProblem(null), setPrep(null), setMode('relayer'))} />
        <span>The Omega relayer · it pays the network fee from your private money, so your wallet stays out of it{canRelay ? '' : ' (not available for this pool)'}</span>
      </label>
      <label className="x-check">
        <input type="radio" checked={mode === 'self'} disabled={!!proved} onChange={() => (setPrep(null), setMode('self'))} />
        <span>My Omega wallet (self-relay) · no relayer fee, but your wallet address becomes public</span>
      </label>
      {relayProblem ? <Hint tone="signal">{`The relayer is not available right now (${relayProblem}). You can still send it from your wallet.`}</Hint> : null}
    </fieldset>
  );
  if (!prep)
    return (
      <div className="x-pstack" data-testid="x-action-prepare">
        {modePicker}
        {mode === 'self' && !account ? <NeedWallet /> : null}
        {busy ? <p className="x-micro" role="status">{busy}</p> : null}
        {err ? <Hint tone="signal">{err}</Hint> : null}
        <div className="x-actions">
          <Button variant="ink" arrow busy={!!busy} disabled={mode === 'self' && !account} onClick={() => void prepare(mode)} data-testid="x-action-prepare-go">
            Prepare the review
          </Button>
          <Button variant="quiet" onClick={onCancel}>
            Back
          </Button>
        </div>
      </div>
    );
  const rv = prep.review;
  const self = prep.mode === 'self';
  const findings = prep.analysis.findings.filter((f) => f.severity !== 'info');
  return (
    <div className="x-pstack" data-testid="x-action-review">
      <b>{rv.title}</b>
      {modePicker}
      <p className="x-micro">{rv.timing}</p>
      {self ? <Hint tone="signal">{SELF_RELAY_WARNING}</Hint> : null}
      <p className="x-micro">Becomes public</p>
      <RuledList dense>
        {rv.publicRows.map((x) => (
          <Row key={x.label} label={x.label} value={x.value} data={false} />
        ))}
      </RuledList>
      <p className="x-micro">Nobody can link</p>
      <RuledList dense>
        {rv.unlinkedRows.map((x) => (
          <Row key={x.label} label={x.label} value={x.value} data={false} />
        ))}
      </RuledList>
      <ul className="x-micro" data-testid="x-action-limits">
        {rv.limits.map((l) => (
          <li key={l}>{l}</li>
        ))}
      </ul>
      <RuledList dense>
        <Row label="Checked on this device" value={prep.analysis.verdictText} data={false} unknown={findings.length > 0} />
        {findings.map((f) => (
          <Row key={f.id} label={f.severity} value={`${f.title}: ${f.explanation}`} data={false} unknown />
        ))}
      </RuledList>
      {!proved ? (
        <>
          <label className="x-check">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} data-testid="x-action-ack" />
            <span>I have read what becomes public and the notes above.</span>
          </label>
          {self ? (
            <label className="x-check">
              <input type="checkbox" checked={selfAck} onChange={(e) => setSelfAck(e.target.checked)} data-testid="x-selfrelay-ack" />
              <span>I understand my wallet address becomes the public sender of this withdrawal.</span>
            </label>
          ) : null}
          <div className="x-actions">
            <Button
              variant="ink"
              arrow
              busy={!!busy}
              disabled={!ack || (self && !selfAck) || !!busy}
              data-testid="x-action-prove"
              onClick={() =>
                void step(async () => {
                  await access();
                  setBusy('Making the privacy proof on this device (downloads the proving keys the first time)…');
                  setProved(await proveAction(r, net, prep, saveNotes, setBusy));
                })
              }
            >
              Make the proof
            </Button>
            <Button variant="quiet" onClick={onCancel}>
              Cancel
            </Button>
          </div>
        </>
      ) : settled ? (
        <Hint>
          Sent in {short(settled.txHash, 6)}. {settled.changeLeaf !== null ? `Your change note is at leaf ${settled.changeLeaf}.` : 'No change note (the whole note was used).'}
        </Hint>
      ) : submitBlocked ? (
        <Hint>{submitBlocked}</Hint>
      ) : self ? (
        <div className="x-pstack" data-testid="x-selfrelay">
          <p className="x-micro">Proved on this device in {(proved.provedMs / 1000).toFixed(1)} s. Your Omega wallet sends it after you review it.</p>
          <div className="x-actions">
            <Button
              variant="ink"
              arrow
              busy={!!busy}
              disabled={!account}
              data-testid="x-selfrelay-review"
              onClick={() =>
                void step(async () => {
                  const id = await openJob(selfRelayJob(net.chainId, account!, prep.source, note.id, proved.call, prep.built.withdrawn, amt(prep.built.withdrawn, prep.source), rv.title, SELF_RELAY_WARNING));
                  nav.go({ name: 'job', param: id });
                })
              }
            >
              Review and send from my wallet
            </Button>
          </div>
        </div>
      ) : (
        <div className="x-actions">
          <Button variant="ink" arrow busy={!!busy} disabled={!!busy} data-testid="x-action-submit" onClick={() => void step(async () => setSettled(await submitAction(r, net, prep, proved, saveNotes, setBusy)))}>
            Send to the relayer
          </Button>
          <Button variant="quiet" onClick={onCancel}>
            Not now
          </Button>
        </div>
      )}
      {busy ? <p className="x-micro" role="status">{busy}</p> : null}
      {err ? <Hint tone="signal">{err}</Hint> : null}
    </div>
  );
}

function Built({ net, built, onCancel, submitBlocked }: { net: ShieldedNetwork; built: { a: BuiltAction; note: Note }; onCancel: () => void; submitBlocked?: string }) {
  return <ActionRunner net={net} note={built.note} built={built.a} onCancel={onCancel} {...(submitBlocked ? { submitBlocked } : {})} />;
}

function NotDeployed({ what }: { what: string }) {
  return <Hint tone="dotted">{what} is not set up on this network yet.</Hint>;
}

// ---------------------------------------------------------------------------------------------------- withdraw
function Withdraw({ net, c }: { net: ShieldedNetwork; c: VaultContents }) {
  const [sel, setSel] = useState('');
  const [to, setTo] = useState('');
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<AmountParse>(NO_PARSE);
  const [built, setBuilt] = useState<{ a: BuiltAction; note: Note } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const note = c.notes.find((n) => n.id === sel);
  const src = note ? poolOf(net, note.pool) : undefined;
  if (built) return <Built net={net} built={built} onCancel={() => setBuilt(null)} />;
  return (
    <div className="x-pstack" data-testid="x-withdraw">
      <Hint tone="dotted">Take private money out to any address. Which deposit it came from stays hidden; the amount, the time and the recipient are public. Use a fresh address never linked to the account that deposited.</Hint>
      <NotePicker net={net} c={c} value={sel} onChange={setSel} allowQuantum />
      <Field label="Send to address">{(p) => <input {...p} className="om-input om-data" value={to} onChange={(e) => setTo(e.target.value.trim())} placeholder="0x…" spellCheck={false} data-testid="x-withdraw-to" />}</Field>
      {src && note ? <AmountInput label={`Amount (${src.symbol})`} value={text} onChange={(t, p) => (setText(t), setParsed(p))} decimals={src.decimals} symbol={src.symbol} balance={BigInt(note.value)} /> : null}
      {note && isQuantumNote(net, note) ? <Hint tone="dotted">Quantum Privacy Pool: this withdrawal also carries a signature from the note’s one-time post-quantum key (ML-DSA). It is sent from your Omega wallet; the relayer does not send these.</Hint> : null}
      {err ? <Hint tone="signal">{err}</Hint> : null}
      <div className="x-actions">
        <Button
          variant="outline"
          arrow
          data-testid="x-withdraw-build"
          onClick={() => {
            setErr(null);
            try {
              if (!note) throw new Error('Choose which money to use.');
              if (!parsed.raw || parsed.error) throw new Error('Enter an amount.');
              setBuilt({ a: buildWithdraw({ net, note, amount: parsed.raw, recipient: to }), note });
            } catch (x) {
              setErr((x as Error).message);
            }
          }}
        >
          Continue
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- send
function SendPrivately({ net, c }: { net: ShieldedNetwork; c: VaultContents }) {
  const [sel, setSel] = useState('');
  const [to, setTo] = useState('');
  // A receive code handed over from "Send privately" (used once).
  const prefill = usePrefill();
  useEffect(() => {
    if (!prefill) return;
    setTo(prefill);
    sendPrefill.set(null);
  }, [prefill]);
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<AmountParse>(NO_PARSE);
  const [meta, setMeta] = useState<Hex | null>(null);
  const [lookup, setLookup] = useState<string | null>(null);
  const [built, setBuilt] = useState<{ a: BuiltAction; note: Note } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const note = c.notes.find((n) => n.id === sel);
  const src = note ? poolOf(net, note.pool) : undefined;
  const dest = useMemo(() => (to.trim() ? parseDestination(to, { net, ...(src ? { sourceAsset: src.asset } : {}), ownCodes: c.receiveCodes }) : null), [to, net, src, c.receiveCodes]);
  if (!net.adapters.send) return <NotDeployed what="Private send" />;
  if (built) return <Built net={net} built={built} onCancel={() => setBuilt(null)} />;
  return (
    <div className="x-pstack" data-testid="x-psend">
      <NotePicker net={net} c={c} value={sel} onChange={setSel} />
      <Field label="To" hint="A receive code (omega-rc2:…), a private address (st:eth:0x…), or an account that published one (ERC-6538).">
        {(p) => <textarea {...p} className="om-input om-data" rows={3} value={to} onChange={(e) => (setTo(e.target.value), setMeta(null), setLookup(null))} spellCheck={false} data-testid="x-psend-to" />}
      </Field>
      {dest ? (
        dest.kind === 'invalid' ? (
          <Hint tone="signal">{dest.error}</Hint>
        ) : (
          <>
            <RuledList dense>
              <Row label="Kind" value={dest.kind === 'receive_code' ? 'Receive code: private money in a pool' : dest.kind === 'stealth_meta' ? 'Private address: pays a brand-new address' : 'Account: private address from the ERC-6538 registry'} data={false} />
              {dest.kind === 'receive_code' ? <Row label="Pool" value={dest.pool ? `${dest.pool.label} · ${short(dest.pool.address)}` : short(dest.rc.pool)} /> : null}
              {dest.problems.map((x) => (
                <Row key={x} label="Problem" value={x} data={false} unknown />
              ))}
            </RuledList>
            {dest.kind === 'stealth_registrant' ? (
              <div className="x-actions">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={async () => {
                    setLookup('Reading the registry…');
                    try {
                      const m = await lookupMetaAddress(rc(net.chainId), dest.account);
                      setMeta(m);
                      setLookup(m ? `Found ${short(m, 8)}.` : 'This account has not published a private address. Ask them for one directly.');
                    } catch (x) {
                      setLookup(shortErr(x));
                    }
                  }}
                >
                  Look up their private address
                </Button>
                {lookup ? <span className="x-micro">{lookup}</span> : null}
              </div>
            ) : null}
          </>
        )
      ) : null}
      {src && note ? <AmountInput label={`Amount (${src.symbol})`} value={text} onChange={(t, p) => (setText(t), setParsed(p))} decimals={src.decimals} symbol={src.symbol} balance={BigInt(note.value)} /> : null}
      {err ? <Hint tone="signal">{err}</Hint> : null}
      <div className="x-actions">
        <Button
          variant="outline"
          arrow
          data-testid="x-psend-build"
          onClick={() => {
            setErr(null);
            try {
              if (!note) throw new Error('Choose which money to use.');
              if (!parsed.raw || parsed.error) throw new Error('Enter an amount.');
              if (!dest || dest.kind === 'invalid') throw new Error(dest?.kind === 'invalid' ? dest.error : 'Enter who to pay.');
              if (dest.problems.length) throw new Error(dest.problems[0]!);
              if (dest.kind === 'receive_code') return setBuilt({ a: buildSendNote({ net, note, amount: parsed.raw, dest }), note });
              const m = dest.kind === 'stealth_meta' ? dest.metaAddress : meta;
              if (!m) throw new Error('Look up their private address first.');
              setBuilt({ a: buildSendStealth({ net, note, amount: parsed.raw, metaAddress: m }), note });
            } catch (x) {
              setErr((x as Error).message);
            }
          }}
        >
          Continue
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- receive codes
function ReceiveCodes({ net, c }: { net: ShieldedNetwork; c: VaultContents }) {
  const [poolAddr, setPoolAddr] = useState('');
  const [exitOwner, setExitOwner] = useState('');
  const [err, setErr] = useState<string | null>(null);
  if (!net.adapters.send) return <NotDeployed what="Receive codes" />;
  const classical = net.pools.filter((p) => p.kind !== 'quantum');
  const pool = poolOf(net, poolAddr) ?? classical[0];
  if (!pool) return <NotDeployed what="Receive codes" />;
  const codes = c.receiveCodes.filter((r) => r.chainId === net.chainId);
  const latest = codes.filter((r) => r.status === 'open').at(-1);
  return (
    <div className="x-pstack" data-testid="x-rcodes">
      <Hint tone="dotted">A receive code lets someone pay you privately: their payment lands as private money in the pool you choose, and only you can spend it. Each code works once. It holds no secrets and shows none of your accounts.</Hint>
      <Field label="Receive into">
        {(p) => (
          <select {...p} className="om-input" value={pool.address} onChange={(e) => setPoolAddr(e.target.value)}>
            {classical.map((x) => (
              <option key={x.address} value={x.address}>
                {x.label}
              </option>
            ))}
          </select>
        )}
      </Field>
      <ExitOwner value={exitOwner} onChange={setExitOwner} />
      {err ? <Hint tone="signal">{err}</Hint> : null}
      <div className="x-actions">
        <Button
          variant="ink"
          data-testid="x-rcode-new"
          onClick={async () => {
            setErr(null);
            try {
              if (!isAddress(exitOwner)) throw new Error('Choose an emergency exit address.');
              const r = newReceiveCode(net, pool, getAddress(exitOwner));
              await saveNotes((x) => ({ ...x, receiveCodes: [...x.receiveCodes, r.record] }));
            } catch (x) {
              setErr(shortErr(x));
            }
          }}
        >
          Make a receive code
        </Button>
      </div>
      {latest ? (
        <div className="x-pstack" data-testid="x-rcode">
          <QR value={latest.code} caption={`${poolOf(net, latest.pool)?.label ?? 'pool'} · one use`} size={180} />
          <p className="om-data" style={{ wordBreak: 'break-all' }} data-testid="x-rcode-text">
            {latest.code}
          </p>
          <div className="x-actions">
            <Button size="sm" variant="outline" onClick={() => void navigator.clipboard.writeText(latest.code).catch(() => undefined)}>
              Copy code
            </Button>
          </div>
          <Hint tone="dotted">The keys for this code are in your notes file. Download a backup before you share the code.</Hint>
        </div>
      ) : null}
      {codes.length ? (
        <RuledList dense>
          {codes.map((r) => (
            <Row key={r.code} label={new Date(r.createdAt).toLocaleDateString()} value={`${poolOf(net, r.pool)?.label ?? short(r.pool)} · ${r.status}`} data={false} />
          ))}
        </RuledList>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- swap
function useRouterOn(net: ShieldedNetwork): boolean | null {
  const adapter = omegaDeployment(net.chainId, 'swapFeeAdapter');
  const [l] = useLive(adapter && net.router ? `routerOn:${net.chainId}` : null, () => rc(net.chainId).client.readContract({ address: getAddress(adapter!), abi: ROUTER_ENABLED, functionName: 'routerEnabled', args: [net.router!] }));
  if (!adapter || !net.router) return true;
  return l.status === 'ok' ? l.data : null;
}

function Swap({ net, c }: { net: ShieldedNetwork; c: VaultContents }) {
  const [sel, setSel] = useState('');
  const [outPool, setOutPool] = useState('');
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<AmountParse>(NO_PARSE);
  const [minText, setMinText] = useState('');
  const [minutes, setMinutes] = useState(20);
  const [fee, setFee] = useState<FeeTier>(500);
  const [exitOwner, setExitOwner] = useState('');
  const [built, setBuilt] = useState<{ a: BuiltAction; note: Note } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [price, setPrice] = useState<string | null>(null);
  const routerOn = useRouterOn(net);
  if (!net.adapters.swap) return <NotDeployed what="Shielded swap" />;
  if (routerOn === false) return <Hint tone="dotted">Shielded swaps open once the Uniswap v3 router is switched on for Omega swaps (a public step after its waiting period). Withdrawals, private sends and bridge-out work now.</Hint>;
  const note = c.notes.find((n) => n.id === sel);
  const src = note ? poolOf(net, note.pool) : undefined;
  const outs = net.pools.filter((p) => p.kind !== 'quantum' && (!src || p.asset !== src.asset));
  const out = poolOf(net, outPool) ?? outs[0];
  const swapAdapter = net.adapters.swap;
  if (built) return <Built net={net} built={built} onCancel={() => setBuilt(null)} {...(swapAdapter.dexBacked ? {} : { submitBlocked: `Built and proved, but not sent: ${swapAdapter.note}` })} />;
  return (
    <div className="x-pstack" data-testid="x-pswap">
      <NotePicker net={net} c={c} value={sel} onChange={setSel} />
      <Field label="Into pool">
        {(p) => (
          <select {...p} className="om-input" value={out?.address ?? ''} onChange={(e) => setOutPool(e.target.value)}>
            {outs.map((x) => (
              <option key={x.address} value={x.address}>
                {x.label}
              </option>
            ))}
          </select>
        )}
      </Field>
      {src && note ? <AmountInput label={`Amount from the note (${src.symbol})`} value={text} onChange={(t, p) => (setText(t), setParsed(p))} decimals={src.decimals} symbol={src.symbol} balance={BigInt(note.value)} /> : null}
      {net.router && src && out ? (
        <div className="x-actions">
          <Button
            size="sm"
            variant="outline"
            disabled={!parsed.raw}
            onClick={async () => {
              setPrice('Reading the current price…');
              try {
                const q = await quoteShieldedSwap(rc(net.chainId), net.chainId, { assetIn: src.asset, assetOut: out.asset, amountIn: parsed.raw!, poolFee: fee, feeBps: SHIELDED_DEFAULT_MAX_FEE_BPS.swap });
                setMinText(formatUnits((q * 99n) / 100n, out.decimals));
                setPrice(`About ${amt(q, out)} now (after the Omega fee). Minimum set 1% below.`);
              } catch (x) {
                setPrice(`No price: ${shortErr(x)}`);
              }
            }}
          >
            Use the current price (−1%)
          </Button>
          {price ? <span className="x-micro">{price}</span> : null}
        </div>
      ) : null}
      <Field label={`Minimum received (${out?.symbol ?? ''})`} hint="Below this the whole swap reverts and the note stays unspent.">
        {(p) => <input {...p} className="om-input om-data" inputMode="decimal" value={minText} onChange={(e) => setMinText(e.target.value)} data-testid="x-pswap-min" />}
      </Field>
      <div className="x-actions">
        <Field label="Deadline (minutes, 5–60)">{(p) => <input {...p} className="om-input" type="number" min={5} max={60} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} />}</Field>
        <Field label="Uniswap fee level">
          {(p) => (
            <select {...p} className="om-input" value={fee} onChange={(e) => setFee(Number(e.target.value) as FeeTier)}>
              {FEE_TIERS.map((f) => (
                <option key={f} value={f}>
                  {(f / 10_000).toFixed(2)} %
                </option>
              ))}
            </select>
          )}
        </Field>
      </div>
      <ExitOwner value={exitOwner} onChange={setExitOwner} />
      {err ? <Hint tone="signal">{err}</Hint> : null}
      <div className="x-actions">
        <Button
          variant="outline"
          arrow
          data-testid="x-pswap-build"
          onClick={() => {
            setErr(null);
            try {
              if (!note || !out) throw new Error('Choose which money to use and the pool to swap into.');
              if (!parsed.raw || parsed.error) throw new Error('Enter an amount.');
              if (!isAddress(exitOwner)) throw new Error('Choose an emergency exit address.');
              const nowS = BigInt(Math.floor(Date.now() / 1000));
              setBuilt({ a: buildSwap({ net, note, amount: parsed.raw, outputPool: out, minAmountOut: parseUnits(minText || '0', out.decimals), deadline: swapDeadline(nowS, minutes), poolFee: fee, exitOwner: getAddress(exitOwner), now: nowS }), note });
            } catch (x) {
              setErr((x as Error).message);
            }
          }}
        >
          Continue
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- bridge out
function BridgeOut({ net, c }: { net: ShieldedNetwork; c: VaultContents }) {
  const [sel, setSel] = useState('');
  const [to, setTo] = useState('');
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<AmountParse>(NO_PARSE);
  const [built, setBuilt] = useState<{ a: BuiltAction; note: Note } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const days = net.bridgeConfirmSeconds ? Math.round(net.bridgeConfirmSeconds / 86_400) : 7;
  if (!net.adapters.bridge) return <NotDeployed what="Private bridge-out" />;
  const note = c.notes.find((n) => n.id === sel);
  const src = note ? poolOf(net, note.pool) : undefined;
  if (built) return <Built net={net} built={built} onCancel={() => setBuilt(null)} />;
  return (
    <div className="x-pstack" data-testid="x-pbridge">
      <Hint tone="dotted">Sends private ETH to an Ethereum address through the official bridge, without your account showing on Robinhood Chain. The Ethereum address and the amount are public. Collect it after the safety period (about {days} days) on the Bridge screen.</Hint>
      <NotePicker net={net} c={c} value={sel} onChange={setSel} filter={(n) => n.asset === NATIVE} />
      <Field label="Ethereum recipient">{(p) => <input {...p} className="om-input om-data" value={to} onChange={(e) => setTo(e.target.value.trim())} placeholder="0x…" spellCheck={false} />}</Field>
      {src && note ? <AmountInput label={`Amount (${src.symbol})`} value={text} onChange={(t, p) => (setText(t), setParsed(p))} decimals={src.decimals} symbol={src.symbol} balance={BigInt(note.value)} /> : null}
      {err ? <Hint tone="signal">{err}</Hint> : null}
      <div className="x-actions">
        <Button
          variant="outline"
          arrow
          onClick={() => {
            setErr(null);
            try {
              if (!note || !parsed.raw || parsed.error) throw new Error('Choose which money to use and an amount.');
              setBuilt({ a: buildBridgeOut({ net, note, amount: parsed.raw, l1Recipient: to }), note });
            } catch (x) {
              setErr((x as Error).message);
            }
          }}
        >
          Continue
        </Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- emergency exit
function Exit({ net, c }: { net: ShieldedNetwork; c: VaultContents }) {
  const nav = useNav();
  const account = useOwnAccount();
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const list = c.notes.filter((n) => n.chainId === net.chainId && n.status === 'unspent');
  const exit = async (n: Note) => {
    const path = exitPathOf(n, c.notes);
    const pool = poolOf(net, n.pool);
    if (!account || !pool || (path.kind !== 'exit_ragequit' && path.kind !== 'ragequit')) return;
    setBusy(n.id);
    setErr(null);
    try {
      const b = privacyBuild();
      if (!isQuantumNote(net, n) && (!b || !(await ensureServiceAccess(b)))) throw new Error('Omega needs access to the Omega proving keys to make the exit proof. Allow it in the browser prompt and try again.');
      const salt = path.kind === 'exit_ragequit' ? (n.exit ?? c.notes.find((x) => x.id === n.origin.parent)?.exit)?.salt : undefined;
      if (path.kind === 'exit_ragequit' && !salt) throw new Error('The exit secret of this note is missing on this device.');
      const call = await buildRagequit(rc(net.chainId), net, n, path.kind === 'exit_ragequit' ? { kind: 'exit_ragequit', adapter: getAddress(path.adapter), salt: salt as Hex } : { kind: 'ragequit', depositor: getAddress(path.by) });
      const via = path.kind === 'exit_ragequit' ? `Adapter ${getAddress(path.adapter)} (exitRagequit)` : `Pool ${pool.address} (ragequit)`;
      nav.go({ name: 'job', param: await openJob(exitJob(net.chainId, account, pool, n.id, call, BigInt(n.value), amt(n.value, pool), via)) });
    } catch (e) {
      setErr(shortErr(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="x-pstack" data-testid="x-pexit">
      <Hint tone="dotted">Your money always has an emergency exit, even if the pool never approves it. It sends the money back to a normal address, but that is public and shows it was yours.</Hint>
      {!account ? <NeedWallet /> : null}
      {err ? <Hint tone="signal">{err}</Hint> : null}
      {list.length ? (
        <RuledList dense>
          {list.map((n) => {
            const pool = poolOf(net, n.pool);
            const path = exitPathOf(n, c.notes);
            const owner = path.kind === 'exit_ragequit' ? path.owner : path.kind === 'ragequit' ? path.by : null;
            const mismatch = !!owner && !!account && owner.toLowerCase() !== account.toLowerCase();
            const can = (path.kind === 'exit_ragequit' || path.kind === 'ragequit') && !!account && !mismatch;
            return (
              <Row
                key={n.id}
                label={`${n.origin.kind === 'action' ? `${n.origin.action} output` : n.origin.kind} · ${n.id.slice(2, 10)}`}
                value={`${pool ? amt(n.value, pool) : n.value} · ${path.text}${mismatch ? ` Select ${short(owner!)} in your wallet to use it.` : ''}`}
                data={false}
                end={
                  can ? (
                    <Button size="sm" variant="outline" busy={busy === n.id} disabled={!!busy} onClick={() => void exit(n)} data-testid={`x-exit-${n.id}`}>
                      Exit
                    </Button>
                  ) : undefined
                }
              />
            );
          })}
        </RuledList>
      ) : (
        <p className="x-empty">No unspent notes on this network.</p>
      )}
    </div>
  );
}
