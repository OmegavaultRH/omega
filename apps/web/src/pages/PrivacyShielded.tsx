/**
 * Privacy → your notes and shielded actions (withdraw, swap, private send, receive, bridge out, batch, exit).
 * Local devnet: pools, local prover, ASP stand-in, relayer. Robinhood Chain: the privacy add-on from the generated
 * deployments file, proofs made in this browser with the pinned proving keys, the relayer when it is reachable and
 * self-relay (with a warning) otherwise. Until the add-on and the keys exist, the honest "not deployed" state shows.
 */
import { NEXT_NETWORKS, PRIVACY_ADDON_LIVE, networkByChainId } from '@omega/domain';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { encodeFunctionData, formatUnits, getAddress, isAddress, parseAbi, parseUnits, type Address, type Hex } from 'viem';
import { AmountInput, Button, Field, QR, Row, RuledList, Stamp, Tabs, type AmountParse } from '@omega/design';
import type { Material } from '@omega/domain';
import { formatOpensAt, omegaDeployment, type ReadClient } from '@omega/chain';
import { Note, Section, StateWord, shortHex, Link } from '../app/ui.tsx';
import { useView } from '../app/hooks.ts';
import { useStore } from '../lib/store.ts';
import { readClient } from '../data/clients.ts';
import { openReview } from '../flows/execute.ts';
import { txMaterial } from '../flows/vault.ts';
import { analyze } from '../flows/security.ts';
import { track, trackedWithdrawals } from '../flows/bridgeTracked.ts';
import { jobs } from '../jobs/jobStore.ts';
import type { BuiltTx } from '../flows/swap.ts';
import { TxFlow } from '../components/TxFlow.tsx';
import { AnalysisView } from '../components/Findings.tsx';
import { navigate } from '../lib/router.ts';
import { livePrivacyStatic, loadDevnetPrivacy, loadLivePrivacy, NATIVE, poolOf, privacyKnownAddresses, shieldedNetwork, type DevnetPrivacy, type LivePrivacy, type PoolInfo, type ShieldedNetwork } from '../privacy/config.ts';
import { BATCH_ABI, buildBatchIntent, buildBridgeOut, buildSendNote, buildSendStealth, buildSwap, buildWithdraw, FEE_TIERS, batchPhase, newReceiveCode, parseDestination, POOL_ABI, SELF_RELAY_WARNING, swapDeadline, type BuiltAction, type FeeTier } from '../privacy/actions.ts';
import { authKeyHashOfSeed, newPqSeed, quantumPrecommitment } from '../privacy/quantum.ts';
import { findDeposit, quoteShieldedSwap } from '../privacy/chain.ts';
import { SHIELDED_DEFAULT_MAX_FEE_BPS } from '@omega/chain';
import { exitPathOf, isSpendable, newSecrets, noteId, secretsRecord, type Note as PNote, type VaultContents } from '../privacy/notes.ts';
import { createNoteVault, exportSealedNotes, loadNoteVault, lockNoteVault, needsBackup, noteVaultStore, sealedBackend, unlockNoteVault, updateNotes } from '../privacy/noteVault.ts';
import { buildRagequit, describeRequest, isQuantumNote, prepareAction, proveAction, refreshIncoming, relayable, settleAction, submitAction, type Prepared, type Proved, type RelayMode, type Settled } from '../privacy/pipeline.ts';
import { RELAYER_ERROR_TEXT, ServiceError } from '../privacy/services.ts';
import { lookupMetaAddress } from '../privacy/stealth.ts';
import { LOCAL_ENDPOINTS_ALLOWED } from '../state/settings.ts';

// ---------------------------------------------------------------------------------------------------- shared
export function usePrivacyNet(chainId: number): ShieldedNetwork | null {
  const hasLive = !!livePrivacyStatic(chainId);
  // Each loaded value is tagged with its chain, so switching networks never shows one chain's pools under another's id.
  const [devnet, setDevnet] = useState<{ chainId: number; v: DevnetPrivacy | null } | undefined>(chainId === 31337 ? undefined : { chainId, v: null });
  const [live, setLive] = useState<{ chainId: number; v: LivePrivacy | null } | undefined>(hasLive ? undefined : { chainId, v: null });
  useEffect(() => {
    let on = true;
    if (chainId === 31337) {
      setLive({ chainId, v: null });
      void loadDevnetPrivacy().then((d) => on && setDevnet({ chainId, v: d }));
    } else {
      setDevnet({ chainId, v: null });
      if (!hasLive) setLive({ chainId, v: null });
      else {
        setLive(undefined);
        // Pools are read on chain; a failed read leaves the honest "not deployed" state (no guessed pool data).
        void loadLivePrivacy(readClient(chainId), chainId).then((l) => on && setLive({ chainId, v: l }), () => on && setLive({ chainId, v: null }));
      }
    }
    return () => {
      on = false;
    };
  }, [chainId, hasLive]);
  return useMemo(() => (!devnet || !live || devnet.chainId !== chainId || live.chainId !== chainId ? null : shieldedNetwork(chainId, devnet.v, live.v)), [chainId, devnet, live]);
}

/** Chain label for reviews. */
export const chainLabelOf = (net: ShieldedNetwork) => (net.live ? (net.chainId === 4663 ? 'Robinhood Chain (4663)' : net.chainId === 8453 ? 'Base (8453)' : networkByChainId(net.chainId) ? `${networkByChainId(net.chainId)!.name} (${net.chainId})` : `Chain ${net.chainId}`) : `Local devnet ${net.chainId}`);

/** The network's pools belong to the chosen environment: its own chain, or Base (a mainnet network) in the Mainnet environment. */
export const netInEnvironment = (net: ShieldedNetwork, v: { chainId: number; env: string }) => net.chainId === v.chainId || ((net.chainId === 8453 || NEXT_NETWORKS.some((n) => n.chainId === net.chainId)) && v.env === 'mainnet');

export const fmt = (v: bigint | string, p: Pick<PoolInfo, 'decimals' | 'symbol'>) => `${formatUnits(BigInt(v), p.decimals)} ${p.symbol}`;
const errText = (e: unknown) => (e instanceof ServiceError ? `${e.service}: ${RELAYER_ERROR_TEXT[e.code] ?? e.message}` : ((e as Error).message ?? String(e)).slice(0, 300));
const save = (f: (c: VaultContents) => VaultContents) => updateNotes(f);

function download(name: string, text: string, type = 'application/octet-stream') {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function Copy({ text, label = 'Copy', testid }: { text: string; label?: string; testid?: string }) {
  const [done, setDone] = useState(false);
  return (
    <Button
      size="sm"
      variant="outline"
      data-testid={testid}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        } catch {
          setDone(false);
        }
      }}
    >
      {done ? 'Copied' : label}
    </Button>
  );
}

const fullReview = (o: Partial<Parameters<typeof TxFlow>[0]['values']> & { account: string; chain: string; recipient: string; amount: string }) => ({
  origin: 'Omega web (this page)',
  balanceChange: [] as { label: string; value: string }[],
  permissions: [] as string[],
  feeProvider: 'Not applicable',
  feeNetwork: o.chain.startsWith('Local devnet') ? 'Local devnet gas (no value)' : 'Network gas, paid by your wallet',
  feeOmega: '0',
  slippage: 'Not applicable',
  minReceived: 'Not applicable',
  expiresAt: Date.now() + 10 * 60_000,
  ...o,
});

/** A wallet-signed privacy transaction: local analysis + TxFlow (review, write gate, wallet). */
function WalletWrite(p: { net: ShieldedNetwork; built: { jobId: string; tx: BuiltTx; material: Material }; action: string; from: Address; recipient: string; amount: string; chainLabel: string; balanceChange?: { label: string; value: string }[]; feeOmega?: string; onSubmitted: (h: Hex) => void; onClose: () => void; onRejected?: () => void; children?: ReactNode }) {
  const known = useMemo(() => privacyKnownAddresses(p.net), [p.net]);
  const report = useMemo(() => analyze({ from: p.from, to: p.built.tx.to, data: p.built.tx.data, value: p.built.tx.value }, { chainId: p.built.tx.chainId, now: Date.now(), ...(known ? { privacy: known } : {}) }), [p.built, p.from, known]);
  return (
    <div className="w-stack">
      <AnalysisView report={report} source="Local analyzer" />
      <TxFlow
        jobId={p.built.jobId}
        kind="privacy"
        tx={p.built.tx}
        material={p.built.material}
        action={p.action}
        values={fullReview({ account: p.from, chain: p.chainLabel, recipient: p.recipient, amount: p.amount, ...(p.balanceChange ? { balanceChange: p.balanceChange } : {}), ...(p.feeOmega ? { feeOmega: p.feeOmega } : {}) })}
        onSubmitted={p.onSubmitted}
        {...(p.onRejected ? { onRejected: p.onRejected } : {})}
        onClose={p.onClose}
      >
        {p.children}
      </TxFlow>
    </div>
  );
}

async function openWrite(rc: ReadClient, from: Address, tx: BuiltTx, kind: 'privacy_deposit' | 'privacy_withdraw' | 'approve', title: string, summary: string, env: string, extra: Partial<Material> = {}) {
  const material = txMaterial(from, tx, { recipient: tx.to, ...extra });
  const block = await rc.client.getBlockNumber();
  const job = openReview(jobs(), { kind, material, meta: { title, route: '/privacy', summary, environment: env as never }, simulatedAtBlock: block });
  return { jobId: job.job.id, tx, material };
}

// ---------------------------------------------------------------------------------------------------- notes vault
export function useNotes() {
  const st = useStore(noteVaultStore);
  useEffect(() => {
    void loadNoteVault();
  }, []);
  return st;
}

export function NotesVault({ net }: { net: ShieldedNetwork }) {
  const st = useNotes();
  const v = useView();
  const [pw, setPw] = useState('');
  const [pw2, setPw2] = useState('');
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [incoming, setIncoming] = useState<string | null>(null);

  if (st.status === 'loading') return <p className="w-fresh">Opening the notes file…</p>;
  if (st.status === 'error') return <Note k="Notes file" tone="warn">{st.error}</Note>;
  if (st.status === 'none' || st.status === 'locked') {
    const create = st.status === 'none';
    return (
      <form
        className="w-stack"
        aria-label={create ? 'Create the encrypted notes file' : 'Unlock the notes file'}
        data-testid="notes-unlock"
        onSubmit={async (e) => {
          e.preventDefault();
          setErr(null);
          if (create && pw !== pw2) return setErr('The two passphrases differ.');
          const p = pw;
          setPw('');
          setPw2('');
          setBusy(create ? 'Encrypting (Argon2id)…' : 'Decrypting (Argon2id)…');
          try {
            if (create) await createNoteVault(p);
            else await unlockNoteVault(p);
          } catch (x) {
            setErr(/passphrase|auth|tag|decrypt/i.test((x as Error).message) ? 'Wrong passphrase, or the file is damaged. Nothing was changed.' : (x as Error).message);
          } finally {
            setBusy(null);
          }
        }}
      >
        <p className="w-fresh">
          {create
            ? 'Note secrets (and exit secrets for notes an action creates) live only on this device, in a file encrypted with your passphrase (Argon2id + XChaCha20-Poly1305). Lose the file and the passphrase and the notes can only leave through the ASP path; OMEGA cannot recover them.'
            : 'Your encrypted notes file is on this device. Unlock it to see and use your notes.'}
        </p>
        <Field label="Passphrase" hint={create ? 'At least 10 characters. It never leaves this browser.' : undefined}>
          {(c) => <input {...c} type="password" autoComplete={create ? 'new-password' : 'current-password'} className="om-input" value={pw} onChange={(e) => setPw(e.target.value)} data-testid="notes-pass" />}
        </Field>
        {create ? <Field label="Repeat passphrase">{(c) => <input {...c} type="password" autoComplete="new-password" className="om-input" value={pw2} onChange={(e) => setPw2(e.target.value)} data-testid="notes-pass2" />}</Field> : null}
        {err ? <Note k="Error" tone="warn">{err}</Note> : null}
        <div className="w-row">
          <Button type="submit" variant="ink" busy={!!busy} disabled={pw.length < 10}>
            {create ? 'Create encrypted notes file' : 'Unlock notes'}
          </Button>
          {create ? <RestoreBackup /> : null}
        </div>
        {busy ? <p className="w-fresh" role="status">{busy}</p> : null}
      </form>
    );
  }
  const c = st.contents;
  const mine = c.notes.filter((n) => n.chainId === net.chainId);
  return (
    <div className="w-stack" data-testid="notes-open">
      {needsBackup(c) && c.notes.length + c.receiveCodes.length > 0 ? (
        <Note k="Backup">
          Your private money changed since your last backup. Download the locked backup file and keep it somewhere safe outside this browser, clearing your browser data would delete it.
        </Note>
      ) : null}
      <div className="w-row">
        <Button
          size="sm"
          variant="outline"
          data-testid="notes-backup"
          onClick={async () => {
            download(`omega-notes-${new Date().toISOString().slice(0, 10)}.omgs`, await exportSealedNotes());
            await updateNotes((x) => ({ ...x, backedUpAt: Date.now() + 1 }), Date.now());
          }}
        >
          Download encrypted backup
        </Button>
        <Button
          size="sm"
          variant="outline"
          data-testid="notes-refresh"
          disabled={!net.deployed}
          onClick={async () => {
            setIncoming('Checking pools for your receive codes and pending notes…');
            try {
              const n = await refreshIncoming(readClient(net.chainId), net, c, save);
              setIncoming(n ? `${n} note${n === 1 ? '' : 's'} updated.` : 'Nothing new.');
            } catch (x) {
              setIncoming(errText(x));
            }
          }}
        >
          Check for money sent to me
        </Button>
        <Button size="sm" variant="quiet" onClick={() => lockNoteVault()}>
          Lock
        </Button>
      </div>
      {incoming ? <p className="w-fresh" role="status" data-testid="notes-incoming">{incoming}</p> : null}
      {mine.length ? (
        <div className="w-table-wrap">
          <table className="w-table" data-testid="notes-table">
            <caption className="om-micro">Notes on chain {net.chainId} · secrets are never displayed</caption>
            <thead>
              <tr>
                <th>Note</th>
                <th>Pool</th>
                <th className="num">Value</th>
                <th>Status</th>
                <th>From</th>
                <th>Exit path</th>
              </tr>
            </thead>
            <tbody>
              {mine.map((n) => {
                const pool = poolOf(net, n.pool);
                return (
                  <tr key={n.id} data-testid={`note-${n.status}`}>
                    <td className="data">{n.id.slice(2, 10)}</td>
                    <td>{pool?.label ?? shortHex(n.pool, 4)}</td>
                    <td className="num">{pool ? fmt(n.value, pool) : n.value}</td>
                    <td>
                      <Stamp kind={n.status === 'pending' ? 'pending' : 'final'} size="sm" detail={n.status} />
                    </td>
                    <td>{n.origin.kind === 'action' ? `${n.origin.action} output` : n.origin.kind === 'received' ? 'received' : n.origin.kind}</td>
                    <td className="w-fresh">{exitPathOf(n, c.notes).kind.replace('_', ' ')}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="w-fresh">No private money on this network yet.</p>
      )}
      {net.deployed && netInEnvironment(net, v) ? <DepositForm net={net} /> : null}
    </div>
  );
}

function RestoreBackup() {
  const [msg, setMsg] = useState<string | null>(null);
  return (
    <label className="om-btn om-btn--quiet om-btn--md">
      Restore from backup file
      <input
        type="file"
        accept=".omgs"
        className="w-visually-hidden"
        style={{ position: 'absolute', width: 1, height: 1, opacity: 0 }}
        onChange={async (e) => {
          const f = e.target.files?.[0];
          if (!f) return;
          const t = (await f.text()).trim();
          if (!/^[A-Za-z0-9_-]{60,6000000}$/.test(t)) return setMsg('Not an OMEGA notes backup (.omgs).');
          await sealedBackend().put(t);
          await loadNoteVault();
          setMsg('Backup restored. Unlock it with the passphrase it was created with.');
        }}
      />
      {msg ? <span className="om-micro"> {msg}</span> : null}
    </label>
  );
}

// ---------------------------------------------------------------------------------------------------- deposit
const ERC20_ABI = parseAbi(['function approve(address spender, uint256 amount) returns (bool)', 'function allowance(address owner, address spender) view returns (uint256)', 'function balanceOf(address) view returns (uint256)']);

function DepositForm({ net }: { net: ShieldedNetwork }) {
  const v = useView();
  const [poolAddr, setPoolAddr] = useState(net.pools[0]?.address ?? '');
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<AmountParse>({ raw: null, error: null });
  const [step, setStep] = useState<null | { built: Awaited<ReturnType<typeof openWrite>>; kind: 'approve' | 'deposit'; noteId?: string }>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const pool = poolOf(net, poolAddr) ?? net.pools[0]!;
  const native = pool.asset === NATIVE;
  if (!v.account || v.accountSource !== 'wallet') return <Note k="Deposit">Connect a wallet{net.live ? '' : ' on the test network'} to put money into a pool.</Note>;
  const account = getAddress(v.account);
  const rc = readClient(net.chainId);

  const buildDeposit = async () => {
    const amount = parsed.raw!;
    const base = newSecrets();
    // Quantum Privacy Pool: a one-time ML-DSA key per note, committed in its precommitment (quantum.ts).
    const pqSeed = pool.kind === 'quantum' ? newPqSeed() : null;
    const s = pqSeed ? { ...base, precommitment: quantumPrecommitment(base.nullifier, base.secret, authKeyHashOfSeed(pqSeed)) } : base;
    const id = noteId();
    const value = amount - (amount * BigInt(pool.vettingFeeBps)) / 10_000n;
    // Secrets are sealed before the wallet sees anything, so a crash after signing never loses the note.
    await updateNotes((c) => ({ ...c, notes: [...c.notes, { id, chainId: net.chainId, pool: pool.address, asset: pool.asset, value: value.toString(), ...secretsRecord(s), ...(pqSeed ? { pq: { seed: pqSeed } } : {}), status: 'pending', origin: { kind: 'deposit' }, depositor: account, createdAt: Date.now() }] }));
    const tx: BuiltTx = { chainId: net.chainId, to: pool.address, data: encodeFunctionData({ abi: POOL_ABI, functionName: 'deposit', args: [pool.asset, amount, s.precommitment] }), value: native ? amount : 0n };
    const built = await openWrite(rc, account, tx, 'privacy_deposit', `Deposit into ${pool.label}`, `${fmt(amount, pool)} → ${pool.label}`, v.env, native ? {} : { assetId: `${net.chainId}:${pool.asset.toLowerCase()}`, amountRaw: amount.toString() });
    setStep({ built, kind: 'deposit', noteId: id });
  };

  // A rejected or abandoned deposit never reached the chain: its pending note is removed (nothing to lose).
  const dropPending = async () => {
    if (step?.noteId) await updateNotes((c) => ({ ...c, notes: c.notes.filter((n) => !(n.id === step.noteId && n.status === 'pending')) }));
  };
  if (step) {
    const amount = parsed.raw ?? 0n;
    return (
      <div className="w-stack" data-testid={`deposit-${step.kind}`}>
        <WalletWrite
          net={net}
          built={step.built}
          action={step.kind === 'approve' ? `Allow ${pool.label} to take ${fmt(amount, pool)}` : `Deposit ${fmt(amount, pool)} into ${pool.label}`}
          from={account}
          recipient={step.kind === 'approve' ? `${pool.symbol} token ${pool.asset} (approve the pool)` : `${pool.label} ${pool.address}`}
          amount={fmt(amount, pool)}
          chainLabel={chainLabelOf(net)}
          balanceChange={step.kind === 'approve' ? [{ label: 'Permission to spend', value: `${fmt(amount, pool)} for the pool` }] : [{ label: '− Wallet', value: fmt(amount, pool) }, { label: '+ Private balance (this device)', value: fmt(amount - (amount * BigInt(pool.vettingFeeBps)) / 10_000n, pool) }]}
          onRejected={() => void dropPending()}
          onClose={async () => {
            await dropPending();
            setStep(null);
          }}
          onSubmitted={async (h) => {
            const r = await rc.client.waitForTransactionReceipt({ hash: h });
            if (step.kind === 'approve') {
              setMsg('Allowance set. Now review the deposit.');
              await buildDeposit();
              return;
            }
            const st = noteVaultStore.get();
            const n = st.status === 'unlocked' ? st.contents.notes.find((x) => x.id === step.noteId) : undefined;
            const d = n ? findDeposit(r, pool.address, BigInt(n.precommitment)) : null;
            await updateNotes((c) => ({ ...c, notes: c.notes.map((x) => (x.id === step.noteId ? (d ? { ...x, status: 'unspent', value: d.value.toString(), label: d.label.toString(), commitment: d.commitment.toString(), leafIndex: d.leafIndex, origin: { kind: 'deposit', txHash: h } } : x) : x)) }));
            setMsg(d ? `Deposited: your private money is in (entry #${d.leafIndex}). Putting it in is public and shows your account.` : 'The deposit landed but its event was not found; the note stays pending.');
            setStep(null);
            setText('');
          }}
        >
          <Note k="Public">Putting money in is public: it shows your account, the pool and the amount. What stays private is which later payment uses this money.</Note>
        </WalletWrite>
      </div>
    );
  }
  return (
    <form
      className="w-stack"
      aria-label="Deposit into a privacy pool"
      onSubmit={async (e) => {
        e.preventDefault();
        setMsg(null);
        if (!parsed.raw || parsed.error) return;
        if (parsed.raw < pool.minDeposit) return setMsg(`The pool’s minimum deposit is ${fmt(pool.minDeposit, pool)}.`);
        try {
          if (!native) {
            const allowance = await rc.client.readContract({ address: pool.asset, abi: ERC20_ABI, functionName: 'allowance', args: [account, pool.address] });
            if (allowance < parsed.raw) {
              const tx: BuiltTx = { chainId: net.chainId, to: pool.asset, data: encodeFunctionData({ abi: ERC20_ABI, functionName: 'approve', args: [pool.address, parsed.raw] }), value: 0n };
              setStep({ built: await openWrite(rc, account, tx, 'approve', `Allow ${pool.label}`, `approve ${fmt(parsed.raw, pool)}`, v.env), kind: 'approve' });
              return;
            }
          }
          await buildDeposit();
        } catch (x) {
          setMsg(errText(x));
        }
      }}
    >
      <p className="om-micro">Put money in{net.live ? '' : ' (test network)'}</p>
      <Field label="Pool">
        {(c) => (
          <select {...c} className="om-input" value={pool.address} onChange={(e) => setPoolAddr(e.target.value)} data-testid="deposit-pool">
            {net.pools.map((p) => (
              <option key={p.address} value={p.address}>
                {p.label} · min {fmt(p.minDeposit, p)}
              </option>
            ))}
          </select>
        )}
      </Field>
      <AmountInput label={`Deposit (${pool.symbol})`} value={text} onChange={(t, p) => (setText(t), setParsed(p))} decimals={pool.decimals} symbol={pool.symbol} isNativeGasAsset={native} />
      <RuledList dense>
        <Row label="Pool deposit fee" value={`${(pool.vettingFeeBps / 100).toFixed(2)}% (kept by the pool, then sent to Omega’s fee collector)`} data={false} />
        {pool.kind === 'quantum' ? <Row label="Spending key" value="Each deposit gets its own one-time post-quantum key (ML-DSA), kept in your locked file. Withdrawals from this pool are sent from your own wallet." data={false} /> : null}
      </RuledList>
      {msg ? <p className="w-fresh" role="status" data-testid="deposit-msg">{msg}</p> : null}
      <div>
        <Button type="submit" variant="outline" arrow disabled={!parsed.raw || !!parsed.error} data-testid="deposit-review">
          Review deposit
        </Button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------------------------------- relayed actions
function NotePicker({ net, notes, value, onChange, filter, label = 'Pay from note', allowQuantum = false }: { net: ShieldedNetwork; notes: readonly PNote[]; value: string; onChange: (id: string) => void; filter?: (n: PNote) => boolean; label?: string; allowQuantum?: boolean }) {
  // Quantum Privacy Pool money can only be withdrawn to an address (no adapters for those pools here).
  const list = notes.filter((n) => n.chainId === net.chainId && isSpendable(n) && (allowQuantum || !isQuantumNote(net, n)) && (!filter || filter(n)));
  if (!list.length) return <Note k="Private money">No private money to spend on this network{filter ? ' for this action' : ''}. Put some in first, or wait for a deposit to confirm.</Note>;
  return (
    <Field label={label}>
      {(c) => (
        <select {...c} className="om-input" value={value} onChange={(e) => onChange(e.target.value)} data-testid="note-pick">
          <option value="">Choose which money to use…</option>
          {list.map((n) => {
            const p = poolOf(net, n.pool);
            return (
              <option key={n.id} value={n.id}>
                {p ? `${fmt(n.value, p)} · ${p.label}` : n.value} · {n.id.slice(2, 10)}
              </option>
            );
          })}
        </select>
      )}
    </Field>
  );
}

function ExitOwnerField({ value, onChange, account }: { value: string; onChange: (v: string) => void; account: string | null }) {
  const [mode, setMode] = useState<'current' | 'other'>('current');
  useEffect(() => {
    if (mode === 'current' && account) onChange(getAddress(account));
  }, [mode, account, onChange]);
  return (
    <fieldset className="w-stack" style={{ border: 0, padding: 0, margin: 0 }}>
      <legend className="om-micro">Who can use the emergency exit for this money (works even if the pool never approves it, “ragequit” without the ASP)</legend>
      <label className="w-check">
        <input type="radio" name="exit-owner" checked={mode === 'current'} onChange={() => setMode('current')} disabled={!account} />
        <span>This account{account ? ` (${shortHex(account, 4)})` : ''} · simplest, but using the exit later shows it was yours</span>
      </label>
      <label className="w-check">
        <input type="radio" name="exit-owner" checked={mode === 'other'} onChange={() => (setMode('other'), onChange(''))} />
        <span>Another address I control · keeps this account out of it if you ever use the exit</span>
      </label>
      {mode === 'other' ? (
        <Field label="Emergency exit address" error={value && !isAddress(value) ? 'That’s not an address.' : undefined}>
          {(c) => <input {...c} className="om-input om-data" value={value} onChange={(e) => onChange(e.target.value.trim())} placeholder="0x…" spellCheck={false} />}
        </Field>
      ) : null}
    </fieldset>
  );
}

/** Review → prove → request → submit (relayer, or the user's own wallet: self-relay), for one built action. */
function ActionRunner({ net, note, built, onDone, onCancel, submitBlocked, after }: { net: ShieldedNetwork; note: PNote; built: BuiltAction; onDone: (s: Settled) => void; onCancel: () => void; submitBlocked?: string; after?: (s: Settled, p: Prepared) => Promise<void> | void }) {
  const rc = readClient(net.chainId);
  const v = useView();
  const account = v.account && v.accountSource === 'wallet' ? getAddress(v.account) : null;
  const canRelay = relayable(net, note);
  const [mode, setMode] = useState<RelayMode>(canRelay ? 'relayer' : 'self');
  const [relayProblem, setRelayProblem] = useState<string | null>(null);
  const [prep, setPrep] = useState<Prepared | null>(null);
  const [proved, setProved] = useState<Proved | null>(null);
  const [selfWrite, setSelfWrite] = useState<Awaited<ReturnType<typeof openWrite>> | null>(null);
  const [settled, setSettled] = useState<Settled | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [ack, setAck] = useState(false);
  const [selfAck, setSelfAck] = useState(false);
  useEffect(() => {
    let live = true;
    setPrep(null);
    setProved(null);
    setErr(null);
    setAck(false);
    setSelfAck(false);
    if (mode === 'self' && !account) {
      setBusy(null);
      return;
    }
    setBusy(mode === 'relayer' ? 'Asking the relayer for a quote and reading the pool…' : 'Reading the pool…');
    prepareAction(rc, net, note, built, { mode, account })
      .then((p) => live && (setPrep(p), setBusy(null)))
      .catch((e) => {
        if (!live) return;
        setBusy(null);
        // No relayer answer: the action still works from the user's own wallet (with the self-relay warning).
        if (mode === 'relayer' && e instanceof ServiceError) {
          setRelayProblem(errText(e));
          setMode('self');
        } else setErr(errText(e));
      });
    return () => {
      live = false;
    };
  }, [built, mode, account]);

  const modePicker = (
    <fieldset className="w-stack" style={{ border: 0, padding: 0, margin: 0 }} data-testid="relay-mode">
      <legend className="om-micro">Who sends the withdrawal</legend>
      <label className="w-check">
        <input type="radio" name="relay-mode" checked={mode === 'relayer'} disabled={!canRelay || !!proved} onChange={() => (setRelayProblem(null), setMode('relayer'))} data-testid="relay-mode-relayer" />
        <span>The relayer · it sends it and pays the network fee from your private money, so your wallet stays out of it{canRelay ? '' : net.relayer ? ' (not available for this pool)' : ' (no relayer is set up for this network)'}</span>
      </label>
      <label className="w-check">
        <input type="radio" name="relay-mode" checked={mode === 'self'} disabled={!!proved} onChange={() => setMode('self')} data-testid="relay-mode-self" />
        <span>My own wallet (self-relay) · no relayer fee, but your wallet address becomes public</span>
      </label>
      {relayProblem ? <Note k="Relayer" tone="warn">{`The relayer is not available right now (${relayProblem}). You can still send it from your own wallet.`}</Note> : null}
    </fieldset>
  );

  if (!prep)
    return (
      <div className="w-stack">
        {modePicker}
        {mode === 'self' && !account ? <Note k="Wallet">Connect the wallet that should send this withdrawal.</Note> : null}
        {busy ? <p className="w-fresh" role="status">{busy}</p> : null}
        {err ? (
          <div data-testid="action-error">
            <Note k="Error" tone="warn">{err}</Note>
          </div>
        ) : null}
        <div>
          <Button variant="quiet" onClick={onCancel}>Back</Button>
        </div>
      </div>
    );
  const r = prep.review;
  const self = prep.mode === 'self';
  const finish = async (s: Settled) => {
    await after?.(s, prep);
    setSettled(s);
    onDone(s);
  };
  return (
    <div className="w-stack" data-testid="action-review">
      <p className="w-row">
        <b>{r.title}</b> <Stamp kind="coming-soon" size="sm" />
      </p>
      {modePicker}
      <p className="w-fresh">{r.timing}</p>
      {self ? (
        <div data-testid="selfrelay-warning">
          <Note k="Self-relay" tone="warn">{SELF_RELAY_WARNING}</Note>
        </div>
      ) : null}
      <div className="w-split">
        <div>
          <p className="om-micro">Becomes public</p>
          <RuledList dense>
            {r.publicRows.map((x) => (
              <Row key={x.label} label={x.label} value={x.value} data={false} />
            ))}
          </RuledList>
        </div>
        <div>
          <p className="om-micro">Nobody can link</p>
          <RuledList dense>
            {r.unlinkedRows.map((x) => (
              <Row key={x.label} label={x.label} value={x.value} data={false} />
            ))}
          </RuledList>
        </div>
      </div>
      <div>
        <p className="om-micro">Good to know</p>
        <ul className="w-fresh" data-testid="action-limits">
          {r.limits.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      </div>
      <AnalysisView report={prep.analysis} source={self ? 'Checked on this device · the transaction your wallet will send' : 'Checked on this device · the transaction the relayer will send for you'} />
      {!proved ? (
        <>
          <label className="w-check">
            <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} data-testid="action-ack" />
            <span>I have read what becomes public and the notes above.</span>
          </label>
          {self ? (
            <label className="w-check">
              <input type="checkbox" checked={selfAck} onChange={(e) => setSelfAck(e.target.checked)} data-testid="selfrelay-ack" />
              <span>I understand my wallet address becomes the public sender of this withdrawal.</span>
            </label>
          ) : null}
          <div className="w-row">
            <Button
              variant="ink"
              arrow
              disabled={!ack || (self && !selfAck) || !!busy}
              busy={!!busy}
              data-testid="action-prove"
              onClick={async () => {
                setErr(null);
                try {
                  const p = await proveAction(rc, net, prep, save, setBusy);
                  if (prep.mode === 'self' && account) {
                    const tx: BuiltTx = { chainId: net.chainId, to: p.call.to, data: p.call.data, value: 0n };
                    setSelfWrite(await openWrite(rc, account, tx, 'privacy_withdraw', r.title, `${r.title} (self-relay)`, v.env));
                  }
                  setProved(p);
                } catch (e) {
                  setErr(errText(e));
                } finally {
                  setBusy(null);
                }
              }}
            >
              {self ? 'Prove and build the transaction' : 'Prove and build the relayer request'}
            </Button>
            <Button variant="quiet" onClick={onCancel}>
              Cancel
            </Button>
          </div>
        </>
      ) : self ? (
        <div className="w-stack" data-testid="selfrelay-request">
          <p className="om-micro">Proved on this device in {(proved.provedMs / 1000).toFixed(1)} s · your wallet sends it</p>
          {settled ? (
            <div data-testid="action-done">
              <Note k="Done">
                Sent from your wallet in {shortHex(settled.txHash, 8)}. {settled.changeLeaf !== null ? `Your change note is at leaf ${settled.changeLeaf}.` : 'No change note (the full note was used).'}
              </Note>
            </div>
          ) : submitBlocked ? (
            <Note k="Not sent">{submitBlocked}</Note>
          ) : selfWrite && account ? (
            <WalletWrite
              net={net}
              built={selfWrite}
              action={`${r.title}: send it from my wallet`}
              from={account}
              recipient={`${prep.source.label} ${prep.source.address} (withdraw)`}
              amount={fmt(prep.built.withdrawn, prep.source)}
              chainLabel={chainLabelOf(net)}
              balanceChange={[{ label: '− Private balance', value: fmt(prep.built.withdrawn, prep.source) }]}
              onClose={onCancel}
              onSubmitted={async (h) => {
                setErr(null);
                try {
                  await finish(await settleAction(rc, net, prep, proved, h, save, setBusy));
                } catch (e) {
                  setErr(errText(e));
                } finally {
                  setBusy(null);
                }
              }}
            >
              <Note k="Public">{SELF_RELAY_WARNING}</Note>
            </WalletWrite>
          ) : null}
        </div>
      ) : (
        <div className="w-stack" data-testid="relayer-request">
          <p className="om-micro">Relayer request (public data only · proved in {(proved.provedMs / 1000).toFixed(1)} s)</p>
          <pre className="w-pre" data-testid="relayer-request-text">{proved.body ? describeRequest(proved.body, net.relayer!.url, net.relayer!.token) : ''}</pre>
          {settled ? (
            <div data-testid="action-done">
              <Note k="Done">
                Relayed in {shortHex(settled.txHash, 8)}. {settled.changeLeaf !== null ? `Your change note is at leaf ${settled.changeLeaf}.` : 'No change note (the full note was used).'}
              </Note>
            </div>
          ) : submitBlocked ? (
            <Note k="Not sent">{submitBlocked}</Note>
          ) : (
            <div className="w-row">
              <Button
                variant="ink"
                arrow
                busy={!!busy}
                disabled={!!busy}
                data-testid="action-submit"
                onClick={async () => {
                  setErr(null);
                  try {
                    await finish(await submitAction(rc, net, prep, proved, save, setBusy));
                  } catch (e) {
                    setErr(errText(e));
                  } finally {
                    setBusy(null);
                  }
                }}
              >
                Send to the relayer
              </Button>
              <Button variant="quiet" onClick={onCancel}>
                Not now
              </Button>
            </div>
          )}
        </div>
      )}
      {busy ? <p className="w-fresh" role="status">{busy}</p> : null}
      {err ? (
        <div data-testid="action-error">
          <Note k="Error" tone="warn">{err}</Note>
        </div>
      ) : null}
    </div>
  );
}

function NotDeployed({ net, what }: { net: ShieldedNetwork; what: string }) {
  return (
    <Note k="Coming soon">
      {what}: {net.notDeployedReason}
    </Note>
  );
}

// ---- withdraw
function WithdrawTab({ net, c }: { net: ShieldedNetwork; c: VaultContents }) {
  const [noteSel, setNoteSel] = useState('');
  const [to, setTo] = useState('');
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<AmountParse>({ raw: null, error: null });
  const [built, setBuilt] = useState<{ a: BuiltAction; note: PNote } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  if (!net.deployed) return <NotDeployed net={net} what="Private withdrawal" />;
  const note = c.notes.find((n) => n.id === noteSel);
  const src = note ? poolOf(net, note.pool) : undefined;
  if (built) return <ActionRunner net={net} note={built.note} built={built.a} onCancel={() => setBuilt(null)} onDone={() => undefined} />;
  return (
    <form
      className="w-stack"
      aria-label="Private withdrawal"
      onSubmit={(e) => {
        e.preventDefault();
        setErr(null);
        try {
          if (!note) throw new Error('Choose a note.');
          if (!parsed.raw || parsed.error) throw new Error('Enter an amount.');
          setBuilt({ a: buildWithdraw({ net, note, amount: parsed.raw, recipient: to }), note });
        } catch (x) {
          setErr((x as Error).message);
        }
      }}
    >
      <p className="w-fresh">Take private money out to any address. Which deposit it came from stays hidden; the amount, the time and the recipient address are public. Use a fresh address that has never been linked to the account that deposited.</p>
      <NotePicker net={net} notes={c.notes} value={noteSel} onChange={setNoteSel} allowQuantum />
      <Field label="Send to address">{(cc) => <input {...cc} className="om-input om-data" value={to} onChange={(e) => setTo(e.target.value.trim())} placeholder="0x…" spellCheck={false} data-testid="withdraw-to" />}</Field>
      {src ? <AmountInput label={`Amount (${src.symbol})`} value={text} onChange={(t, p) => (setText(t), setParsed(p))} decimals={src.decimals} symbol={src.symbol} balance={note ? BigInt(note.value) : undefined} /> : null}
      {note && isQuantumNote(net, note) ? <Note k="Quantum Privacy Pool">This withdrawal also carries a signature from the note’s one-time post-quantum key (ML-DSA). It is sent from your own wallet: the relayer does not send these.</Note> : null}
      {err ? <Note k="Error" tone="warn">{err}</Note> : null}
      <div>
        <Button type="submit" variant="outline" arrow data-testid="withdraw-build">
          Build and review
        </Button>
      </div>
    </form>
  );
}

// ---- swap

/**
 * Shielded swaps and group swaps go through the core OmegaSwapFeeAdapter, which only routes to SwapRouter02 once anyone
 * has switched it on after its public waiting period (enableRouter, /admin/activate). Red team RT3-P-04: before that a
 * swap reverts and a group-swap intent is parked until its refund, so both are offered only when the router is on.
 * null = not known yet (or not a live network: the devnet has no fee adapter).
 */
const ROUTER_ENABLED_ABI = parseAbi(['function routerEnabled(address) view returns (bool)', 'function routerEta(address) view returns (uint64)']);
export interface RouterState {
  /** null = not known yet. */
  on: boolean | null;
  /** When the router may be switched on (unix seconds), while it is proposed and off; 0 = not proposed / unknown. */
  eta: number;
}
function useRouterState(net: ShieldedNetwork): RouterState {
  const adapter = net.live ? omegaDeployment(net.chainId, 'swapFeeAdapter') : undefined;
  const [st, setSt] = useState<RouterState>({ on: null, eta: 0 });
  useEffect(() => {
    if (!adapter || !net.router) return;
    let live = true;
    const rc = readClient(net.chainId).client;
    void Promise.all([
      rc.readContract({ address: adapter, abi: ROUTER_ENABLED_ABI, functionName: 'routerEnabled', args: [net.router] }),
      rc.readContract({ address: adapter, abi: ROUTER_ENABLED_ABI, functionName: 'routerEta', args: [net.router] }).catch(() => 0n),
    ]).then(([on, eta]) => live && setSt({ on, eta: on ? 0 : Number(eta) }), () => live && setSt({ on: null, eta: 0 }));
    return () => {
      live = false;
    };
  }, [adapter, net.chainId, net.router]);
  return adapter && net.router ? st : { on: true, eta: 0 };
}
function useRouterOn(net: ShieldedNetwork): boolean | null {
  return useRouterState(net).on;
}

/** "Opens on <date>": the router's public switch-on time, read on chain from the adapter (a proposal with an ETA). */
export function routerOpensText(what: string, eta: number, nowS: number): string {
  if (eta > nowS) return `${what} opens on ${formatOpensAt(eta)}, when the Uniswap router can be switched on for Omega swaps (a public step anyone can take after its waiting period). Withdrawals and private sends work now.`;
  return `${what} opens once the Uniswap v3 router is switched on for Omega swaps (a public step anyone can take after its waiting period, on the Activate page). Withdrawals and private sends work now.`;
}

function RouterOff({ what, net }: { what: string; net: ShieldedNetwork }) {
  const st = useRouterState(net);
  return (
    <Note k="Launching soon" tone="warn">
      <span data-testid="router-off">{routerOpensText(what, st.eta, Math.floor(Date.now() / 1000))}</span>
    </Note>
  );
}

function SwapTab({ net, c }: { net: ShieldedNetwork; c: VaultContents }) {
  const v = useView();
  const [noteSel, setNoteSel] = useState('');
  const [outPool, setOutPool] = useState('');
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<AmountParse>({ raw: null, error: null });
  const [minText, setMinText] = useState('');
  const [minutes, setMinutes] = useState(20);
  const [fee, setFee] = useState<FeeTier>(500);
  const [exitOwner, setExitOwner] = useState('');
  const [built, setBuilt] = useState<{ a: BuiltAction; note: PNote } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [priceMsg, setPriceMsg] = useState<string | null>(null);
  const routerOn = useRouterOn(net);
  if (!net.deployed || !net.adapters.swap) return <NotDeployed net={net} what="Shielded swap" />;
  if (routerOn === false) return <RouterOff what="Shielded swap" net={net} />;
  const note = c.notes.find((n) => n.id === noteSel);
  const src = note ? poolOf(net, note.pool) : undefined;
  const outs = net.pools.filter((p) => p.kind !== 'quantum' && (!src || p.asset !== src.asset));
  const out = poolOf(net, outPool) ?? outs[0];
  if (built)
    return (
      <ActionRunner
        net={net}
        note={built.note}
        built={built.a}
        onCancel={() => setBuilt(null)}
        onDone={() => undefined}
        {...(net.adapters.swap.dexBacked ? {} : { submitBlocked: `Built and proved up to the relayer request. ${net.adapters.swap.note} Sending it would revert in simulation, so it is not sent.` })}
      />
    );
  return (
    <form
      className="w-stack"
      aria-label="Shielded swap"
      onSubmit={(e) => {
        e.preventDefault();
        setErr(null);
        try {
          if (!note || !out) throw new Error('Choose a note and an output pool.');
          if (!parsed.raw || parsed.error) throw new Error('Enter an amount.');
          const min = parseUnits(minText || '0', out.decimals);
          if (!isAddress(exitOwner)) throw new Error('Choose an exit owner address.');
          const nowS = BigInt(Math.floor(Date.now() / 1000));
          setBuilt({ a: buildSwap({ net, note, amount: parsed.raw, outputPool: out, minAmountOut: min, deadline: swapDeadline(nowS, minutes), poolFee: fee, exitOwner: getAddress(exitOwner), now: nowS }), note });
        } catch (x) {
          setErr((x as Error).message);
        }
      }}
    >
      {!net.adapters.swap.dexBacked ? <Note k="Devnet">{net.adapters.swap.note}</Note> : null}
      <NotePicker net={net} notes={c.notes} value={noteSel} onChange={setNoteSel} />
      <Field label="Into pool (output asset)">
        {(cc) => (
          <select {...cc} className="om-input" value={out?.address ?? ''} onChange={(e) => setOutPool(e.target.value)} data-testid="swap-out">
            {outs.map((p) => (
              <option key={p.address} value={p.address}>
                {p.label} ({p.symbol})
              </option>
            ))}
          </select>
        )}
      </Field>
      {src ? <AmountInput label={`Amount from the note (${src.symbol})`} value={text} onChange={(t, p) => (setText(t), setParsed(p))} decimals={src.decimals} symbol={src.symbol} balance={note ? BigInt(note.value) : undefined} /> : null}
      <RuledList dense>
        <Row label="Price" value={net.router ? (priceMsg ?? 'Uniswap v3: get the current price, then keep a margin for price moves.') : 'Not available: the test network has no Uniswap. Type the least you’ll accept.'} data={false} />
        {net.router ? <Row label="Omega fee" value={`up to ${(SHIELDED_DEFAULT_MAX_FEE_BPS.swap / 100).toFixed(2)}% of the amount, taken before the swap (bound into your proof as the most you accept)`} data={false} /> : null}
      </RuledList>
      {net.router && src && out ? (
        <div>
          <Button
            size="sm"
            variant="outline"
            data-testid="swap-price"
            disabled={!parsed.raw}
            onClick={async () => {
              setPriceMsg('Reading the current price…');
              try {
                const q = await quoteShieldedSwap(readClient(net.chainId), net.chainId, { assetIn: src.asset, assetOut: out.asset, amountIn: parsed.raw!, poolFee: fee, feeBps: SHIELDED_DEFAULT_MAX_FEE_BPS.swap });
                const min = (q * 99n) / 100n;
                setMinText(formatUnits(min, out.decimals));
                setPriceMsg(`About ${fmt(q, out)} now (after the Omega fee). Minimum set 1% below.`);
              } catch (x) {
                setPriceMsg(`No price: ${errText(x)}`);
              }
            }}
          >
            Use the current price (−1%)
          </Button>
        </div>
      ) : null}
      <Field label={`Minimum received (${out?.symbol ?? ''})`} hint="Enforced by the adapter: below this the whole action reverts and the note stays unspent.">
        {(cc) => <input {...cc} className="om-input om-data" inputMode="decimal" value={minText} onChange={(e) => setMinText(e.target.value)} data-testid="swap-min" />}
      </Field>
      <div className="w-row">
        <Field label="Deadline (minutes, 5–60)">{(cc) => <input {...cc} className="om-input" type="number" min={5} max={60} value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} />}</Field>
        <Field label="Uniswap fee level">
          {(cc) => (
            <select {...cc} className="om-input" value={fee} onChange={(e) => setFee(Number(e.target.value) as FeeTier)}>
              {FEE_TIERS.map((f) => (
                <option key={f} value={f}>
                  {(f / 10_000).toFixed(2)} %
                </option>
              ))}
            </select>
          )}
        </Field>
      </div>
      <ExitOwnerField value={exitOwner} onChange={setExitOwner} account={v.account} />
      {err ? <Note k="Error" tone="warn">{err}</Note> : null}
      <div>
        <Button type="submit" variant="outline" arrow data-testid="swap-build">
          Build and review
        </Button>
      </div>
    </form>
  );
}

// ---- send
function SendTab({ net, c, initialTo }: { net: ShieldedNetwork; c: VaultContents; initialTo?: string }) {
  const [noteSel, setNoteSel] = useState('');
  const [to, setTo] = useState(initialTo ?? '');
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<AmountParse>({ raw: null, error: null });
  const [meta, setMeta] = useState<Hex | null>(null);
  const [lookup, setLookup] = useState<string | null>(null);
  const [built, setBuilt] = useState<{ a: BuiltAction; note: PNote } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const note = c.notes.find((n) => n.id === noteSel);
  const src = note ? poolOf(net, note.pool) : undefined;
  const dest = useMemo(() => (to ? parseDestination(to, { net, ...(src ? { sourceAsset: src.asset } : {}), ownCodes: c.receiveCodes }) : null), [to, net, src, c.receiveCodes]);
  if (!net.deployed || !net.adapters.send) return <NotDeployed net={net} what="Private send" />;
  if (built) return <ActionRunner net={net} note={built.note} built={built.a} onCancel={() => setBuilt(null)} onDone={() => undefined} />;
  return (
    <form
      className="w-stack"
      aria-label="Private send"
      onSubmit={(e) => {
        e.preventDefault();
        setErr(null);
        try {
          if (!note) throw new Error('Choose a note.');
          if (!parsed.raw || parsed.error) throw new Error('Enter an amount.');
          if (!dest || dest.kind === 'invalid') throw new Error(dest?.kind === 'invalid' ? dest.error : 'Enter a destination.');
          if (dest.kind === 'receive_code') return setBuilt({ a: buildSendNote({ net, note, amount: parsed.raw, dest }), note });
          const m = dest.kind === 'stealth_meta' ? dest.metaAddress : meta;
          if (!m) throw new Error('Look up their private address code first.');
          setBuilt({ a: buildSendStealth({ net, note, amount: parsed.raw, metaAddress: m }), note });
        } catch (x) {
          setErr((x as Error).message);
        }
      }}
    >
      <NotePicker net={net} notes={c.notes} value={noteSel} onChange={setNoteSel} />
      <Field label="To" hint="Paste their receive code (omega-rc2:…), their private address code (st:eth:0x…, a stealth meta-address), or an account that published one (ERC-6538).">
        {(cc) => <textarea {...cc} className="om-input om-data" rows={3} value={to} onChange={(e) => (setTo(e.target.value), setMeta(null), setLookup(null))} spellCheck={false} data-testid="send-to" />}
      </Field>
      {dest ? (
        dest.kind === 'invalid' ? (
          <Note k="Destination" tone="warn">{dest.error}</Note>
        ) : (
          <div className="w-stack" data-testid="send-dest">
            <RuledList dense>
              <Row label="Type" value={dest.kind === 'receive_code' ? 'Receive code: private money in a pool' : dest.kind === 'stealth_meta' ? 'Private address code: pays a brand-new address' : 'Account: private address code from the ERC-6538 registry'} data={false} />
              {dest.kind === 'receive_code' ? <Row label="Pool" value={dest.pool ? `${dest.pool.label} · ${dest.pool.symbol} · ${shortHex(dest.pool.address, 4)}` : shortHex(dest.rc.pool, 4)} /> : null}
              {dest.kind === 'receive_code' ? <Row label="Chain" value={String(dest.rc.chainId)} /> : null}
              {dest.kind === 'stealth_meta' ? <Row label="Private address code" value={shortHex(dest.metaAddress, 10)} /> : null}
            </RuledList>
            {dest.problems.map((p) => (
              <Note key={p} k="Problem" tone="warn">
                {p}
              </Note>
            ))}
            {dest.kind === 'stealth_registrant' ? (
              <div className="w-row">
                <Button
                  size="sm"
                  variant="outline"
                  onClick={async () => {
                    setLookup('Reading the registry…');
                    try {
                      const m = await lookupMetaAddress(readClient(net.chainId), dest.account);
                      setMeta(m);
                      setLookup(m ? `Found ${shortHex(m, 10)}.` : 'This account hasn’t published a private address code. Ask them for one directly.');
                    } catch (x) {
                      setLookup((x as Error).message);
                    }
                  }}
                >
                  Look up their private address code
                </Button>
                {lookup ? <span className="w-fresh">{lookup}</span> : null}
              </div>
            ) : null}
          </div>
        )
      ) : null}
      {src ? <AmountInput label={`Amount (${src.symbol})`} value={text} onChange={(t, p) => (setText(t), setParsed(p))} decimals={src.decimals} symbol={src.symbol} balance={note ? BigInt(note.value) : undefined} /> : null}
      {err ? <Note k="Error" tone="warn">{err}</Note> : null}
      <div>
        <Button type="submit" variant="outline" arrow data-testid="send-build">
          Build and review
        </Button>
      </div>
    </form>
  );
}

// ---- receive
function ReceiveTab({ net, c }: { net: ShieldedNetwork; c: VaultContents }) {
  const v = useView();
  const [poolAddr, setPoolAddr] = useState('');
  const [exitOwner, setExitOwner] = useState('');
  const [err, setErr] = useState<string | null>(null);
  if (!net.deployed || !net.adapters.send) return <NotDeployed net={net} what="Receive codes" />;
  const classical = net.pools.filter((p) => p.kind !== 'quantum');
  const pool = poolOf(net, poolAddr) ?? classical[0]!;
  const codes = c.receiveCodes.filter((r) => r.chainId === net.chainId);
  const latest = codes.filter((r) => r.status === 'open').at(-1);
  return (
    <div className="w-stack">
      <p className="w-fresh">A receive code lets someone pay you privately. Share it, and their payment lands as private money in the pool you choose, only you can spend it. Each code works once. It holds no secrets and doesn’t show any of your accounts.</p>
      <Field label="Receive into pool">
        {(cc) => (
          <select {...cc} className="om-input" value={pool.address} onChange={(e) => setPoolAddr(e.target.value)} data-testid="receive-pool">
            {classical.map((p) => (
              <option key={p.address} value={p.address}>
                {p.label} ({p.symbol})
              </option>
            ))}
          </select>
        )}
      </Field>
      <ExitOwnerField value={exitOwner} onChange={setExitOwner} account={v.account} />
      {err ? <Note k="Error" tone="warn">{err}</Note> : null}
      <div>
        <Button
          variant="ink"
          data-testid="receive-new"
          onClick={async () => {
            setErr(null);
            try {
              if (!isAddress(exitOwner)) throw new Error('Choose an exit owner address.');
              const r = newReceiveCode(net, pool, getAddress(exitOwner));
              await updateNotes((x) => ({ ...x, receiveCodes: [...x.receiveCodes, r.record] }));
            } catch (x) {
              setErr((x as Error).message);
            }
          }}
        >
          Make a receive code
        </Button>
      </div>
      {latest ? (
        <div className="w-stack" data-testid="receive-code">
          <QR value={latest.code} caption={`${poolOf(net, latest.pool)?.label ?? 'pool'} · chain ${latest.chainId} · one use`} size={200} />
          <p className="om-data" style={{ wordBreak: 'break-all' }} data-testid="receive-code-text">
            {latest.code}
          </p>
          <div className="w-row">
            <Copy text={latest.code} label="Copy code" testid="receive-copy" />
          </div>
          <Note k="Backup">The keys for this code are in your locked backup file. Download a backup before you share the code.</Note>
        </div>
      ) : null}
      {codes.length ? (
        <RuledList dense>
          {codes.map((r) => (
            <Row key={r.code} label={new Date(r.createdAt).toLocaleString()} value={`${poolOf(net, r.pool)?.label ?? shortHex(r.pool, 4)} · ${r.code.slice(0, 26)}…`} end={<Stamp kind={r.status === 'received' ? 'final' : 'pending'} size="sm" detail={r.status} />} />
          ))}
        </RuledList>
      ) : null}
    </div>
  );
}

// ---- bridge out
function BridgeTab({ net, c }: { net: ShieldedNetwork; c: VaultContents }) {
  const [noteSel, setNoteSel] = useState('');
  const [to, setTo] = useState('');
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<AmountParse>({ raw: null, error: null });
  const [built, setBuilt] = useState<{ a: BuiltAction; note: PNote } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const days = net.bridgeConfirmSeconds ? Math.round(net.bridgeConfirmSeconds / 86_400) : 7;
  const intro = (
    <p className="w-fresh">
      Sends your private money to an Ethereum address through the official bridge, without your account showing up on Robinhood Chain. The Ethereum address and the amount are public. You can collect it after the safety period (about {days} days); track it on the <Link to="/bridge">Bridge page</Link>.
    </p>
  );
  // Off Robinhood Chain (and the local devnet) private bridge-out is not offered in the app: Base and OP Mainnet have no
  // Arbitrum bridge, and on Arbitrum One it would leave for Ethereum through Arbitrum's own bridge, not wired here.
  const offChain = net.chainId !== 4663 && net.chainId !== 31337 && net.chainId !== 46630;
  if (net.deployed && offChain && net.chainId !== 8453)
    return (
      <div className="w-stack">
        <Note k={`Not on ${networkByChainId(net.chainId)?.name ?? `chain ${net.chainId}`}`}>Private bridge-out works from Robinhood Chain only. Withdraw to a fresh address and use the Bridge page instead.</Note>
      </div>
    );
  if (!net.deployed || !net.adapters.bridge)
    return (
      <div className="w-stack">
        {intro}
        {net.deployed && net.chainId === 8453 ? <Note k="Not on Base">Private bridge-out works from Robinhood Chain only: it uses Arbitrum’s bridge, which Base does not have. Withdraw to a fresh address and use the Bridge page instead.</Note> : <NotDeployed net={net} what="Bridge out privately" />}
        {net.chainId === 31337 && net.deployed ? <Note k="Devnet">The test network can’t bridge (no ArbSys), so private bridging isn’t set up there.</Note> : null}
      </div>
    );
  const note = c.notes.find((n) => n.id === noteSel);
  const src = note ? poolOf(net, note.pool) : undefined;
  if (built)
    return (
      <ActionRunner
        net={net}
        note={built.note}
        built={built.a}
        onCancel={() => setBuilt(null)}
        onDone={() => undefined}
        after={(s) => {
          track(trackedWithdrawals, s.txHash);
          navigate('/bridge');
        }}
      />
    );
  return (
    <form
      className="w-stack"
      aria-label="Bridge out privately"
      onSubmit={(e) => {
        e.preventDefault();
        setErr(null);
        try {
          if (!note || !parsed.raw) throw new Error('Choose a note and an amount.');
          setBuilt({ a: buildBridgeOut({ net, note, amount: parsed.raw, l1Recipient: to }), note });
        } catch (x) {
          setErr((x as Error).message);
        }
      }}
    >
      {intro}
      <NotePicker net={net} notes={c.notes} value={noteSel} onChange={setNoteSel} filter={(n) => n.asset === NATIVE} />
      <Field label="Ethereum recipient">{(cc) => <input {...cc} className="om-input om-data" value={to} onChange={(e) => setTo(e.target.value.trim())} placeholder="0x…" />}</Field>
      {src ? <AmountInput label={`Amount (${src.symbol})`} value={text} onChange={(t, p) => (setText(t), setParsed(p))} decimals={src.decimals} symbol={src.symbol} /> : null}
      {err ? <Note k="Error" tone="warn">{err}</Note> : null}
      <div>
        <Button type="submit" variant="outline" arrow>
          Build and review
        </Button>
      </div>
    </form>
  );
}

// ---- batch
function BatchTab({ net, c }: { net: ShieldedNetwork; c: VaultContents }) {
  const v = useView();
  const [epoch, setEpoch] = useState<{ current: bigint; length: bigint; refundDelay: bigint } | null>(null);
  const [noteSel, setNoteSel] = useState('');
  const [outPool, setOutPool] = useState('');
  const [text, setText] = useState('');
  const [parsed, setParsed] = useState<AmountParse>({ raw: null, error: null });
  const [minText, setMinText] = useState('');
  const [exitOwner, setExitOwner] = useState('');
  const [built, setBuilt] = useState<{ a: BuiltAction; note: PNote } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const batch = net.adapters.batch;
  const routerOn = useRouterOn(net);
  useEffect(() => {
    if (!batch) return;
    const rc = readClient(net.chainId);
    const read = <T,>(functionName: 'currentEpoch' | 'EPOCH_LENGTH' | 'REFUND_DELAY') => rc.client.readContract({ address: batch, abi: BATCH_ABI, functionName }) as Promise<T>;
    void Promise.all([read<bigint>('currentEpoch'), read<bigint>('EPOCH_LENGTH'), read<bigint>('REFUND_DELAY')]).then(([current, length, refundDelay]) => setEpoch({ current, length, refundDelay }), (e) => setErr(errText(e)));
  }, [batch, net.chainId]);
  if (!net.deployed || !batch) return <NotDeployed net={net} what="Batch swap" />;
  if (routerOn === false) return <RouterOff what="Group swap" net={net} />;
  const tokenPools = new Set(net.pools.filter((p) => p.kind !== 'quantum' && p.asset !== NATIVE).map((p) => p.asset.toLowerCase()));
  if (tokenPools.size < 2)
    return (
      <Note k="Not on this network">
        A group swap trades one token for another between two token pools (ETH pools take no part). This network has {tokenPools.size === 1 ? 'one token pool' : 'no token pools'}, so there is nothing to swap into yet. Use a shielded swap instead.
      </Note>
    );
  const note = c.notes.find((n) => n.id === noteSel);
  const src = note ? poolOf(net, note.pool) : undefined;
  // ShieldedBatchSwap swaps one ERC-20 for another: native-ETH pools are neither input nor output (WrongAsset).
  const outs = net.pools.filter((p) => p.kind !== 'quantum' && p.asset !== NATIVE && (!src || p.asset !== src.asset));
  const out = poolOf(net, outPool) ?? outs[0];
  const nowS = BigInt(Math.floor(Date.now() / 1000));
  if (built && epoch)
    return (
      <ActionRunner
        net={net}
        note={built.note}
        built={built.a}
        onCancel={() => setBuilt(null)}
        onDone={() => undefined}
        after={async (s, p) => {
          const rc = readClient(net.chainId);
          const router = net.router ?? batch;
          const id = await rc.client.readContract({ address: batch, abi: BATCH_ABI, functionName: 'batchId', args: [built.a.epoch!, p.source.asset, router, 500, built.a.destinationPool!] });
          await updateNotes((x) => ({ ...x, intents: [...x.intents, { id: `i_${s.txHash.slice(2, 18)}`, chainId: net.chainId, batchContract: batch, batchId: id, epoch: built.a.epoch!.toString(), sourcePool: p.source.address, outputPool: built.a.destinationPool!, amountIn: (built.a.withdrawn - p.fee).toString(), output: secretsRecord(built.a.output!.secrets), refund: secretsRecord(built.a.refund!.secrets), exit: built.a.output!.exit, txHash: s.txHash, createdAt: Date.now() }] }));
        }}
      />
    );
  return (
    <div className="w-stack">
      <p className="w-fresh">Group swap: many people’s swaps are collected for a while and done together, so nobody can tell which trade was yours. Tokens only (not ETH). If the group swap doesn’t happen in time, anyone can trigger a refund and everyone gets their money back in the original pool.</p>
      {epoch ? (
        <RuledList dense>
          <Row label="Current round" value={`${epoch.current} · ends in ${Number((epoch.current + 1n) * epoch.length - nowS)} s`} />
          <Row label="Round length" value={`${epoch.length} s`} />
          <Row label="Refund opens" value={`${epoch.refundDelay} s after a round ends, if the swap didn’t happen`} />
        </RuledList>
      ) : null}
      {net.chainId === 31337 ? <Note k="Devnet">The test network has no exchange: you can join and refund a group swap here, but the swap itself fails.</Note> : null}
      <form
        className="w-stack"
        aria-label="Join the current batch"
        onSubmit={(e) => {
          e.preventDefault();
          setErr(null);
          try {
            if (!epoch) throw new Error('Epoch not read yet.');
            if (!note || !out || !parsed.raw) throw new Error('Choose a note, an output pool and an amount.');
            if (!isAddress(exitOwner)) throw new Error('Choose an exit owner address.');
            setBuilt({ a: buildBatchIntent({ net, note, amount: parsed.raw, outputPool: out, minAmountOut: parseUnits(minText || '0', out.decimals), epoch: epoch.current, poolFee: 500, exitOwner: getAddress(exitOwner) }), note });
          } catch (x) {
            setErr((x as Error).message);
          }
        }}
      >
        <NotePicker net={net} notes={c.notes} value={noteSel} onChange={setNoteSel} filter={(n) => n.asset !== NATIVE} />
        <Field label="Into pool">
          {(cc) => (
            <select {...cc} className="om-input" value={out?.address ?? ''} onChange={(e) => setOutPool(e.target.value)}>
              {outs.map((p) => (
                <option key={p.address} value={p.address}>
                  {p.label}
                </option>
              ))}
            </select>
          )}
        </Field>
        {src ? <AmountInput label={`Amount (${src.symbol})`} value={text} onChange={(t, p) => (setText(t), setParsed(p))} decimals={src.decimals} symbol={src.symbol} /> : null}
        <Field label={`Minimum received (${out?.symbol ?? ''})`}>{(cc) => <input {...cc} className="om-input om-data" inputMode="decimal" value={minText} onChange={(e) => setMinText(e.target.value)} />}</Field>
        <ExitOwnerField value={exitOwner} onChange={setExitOwner} account={v.account} />
        {err ? <Note k="Error" tone="warn">{err}</Note> : null}
        <div>
          <Button type="submit" variant="outline" arrow>
            Join epoch {epoch?.current.toString() ?? ''}
          </Button>
        </div>
      </form>
      <BatchIntents net={net} c={c} />
    </div>
  );
}

function BatchIntents({ net, c }: { net: ShieldedNetwork; c: VaultContents }) {
  const v = useView();
  const [phases, setPhases] = useState<Record<string, string>>({});
  const [refund, setRefund] = useState<{ id: string; built: Awaited<ReturnType<typeof openWrite>> } | null>(null);
  const list = c.intents.filter((i) => i.chainId === net.chainId);
  useEffect(() => {
    if (!list.length || !net.adapters.batch) return;
    const rc = readClient(net.chainId);
    void (async () => {
      const [len, delay, block] = await Promise.all([rc.client.readContract({ address: net.adapters.batch!, abi: BATCH_ABI, functionName: 'EPOCH_LENGTH' }), rc.client.readContract({ address: net.adapters.batch!, abi: BATCH_ABI, functionName: 'REFUND_DELAY' }), rc.client.getBlock()]);
      const out: Record<string, string> = {};
      for (const i of list) {
        const b = await rc.client.readContract({ address: i.batchContract as Address, abi: BATCH_ABI, functionName: 'batches', args: [i.batchId as Hex] });
        out[i.id] = batchPhase({ nowS: block.timestamp, epoch: BigInt(i.epoch), epochLength: len, refundDelay: delay, exists: b[0] !== NATIVE || b[7] > 0n, executed: b[6] });
      }
      setPhases(out);
    })().catch(() => undefined);
  }, [list.length, net]);
  if (!list.length) return null;
  if (refund && v.account)
    return (
      <WalletWrite net={net} built={refund.built} action="Refund a group swap that didn’t happen" from={getAddress(v.account)} recipient={`ShieldedBatchSwap ${net.adapters.batch}`} amount="0" chainLabel={chainLabelOf(net)} onClose={() => setRefund(null)} onSubmitted={() => setRefund(null)}>
        <Note k="Public">Anyone can trigger the refund. Whoever does pays the fee and is public, use an account that isn’t linked to your private money. (refundExpired)</Note>
      </WalletWrite>
    );
  return (
    <div className="w-stack">
      <p className="om-micro">Your group swaps</p>
      <RuledList dense>
        {list.map((i) => (
          <Row
            key={i.id}
            label={`Epoch ${i.epoch}`}
            value={`${fmt(i.amountIn, poolOf(net, i.sourcePool) ?? { decimals: 18, symbol: '' })} · ${phases[i.id] ?? 'reading…'}`}
            end={
              phases[i.id] === 'refundable' && v.account ? (
                <Button size="sm" variant="outline" onClick={async () => setRefund({ id: i.id, built: await openWrite(readClient(net.chainId), getAddress(v.account!), { chainId: net.chainId, to: i.batchContract as Address, data: encodeFunctionData({ abi: BATCH_ABI, functionName: 'refundExpired', args: [i.batchId as Hex] }), value: 0n }, 'privacy_withdraw', 'Refund expired batch', `refundExpired ${i.batchId.slice(0, 10)}`, v.env) })}>
                  Refund
                </Button>
              ) : undefined
            }
          />
        ))}
      </RuledList>
    </div>
  );
}

// ---- exit
function ExitTab({ net, c }: { net: ShieldedNetwork; c: VaultContents }) {
  const v = useView();
  const [step, setStep] = useState<{ note: PNote; built: Awaited<ReturnType<typeof openWrite>>; via: string } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const list = c.notes.filter((n) => n.chainId === net.chainId && n.status === 'unspent');
  if (!net.deployed) return <NotDeployed net={net} what="Exit" />;
  if (step && v.account) {
    const pool = poolOf(net, step.note.pool)!;
    return (
      <WalletWrite
        net={net}
        built={step.built}
        action={`Exit ${fmt(step.note.value, pool)} to my address`}
        from={getAddress(v.account)}
        recipient={step.via}
        amount={fmt(step.note.value, pool)}
        chainLabel={chainLabelOf(net)}
        balanceChange={[{ label: '− Private balance', value: fmt(step.note.value, pool) }, { label: '+ Wallet', value: fmt(step.note.value, pool) }]}
        onClose={() => setStep(null)}
        onSubmitted={async (h) => {
          const r = await readClient(net.chainId).client.waitForTransactionReceipt({ hash: h });
          if (r.status === 'success') await updateNotes((x) => ({ ...x, notes: x.notes.map((n) => (n.id === step.note.id ? { ...n, status: 'exited', spentBy: { txHash: h, action: step.built.tx.to.toLowerCase() === step.note.pool.toLowerCase() ? 'ragequit' : 'exit' } } : n)) }));
          setMsg(r.status === 'success' ? `Exited in ${shortHex(h, 8)}. Your account is now publicly linked to this money.` : 'The exit reverted. The note is unchanged.');
          setStep(null);
        }}
      >
        <Note k="Public">An emergency exit is public: it shows that this money and amount were yours. It works even if the pool never approves you (no ASP needed).</Note>
      </WalletWrite>
    );
  }
  return (
    <div className="w-stack">
      <p className="w-fresh">Your money always has an emergency exit, even if the pool never approves you. It sends the money back to a normal address, but that is public and shows it was yours. (Technically: the depositor’s ragequit for deposits, and the exit commitment, owner + salt, for money created by an action. Neither needs the ASP.)</p>
      {msg ? (
        <div data-testid="exit-msg">
          <Note k="Exit">{msg}</Note>
        </div>
      ) : null}
      {list.length ? (
        <RuledList>
          {list.map((n) => {
            const pool = poolOf(net, n.pool);
            const path = exitPathOf(n, c.notes);
            const owner = path.kind === 'exit_ragequit' ? path.owner : path.kind === 'ragequit' ? path.by : null;
            const mismatch = !!owner && !!v.account && owner.toLowerCase() !== v.account.toLowerCase();
            return (
              <Row
                key={n.id}
                label={`${n.origin.kind === 'action' ? `${n.origin.action} output` : n.origin.kind} · ${n.id.slice(2, 10)}`}
                value={`${pool ? fmt(n.value, pool) : n.value} · ${path.text}${mismatch ? ` Connect ${shortHex(owner!, 4)} to use it.` : ''}`}
                data={false}
                end={
                  (path.kind === 'exit_ragequit' || path.kind === 'ragequit') && v.account && !mismatch ? (
                    <Button
                      size="sm"
                      variant="outline"
                      data-testid={`exit-${n.id}`}
                      onClick={async () => {
                        const exit = path.kind === 'exit_ragequit' ? (n.exit ?? c.notes.find((x) => x.id === n.origin.parent)?.exit) : undefined;
                        // RT2-P-07: a ragequit proof made on the local prover; the note's secrets are not sent on chain.
                        const call = await buildRagequit(readClient(net.chainId), net, n, path.kind === 'exit_ragequit' ? { kind: 'exit_ragequit', adapter: getAddress(path.adapter), salt: exit!.salt as Hex } : { kind: 'ragequit', depositor: getAddress(path.by) });
                        const tx: BuiltTx = { chainId: net.chainId, to: call.to, data: call.data, value: 0n };
                        setStep({ note: n, built: await openWrite(readClient(net.chainId), getAddress(v.account!), tx, 'privacy_withdraw', 'Exit to my address', `${path.kind} ${n.id}`, v.env), via: path.kind === 'exit_ragequit' ? `Adapter ${path.adapter} (exitRagequit)` : `Pool ${n.pool} (ragequit)` });
                      }}
                    >
                      Exit to my address
                    </Button>
                  ) : undefined
                }
              />
            );
          })}
        </RuledList>
      ) : (
        <p className="w-fresh">No unspent notes on this network.</p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------------- section
const TABS = [
  { id: 'withdraw', label: 'Withdraw' },
  { id: 'swap', label: 'Swap' },
  { id: 'send', label: 'Send' },
  { id: 'receive', label: 'Receive' },
  { id: 'bridge', label: 'Bridge out' },
  { id: 'batch', label: 'Group swap' },
  { id: 'exit', label: 'Emergency exit' },
] as const;
export type ShieldedTab = (typeof TABS)[number]['id'];
const TAB_TITLES: Record<ShieldedTab, string> = { withdraw: 'Private withdrawal', swap: 'Private swap', send: 'Private send', receive: 'Receive codes', bridge: 'Bridge out privately', batch: 'Group swap', exit: 'Emergency exit' };

/** `#send=<destination>` (from the extension's "Send privately") pre-fills the send tab. Fragments never reach a server. */
function fragmentDestination(): string | undefined {
  const m = /[#&]send=([^&]+)/.exec(location.hash);
  if (!m) return undefined;
  try {
    const s = decodeURIComponent(m[1]!);
    return s.length <= 400 ? s : undefined;
  } catch {
    return undefined;
  }
}

function fragmentTab(): ShieldedTab | undefined {
  const m = /[#&]tab=([a-z]+)/.exec(location.hash);
  return TABS.find((t) => t.id === m?.[1])?.id;
}

export function ShieldedActions({ net }: { net: ShieldedNetwork }) {
  const st = useNotes();
  const initialTo = useMemo(fragmentDestination, []);
  const [tab, setTab] = useState<ShieldedTab>(() => (initialTo ? 'send' : (fragmentTab() ?? 'swap')));
  const c = st.status === 'unlocked' ? st.contents : null;
  return (
    <Tabs label="Private actions" items={TABS} value={tab} onChange={(t) => setTab(t as ShieldedTab)} numbered={false}>
      <div data-testid={`tab-${tab}`}>
        {!net.deployed ? (
          <NotDeployed net={net} what={TAB_TITLES[tab]} />
        ) : !c ? (
          <Note k="First">Unlock or create your locked backup file above.</Note>
        ) : tab === 'withdraw' ? (
          <WithdrawTab net={net} c={c} />
        ) : tab === 'swap' ? (
          <SwapTab net={net} c={c} />
        ) : tab === 'send' ? (
          <SendTab net={net} c={c} {...(initialTo ? { initialTo } : {})} />
        ) : tab === 'receive' ? (
          <ReceiveTab net={net} c={c} />
        ) : tab === 'bridge' ? (
          <BridgeTab net={net} c={c} />
        ) : tab === 'batch' ? (
          <BatchTab net={net} c={c} />
        ) : (
          <ExitTab net={net} c={c} />
        )}
      </div>
    </Tabs>
  );
}

export function ShieldedSections({ net }: { net: ShieldedNetwork }) {
  return (
    <>
      <Section n="04" title="Your private money" aside={<StateWord label={PRIVACY_ADDON_LIVE && net.deployed ? 'Live' : 'Coming soon'} />}>
        {net.deployed ? (
          <NotesVault net={net} />
        ) : (
          <div className="w-stack">
            <NotDeployed net={net} what="Privacy pools" />
            <p className="w-fresh">
              {LOCAL_ENDPOINTS_ALLOWED ? <>Switch to the Local devnet (test network) in <Link to="/settings#environment">Settings</Link> to try every flow end to end with test value. </> : null}Your locked file below also keeps the key that finds payments to your private address.
            </p>
            <NotesVault net={net} />
          </div>
        )}
      </Section>
      <Section n="05" title="Use your private money" id="shielded">
        <ShieldedActions net={net} />
      </Section>
    </>
  );
}
