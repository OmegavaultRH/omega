/**
 * The Omega Vault, run entirely from the extension (docs/key-lifecycle.md):
 *  - create: proofs of possession from this device key and from the 24 backup words (both in the worker), factory call.
 *    The words are the built-in wallet's own 24 words, or 24 new ones shown once and checked by typing 3 back. No kit
 *    file and no second passphrase (as in the web app). Both proofs are kept, so "Activate vault" works again later;
 *  - deposit: a plain transfer into the vault from your wallet;
 *  - withdraw: TRANSFER actions signed by this device key (plus the Omega fee action when charged);
 *  - devices: link another device (QR offer, pasted answer, ENROLL_DEVICE), remove one (REVOKE_DEVICE);
 *  - backup: "Make new backup words" (ROTATE_RECOVERY), or replace the kit of an older vault;
 *  - recovery: start with the 24 words (or the kit file of an older vault), cancel, finish.
 *
 * Every transaction is built and read back by @omega/security (vaultCore / vaultActions), the same code as the web app:
 * a single failed check stops it before a job exists. The device key signs in the worker (vault.signAction /
 * vault.signPossession), and so does the key made from the words (vault.signRecoveryPossession /
 * vault.signRecoveryRequest): typed structures only. Your Omega wallet only sends the transaction and pays the fee.
 */
import { useEffect, useMemo, useState, type ReactElement } from 'react';
import { Address, AmountInput, Button, Field, QR, Row, RuledList } from '@omega/design';
import { readErc20Balance, getNativeBalance } from '@omega/chain';
import {
  buildCancelRecoveryAction,
  buildRecoveryRequest,
  createRecoveryKit,
  mldsaKeygen,
  openContainer,
  PairingApprover,
  possessionDigest,
  ROLE_RECOVERY,
  signRecoveryRequest,
  signVaultDigest,
  verifyVaultDigest,
  wipe,
  type RecoveryRequest,
  type VaultAction,
} from '@omega/crypto';
import {
  allowsNoDelay,
  analyzeTransaction,
  buildCancelRecoveryTx,
  buildCreateVaultTx,
  buildEnrollDeviceTx,
  buildFinalizeRecoveryTx,
  buildInitiateRecoveryTx,
  buildNativeDepositTx,
  buildRevokeDeviceAction,
  buildRevokeDeviceTx,
  buildRotateRecoveryAction,
  buildRotateRecoveryTx,
  buildVaultTransferTx,
  checkCancelRecoveryTx,
  checkEnrollDeviceTx,
  checkFinalizeRecoveryTx,
  checkInitiateRecoveryTx,
  checkRevokeDeviceTx,
  checkRotateRecoveryTx,
  checkVaultTransferTx,
  delayText,
  deviceLogStart,
  fingerprint,
  logRanges,
  planVaultWithdraw,
  predictVault,
  randomHex32,
  readRecoveryState,
  readVaultDevices,
  recoveryDelaySeconds,
  resolveVaultCreation,
  revokeBlocker,
  vaultFactoriesFor,
  vaultFactoryFor,
  vaultStepFeeText,
  vaultWithdrawFee,
  RECOVERY_DELAY_PRESETS_DAYS,
  type VaultBuiltTx,
  type VaultCheck,
} from '@omega/security';
import type { Job } from '@omega/domain';
import { bytesToHex, encodeFunctionData, erc20Abi, getAddress, hexToBytes, isAddress, keccak256, parseAbiItem, type Hex } from 'viem';
import { useApp, useLive, shortErr } from '../lib/state.tsx';
import { rc, tokensFor, type TokenDef } from '../lib/chain.ts';
import { ClientError, newId, send } from '../lib/client.ts';
import { Maturity, Note, ScreenHeader, Section, fmt, useNav } from '../parts.tsx';
import { Cell, Group } from '../kit.tsx';
import type { VaultLinkView } from '../lib/types.ts';
import { Quiz, RevealWords, UnlockWallet } from './Wallet.tsx';

type Mode = 'home' | 'create' | 'add' | 'deposit' | 'withdraw' | 'link' | 'devices' | 'rotate' | 'words' | 'recover';
type Backup = 'kit' | 'words' | 'wallet';
type Domain = { chainId: number; vault: `0x${string}` };

const lc = (a: string) => a.toLowerCase() as `0x${string}`;
const toWire = (a: VaultAction) => ({ ...a, amount: a.amount.toString(), maxFee: a.maxFee.toString(), nonce: a.nonce.toString(), expiry: a.expiry.toString() });

/** Device-key signature of one action, in the worker. */
async function signAction(d: Domain, action: VaultAction): Promise<{ publicKey: Uint8Array; signature: Uint8Array }> {
  const r = await send<{ publicKey: Hex; signature: Hex }>('vault.signAction', { chainId: d.chainId, vault: getAddress(d.vault), action: toWire(action) });
  return { publicKey: hexToBytes(r.publicKey), signature: hexToBytes(r.signature) };
}
async function devicePossession(d: Domain, challengeHash: Hex): Promise<{ publicKey: Uint8Array; signature: Uint8Array; keyHash: Hex }> {
  const r = await send<{ publicKey: Hex; signature: Hex; keyHash: Hex }>('vault.signPossession', { chainId: d.chainId, vault: getAddress(d.vault), challengeHash });
  return { publicKey: hexToBytes(r.publicKey), signature: hexToBytes(r.signature), keyHash: r.keyHash };
}
/** Recovery-kit proof of possession (role RECOVERY), opened on this page for one signature and wiped. */
function kitPossession(kit: Uint8Array, passphrase: string, d: Domain, challengeHash: Hex): { publicKey: Uint8Array; signature: Uint8Array; keyHash: Hex } {
  const { seed, header } = openContainer(kit, passphrase, { role: ROLE_RECOVERY });
  let sk: Uint8Array | undefined;
  try {
    const kp = mldsaKeygen(seed);
    sk = kp.secretKey;
    const digest = hexToBytes(possessionDigest(d, 2, header.keyHash, challengeHash));
    const signature = signVaultDigest(sk, digest);
    if (!verifyVaultDigest(kp.publicKey, digest, signature)) throw new Error('local verification failed');
    return { publicKey: kp.publicKey, signature, keyHash: header.keyHash };
  } finally {
    wipe(seed, sk);
  }
}
/** Proof of possession (role RECOVERY) from the 24 words, in the worker: the wallet's own words or new, checked words. */
async function wordsPossession(d: Domain, challengeHash: Hex, source: 'wallet' | 'pending'): Promise<{ publicKey: Uint8Array; signature: Uint8Array; keyHash: Hex }> {
  const r = await send<{ publicKey: Hex; signature: Hex; keyHash: Hex }>('vault.signRecoveryPossession', { chainId: d.chainId, vault: getAddress(d.vault), challengeHash, source });
  return { publicKey: hexToBytes(r.publicKey), signature: hexToBytes(r.signature), keyHash: r.keyHash };
}
/** Recovery request signed with the 24 words, in the worker (it only signs for this browser's device key). */
async function wordsRecovery(d: Domain, recoveryKeyHash: Hex, request: RecoveryRequest, source: 'wallet' | { words: string }): Promise<{ publicKey: Uint8Array; signature: Uint8Array; keyHash: Hex; digest: Hex }> {
  const wire = { newDeviceKeyHash: request.newDeviceKeyHash, challengeHash: request.challengeHash, recoveryNonce: request.recoveryNonce.toString(), expiry: request.expiry.toString() };
  const r = await send<{ publicKey: Hex; signature: Hex; keyHash: Hex; digest: Hex }>('vault.signRecoveryRequest', { chainId: d.chainId, vault: getAddress(d.vault), recoveryKeyHash, request: wire, source });
  return { publicKey: hexToBytes(r.publicKey), signature: hexToBytes(r.signature), keyHash: r.keyHash, digest: r.digest };
}
const recoveryKeyOf = async (chainId: number, source: 'wallet' | 'pending' | { words: string }) => (await send<{ keyHash: Hex }>('vault.recoveryKey', { chainId, source })).keyHash.toLowerCase() as Hex;
const forgetWords = () => send('vault.words.clear', {}).catch(() => undefined);
const backupName = (b: Backup | undefined) => (b === 'wallet' ? 'your wallet’s 24 words' : b === 'words' ? 'your 24 backup words' : 'your recovery kit');

const VAULT_CREATED = parseAbiItem('event VaultCreated(address indexed vault, bytes32 indexed deviceKeyHash, bytes32 indexed recoveryKeyHash, uint64 recoveryDelay)');
/** The vault the words were made for, from the factories' VaultCreated events (newest first). Null when none. */
async function findVaultByRecoveryKey(chainId: number, hash: Hex): Promise<`0x${string}` | null> {
  const c = rc(chainId);
  const head = await c.client.getBlockNumber();
  for (const factory of vaultFactoriesFor(chainId, null)) {
    for (const [fromBlock, toBlock] of logRanges(deviceLogStart(chainId, factory, head), head).reverse()) {
      const logs = await c.client.getLogs({ address: getAddress(factory), event: VAULT_CREATED, args: { recoveryKeyHash: hash }, fromBlock, toBlock });
      const hit = logs.reverse().find((l) => l.args.recoveryKeyHash?.toLowerCase() === hash.toLowerCase() && l.args.vault);
      if (hit) return lc(hit.args.vault!);
    }
  }
  return null;
}

const kitError = (e: unknown) => (/passphrase|decrypt|auth|tag/i.test((e as Error).message) ? 'Wrong passphrase for the recovery kit, or not a recovery kit file.' : (e as Error).message);
const readFile = async (f: File) => new Uint8Array(await f.arrayBuffer());

/** Create a reviewed job for a vault transaction; refused when any read-back check failed. */
async function vaultJob(p: { kind: 'vault_action' | 'vault_deposit' | 'vault_withdraw'; from: string; tx: VaultBuiltTx; checks: VaultCheck[]; summary: string; assetId?: string; amount?: bigint; recipient?: string; display: Record<string, string> }): Promise<Job> {
  const bad = p.checks.filter((c) => !c.ok);
  if (bad.length) throw new Error(`Stopped by our checks: ${bad.map((c) => c.label).join('; ')}`);
  const from = getAddress(p.from);
  const a = analyzeTransaction({ from, to: p.tx.to, data: p.tx.data, value: p.tx.value }, { chainId: p.tx.chainId, now: Date.now(), intent: { kind: 'other', recipient: p.tx.to } });
  const clip = (s: string) => s.slice(0, 400);
  const display = Object.fromEntries(
    Object.entries({
      ...p.display,
      chain: `${p.tx.chainId === 4663 ? 'Robinhood Chain' : 'Chain'} · ${p.tx.chainId}`,
      checks: p.checks.map((c) => `${c.ok ? '✓' : '✗'} ${c.label}`).join(' · '),
      analysis: `${a.verdictText}: ${a.findings.map((f) => f.title).join('; ') || 'no findings'}`,
      feeNetwork: 'Network fee, paid by the wallet that sends it',
    }).map(([k, v]) => [k, clip(v)]),
  );
  const r = await send<{ job: Job }>('jobs.create', {
    kind: p.kind,
    idempotencyKey: newId(p.kind),
    material: { chainId: p.tx.chainId, from, to: getAddress(p.tx.to), assetId: p.assetId ?? `${p.tx.chainId}:native`, amountRaw: (p.amount ?? p.tx.value).toString(), valueRaw: p.tx.value.toString(), calldataHash: keccak256(p.tx.data), ...(p.recipient ? { recipient: getAddress(p.recipient) } : {}) },
    tx: { to: getAddress(p.tx.to), data: p.tx.data, value: p.tx.value.toString(), chainId: p.tx.chainId },
    summary: p.summary.slice(0, 200),
    display,
  });
  if (r.job.state !== 'review') await send('jobs.event', { jobId: r.job.id, event: { type: 'OPEN_REVIEW' } });
  return r.job;
}

/** One small busy/error runner shared by every form on this screen. */
function useRun() {
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const run = async (label: string, fn: (step: (s: string) => void) => Promise<void>) => {
    setErr(null);
    setBusy(label);
    try {
      await fn(setBusy);
    } catch (e) {
      setErr(e instanceof ClientError && e.code === 'locked' ? 'Your device key is locked. Unlock it above, then try again.' : shortErr(e));
    } finally {
      setBusy(null);
    }
  };
  return { busy, err, setErr, run };
}

function Status({ busy, err }: { busy: string | null; err: string | null }) {
  return (
    <>
      {busy ? <p className="x-loading" role="status">{busy}</p> : null}
      {err ? <Note tone="signal">{err}</Note> : null}
    </>
  );
}

function Pass({ label, value, onChange, testId }: { label: string; value: string; onChange: (v: string) => void; testId?: string }) {
  return <Field label={label}>{(p) => <input {...p} type="password" className="om-input" value={value} onChange={(e) => onChange(e.target.value)} autoComplete="off" spellCheck={false} data-testid={testId} />}</Field>;
}

function KitFile({ onFile, testId }: { onFile: (f: File | null) => void; testId?: string }) {
  return (
    <Field label="Recovery kit file (.omgk)">
      {(p) => <input {...p} type="file" accept=".omgk" className="om-input" onChange={(e) => onFile(e.target.files?.[0] ?? null)} data-testid={testId} />}
    </Field>
  );
}

/** Recovery wait picker. "None" only where the vault factory accepts it (vaultFactoryV2). */
function DelayPick({ days, onDays, noneAllowed, backup = 'your 24 words' }: { days: number; onDays: (n: number) => void; noneAllowed: boolean; backup?: string }) {
  return (
    <>
      <div className="x-slip" role="radiogroup" aria-label="Recovery wait">
        <span className="x-micro">Recovery waits</span>
        {RECOVERY_DELAY_PRESETS_DAYS.map((n) => (
          <button key={n} type="button" role="radio" aria-checked={days === n} className="x-seg" disabled={n === 0 && !noneAllowed} title={n === 0 && !noneAllowed ? 'Not available for this vault contract' : undefined} onClick={() => onDays(n)} data-testid={`vh-delay-${n}`}>
            {delayText(n * 86_400)}
          </button>
        ))}
      </div>
      {days === 0 ? (
        <Note tone="signal">No waiting time: anyone with {backup} can take the vault at once, and you can't stop it.</Note>
      ) : (
        <Note tone="dotted">If someone gets {backup}, they must wait this long, and any of your devices can cancel. If you lose every device, you wait this long too.</Note>
      )}
    </>
  );
}

/** New words: shown once (in the worker until used), written down, then 3 typed back and compared in the worker. */
function NewWords({ words, onChecked, testId }: { words: string[]; onChecked: () => void; testId: string }) {
  const [wrote, setWrote] = useState(false);
  const [check, setCheck] = useState(false);
  if (check) return <Quiz count={words.length} type="vault.words.check" onDone={onChecked} />;
  return (
    <div className="notranslate" translate="no" data-testid={testId}>
      <Note tone="signal">These 24 words are the only backup of your vault. Write them on paper, in order. No screenshots, no copy and paste.</Note>
      <RevealWords words={words} />
      <label className="x-check">
        <input type="checkbox" checked={wrote} onChange={(e) => setWrote(e.target.checked)} data-testid={`${testId}-wrote`} />
        <span>I wrote down all 24 words in order.</span>
      </label>
      <div className="x-actions">
        <Button variant="ink" arrow disabled={!wrote} onClick={() => setCheck(true)} data-testid={`${testId}-next`}>Next</Button>
      </div>
    </div>
  );
}

/** Device key unlock, inline (signing needs it unlocked). */
function DeviceUnlock() {
  const { snap } = useApp();
  const [pass, setPass] = useState('');
  const { busy, err, run } = useRun();
  if (snap!.lock !== 'locked') return null;
  return (
    <Section title="Unlock your device key">
      <Pass label="Device key passphrase" value={pass} onChange={setPass} testId="vh-unlock-pass" />
      <div className="x-actions">
        <Button variant="ink" disabled={!pass || !!busy} busy={!!busy} onClick={() => void run('Unlocking…', async () => { await send('vault.unlock', { passphrase: pass }); setPass(''); })} data-testid="vh-unlock">
          Unlock
        </Button>
      </div>
      <Status busy={busy} err={err} />
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- screen
export function VaultHome() {
  const { snap } = useApp();
  const nav = useNav();
  const s = snap!;
  const chainId = s.vault?.chainId ?? 4663;
  const links = (s.vaults ?? []).filter((v) => v.chainId === chainId);
  const [pick, setPick] = useState<string | null>(null);
  const link = links.find((v) => v.address === pick) ?? links[0];
  const [mode, setMode] = useState<Mode>('home');
  const back = () => setMode('home');
  const sender = s.profile.watch?.address;

  if (s.lock === 'no_key') {
    return (
      <div className="x-screen">
        <ScreenHeader title="Omega Vault" kicker={<Maturity feature="pq-vault" />} />
        <Note>First make this browser's device key: it is the post-quantum key that approves every move out of the vault.</Note>
        <div className="x-actions">
          <Button variant="ink" arrow onClick={() => nav.go('vault')} data-testid="vh-make-key">Make the device key</Button>
        </div>
      </div>
    );
  }

  const header = (title: string) => <ScreenHeader title={title} kicker={link ? `${link.label} · ${link.address.slice(0, 8)}…` : 'Omega Vault'} onBack={mode === 'home' ? undefined : back} />;
  const needSender = !sender ? <Note tone="dotted">Create or import your Omega wallet first: it sends vault transactions and pays the network fee. It never controls the vault.</Note> : null;

  let body: ReactElement;
  if (mode === 'create') body = <CreateVault chainId={chainId} sender={sender} onDone={back} />;
  else if (mode === 'add') body = <AddVault chainId={chainId} onDone={back} />;
  else if (mode === 'recover') body = <StartRecovery chainId={chainId} sender={sender} onDone={back} />;
  else if (!link) {
    body = (
      <>
        <Group title="Get a vault">
          <Cell icon="plus" title="Create your vault" sub="This device key plus your 24 backup words; your Omega wallet sends it" onClick={() => setMode('create')} testId="vh-create" />
          <Cell icon="link" title="I already have a vault" sub="Add one this device key belongs to" onClick={() => setMode('add')} testId="vh-add" />
          <Cell icon="phone" title="Link this browser to a vault" sub="Answer a QR code from your other device" onClick={() => nav.go('pair')} />
          <Cell icon="backup" title="Recover a vault" sub="Lost every device? Use your 24 words" onClick={() => setMode('recover')} testId="vh-recover" />
        </Group>
      </>
    );
  } else {
    const d: Domain = { chainId, vault: link.address };
    if (mode === 'deposit') body = <Deposit d={d} sender={sender} />;
    else if (mode === 'withdraw') body = <Withdraw d={d} sender={sender} keyHash={s.vault!.keyHash as Hex} />;
    else if (mode === 'link') body = <LinkDevice d={d} sender={sender} keyHash={s.vault!.keyHash as Hex} />;
    else if (mode === 'devices') body = <Devices d={d} sender={sender} keyHash={s.vault!.keyHash as Hex} />;
    else if (mode === 'rotate') body = <RotateKit d={d} sender={sender} keyHash={s.vault!.keyHash as Hex} />;
    else if (mode === 'words') body = <RotateWords link={link} sender={sender} keyHash={s.vault!.keyHash as Hex} />;
    else body = <Overview link={link} keyHash={s.vault!.keyHash as Hex} sender={sender} onMode={setMode} />;
  }

  return (
    <div className="x-screen">
      {header(mode === 'home' ? 'Omega Vault' : MODE_TITLE[mode])}
      {links.length > 1 && mode === 'home' ? (
        <div className="x-slip" role="radiogroup" aria-label="Which vault">
          {links.map((v) => (
            <button key={v.address} type="button" role="radio" aria-checked={v.address === link?.address} className="x-seg" onClick={() => setPick(v.address)}>
              {v.label}
            </button>
          ))}
        </div>
      ) : null}
      <DeviceUnlock />
      {mode !== 'home' && mode !== 'add' ? needSender : null}
      {body}
    </div>
  );
}

const MODE_TITLE: Record<Mode, string> = { home: 'Omega Vault', create: 'Create your vault', add: 'Add a vault', deposit: 'Put money in', withdraw: 'Take money out', link: 'Link another device', devices: 'Devices', rotate: 'Replace the recovery kit', words: 'New backup words', recover: 'Recover a vault' };

// ---------------------------------------------------------------------------------------------------- overview
function Overview({ link, keyHash, sender, onMode }: { link: VaultLinkView; keyHash: Hex; sender: string | undefined; onMode: (m: Mode) => void }) {
  const nav = useNav();
  const { snap } = useApp();
  const d: Domain = { chainId: link.chainId, vault: link.address };
  const [st, refetch] = useLive(`vh:${d.chainId}:${d.vault}`, async () => {
    const c = rc(d.chainId);
    const r = await readRecoveryState(c, d.vault, vaultFactoriesFor(d.chainId, null));
    if (!r) {
      // Not on chain yet: a creation this device sent may still be on its way.
      if (link.create) {
        const outcome = await resolveVaultCreation(c, { factory: link.create.factory as Hex, predicted: d.vault, deviceKeyHash: keyHash, recoveryKeyHash: link.create.recoveryKeyHash as Hex });
        return { exists: false as const, outcome };
      }
      return { exists: false as const, outcome: 'not_created' as const };
    }
    const active = await c.client.readContract({ address: getAddress(d.vault), abi: [{ type: 'function', name: 'isDeviceActive', stateMutability: 'view', inputs: [{ type: 'bytes32' }], outputs: [{ type: 'bool' }] }] as const, functionName: 'isDeviceActive', args: [keyHash] });
    const bal = await Promise.all(
      tokensFor(d.chainId).map(async (t) => ({ t, raw: t.address === 'native' ? (await getNativeBalance(c, d.vault)).raw : (await readErc20Balance(c, t.address, d.vault)).raw })),
    );
    return { exists: true as const, st: r, active, bal };
  }, 30_000);
  const pending = link.create?.jobId ? snap!.jobs.find((j) => j.job.id === link.create!.jobId) : undefined;
  const { busy, err, run } = useRun();
  const activate = () =>
    run('Preparing the activation…', async (step) => {
      if (!sender) throw new Error('Create or import your Omega wallet first.');
      if (!link.create?.proofs) throw new Error('This vault was set up without its signed proofs. Create a new vault instead.');
      const job = await activationJob({ chainId: link.chainId, sender, label: link.label, predicted: link.address, deviceKeyHash: keyHash, create: link.create as ActivationInput['create'], backup: link.backup }, step);
      await send('vaults.save', { chainId: link.chainId, address: link.address, label: link.label, origin: link.origin, create: { ...link.create, jobId: job.id } });
      nav.go({ name: 'job', param: job.id });
    });

  if (st.status !== 'ok') return st.status === 'error' ? <Note tone="signal">Couldn't read the vault: {st.error} <button type="button" className="om-linkbtn" onClick={refetch}>Try again</button></Note> : <p className="x-loading">Reading the vault…</p>;
  const v = st.data;
  if (!v.exists) {
    const dead = !pending || ['failed', 'dropped', 'rejected', 'replaced'].includes(pending.job.state);
    const canActivate = !!link.create?.proofs && v.outcome === 'not_created' && dead;
    return (
      <Section title="Not on the network yet">
        <Note tone="dotted">
          {pending && !dead ? `The creation is ${pending.job.state}. It shows here once the network has it.` : link.origin === 'linked' ? 'This address has no vault yet, or the network has not caught up.' : canActivate ? 'Your vault is set up on this device and signed. Activate it when your Omega wallet has ETH for the network fee.' : 'No vault at this address yet.'}
        </Note>
        {canActivate ? <Button variant="ink" arrow disabled={!sender || !!busy} busy={!!busy} onClick={() => void activate()} data-testid="vh-activate">Activate vault</Button> : null}
        {pending ? <Button variant="outline" onClick={() => nav.go({ name: 'job', param: pending.job.id })}>Open the creation</Button> : null}
        <Status busy={busy} err={err} />
        <Button variant="quiet" onClick={() => void send('vaults.remove', { chainId: link.chainId, address: getAddress(link.address) })}>Remove from this list</Button>
      </Section>
    );
  }
  const r = v.st;
  const waiting = r.pending.executeAfter !== 0n;
  return (
    <>
      <Section title="In the vault" aside={<button type="button" className="om-linkbtn" onClick={refetch}>Refresh</button>}>
        <Address address={getAddress(link.address)} label="Vault address" full />
        <RuledList dense>
          {v.bal.map((b) => <Row key={b.t.id} label={b.t.symbol} value={`${fmt(b.raw, b.t.decimals, 8)} ${b.t.symbol}`} />)}
          <Row label="This device key" value={v.active ? 'Active: it approves moves' : 'Not active in this vault'} data={false} />
          <Row label="Devices" value={`${r.activeDeviceCount} active`} data={false} />
          <Row label="Recovery wait" value={delayText(r.recoveryDelay)} data={false} />
          <Row label="Backup" value={link.backup === 'wallet' ? 'Your wallet’s 24 words' : link.backup === 'words' ? '24 backup words' : link.backup === 'kit' ? 'Recovery kit file' : 'Recovery kit or 24 words'} data={false} />
        </RuledList>
      </Section>
      {waiting ? <RecoveryPending d={d} sender={sender} keyHash={keyHash} active={v.active} onChange={refetch} /> : null}
      {!v.active ? <Note tone="signal">This browser's key cannot approve anything in this vault{link.origin === 'linked' ? ' yet: approve the link on your other device first' : ''}.</Note> : null}
      <Group title="Do">
        <Cell icon="receive" title="Put money in" sub="From your Omega wallet" onClick={() => onMode('deposit')} testId="vh-deposit" />
        <Cell icon="send" title="Take money out" sub="Approved by this device key" onClick={() => onMode('withdraw')} disabled={!v.active} testId="vh-withdraw" />
        <Cell icon="phone" title="Link another device" sub="Show a code, paste its answer, approve" onClick={() => onMode('link')} disabled={!v.active} testId="vh-link" />
        <Cell icon="x" title="Devices" sub="See them all, remove a lost one" onClick={() => onMode('devices')} testId="vh-devices" />
        <Cell icon="backup" title="Make new backup words" sub="24 new words; the old backup stops working" onClick={() => onMode('words')} disabled={!v.active} testId="vh-new-words" />
        {link.backup === 'words' || link.backup === 'wallet' ? null : <Cell icon="backup" title="Replace the recovery kit" sub="For a vault backed up by a kit file" onClick={() => onMode('rotate')} disabled={!v.active} testId="vh-rotate" />}
      </Group>
    </>
  );
}

// ---------------------------------------------------------------------------------------------------- create
type ActivationInput = {
  chainId: number;
  sender: string;
  label: string;
  predicted: `0x${string}`;
  deviceKeyHash: Hex;
  create: { factory: string; recoveryKeyHash: string; recoveryDelay: string; userSalt: string; challengeHash: string; proofs: { device: { publicKey: Hex; signature: Hex }; recovery: { publicKey: Hex; signature: Hex } } };
  backup: Backup | undefined;
};

/**
 * The createVault job from the set-up kept on this device (public: inputs and both signed proofs). Read back before a
 * job exists: right factory, no money, this browser's device key, the backup's recovery key, the address shown, and a
 * test run against the live factory.
 */
async function activationJob(i: ActivationInput, step: (s: string) => void): Promise<Job> {
  const c = i.create;
  const factory = lc(c.factory);
  const device = { publicKey: hexToBytes(c.proofs.device.publicKey), signature: hexToBytes(c.proofs.device.signature) };
  const recovery = { publicKey: hexToBytes(c.proofs.recovery.publicKey), signature: hexToBytes(c.proofs.recovery.signature) };
  const delay = BigInt(c.recoveryDelay);
  const tx = buildCreateVaultTx({ factory, chainId: i.chainId, device, recovery, challengeHash: c.challengeHash as Hex, recoveryDelay: delay, userSalt: c.userSalt as Hex });
  step('Test-running the creation…');
  const predicted = await predictVault(rc(i.chainId), factory, i.deviceKeyHash, c.recoveryKeyHash as Hex, delay, c.userSalt as Hex);
  await rc(i.chainId).client.call({ account: getAddress(i.sender), to: getAddress(tx.to), data: tx.data }).catch((e) => {
    throw new Error(`The factory would refuse this creation (${shortErr(e)}).`);
  });
  const checks: VaultCheck[] = [
    { label: 'Calls the Omega vault factory', ok: tx.to === factory, detail: tx.to },
    { label: 'Sends no money', ok: tx.value === 0n, detail: `${tx.value} wei` },
    { label: 'Device key is this browser’s key', ok: keccak256(device.publicKey).toLowerCase() === i.deviceKeyHash.toLowerCase(), detail: fingerprint(i.deviceKeyHash) },
    { label: `Recovery key comes from ${backupName(i.backup)}`, ok: keccak256(recovery.publicKey).toLowerCase() === c.recoveryKeyHash.toLowerCase(), detail: fingerprint(c.recoveryKeyHash) },
    { label: 'Creates the vault at the address shown', ok: predicted === lc(i.predicted), detail: predicted },
  ];
  return vaultJob({
    kind: 'vault_action',
    from: i.sender,
    tx,
    checks,
    recipient: i.predicted,
    summary: `Create ${i.label.trim() || 'vault'} → ${i.predicted.slice(0, 10)}…`,
    display: {
      amount: 'No money moves',
      balanceChange: 'Network fee only',
      permissions: `Device key ${fingerprint(i.deviceKeyHash)} (this browser) controls the vault; ${backupName(i.backup)} (${fingerprint(c.recoveryKeyHash)}) can bring it back, recovery wait: ${delayText(delay)}`,
      feeProvider: 'Not applicable',
      feeOmega: 'None for creating a vault',
      route: `OmegaVaultFactory ${getAddress(factory)} · createVault → ${getAddress(i.predicted)}`,
    },
  });
}

function CreateVault({ chainId, sender, onDone }: { chainId: number; sender: string | undefined; onDone: () => void }) {
  const { snap } = useApp();
  const nav = useNav();
  const s = snap!;
  const factory = vaultFactoryFor(chainId, null);
  const noneOk = allowsNoDelay(factory);
  const walletHasWords = !!s.wallet?.hasMnemonic;
  const [days, setDays] = useState<number>(7);
  const [label, setLabel] = useState('My vault');
  // Owner 2026-12-17 (web): one phrase for wallet and vault. The built-in wallet's own 24 words back up the vault;
  // otherwise 24 new words are shown and checked. No kit file, no second passphrase.
  const [source, setSource] = useState<'wallet' | 'pending'>(walletHasWords ? 'wallet' : 'pending');
  const [step, setStep] = useState<'form' | 'words' | 'sign'>('form');
  const [words, setWords] = useState<string[] | null>(null);
  const { busy, err, setErr, run } = useRun();
  // New words not used are forgotten in the worker when this screen goes away.
  useEffect(
    () => () => {
      setWords(null);
      void forgetWords();
    },
    [],
  );
  if (!factory) return <Note tone="signal">The vault factory is not deployed on this network.</Note>;
  const lbl = label.trim() || 'My vault';
  const create = (src: 'wallet' | 'pending') =>
    run('Reading your backup words…', async (step) => {
      if (!sender) throw new Error('Create or import your Omega wallet first.');
      const delay = recoveryDelaySeconds(days);
      if (delay === 0n && !noneOk) throw new Error('This vault contract needs a recovery wait of at least 2 days.');
      const recoveryKeyHash = await recoveryKeyOf(chainId, src);
      const userSalt = randomHex32();
      const challengeHash = randomHex32();
      const deviceKeyHash = s.vault!.keyHash as Hex;
      step('Working out the vault address…');
      const predicted = await predictVault(rc(chainId), factory, deviceKeyHash, recoveryKeyHash, delay, userSalt);
      const d: Domain = { chainId, vault: predicted };
      step('Proving this device holds its key…');
      const dev = await devicePossession(d, challengeHash);
      step('Signing the vault set-up with your backup words…');
      const rec = await wordsPossession(d, challengeHash, src);
      if (rec.keyHash.toLowerCase() !== recoveryKeyHash) throw new Error('The backup key changed while signing. Nothing was saved.');
      const create = {
        factory: lc(factory),
        recoveryKeyHash,
        recoveryDelay: delay.toString(),
        userSalt: userSalt.toLowerCase(),
        challengeHash: challengeHash.toLowerCase(),
        proofs: { device: { publicKey: bytesToHex(dev.publicKey), signature: bytesToHex(dev.signature) }, recovery: { publicKey: bytesToHex(rec.publicKey), signature: bytesToHex(rec.signature) } },
      };
      const backup: Backup = src === 'wallet' ? 'wallet' : 'words';
      const job = await activationJob({ chainId, sender, label: lbl, predicted, deviceKeyHash, create, backup }, step);
      // Both proofs are kept (public data): if this transaction is never sent, "Activate vault" makes it again.
      await send('vaults.save', { chainId, address: predicted, label: lbl, origin: 'created', backup, create: { ...create, jobId: job.id } });
      await forgetWords();
      nav.go({ name: 'job', param: job.id });
      onDone();
    });
  const next = () => {
    setErr(null);
    if (source === 'wallet') return void create('wallet');
    void run('Making 24 new words…', async () => {
      const r = await send<{ words: string[] }>('vault.words.new', {});
      setWords(r.words);
      setStep('words');
    });
  };
  if (step === 'words' && words)
    return (
      <Section title="Your 24 backup words">
        <NewWords
          words={words}
          testId="vh-create-words"
          onChecked={() => {
            setWords(null);
            setStep('sign');
          }}
        />
      </Section>
    );
  if (step === 'sign')
    return (
      <Section title="Words checked">
        <Note>Your 24 words are checked. Now this browser's key and your words sign the vault set-up. Nothing is sent until you approve it.</Note>
        <div className="x-actions">
          <Button variant="ink" arrow disabled={!!busy || s.lock !== 'unlocked' || !sender} busy={!!busy} onClick={() => void create('pending')} data-testid="vh-create-go">Review creation</Button>
        </div>
        <Status busy={busy} err={err} />
      </Section>
    );
  const walletLocked = source === 'wallet' && !!s.wallet?.locked;
  return (
    <Section title="Create your vault">
      <Field label="Name (only on this device)">{(p) => <input {...p} className="om-input" value={label} maxLength={40} onChange={(e) => setLabel(e.target.value)} />}</Field>
      <DelayPick days={days} onDays={setDays} noneAllowed={noneOk} />
      {walletHasWords ? (
        <div className="x-slip" role="radiogroup" aria-label="Backup">
          <span className="x-micro">Backup</span>
          <button type="button" role="radio" aria-checked={source === 'wallet'} className="x-seg" onClick={() => setSource('wallet')} data-testid="vh-create-src-wallet">My wallet's words</button>
          <button type="button" role="radio" aria-checked={source === 'pending'} className="x-seg" onClick={() => setSource('pending')} data-testid="vh-create-src-new">New words</button>
        </div>
      ) : null}
      <Note tone="dotted">
        {source === 'wallet'
          ? 'Your Omega wallet’s 24 words also bring back this vault. Nothing new to write down, and no file. Keep the words safe: they open both.'
          : 'You get 24 new words to write down. They are the only way back if you lose every device. No file, no second passphrase.'}
      </Note>
      {walletLocked ? <UnlockWallet compact /> : null}
      <div className="x-actions">
        <Button variant="ink" arrow disabled={!!busy || walletLocked || s.lock !== 'unlocked' || !sender} busy={!!busy} onClick={next} data-testid="vh-create-next">
          {source === 'wallet' ? 'Review creation' : 'Show my new words'}
        </Button>
      </div>
      <Status busy={busy} err={err} />
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- add existing
function AddVault({ chainId, onDone }: { chainId: number; onDone: () => void }) {
  const { snap } = useApp();
  const [addr, setAddr] = useState('');
  const [label, setLabel] = useState('My vault');
  const { busy, err, run } = useRun();
  const add = () =>
    run('Checking the vault…', async () => {
      if (!isAddress(addr.trim())) throw new Error('Type the vault address (0x and 40 characters).');
      const vault = lc(addr.trim());
      const st = await readRecoveryState(rc(chainId), vault, vaultFactoriesFor(chainId, null));
      if (!st) throw new Error('There is no contract at this address on this network.');
      if (!st.isOmegaVault) throw new Error('This address is not an Omega vault.');
      await send('vaults.save', { chainId, address: vault, label: label.trim() || 'My vault', origin: 'added' });
      onDone();
    });
  return (
    <Section title="Add a vault">
      <Field label="Vault address">{(p) => <input {...p} className="om-input om-data" value={addr} onChange={(e) => setAddr(e.target.value)} placeholder="0x" spellCheck={false} data-testid="vh-add-address" />}</Field>
      <Field label="Name (only on this device)">{(p) => <input {...p} className="om-input" value={label} maxLength={40} onChange={(e) => setLabel(e.target.value)} />}</Field>
      <Note tone="dotted">Only public data is kept. If this browser's key ({snap!.vault ? fingerprint(snap!.vault.keyHash) : 'none yet'}) is not a device of the vault, you can look but not approve.</Note>
      <div className="x-actions">
        <Button variant="ink" disabled={!!busy || !addr} busy={!!busy} onClick={() => void add()} data-testid="vh-add-go">Add</Button>
      </div>
      <Status busy={busy} err={err} />
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- deposit
function Deposit({ d, sender }: { d: Domain; sender: string | undefined }) {
  const nav = useNav();
  const assets = tokensFor(d.chainId);
  const [id, setId] = useState(assets[0]?.id ?? '');
  const t = assets.find((x) => x.id === id) ?? assets[0]!;
  const [text, setText] = useState('');
  const [raw, setRaw] = useState<bigint | null>(null);
  const { busy, err, run } = useRun();
  const go = () =>
    run('Preparing…', async () => {
      if (!sender || !raw) return;
      const native = t.address === 'native';
      const tx: VaultBuiltTx = native ? buildNativeDepositTx(d.chainId, d.vault, raw) : { chainId: d.chainId, to: lc(t.address), data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [getAddress(d.vault), raw] }), value: 0n };
      const checks: VaultCheck[] = native
        ? [{ label: 'Goes to your vault', ok: tx.to === d.vault, detail: tx.to }, { label: 'Exactly the amount shown', ok: tx.value === raw, detail: `${tx.value} wei` }]
        : [{ label: `Calls the ${t.symbol} token`, ok: tx.to === lc(t.address), detail: tx.to }, { label: 'Sends no ETH', ok: tx.value === 0n, detail: '0' }];
      const job = await vaultJob({
        kind: 'vault_deposit',
        from: sender,
        tx,
        checks,
        assetId: `${d.chainId}:${native ? 'native' : t.address.toLowerCase()}`,
        amount: raw,
        recipient: d.vault,
        summary: `Put ${fmt(raw, t.decimals)} ${t.symbol} into your vault`,
        display: { amount: `${fmt(raw, t.decimals, 8)} ${t.symbol}`, balanceChange: `−${fmt(raw, t.decimals, 8)} ${t.symbol} from your wallet; + the same in your vault`, permissions: 'None requested', feeProvider: 'Not applicable', feeOmega: 'None (putting money into your vault has no Omega fee)', route: `${native ? 'Plain transfer' : `${t.symbol}.transfer`} to your vault ${getAddress(d.vault)}` },
      });
      nav.go({ name: 'job', param: job.id });
    });
  return (
    <Section title="Put money in">
      <AssetPick assets={assets} value={t} onPick={(x) => { setId(x.id); setText(''); setRaw(null); }} />
      <AmountInput key={t.id} value={text} onChange={(v, p) => { setText(v); setRaw(p.error ? null : p.raw); }} decimals={t.decimals} symbol={t.symbol} isNativeGasAsset={t.address === 'native'} gasReserve={t.address === 'native' ? 200_000_000_000_000n : 0n} />
      <div className="x-actions">
        <Button variant="ink" arrow disabled={!raw || !sender || !!busy} busy={!!busy} onClick={() => void go()} data-testid="vh-deposit-go">Review deposit</Button>
      </div>
      <Status busy={busy} err={err} />
    </Section>
  );
}

function AssetPick({ assets, value, onPick }: { assets: TokenDef[]; value: TokenDef; onPick: (t: TokenDef) => void }) {
  return assets.length > 1 ? (
    <div className="x-slip" role="radiogroup" aria-label="Asset">
      {assets.map((t) => (
        <button key={t.id} type="button" role="radio" aria-checked={t.id === value.id} className="x-seg" onClick={() => onPick(t)}>{t.symbol}</button>
      ))}
    </div>
  ) : null;
}

// ---------------------------------------------------------------------------------------------------- withdraw
function Withdraw({ d, sender, keyHash }: { d: Domain; sender: string | undefined; keyHash: Hex }) {
  const nav = useNav();
  const assets = tokensFor(d.chainId);
  const [id, setId] = useState(assets[0]?.id ?? '');
  const t = assets.find((x) => x.id === id) ?? assets[0]!;
  const [text, setText] = useState('');
  const [raw, setRaw] = useState<bigint | null>(null);
  const [to, setTo] = useState(sender ?? '');
  const [note, setNote] = useState<string | null>(null);
  const { busy, err, run } = useRun();
  const validTo = isAddress(to.trim(), { strict: false });
  const go = () =>
    run('Reading the vault…', async (step) => {
      if (!sender || !raw || !validTo) return;
      const c = rc(d.chainId);
      const st = await readRecoveryState(c, d.vault);
      if (!st) throw new Error('The vault was not found on this network.');
      const fee = await vaultWithdrawFee(c);
      const asset = t.address === 'native' ? null : lc(t.address);
      const recipient = lc(to.trim());
      const plan = planVaultWithdraw({ chainId: d.chainId, deviceKeyHash: keyHash, asset, amount: raw, recipient, nonce: st.nonce, expiry: st.chainNow + 900n }, fee, (v) => `${fmt(v, t.decimals, 8)} ${t.symbol}`);
      const held = t.address === 'native' ? (await getNativeBalance(c, d.vault)).raw : (await readErc20Balance(c, t.address, d.vault)).raw;
      const total = plan.actions.reduce((x, a) => x + a.amount, 0n);
      if (held < total) throw new Error(`The vault holds ${fmt(held, t.decimals, 8)} ${t.symbol}; this needs ${fmt(total, t.decimals, 8)} ${t.symbol}${plan.actions.length > 1 ? ' including the Omega fee' : ''}.`);
      const jobs: Job[] = [];
      for (const [i, action] of plan.actions.entries()) {
        step(plan.actions.length > 1 ? `Signing ${i + 1} of ${plan.actions.length} with this device key…` : 'Signing with this device key…');
        const proof = await signAction(d, action);
        const tx = buildVaultTransferTx(d.chainId, d.vault, action, proof);
        const checks = checkVaultTransferTx(tx, d.vault, { amount: action.amount, recipient: action.recipient as `0x${string}`, nonce: action.nonce, asset });
        const isFee = i > 0;
        jobs.push(
          await vaultJob({
            kind: 'vault_withdraw',
            from: sender,
            tx,
            checks,
            assetId: `${d.chainId}:${asset ?? 'native'}`,
            amount: action.amount,
            recipient: action.recipient,
            summary: isFee ? `Omega fee ${fmt(action.amount, t.decimals)} ${t.symbol} from your vault (send after the withdrawal)` : `Take ${fmt(action.amount, t.decimals)} ${t.symbol} out of your vault`,
            display: {
              amount: `${fmt(action.amount, t.decimals, 8)} ${t.symbol}`,
              balanceChange: isFee ? `−${fmt(action.amount, t.decimals, 8)} ${t.symbol} from the vault to Omega's fee address` : `−${fmt(action.amount, t.decimals, 8)} ${t.symbol} from the vault; + the same to ${getAddress(recipient)}`,
              permissions: `Signed by this device key ${fingerprint(keyHash)} for vault nonce ${action.nonce}`,
              feeProvider: 'Not applicable',
              feeOmega: plan.omegaFee.text,
              route: `${plan.lines.map((l) => `${l.label}: ${l.value}`).join(' · ')}${isFee ? ' · Send this one only after the withdrawal is confirmed (it uses the next vault nonce).' : ''}`,
            },
          }),
        );
      }
      if (jobs.length > 1) setNote('Two signed steps: the withdrawal, then the Omega fee. Send the fee step after the withdrawal is confirmed; it is waiting in Activity.');
      nav.go({ name: 'job', param: jobs[0]!.id });
    });
  return (
    <Section title="Take money out">
      <AssetPick assets={assets} value={t} onPick={(x) => { setId(x.id); setText(''); setRaw(null); }} />
      <AmountInput key={t.id} value={text} onChange={(v, p) => { setText(v); setRaw(p.error ? null : p.raw); }} decimals={t.decimals} symbol={t.symbol} />
      <Field label="To" hint="Your own wallet by default. Check the first and last characters." error={to && !validTo ? 'Not a valid address' : undefined}>
        {(p) => <input {...p} className="om-input om-data" value={to} onChange={(e) => setTo(e.target.value)} spellCheck={false} data-testid="vh-withdraw-to" />}
      </Field>
      {validTo ? <Address address={getAddress(to.trim())} label="Goes to" full copy={false} /> : null}
      <div className="x-actions">
        <Button variant="ink" arrow disabled={!raw || !validTo || !sender || !!busy} busy={!!busy} onClick={() => void go()} data-testid="vh-withdraw-go">Sign and review</Button>
      </div>
      {note ? <Note tone="dotted">{note}</Note> : null}
      <Status busy={busy} err={err} />
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- link a device (device A)
function LinkDevice({ d, sender, keyHash }: { d: Domain; sender: string | undefined; keyHash: Hex }) {
  const nav = useNav();
  const approver = useMemo(() => new PairingApprover({ chainId: d.chainId, vault: d.vault, approverKeyHash: keyHash }), [d.chainId, d.vault, keyHash]);
  const nowS = () => BigInt(Math.floor(Date.now() / 1000));
  const [offer, setOffer] = useState<string | null>(null);
  const [answer, setAnswer] = useState('');
  const [verified, setVerified] = useState<ReturnType<PairingApprover['addText']> | null>(null);
  const [code, setCode] = useState('');
  const { busy, err, setErr, run } = useRun();
  const approve = () =>
    run('Reading the vault…', async (step) => {
      if (!sender || !verified) return;
      if (code.replace(/\s/g, '') !== verified.sas.replace(/\s/g, '')) throw new Error('The code you typed is not the code computed here. Do not approve.');
      const st = await readRecoveryState(rc(d.chainId), d.vault);
      if (!st) throw new Error('The vault was not found on this network.');
      const action = approver.approve({ sasConfirmed: true, typedCode: code, nonce: st.nonce, nowSeconds: nowS() });
      step('Signing the approval with this device key…');
      const proof = await signAction(d, action);
      const tx = buildEnrollDeviceTx(d.chainId, d.vault, action, proof, { publicKey: verified.response.publicKey, possessionSignature: verified.response.possessionSignature });
      const job = await vaultJob({
        kind: 'vault_action',
        from: sender,
        tx,
        checks: checkEnrollDeviceTx(tx, d.vault, { newKeyHash: verified.newDeviceKeyHash, challengeHash: verified.challengeHash, nonce: st.nonce, approverKeyHash: keyHash }),
        recipient: d.vault,
        summary: `Add device “${verified.label}” to your vault`,
        display: { amount: 'No money moves', balanceChange: 'Network fee only', permissions: `New device “${verified.label}” (key ${verified.fingerprint}) can approve moves from this vault. Code compared on both screens: ${verified.sas}`, feeProvider: 'Not applicable', feeOmega: vaultStepFeeText('enroll'), route: `ENROLL_DEVICE ${fingerprint(verified.newDeviceKeyHash)} on ${getAddress(d.vault)}` },
      });
      nav.go({ name: 'job', param: job.id });
    });
  return (
    <Section title="Link another device">
      {!offer ? (
        <>
          <Note>Open Omega on the new device and choose to link it to a vault. Then show it this code.</Note>
          <Button variant="ink" onClick={() => setOffer(approver.start(nowS()).qr)} data-testid="vh-link-start">Show the code</Button>
        </>
      ) : !verified ? (
        <>
          <QR value={offer} caption="Scan with the new device" size={196} />
          <Field label="Or copy this code to the new device">{(p) => <textarea {...p} className="om-input om-data" rows={3} readOnly value={offer} />}</Field>
          <Field label="Paste the new device's answer" hint="The new device shows “Copy answer” under its moving code.">
            {(p) => <textarea {...p} className="om-input om-data" rows={4} value={answer} onChange={(e) => setAnswer(e.target.value)} spellCheck={false} data-testid="vh-link-answer" />}
          </Field>
          <Button variant="ink" disabled={!answer.trim()} onClick={() => { setErr(null); try { setVerified(approver.addText(answer, nowS())); } catch (e) { setErr((e as Error).message); } }} data-testid="vh-link-check">Check the answer</Button>
        </>
      ) : (
        <>
          <RuledList dense>
            <Row label="New device" value={verified.label} data={false} />
            <Row label="Its key" value={verified.fingerprint} />
          </RuledList>
          <Field label="Type the 6-digit code the new device shows" hint="It must match on both screens. If it doesn't, stop: someone else may be answering.">
            {(p) => <input {...p} className="om-input om-data" inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} data-testid="vh-link-code" />}
          </Field>
          <Button variant="ink" arrow disabled={!code.trim() || !sender || !!busy} busy={!!busy} onClick={() => void approve()} data-testid="vh-link-approve">Sign and review</Button>
        </>
      )}
      <Status busy={busy} err={err} />
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- devices (revoke)
function Devices({ d, sender, keyHash }: { d: Domain; sender: string | undefined; keyHash: Hex }) {
  const nav = useNav();
  const me = keyHash.toLowerCase();
  const [q, refetch] = useLive(`vhdev:${d.chainId}:${d.vault}`, async () => {
    const c = rc(d.chainId);
    return readVaultDevices(c, d.vault, deviceLogStart(d.chainId, vaultFactoryFor(d.chainId, null), await c.client.getBlockNumber()));
  });
  const { busy, err, run } = useRun();
  const revoke = (target: Hex) =>
    run('Checking the vault…', async (step) => {
      if (!sender) return;
      const c = rc(d.chainId);
      const fresh = await readVaultDevices(c, d.vault, deviceLogStart(d.chainId, vaultFactoryFor(d.chainId, null), await c.client.getBlockNumber()));
      const t = fresh.devices.find((x) => x.keyHash === target);
      const blocked = revokeBlocker(t, fresh.activeDeviceCount, !!fresh.devices.find((x) => x.keyHash === me && x.status === 'active'));
      if (blocked) throw new Error(blocked);
      step('Signing the removal with this device key…');
      const action = buildRevokeDeviceAction({ deviceKeyHash: keyHash, revokeKeyHash: target, nonce: fresh.nonce, expiry: fresh.chainNow + 900n });
      const proof = await signAction(d, action);
      const tx = buildRevokeDeviceTx(d.chainId, d.vault, action, proof);
      const self = target === me;
      const job = await vaultJob({
        kind: 'vault_action',
        from: sender,
        tx,
        checks: checkRevokeDeviceTx(tx, d.vault, { revokeKeyHash: target, nonce: fresh.nonce, signerKeyHash: keyHash, activeDeviceCount: fresh.activeDeviceCount }),
        recipient: d.vault,
        summary: self ? 'Remove this browser from your vault' : `Remove device ${fingerprint(target)}`,
        display: { amount: 'No money moves', balanceChange: 'Network fee only', permissions: `Key ${fingerprint(target)} can never approve anything for this vault again. ${self ? 'This browser stops approving moves.' : 'This browser keeps working.'} ${fresh.activeDeviceCount - 1} device(s) stay active.`, feeProvider: 'Not applicable', feeOmega: vaultStepFeeText('revoke'), route: `REVOKE_DEVICE on ${getAddress(d.vault)}` },
      });
      nav.go({ name: 'job', param: job.id });
    });
  if (q.status !== 'ok') return q.status === 'error' ? <Note tone="signal">Couldn't read the devices: {q.error} <button type="button" className="om-linkbtn" onClick={refetch}>Try again</button></Note> : <p className="x-loading">Reading the devices…</p>;
  return (
    <Section title={`${q.data.activeDeviceCount} active`}>
      <RuledList dense>
        {q.data.devices.map((x) => (
          <Row
            key={x.keyHash}
            label={`${x.keyHash === me ? 'This browser' : 'Device'} ${fingerprint(x.keyHash)}`}
            value={
              x.status === 'active' ? (
                <Button size="sm" variant="outline" disabled={!!busy || !sender || q.data.activeDeviceCount <= 1} onClick={() => void revoke(x.keyHash)} data-testid={`vh-revoke-${x.keyHash.slice(2, 10)}`}>Remove</Button>
              ) : x.status === 'removed' ? 'Removed' : 'Replaced by recovery'
            }
            data={false}
          />
        ))}
      </RuledList>
      <Note tone="dotted">The last device can't be removed (you would lock yourself out); use recovery instead.</Note>
      <Status busy={busy} err={err} />
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- rotate the recovery kit
function RotateKit({ d, sender, keyHash }: { d: Domain; sender: string | undefined; keyHash: Hex }) {
  const nav = useNav();
  const [vs] = useLive(`vhkit:${d.chainId}:${d.vault}`, () => readRecoveryState(rc(d.chainId), d.vault, vaultFactoriesFor(d.chainId, null)));
  const noneOk = vs.status === 'ok' && allowsNoDelay(vs.data?.madeBy);
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const [days, setDays] = useState<number>(7);
  const [made, setMade] = useState<{ hash: Hex; container: Uint8Array; delay: bigint } | null>(null);
  const [kit, setKit] = useState<File | null>(null);
  const [kpw, setKpw] = useState('');
  const { busy, err, run } = useRun();
  const make = () =>
    run('Making the new recovery kit… this can take a few seconds.', async () => {
      if (p1.length < 16) throw new Error('New recovery passphrase: at least 16 characters.');
      if (p1 !== p2) throw new Error('The passphrases do not match.');
      const delay = recoveryDelaySeconds(days);
      const k = createRecoveryKit({ passphrase: p1, chainId: d.chainId });
      setP1('');
      setP2('');
      const url = URL.createObjectURL(new Blob([k.container as BlobPart], { type: 'application/octet-stream' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `omega-recovery-kit-${k.recoveryKeyHash.slice(2, 10)}.omgk`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
      setMade({ hash: lc(k.recoveryKeyHash) as Hex, container: k.container, delay });
    });
  const review = () =>
    run('Reading the vault…', async (step) => {
      if (!sender || !made || !kit) return;
      const st = await readRecoveryState(rc(d.chainId), d.vault);
      if (!st) throw new Error('The vault was not found on this network.');
      const challengeHash = randomHex32();
      step('Opening the new kit (proves the saved file works)…');
      let pop: ReturnType<typeof kitPossession>;
      try {
        pop = kitPossession(await readFile(kit), kpw, d, challengeHash);
      } catch (e) {
        throw new Error(kitError(e));
      }
      setKpw('');
      if (pop.keyHash.toLowerCase() !== made.hash) throw new Error('This is not the new kit you just made. Choose the file downloaded above.');
      step('Signing the change with this device key…');
      const action = buildRotateRecoveryAction({ deviceKeyHash: keyHash, newRecoveryKeyHash: made.hash, delaySeconds: made.delay, challengeHash, nonce: st.nonce, expiry: st.chainNow + 900n });
      const proof = await signAction(d, action);
      const tx = buildRotateRecoveryTx(d.chainId, d.vault, action, proof, pop);
      const job = await vaultJob({
        kind: 'vault_action',
        from: sender,
        tx,
        checks: checkRotateRecoveryTx(tx, d.vault, { newRecoveryKeyHash: made.hash, oldRecoveryKeyHash: st.recoveryKeyHash, delaySeconds: made.delay, challengeHash, nonce: st.nonce, signerKeyHash: keyHash }),
        recipient: d.vault,
        summary: `Replace the recovery kit (recovery wait: ${delayText(made.delay)})`,
        display: { amount: 'No money moves', balanceChange: 'Network fee only', permissions: `New kit ${fingerprint(made.hash)} can start a recovery, recovery wait: ${delayText(made.delay)}. The old kit ${fingerprint(st.recoveryKeyHash)} stops working.${st.pending.executeAfter !== 0n ? ' The waiting recovery is cancelled.' : ''}`, feeProvider: 'Not applicable', feeOmega: vaultStepFeeText('rotate'), route: `ROTATE_RECOVERY on ${getAddress(d.vault)}` },
      });
      await send('recovery.recordKit', { recoveryKeyHash: made.hash });
      await send('recovery.recordVerified', { result: 'match' });
      nav.go({ name: 'job', param: job.id });
    });
  return (
    <Section title="Replace the recovery kit">
      {!made ? (
        <>
          <Pass label="New recovery passphrase (16+ characters)" value={p1} onChange={setP1} testId="vh-rot-p1" />
          <Pass label="Again" value={p2} onChange={setP2} testId="vh-rot-p2" />
          <DelayPick days={days} onDays={setDays} noneAllowed={noneOk} backup="your recovery kit and its passphrase" />
          <Button variant="ink" disabled={!p1 || !p2 || !!busy} busy={!!busy} onClick={() => void make()} data-testid="vh-rot-make">Make and download the new kit</Button>
        </>
      ) : (
        <>
          <Note>Saved omega-recovery-kit-{made.hash.slice(2, 10)}.omgk. Choose it below with its passphrase: that proves the file you keep works.</Note>
          <KitFile onFile={setKit} testId="vh-rot-kit" />
          <Pass label="New kit passphrase" value={kpw} onChange={setKpw} testId="vh-rot-kpw" />
          <Button variant="ink" arrow disabled={!kit || !kpw || !sender || !!busy} busy={!!busy} onClick={() => void review()} data-testid="vh-rot-go">Sign and review</Button>
        </>
      )}
      <Status busy={busy} err={err} />
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- new backup words (ROTATE_RECOVERY)
function RotateWords({ link, sender, keyHash }: { link: VaultLinkView; sender: string | undefined; keyHash: Hex }) {
  const nav = useNav();
  const d: Domain = { chainId: link.chainId, vault: link.address };
  const [st] = useLive(`vhwords:${d.chainId}:${d.vault}`, () => readRecoveryState(rc(d.chainId), d.vault, vaultFactoriesFor(d.chainId, null)));
  const madeBy = st.status === 'ok' ? (st.data?.madeBy ?? null) : null;
  const noneOk = allowsNoDelay(madeBy ?? link.create?.factory ?? null);
  const [days, setDays] = useState<number>(7);
  const [phase, setPhase] = useState<'pick' | 'words' | 'sign'>('pick');
  const [words, setWords] = useState<string[] | null>(null);
  const { busy, err, run } = useRun();
  useEffect(
    () => () => {
      setWords(null);
      void forgetWords();
    },
    [],
  );
  const make = () =>
    run('Making 24 new words…', async () => {
      recoveryDelaySeconds(days);
      const r = await send<{ words: string[] }>('vault.words.new', {});
      setWords(r.words);
      setPhase('words');
    });
  const review = () =>
    run('Reading the vault…', async (step) => {
      if (!sender) throw new Error('Create or import your Omega wallet first.');
      const st = await readRecoveryState(rc(d.chainId), d.vault, vaultFactoriesFor(d.chainId, null));
      if (!st) throw new Error('The vault was not found on this network.');
      const delay = recoveryDelaySeconds(days);
      if (delay === 0n && !allowsNoDelay(st.madeBy ?? link.create?.factory)) throw new Error('This vault contract needs a recovery wait of at least 2 days.');
      const challengeHash = randomHex32();
      step('Signing with your new words…');
      const pop = await wordsPossession(d, challengeHash, 'pending');
      const newHash = lc(pop.keyHash) as Hex;
      if (newHash === st.recoveryKeyHash.toLowerCase()) throw new Error('These are the words the vault already has.');
      step('Signing the change with this device key…');
      const action = buildRotateRecoveryAction({ deviceKeyHash: keyHash, newRecoveryKeyHash: newHash, delaySeconds: delay, challengeHash, nonce: st.nonce, expiry: st.chainNow + 900n });
      const proof = await signAction(d, action);
      const tx = buildRotateRecoveryTx(d.chainId, d.vault, action, proof, pop);
      const job = await vaultJob({
        kind: 'vault_action',
        from: sender,
        tx,
        checks: checkRotateRecoveryTx(tx, d.vault, { newRecoveryKeyHash: newHash, oldRecoveryKeyHash: st.recoveryKeyHash, delaySeconds: delay, challengeHash, nonce: st.nonce, signerKeyHash: keyHash }),
        recipient: d.vault,
        summary: `Set new backup words (recovery wait: ${delayText(delay)})`,
        display: {
          amount: 'No money moves',
          balanceChange: 'Network fee only',
          permissions: `The new words ${fingerprint(newHash)} can start a recovery, recovery wait: ${delayText(delay)}. The old backup ${fingerprint(st.recoveryKeyHash)} stops working${link.backup === 'wallet' ? ' (your wallet’s words no longer bring back this vault)' : ''}.${st.pending.executeAfter !== 0n ? ' The waiting recovery is cancelled.' : ''}`,
          feeProvider: 'Not applicable',
          feeOmega: vaultStepFeeText('rotate'),
          route: `ROTATE_RECOVERY on ${getAddress(d.vault)}`,
        },
      });
      await send('vaults.save', { chainId: link.chainId, address: link.address, label: link.label, origin: link.origin, backup: 'words' });
      await forgetWords();
      nav.go({ name: 'job', param: job.id });
    });
  return (
    <Section title="New backup words">
      {phase === 'pick' ? (
        <>
          <Note>Lost your words, or think someone saw them? Make new ones. The old ones{link.backup === 'kit' || !link.backup ? ' (or the old kit file)' : ''} stop working once the new ones are set on the vault.</Note>
          {link.backup === 'wallet' ? <Note tone="dotted">This vault is backed up by your wallet’s 24 words. After this, only the new words bring it back; your wallet keeps its own words.</Note> : null}
          <DelayPick days={days} onDays={setDays} noneAllowed={noneOk} />
          <div className="x-actions">
            <Button variant="ink" disabled={!!busy} busy={!!busy} onClick={() => void make()} data-testid="vh-words-make">Show my new words</Button>
          </div>
        </>
      ) : phase === 'words' && words ? (
        <NewWords
          words={words}
          testId="vh-rot-words"
          onChecked={() => {
            setWords(null);
            setPhase('sign');
          }}
        />
      ) : (
        <>
          <Note>Your new words are checked. This browser's key now approves the change; nothing is sent until you approve it.</Note>
          <Button variant="ink" arrow disabled={!sender || !!busy} busy={!!busy} onClick={() => void review()} data-testid="vh-words-go">Sign and review</Button>
        </>
      )}
      <Status busy={busy} err={err} />
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- recovery: pending (cancel / finish)
function RecoveryPending({ d, sender, keyHash, active, onChange }: { d: Domain; sender: string | undefined; keyHash: Hex; active: boolean; onChange: () => void }) {
  const nav = useNav();
  const [st] = useLive(`vhrec:${d.chainId}:${d.vault}`, () => readRecoveryState(rc(d.chainId), d.vault), 30_000);
  const { busy, err, run } = useRun();
  if (st.status !== 'ok' || !st.data) return null;
  const r = st.data;
  const mine = r.pending.newDeviceKeyHash.toLowerCase() === keyHash.toLowerCase();
  const ready = r.chainNow >= r.pending.executeAfter;
  const finish = () =>
    run('Preparing…', async () => {
      if (!sender) return;
      const fresh = await readRecoveryState(rc(d.chainId), d.vault);
      if (!fresh) throw new Error('The vault was not found.');
      const tx = buildFinalizeRecoveryTx(d.chainId, d.vault);
      const job = await vaultJob({ kind: 'vault_action', from: sender, tx, checks: checkFinalizeRecoveryTx(tx, d.vault, fresh), recipient: d.vault, summary: 'Finish the recovery of your vault', display: { amount: 'No money moves', balanceChange: 'Network fee only', permissions: `Key ${fingerprint(fresh.pending.newDeviceKeyHash)} becomes the vault's only device; every other device stops working`, feeProvider: 'Not applicable', feeOmega: vaultStepFeeText('recovery'), route: `finalizeRecovery on ${getAddress(d.vault)}` } });
      nav.go({ name: 'job', param: job.id });
      onChange();
    });
  const cancel = () =>
    run('Signing the cancel with this device key…', async () => {
      if (!sender) return;
      const fresh = await readRecoveryState(rc(d.chainId), d.vault);
      if (!fresh || fresh.pending.executeAfter === 0n) throw new Error('Nothing is waiting any more.');
      const action = buildCancelRecoveryAction({ deviceKeyHash: keyHash, pendingNewDeviceKeyHash: fresh.pending.newDeviceKeyHash, nonce: fresh.nonce, expiry: fresh.chainNow + 900n });
      const proof = await signAction(d, action);
      const tx = buildCancelRecoveryTx(d.chainId, d.vault, action, proof);
      const job = await vaultJob({ kind: 'vault_action', from: sender, tx, checks: checkCancelRecoveryTx(tx, d.vault, { pendingKeyHash: fresh.pending.newDeviceKeyHash, nonce: fresh.nonce, signerKeyHash: keyHash }), recipient: d.vault, summary: 'Cancel the waiting recovery', display: { amount: 'No money moves', balanceChange: 'Network fee only', permissions: `The recovery to key ${fingerprint(fresh.pending.newDeviceKeyHash)} is cancelled; your devices keep working`, feeProvider: 'Not applicable', feeOmega: vaultStepFeeText('recovery'), route: `CANCEL_RECOVERY on ${getAddress(d.vault)}` } });
      nav.go({ name: 'job', param: job.id });
      onChange();
    });
  return (
    <Section title={mine ? 'Your recovery is waiting' : 'A recovery is waiting'}>
      <Note tone={mine ? 'dotted' : 'signal'}>
        {mine
          ? ready ? 'The wait is over: finish it to make this browser the vault’s device.' : `It can be finished after ${new Date(Number(r.pending.executeAfter) * 1000).toLocaleString()}.`
          : `Someone used your backup words (or recovery kit) to replace your devices with key ${fingerprint(r.pending.newDeviceKeyHash)}. If that wasn't you, cancel it now.`}
      </Note>
      <div className="x-actions">
        {ready ? <Button variant="ink" disabled={!sender || !!busy} onClick={() => void finish()} data-testid="vh-rec-finish">Finish recovery</Button> : null}
        {active && !mine ? <Button variant="ink" disabled={!sender || !!busy} onClick={() => void cancel()} data-testid="vh-rec-cancel">Cancel it</Button> : null}
      </div>
      <Status busy={busy} err={err} />
    </Section>
  );
}

// ---------------------------------------------------------------------------------------------------- recovery: start
function StartRecovery({ chainId, sender, onDone }: { chainId: number; sender: string | undefined; onDone: () => void }) {
  const { snap } = useApp();
  const nav = useNav();
  const s = snap!;
  const walletWords = !!s.wallet?.hasMnemonic && !s.wallet.locked;
  const [how, setHow] = useState<'words' | 'wallet' | 'kit'>('words');
  const [addr, setAddr] = useState('');
  const [phrase, setPhrase] = useState('');
  const [kit, setKit] = useState<File | null>(null);
  const [kpw, setKpw] = useState('');
  const { busy, err, run } = useRun();
  useEffect(() => () => setPhrase(''), []);
  const ready = how === 'kit' ? !!addr && !!kit && !!kpw : how === 'words' ? !!phrase.trim() : true;
  const go = () =>
    run('Reading the vault…', async (step) => {
      if (!sender) return;
      const source: 'wallet' | { words: string } | null = how === 'kit' ? null : how === 'wallet' ? 'wallet' : { words: phrase };
      let wordsHash: Hex | null = null;
      if (source) {
        step('Reading your words…');
        wordsHash = await recoveryKeyOf(chainId, source);
      }
      let vault: `0x${string}`;
      if (addr.trim()) {
        if (!isAddress(addr.trim())) throw new Error('Type the vault address (0x and 40 characters).');
        vault = lc(addr.trim());
      } else if (wordsHash) {
        step('Looking for your vault on the network…');
        const known = (s.vaults ?? []).find((v) => v.chainId === chainId && v.create?.recoveryKeyHash === wordsHash);
        const found = known?.address ?? (await findVaultByRecoveryKey(chainId, wordsHash));
        if (!found) throw new Error('No vault was found for these words. If you set new words later, or the vault was never activated, type the vault address.');
        vault = found;
      } else throw new Error('Type the vault address.');
      const factories = vaultFactoriesFor(chainId, null);
      const st = await readRecoveryState(rc(chainId), vault, factories);
      if (!st) throw new Error('There is no contract at this address on this network.');
      if (factories.length && !st.isOmegaVault) throw new Error('This address is not an Omega vault.');
      if (st.pending.executeAfter !== 0n) throw new Error('A recovery for this vault is already waiting.');
      if (wordsHash && wordsHash !== st.recoveryKeyHash.toLowerCase()) throw new Error('These words are not the backup words of this vault. Check them, or use the newest ones.');
      const d: Domain = { chainId, vault };
      const newKey = s.vault!.keyHash.toLowerCase() as Hex;
      const request = buildRecoveryRequest({ newDeviceKeyHash: newKey, recoveryNonce: st.recoveryNonce, nowSeconds: st.chainNow });
      step('Proving this browser holds its key…');
      const pop = await devicePossession(d, request.challengeHash);
      let rs: { publicKey: Uint8Array; signature: Uint8Array };
      if (source) {
        step('Signing the recovery with your words…');
        rs = await wordsRecovery(d, st.recoveryKeyHash, request, source);
        setPhrase('');
      } else {
        step('Opening the recovery kit… this takes a few seconds.');
        try {
          rs = signRecoveryRequest(await readFile(kit!), kpw, d, st.recoveryKeyHash, request);
        } catch (e) {
          throw new Error(kitError(e));
        }
        setKpw('');
      }
      const tx = buildInitiateRecoveryTx(chainId, vault, request, rs, pop);
      const wait = delayText(st.recoveryDelay);
      const job = await vaultJob({
        kind: 'vault_action',
        from: sender,
        tx,
        checks: checkInitiateRecoveryTx(tx, vault, { recoveryKeyHash: st.recoveryKeyHash, newKeyHash: newKey, recoveryNonce: st.recoveryNonce, chainNow: st.chainNow }),
        recipient: vault,
        summary: 'Start recovery of your vault',
        display: { amount: 'No money moves', balanceChange: 'Network fee only', permissions: `After the recovery wait (${wait}), this browser's key ${fingerprint(newKey)} becomes the vault's only device; every other device stops working then. Any active device can cancel during the wait.`, feeProvider: 'Not applicable', feeOmega: vaultStepFeeText('recovery'), route: `initiateRecovery on ${getAddress(vault)}` },
      });
      const backup: Backup = how === 'kit' ? 'kit' : how === 'wallet' ? 'wallet' : 'words';
      await send('vaults.save', { chainId, address: vault, label: `Recovered ${vault.slice(0, 6)}…`, origin: 'recovered', backup });
      nav.go({ name: 'job', param: job.id });
      onDone();
    });
  return (
    <Section title="Recover a vault">
      <Note>This browser's device key ({s.vault ? fingerprint(s.vault.keyHash) : 'none yet'}) becomes the vault's only device after the recovery wait. Until then, any of your old devices can cancel.</Note>
      <div className="x-slip" role="radiogroup" aria-label="Recover with">
        <span className="x-micro">Recover with</span>
        <button type="button" role="radio" aria-checked={how === 'words'} className="x-seg" onClick={() => setHow('words')} data-testid="vh-rec-how-words">24 words</button>
        {walletWords ? <button type="button" role="radio" aria-checked={how === 'wallet'} className="x-seg" onClick={() => setHow('wallet')} data-testid="vh-rec-how-wallet">My wallet's words</button> : null}
        <button type="button" role="radio" aria-checked={how === 'kit'} className="x-seg" onClick={() => setHow('kit')} data-testid="vh-rec-how-kit">Kit file</button>
      </div>
      {how === 'words' ? (
        <Field label="Your 24 backup words" hint="In order, with a space between them. They are used once in Omega's background and never saved.">
          {(p) => <textarea {...p} className="om-input om-data notranslate" translate="no" rows={4} value={phrase} onChange={(e) => setPhrase(e.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} data-testid="vh-rec-words" />}
        </Field>
      ) : how === 'wallet' ? (
        <Note tone="dotted">Your Omega wallet’s 24 words are used inside Omega’s background. Nothing to type.</Note>
      ) : null}
      <Field label={how === 'kit' ? 'Vault address' : 'Vault address (optional)'} hint={how === 'kit' ? undefined : 'Leave it empty to find the vault from your words.'}>
        {(p) => <input {...p} className="om-input om-data" value={addr} onChange={(e) => setAddr(e.target.value)} placeholder="0x" spellCheck={false} data-testid="vh-rec-address" />}
      </Field>
      {how === 'kit' ? (
        <>
          <KitFile onFile={setKit} testId="vh-rec-kit" />
          <Pass label="Recovery kit passphrase" value={kpw} onChange={setKpw} testId="vh-rec-kpw" />
        </>
      ) : null}
      <div className="x-actions">
        <Button variant="ink" arrow disabled={!ready || !sender || s.lock !== 'unlocked' || !!busy} busy={!!busy} onClick={() => void go()} data-testid="vh-rec-go">Sign and review</Button>
      </div>
      <Status busy={busy} err={err} />
    </Section>
  );
}
