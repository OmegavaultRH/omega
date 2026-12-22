/// <reference path="./snarkjs.d.ts" />
/**
 * Getting money back out of the Omega privacy pools (docs/privacy/shielded-actions.md), for the owner of the notes:
 *
 *   - omega_privacy_notes: the notes in the caller's notes file, without their secrets, with what the chain says about
 *     each one (deposited or still pending, spent, approved by the pool's ASP) and how it can leave the pool.
 *   - omega_privacy_ragequit_build: the PUBLIC exit (ragequit). Only the account that deposited may call it: for a
 *     deposit an Omega agent wallet made (the owner registered the note with setNotes, the agent deposited), that is the
 *     wallet, so the OWNER sends ownerExecute(pool, 0, ragequit) on the wallet. Proved on this machine with the pinned
 *     proving keys; returned unsigned.
 *   - omega_privacy_withdraw_build: the PRIVATE withdrawal of a whole note to any address, once the pool's ASP approved
 *     it: the relayer request (POST /v1/jobs body, NOT sent) or, with mode "self", the pool.withdraw transaction for the
 *     caller's own account. Proved on this machine.
 *
 * Secrets: the notes file is read from a path the caller gives (on this machine; the encrypted .omgs backup opens with
 * the passphrase in OMEGA_PRIVACY_NOTES_PASSPHRASE, never a tool argument). Nullifiers, secrets, one-time key seeds and
 * the passphrase go only into the local proof; they are never returned, logged or sent anywhere. The only exception is
 * the Quantum Privacy Pool ragequit, whose calldata carries the note's preimage by design (it is bound to the depositor
 * by an ML-DSA signature of the note's one-time key, so a copy is useless to anyone else); the tool says so.
 *
 * Nothing here signs or sends a transaction, and nothing is posted to the relayer.
 */
import { readFile, stat } from 'node:fs/promises';
import { isAbsolute, join, resolve as resolvePath } from 'node:path';
import { encodeFunctionData, getAddress, isAddress, parseAbi, type Address, type Hex } from 'viem';
import { z } from 'zod';
import { AGENT_WALLET_FACTORY_ABI, AgentWalletError, REMOTE_CHAINS, remoteChain, remoteFeatureDeployed, type ReadClient } from '@omega/chain';
import { closeSealSession, fromBase64Url, openSealedJson } from '@omega/crypto';
import { formatUnits } from '@omega/domain';
import {
  authKeyHashOfSeed,
  checkNote,
  commitmentOf,
  computeShieldedContext,
  contextMatches,
  DEFAULT_PRIVACY_RELAYER_URL,
  depositLabels,
  exitPathOf,
  exitRagequitCalldata,
  findDeposit,
  livePrivacyStatic,
  loadProvingKeys,
  merkleRoot,
  newPqSeed,
  newSecrets,
  NoteSchema,
  nullifierHashOf,
  POOL_ABI,
  prefixRoots,
  proofRequest,
  quantumPrecommitment,
  quantumRagequitCalldata,
  quantumWithdrawCalldata,
  ragequitAuthMessage,
  ragequitCalldata,
  ragequitInput,
  ragequitRequest,
  ragequitSignalsMatch,
  readPoolTree,
  readScope,
  relayerJobBody,
  remoteKeysBase,
  runProveJob,
  scanForPrecommitment,
  SELF_RELAY_WARNING,
  serviceUrl,
  signAuth,
  VaultContentsSchema,
  withdrawalFor,
  withdrawAuthMessage,
  withdrawCalldata,
  withdrawInput,
  type BuiltAction,
  type CircuitId,
  type LivePrivacyStatic,
  type Note,
  type PlonkProof,
  type ProveJob,
  type ProveMsg,
  circuitFiles,
} from '@omega/privacy';
import { agentWalletFactoryFor, agentWalletFactoryV2For } from './agentWallet.ts';

/** A refusal or input error, shown to the caller verbatim (an AgentWalletError, so formatToolError keeps the text). */
export class PrivacyToolError extends AgentWalletError {}

export const PRIVACY_HOME_CHAIN = 4663;
/** Largest notes file read (a full notes file of 2,000 notes is well under 2 MB). */
export const MAX_NOTES_FILE_BYTES = 4 * 1024 * 1024;
/** Env var holding the passphrase of an encrypted (.omgs) notes backup. */
export const NOTES_PASSPHRASE_ENV = 'OMEGA_PRIVACY_NOTES_PASSPHRASE';
/** Where the web app publishes the proving keys (the extension downloads the same files). */
export const DEFAULT_PRIVACY_KEYS_BASE = 'https://app.omegavault.tech/privacy/keys/';
/**
 * sha256 of each chain's key manifest, as pinned by the web app's production build (apps/web/.env.production
 * VITE_PRIVACY_KEYS_SHA256[_<chainId>]). Override with OMEGA_PRIVACY_KEYS_SHA256_<chainId>.
 */
export const PRIVACY_KEYS_PINS: Readonly<Record<number, string>> = {
  4663: '9840dba4719a525326d9c4073f35bee5a6da1039df5cccfd57954cce68637336',
  8453: 'd4d30fb652cc096f3785cb3e3d3d6e91afcf4a3670dfb6b80798b7d48302eadc',
  42161: 'ae0d8dfffc2c08e9ee26f348088094b2d53aff3a4044650e8d1aee2f15ba1a44',
  10: 'ee3ce3f7d35ac8a35d9b289d282a67d44dca58b3bf8427f6f03bf141fe633fc3',
  130: 'b91c92ead387cccac46125eb2e0e5ecf746b06b31daa92e313ec2cc03d2c75da',
  1: '0242b6eddf3e045e6599a461e1a29871b1cee5ce7e07a177359c84ee0192f05f',
};
/** Most a relayer may take, in percent of the amount (same cap as the web app, pipeline.ts RELAY_FEE_CAP_PCT). */
export const RELAY_FEE_CAP_PCT = 20;

const NATIVE = '0x0000000000000000000000000000000000000000';
const OWNER_ABI = parseAbi(['function ownerExecute(address target, uint256 value, bytes data) returns (bytes)', 'function owner() view returns (address)']);
const ERC20_DECIMALS = parseAbi(['function decimals() view returns (uint8)', 'function symbol() view returns (string)']);
const same = (a: string | undefined | null, b: string | undefined | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

export type ProveFn = (p: { chainId: number; circuit: CircuitId; input: Record<string, string | string[]> }) => Promise<{ proof: PlonkProof; publicSignals: string[] }>;
type FetchFn = typeof fetch;

export interface PrivacyToolsOptions {
  readClientFor: (chainId: number) => ReadClient;
  /** For the relayer quote and the ASP list (default: global fetch). */
  fetchFn?: FetchFn;
  env?: Record<string, string | undefined>;
  /** The prover (default: snarkjs on this machine with the pinned keys). Tests pass a fake. */
  prove?: ProveFn;
  /** Relayer / ASP base URL per chain (default: OMEGA_PRIVACY_RELAYER_URL_<chainId>, else Omega's relayer on 4663). */
  relayerUrlFor?: (chainId: number) => string | null;
}

// ------------------------------------------------------------------------------------------------ chains
/** Chains with Omega privacy pools: Robinhood Chain and every remote chain whose privacy add-on is deployed. */
export function privacyChains(): number[] {
  const ids = [PRIVACY_HOME_CHAIN, ...REMOTE_CHAINS.map((c) => c.chainId).filter((id) => remoteFeatureDeployed(id, 'privacy'))];
  return ids.filter((id) => !!livePrivacyStatic(id));
}

function chainOf(chainId: number | undefined): { chainId: number; st: LivePrivacyStatic } {
  const id = chainId ?? PRIVACY_HOME_CHAIN;
  const st = privacyChains().includes(id) ? livePrivacyStatic(id) : null;
  if (!st) throw new PrivacyToolError(`Omega privacy pools are not deployed on chain ${id}. Chains with privacy pools: ${privacyChains().join(', ')}.`);
  return { chainId: id, st };
}

const chainName = (id: number) => (id === PRIVACY_HOME_CHAIN ? 'Robinhood Chain' : (remoteChain(id)?.name ?? `chain ${id}`));
const logHint = (id: number) =>
  id === PRIVACY_HOME_CHAIN ? '' : ` ${chainName(id)}'s public RPC refuses event searches: set OMEGA_${remoteChain(id)?.slug.toUpperCase() ?? 'CHAIN'}_RPC_URL to an RPC that allows eth_getLogs.`;

// ------------------------------------------------------------------------------------------------ the notes file
/**
 * The caller's notes file: the Omega app's encrypted backup (.omgs, opened with OMEGA_PRIVACY_NOTES_PASSPHRASE), its
 * plain JSON contents ({ v: 1, notes, … }), `{ notes: [...] }` or a JSON array of notes. Every note is checked
 * (secrets against precommitment and commitment); errors name fields and positions, never values.
 */
export async function readNotesFile(path: string, env: Record<string, string | undefined> = process.env): Promise<Note[]> {
  const p = String(path ?? '').trim();
  if (!p || p.includes('\0') || !isAbsolute(p)) throw new PrivacyToolError('notesFile must be an absolute path to the notes file on this machine.');
  const full = resolvePath(p);
  let s;
  try {
    s = await stat(full);
  } catch {
    throw new PrivacyToolError('The notes file could not be found or read.');
  }
  if (!s.isFile()) throw new PrivacyToolError('notesFile is not a regular file.');
  if (s.size === 0 || s.size > MAX_NOTES_FILE_BYTES) throw new PrivacyToolError(`The notes file is empty or larger than ${MAX_NOTES_FILE_BYTES / 1024 / 1024} MB.`);
  let text: string;
  try {
    text = (await readFile(full, 'utf8')).trim();
  } catch {
    throw new PrivacyToolError('The notes file could not be read.');
  }
  let parsed: unknown;
  if (text.startsWith('{') || text.startsWith('[')) {
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new PrivacyToolError('The notes file is not valid JSON.');
    }
  } else {
    if (!/^[A-Za-z0-9_-]+={0,2}$/.test(text)) throw new PrivacyToolError('The notes file is neither JSON nor an Omega encrypted notes backup (.omgs).');
    const pass = env[NOTES_PASSPHRASE_ENV];
    if (!pass) throw new PrivacyToolError(`The notes file is an encrypted backup. Set ${NOTES_PASSPHRASE_ENV} in this server's environment to its passphrase (never pass it as a tool argument).`);
    let session: ReturnType<typeof openSealedJson>['session'] | null = null;
    try {
      const o = openSealedJson(fromBase64Url(text), pass);
      session = o.session;
      parsed = o.value;
    } catch {
      throw new PrivacyToolError('The encrypted notes backup could not be opened: wrong passphrase or a damaged file.');
    } finally {
      closeSealSession(session);
    }
  }
  const full1 = VaultContentsSchema.safeParse(parsed);
  const list: unknown = full1.success ? full1.data.notes : Array.isArray(parsed) ? parsed : (parsed as { notes?: unknown } | null)?.notes;
  if (!Array.isArray(list)) throw new PrivacyToolError('The notes file has no list of notes (expected the Omega notes file, { "notes": [...] } or an array).');
  if (list.length > 2000) throw new PrivacyToolError('The notes file has more than 2,000 notes.');
  const notes: Note[] = [];
  const bad: string[] = [];
  list.forEach((raw, i) => {
    const r = NoteSchema.safeParse(raw);
    if (!r.success) {
      bad.push(`note ${i + 1}: ${[...new Set(r.error.issues.map((x) => x.path.join('.') || '(note)'))].slice(0, 4).join(', ')}`);
      return;
    }
    const problem = checkNote(r.data);
    if (problem) bad.push(`note ${i + 1} (${r.data.id}): ${problem}`);
    else notes.push(r.data);
  });
  if (bad.length) throw new PrivacyToolError(`The notes file has damaged or malformed notes, so it was not used: ${bad.slice(0, 5).join('; ')}${bad.length > 5 ? ` and ${bad.length - 5} more` : ''}.`);
  return notes;
}

/** A note as shown: never its nullifier, secret, nullifier hash, one-time key seed or exit salt. */
function publicNote(n: Note) {
  return {
    id: n.id,
    chainId: n.chainId,
    pool: getAddress(n.pool),
    asset: n.asset === NATIVE ? 'ETH' : getAddress(n.asset),
    valueRaw: n.value,
    precommitment: n.precommitment,
    ...(n.commitment ? { commitment: n.commitment } : {}),
    ...(n.label ? { label: n.label } : {}),
    ...(n.leafIndex !== undefined ? { leafIndex: n.leafIndex } : {}),
    statusInFile: n.status,
    origin: n.origin.kind,
    ...(n.origin.txHash ? { originTx: n.origin.txHash } : {}),
    ...(n.depositor ? { depositor: getAddress(n.depositor) } : {}),
    quantum: !!n.pq,
  };
}

function pickNote(notes: Note[], i: { noteId?: string; precommitment?: string; commitment?: string }, chainId: number): Note {
  const keys = [i.noteId, i.precommitment, i.commitment].filter((x) => x !== undefined && x !== '');
  if (keys.length !== 1) throw new PrivacyToolError('Name exactly one note: noteId, precommitment or commitment (see omega_privacy_notes).');
  const n = notes.find((x) => (i.noteId ? x.id === i.noteId : i.precommitment ? x.precommitment === String(i.precommitment).trim() : x.commitment === String(i.commitment).trim()));
  if (!n) throw new PrivacyToolError('No such note in the notes file.');
  if (n.chainId !== chainId) throw new PrivacyToolError(`That note is on chain ${n.chainId}; pass chainId ${n.chainId}.`);
  return n;
}

// ------------------------------------------------------------------------------------------------ the prover
/**
 * snarkjs PLONK on this machine, single-threaded (no helper threads left running), with the pinned keys: the same steps
 * as the apps' prover workers (runProveJob: download, check every sha256 against the pinned manifest, prove, verify the
 * proof against the pinned verification key). Keys: OMEGA_PRIVACY_KEYS_DIR (a local copy, e.g. apps/web/public/privacy/
 * keys), else OMEGA_PRIVACY_KEYS_BASE (https), else the web app's published keys. Files are checked either way.
 */
export function localProver(env: Record<string, string | undefined> = process.env, fetchFn: FetchFn = globalThis.fetch): ProveFn {
  const dir = env.OMEGA_PRIVACY_KEYS_DIR?.trim();
  let base: string;
  let ff: FetchFn = fetchFn;
  if (dir) {
    if (!isAbsolute(dir)) throw new PrivacyToolError('OMEGA_PRIVACY_KEYS_DIR must be an absolute path.');
    base = 'omega-keys-dir:/';
    ff = (async (url: string | URL | Request) => {
      const u = String(url);
      if (!u.startsWith(base)) return fetchFn(url as string);
      const name = u.slice(base.length);
      if (!/^[A-Za-z0-9_.-]{1,80}$/.test(name)) return new Response(null, { status: 404 });
      try {
        return new Response(new Uint8Array(await readFile(join(dir, name))), { status: 200 });
      } catch {
        return new Response(null, { status: 404 });
      }
    }) as FetchFn;
  } else {
    const b = remoteKeysBase(env.OMEGA_PRIVACY_KEYS_BASE?.trim() || DEFAULT_PRIVACY_KEYS_BASE);
    if (!b) throw new PrivacyToolError('OMEGA_PRIVACY_KEYS_BASE must be an https URL.');
    base = b;
  }
  return async ({ chainId, circuit, input }) => {
    const pin = (env[`OMEGA_PRIVACY_KEYS_SHA256_${chainId}`] ?? PRIVACY_KEYS_PINS[chainId] ?? '').trim().toLowerCase();
    const keys = await loadProvingKeys({ chainId, pin, base, manifest: chainId === PRIVACY_HOME_CHAIN ? 'manifest.json' : `manifest.${chainId}.json`, fetchFn: ff }).catch((e: Error) => {
      throw new PrivacyToolError(`The proving keys could not be loaded: ${e.message}`);
    });
    const [snarkjs, ffj] = await Promise.all([import('snarkjs'), import('ffjavascript')]);
    const job: ProveJob = { circuit, input, files: circuitFiles(keys, circuit), threads: 1 };
    let out: ProveMsg | null = null;
    await runProveJob(
      job,
      {
        plonk: snarkjs.plonk as never,
        setupCurve: async () => {
          const g = globalThis as unknown as { curve_bn128?: unknown };
          if (!g.curve_bn128) g.curve_bn128 = await ffj.buildBn128(true);
        },
        fetchFn: ff,
      },
      (m) => {
        if (m.t !== 'progress') out = m;
      },
    );
    const r = out as ProveMsg | null;
    if (!r || r.t !== 'proved') throw new PrivacyToolError(`Making the proof on this machine failed: ${r && r.t === 'error' ? r.message : 'no result'}`);
    return { proof: r.proof, publicSignals: r.publicSignals };
  };
}

// ------------------------------------------------------------------------------------------------ tools
export function createPrivacyTools(o: PrivacyToolsOptions) {
  const env = o.env ?? process.env;
  const fetchFn: FetchFn = o.fetchFn ?? globalThis.fetch;
  let prover: ProveFn | null = o.prove ?? null;
  const prove: ProveFn = (p) => {
    prover ??= localProver(env, fetchFn);
    return prover(p);
  };
  const relayerUrlFor =
    o.relayerUrlFor ??
    ((chainId: number) => serviceUrl(env[`OMEGA_PRIVACY_RELAYER_URL_${chainId}`] ?? (chainId === PRIVACY_HOME_CHAIN ? (env.OMEGA_PRIVACY_RELAYER_URL ?? DEFAULT_PRIVACY_RELAYER_URL) : undefined), null, true));

  async function getJson(url: string): Promise<unknown> {
    const ctl = AbortSignal.timeout(15_000);
    const r = await fetchFn(url, { signal: ctl, headers: { accept: 'application/json' } });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }

  function poolOf(st: LivePrivacyStatic, pool: string) {
    const p = st.pools.find((x) => same(x.address, pool));
    if (!p) throw new PrivacyToolError(`The note's pool ${pool} is not one of Omega's privacy pools on this chain; refused.`);
    return p;
  }

  const decimalsCache = new Map<string, { symbol: string; decimals: number }>();
  async function assetInfo(rc: ReadClient, asset: string) {
    if (asset === NATIVE) return { symbol: 'ETH', decimals: 18 };
    const k = `${rc.chain.id}:${asset.toLowerCase()}`;
    if (!decimalsCache.has(k)) {
      const [d, s] = await Promise.all([
        rc.client.readContract({ address: getAddress(asset), abi: ERC20_DECIMALS, functionName: 'decimals' }).catch(() => 18),
        rc.client.readContract({ address: getAddress(asset), abi: ERC20_DECIMALS, functionName: 'symbol' }).catch(() => 'TOKEN'),
      ]);
      decimalsCache.set(k, { symbol: String(s).replace(/[^A-Za-z0-9.$-]/g, '').slice(0, 12) || 'TOKEN', decimals: Number(d) });
    }
    return decimalsCache.get(k)!;
  }

  /** The note with its deposit facts (label, value, commitment, leaf): from the file, or found on chain for a pending deposit. */
  async function resolveNote(rc: ReadClient, st: LivePrivacyStatic, n: Note, depositTxHash?: string): Promise<{ note: Note; found: 'file' | 'receipt' | 'search' } | { pending: string }> {
    if (n.label && n.commitment && n.leafIndex !== undefined && n.status !== 'pending') return { note: n, found: 'file' };
    const pool = getAddress(n.pool);
    let f: { label: bigint; leafIndex: number; value: bigint; commitment: bigint; depositor: Address } | null = null;
    let found: 'receipt' | 'search' = 'search';
    if (depositTxHash) {
      if (!/^0x[0-9a-fA-F]{64}$/.test(depositTxHash)) throw new PrivacyToolError('depositTxHash must be a 32-byte transaction hash.');
      const rcpt = await rc.client.getTransactionReceipt({ hash: depositTxHash as Hex }).catch(() => null);
      if (!rcpt) return { pending: `Transaction ${depositTxHash} was not found on ${chainName(rc.chain.id)}.` };
      f = findDeposit(rcpt, pool, BigInt(n.precommitment));
      found = 'receipt';
      if (!f) return { pending: `Transaction ${depositTxHash} has no deposit with this note into ${pool}.` };
    } else {
      try {
        f = await scanForPrecommitment(rc, pool, st.fromBlock, BigInt(n.precommitment));
      } catch {
        return { pending: `The deposit could not be searched for.${logHint(rc.chain.id)} Or pass depositTxHash, the transaction that deposited with this note.` };
      }
      if (!f) return { pending: 'Not deposited yet: no deposit with this note is in the pool. If an agent wallet deposits with it later, list again.' };
    }
    if (commitmentOf(f.value, f.label, BigInt(n.precommitment)) !== f.commitment) return { pending: 'The deposit found does not match this note.' };
    return { note: { ...n, value: f.value.toString(), label: f.label.toString(), commitment: f.commitment.toString(), leafIndex: f.leafIndex, status: 'unspent', depositor: n.depositor ?? f.depositor }, found };
  }

  const isSpent = (rc: ReadClient, n: Note) => rc.client.readContract({ address: getAddress(n.pool), abi: POOL_ABI, functionName: 'spentNullifiers', args: [nullifierHashOf(BigInt(n.nullifier))] }) as Promise<boolean>;

  /** The pool's approved labels (ASP), checked against the pool's on-chain aspRoot: from the ASP service, else rebuilt from deposit order. */
  async function aspSet(rc: ReadClient, st: LivePrivacyStatic, pool: Address, searchChain: boolean): Promise<{ root: bigint; labels: bigint[]; source: 'service' | 'chain' } | { problem: string }> {
    const root = (await rc.client.readContract({ address: pool, abi: POOL_ABI, functionName: 'aspRoot' })) as bigint;
    if (root === 0n) return { problem: 'The pool’s approval service (ASP) has not published an approved list yet.' };
    const url = relayerUrlFor(rc.chain.id);
    let why = url ? '' : 'no approval service (ASP) is configured for this chain';
    if (url) {
      try {
        const j = z.object({ root: z.string().regex(/^\d{1,78}$/), labels: z.array(z.string().regex(/^\d{1,78}$/)).max(100_000) }).passthrough().parse(await getJson(`${url}/v1/asp?pool=${pool}`));
        const labels = j.labels.map((x) => BigInt(x));
        if (merkleRoot(labels) === root) return { root, labels, source: 'service' };
        why = 'the approval service’s list does not match the pool’s current root yet';
      } catch (e) {
        why = `the approval service did not answer (${(e as Error).message.slice(0, 80)})`;
      }
    }
    if (!searchChain) return { problem: why };
    let all: bigint[];
    try {
      all = await depositLabels(rc, pool, st.fromBlock);
    } catch {
      return { problem: `${why}, and the pool's deposits could not be searched.${logHint(rc.chain.id)}` };
    }
    const roots = prefixRoots(all);
    for (let k = roots.length - 1; k >= 0; k--) if (roots[k] === root) return { root, labels: all.slice(0, k + 1), source: 'chain' };
    return { problem: `${why}, and the approved list is not simply the deposits in order.` };
  }

  async function simulate(rc: ReadClient, from: Address, to: Address, data: Hex) {
    try {
      await rc.client.call({ account: from, to, data });
      const gas = await rc.client.estimateGas({ account: from, to, data }).catch(() => null);
      return { status: 'success' as const, gasEstimate: gas === null ? null : gas.toString() };
    } catch (e) {
      return { status: 'reverted' as const, reason: String((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? e).split('\n')[0]!.slice(0, 200) };
    }
  }

  /** Who may send the ragequit for a pool depositor: the depositor itself (an account), or the owner of an Omega agent wallet. */
  async function senderFor(rc: ReadClient, depositor: Address): Promise<{ kind: 'account'; from: Address } | { kind: 'agent_wallet'; from: Address; wallet: Address; version: 1 | 2 } | { kind: 'unknown_contract' }> {
    const code = await rc.client.getCode({ address: depositor });
    if (!code || code === '0x' || /^0xef0100/i.test(code)) return { kind: 'account', from: depositor };
    const chainId = rc.chain.id;
    for (const [version, factory] of [
      [2, agentWalletFactoryV2For(chainId, env)],
      [1, agentWalletFactoryFor(chainId, env)],
    ] as const) {
      if (!factory) continue;
      const is = await rc.client.readContract({ address: factory, abi: AGENT_WALLET_FACTORY_ABI, functionName: 'isWallet', args: [depositor] }).catch(() => false);
      if (is) {
        const owner = (await rc.client.readContract({ address: depositor, abi: OWNER_ABI, functionName: 'owner' })) as Address;
        return { kind: 'agent_wallet', from: getAddress(owner), wallet: depositor, version };
      }
    }
    return { kind: 'unknown_contract' };
  }

  return {
    /** The notes in the file, without secrets, with their state on chain and how each can leave the pool. */
    async privacyNotes(i: { notesFile: string; chainId?: number; depositTxHashes?: string[] }) {
      const { chainId, st } = chainOf(i.chainId);
      const rc = o.readClientFor(chainId);
      const all = await readNotesFile(i.notesFile, env);
      const mine = all.filter((n) => n.chainId === chainId);
      const asp = new Map<string, Awaited<ReturnType<typeof aspSet>>>();
      const rows = [];
      for (const n of mine.slice(0, 200)) {
        const base = publicNote(n);
        if (!st.pools.some((p) => same(p.address, n.pool))) {
          rows.push({ ...base, onChain: 'unknown pool: not one of Omega’s privacy pools on this chain' });
          continue;
        }
        if (n.status === 'spent' || n.status === 'exited') {
          rows.push({ ...base, onChain: n.status, exitPath: exitPathOf(n, all) });
          continue;
        }
        let r: Awaited<ReturnType<typeof resolveNote>> | null = null;
        for (const h of i.depositTxHashes ?? []) {
          const x = await resolveNote(rc, st, n, h);
          if ('note' in x) {
            r = x;
            break;
          }
        }
        r ??= await resolveNote(rc, st, n);
        if ('pending' in r) {
          rows.push({ ...base, onChain: 'pending', why: r.pending });
          continue;
        }
        const note = r.note;
        const spent = await isSpent(rc, note).catch(() => null);
        const info = await assetInfo(rc, note.asset);
        if (!asp.has(note.pool.toLowerCase())) asp.set(note.pool.toLowerCase(), await aspSet(rc, st, getAddress(note.pool), false).catch((e: Error) => ({ problem: e.message.slice(0, 120) })));
        const a = asp.get(note.pool.toLowerCase())!;
        const depositor = (await rc.client.readContract({ address: getAddress(note.pool), abi: POOL_ABI, functionName: 'depositors', args: [BigInt(note.label!)] }).catch(() => null)) as Address | null;
        rows.push({
          ...publicNote(note),
          value: `${formatUnits(BigInt(note.value), info.decimals)} ${info.symbol}`,
          onChain: spent === null ? 'deposited (spent state unknown)' : spent ? 'spent' : 'unspent',
          ...(r.found !== 'file' ? { foundBy: r.found === 'receipt' ? 'the deposit transaction' : 'searching the pool' } : {}),
          poolDepositor: depositor && depositor !== NATIVE ? getAddress(depositor) : null,
          aspApproved: 'labels' in a ? a.labels.includes(BigInt(note.label!)) : null,
          ...('problem' in a ? { aspNote: a.problem } : {}),
          exitPath: exitPathOf(note, all),
        });
      }
      return {
        chainId,
        chain: chainName(chainId),
        notesInFile: all.length,
        onThisChain: mine.length,
        shown: rows.length,
        notes: rows,
        howToWithdraw: [
          'Public exit (no approval needed): omega_privacy_ragequit_build. It shows on chain that the deposit and the exit belong together. For a deposit an Omega agent wallet made, the wallet owner sends it.',
          'Private withdrawal (once aspApproved is true): omega_privacy_withdraw_build, to any address, through the relayer or from your own account.',
        ],
        secrets: 'Nullifiers, secrets and one-time keys stay in the notes file; they are never shown.',
      };
    },

    /** The public exit of one note, proved here, as the unsigned transaction of the account that may send it. */
    async privacyRagequitBuild(i: { notesFile: string; noteId?: string; precommitment?: string; commitment?: string; owner?: string; chainId?: number; depositTxHash?: string }) {
      const { chainId, st } = chainOf(i.chainId);
      const rc = o.readClientFor(chainId);
      const all = await readNotesFile(i.notesFile, env);
      const picked = pickNote(all, i, chainId);
      const poolInfo = poolOf(st, picked.pool);
      if (picked.status === 'spent' || picked.status === 'exited') return { ok: false, refused: 'note already used', reason: `The notes file marks this note ${picked.status}.` };
      const r = await resolveNote(rc, st, picked, i.depositTxHash);
      if ('pending' in r) return { ok: false, refused: 'deposit not found', reason: r.pending };
      const note = r.note;
      const pool = getAddress(note.pool);
      if (await isSpent(rc, note)) return { ok: false, refused: 'note already spent', reason: 'This note was already withdrawn or exited on chain (its nullifier is used).' };
      const want = i.owner !== undefined ? (isAddress(i.owner, { strict: false }) ? getAddress(i.owner) : null) : undefined;
      if (want === null) throw new PrivacyToolError('owner must be a 0x address.');
      const path = exitPathOf(note, all);
      const info = await assetInfo(rc, note.asset);
      const amount = `${formatUnits(BigInt(note.value), info.decimals)} ${info.symbol}`;

      // A note an action created (swap output, received payment): exitRagequit on the adapter, by the exit owner.
      if (path.kind === 'exit_ragequit') {
        const exit = (note.exit ?? all.find((x) => x.id === note.origin.parent)?.exit)!;
        const from = getAddress(exit.owner);
        if (want && want !== from) return { ok: false, refused: 'wrong owner', reason: `Only the exit owner ${from} can take this note out publicly.` };
        if (poolInfo.kind === 'quantum') return { ok: false, refused: 'not supported', reason: 'Quantum Privacy Pool notes from an action cannot be exited here.' };
        const adapter = getAddress(exit.adapter);
        const context = (await rc.client.readContract({ address: pool, abi: POOL_ABI, functionName: 'ragequitContext', args: [adapter] })) as bigint;
        const p = await prove({ chainId, circuit: 'ragequit_main', input: ragequitInput(ragequitRequest(note, context)) });
        if (!ragequitSignalsMatch(note, context, p.publicSignals)) throw new PrivacyToolError('The exit proof describes a different note; nothing was built.');
        const data = exitRagequitCalldata(pool, p.proof, p.publicSignals, exit.salt as Hex);
        const sim = await simulate(rc, from, adapter, data);
        if (sim.status === 'reverted') return { ok: false, refused: 'simulation reverted', reason: sim.reason };
        return out('exit_ragequit', from, adapter, data, sim, `Emergency exit of ${amount} from ${pool} through ${adapter} (exitRagequit)`);
      }

      const depositor = (await rc.client.readContract({ address: pool, abi: POOL_ABI, functionName: 'depositors', args: [BigInt(note.label!)] })) as Address;
      if (!depositor || depositor === NATIVE) return { ok: false, refused: 'no depositor', reason: 'The pool has no depositor for this note’s label, so it has no public exit (only an approved private withdrawal).' };
      const s = await senderFor(rc, getAddress(depositor));
      if (s.kind === 'unknown_contract') return { ok: false, refused: 'depositor is an unknown contract', reason: `The deposit was made by the contract ${getAddress(depositor)}, which is not an Omega agent wallet: only that contract can call ragequit on ${pool}.` };
      if (want && want !== s.from) return { ok: false, refused: 'wrong owner', reason: s.kind === 'agent_wallet' ? `The deposit was made by the agent wallet ${s.wallet}; only its owner ${s.from} can take it out publicly.` : `Only the depositor ${s.from} can take this note out publicly.` };

      let inner: Hex;
      let notice: string | undefined;
      if (poolInfo.kind === 'quantum') {
        if (!note.pq) return { ok: false, refused: 'no one-time key', reason: 'This Quantum Privacy Pool note has no one-time key in the notes file.' };
        const scope = (await readScope(rc, pool)) as bigint;
        const auth = signAuth(note.pq.seed as Hex, ragequitAuthMessage(chainId, pool, scope, BigInt(note.value), BigInt(note.label!), nullifierHashOf(BigInt(note.nullifier)), getAddress(depositor)));
        inner = quantumRagequitCalldata({ value: BigInt(note.value), label: BigInt(note.label!), nullifier: BigInt(note.nullifier), secret: BigInt(note.secret) }, auth);
        notice = 'A Quantum Privacy Pool ragequit carries the note’s preimage in its calldata by design; it is bound to this depositor by the note’s one-time ML-DSA signature, so a copy is useless to anyone else. Send it only from the account shown.';
      } else {
        const context = (await rc.client.readContract({ address: pool, abi: POOL_ABI, functionName: 'ragequitContext', args: [getAddress(depositor)] })) as bigint;
        const p = await prove({ chainId, circuit: 'ragequit_main', input: ragequitInput(ragequitRequest(note, context)) });
        if (!ragequitSignalsMatch(note, context, p.publicSignals)) throw new PrivacyToolError('The exit proof describes a different note or depositor; nothing was built.');
        inner = ragequitCalldata(p.proof, p.publicSignals);
      }
      if (s.kind === 'account') {
        const sim = await simulate(rc, s.from, pool, inner);
        if (sim.status === 'reverted') return { ok: false, refused: 'simulation reverted', reason: sim.reason };
        return out('ragequit', s.from, pool, inner, sim, `Emergency exit of ${amount} from ${pool} back to the depositor ${s.from} (ragequit)`, notice);
      }
      const data = encodeFunctionData({ abi: OWNER_ABI, functionName: 'ownerExecute', args: [pool, 0n, inner] });
      const sim = await simulate(rc, s.from, s.wallet, data);
      if (sim.status === 'reverted') return { ok: false, refused: 'simulation reverted', reason: sim.reason };
      return {
        ...out('agent_wallet_ragequit', s.from, s.wallet, data, sim, `As the owner of agent wallet ${s.wallet}: ownerExecute ragequit on ${pool}, returning ${amount} to the wallet`, notice),
        agentWallet: { address: s.wallet, version: s.version, owner: s.from, after: `The ${info.symbol} goes back to the agent wallet; take it out with omega_agent_wallet_build action withdraw.` },
      };

      function out(kind: string, from: Address, to: Address, data: Hex, sim: Awaited<ReturnType<typeof simulate>>, description: string, n?: string) {
        return {
          ok: true,
          kind,
          note: publicNote(note),
          amount,
          transactions: [{ step: 1, description, to, data, value: '0', chainId, from }],
          simulation: sim,
          public: 'A ragequit is public: it shows on chain that this deposit and this exit belong together. For privacy, use omega_privacy_withdraw_build once the pool approved the deposit.',
          ...(n ? { notice: n } : {}),
          howToSend: `Sign and send from ${from} on chain ${chainId}, unchanged. Afterwards mark the note exited in the Omega app (Check for money / refresh), or it shows as spent there.`,
        };
      }
    },

    /**
     * The private withdrawal of a whole note to `recipient`: the relayer request (not sent) or, with mode "self", the
     * pool.withdraw transaction for `account`. The whole note leaves, so no change note (no new secret) is created.
     */
    async privacyWithdrawBuild(i: { notesFile: string; noteId?: string; precommitment?: string; commitment?: string; recipient: string; chainId?: number; mode?: 'relayer' | 'self'; account?: string; depositTxHash?: string }) {
      const { chainId, st } = chainOf(i.chainId);
      const rc = o.readClientFor(chainId);
      if (!isAddress(i.recipient, { strict: false }) || getAddress(i.recipient) === NATIVE) throw new PrivacyToolError('recipient must be a non-zero 0x address.');
      const recipient = getAddress(i.recipient);
      const all = await readNotesFile(i.notesFile, env);
      const picked = pickNote(all, i, chainId);
      const poolInfo = poolOf(st, picked.pool);
      const quantum = poolInfo.kind === 'quantum';
      const mode = i.mode ?? (quantum ? 'self' : 'relayer');
      if (picked.status === 'spent' || picked.status === 'exited') return { ok: false, refused: 'note already used', reason: `The notes file marks this note ${picked.status}.` };
      if (quantum && mode === 'relayer') return { ok: false, refused: 'relayer does not serve quantum pools', reason: 'The relayer does not send Quantum Privacy Pool withdrawals. Use mode "self" with an account that holds a little ETH for gas.' };
      if (quantum && !picked.pq) return { ok: false, refused: 'no one-time key', reason: 'This Quantum Privacy Pool note has no one-time key in the notes file.' };
      const r = await resolveNote(rc, st, picked, i.depositTxHash);
      if ('pending' in r) return { ok: false, refused: 'deposit not found', reason: r.pending };
      const note = r.note;
      const pool = getAddress(note.pool);
      if (await isSpent(rc, note)) return { ok: false, refused: 'note already spent', reason: 'This note was already withdrawn or exited on chain (its nullifier is used).' };
      const value = BigInt(note.value);
      const info = await assetInfo(rc, note.asset);
      const f = (v: bigint) => `${formatUnits(v, info.decimals)} ${info.symbol}`;

      let relay: { processor: Address; feeRecipient: Address; fee: bigint };
      let relayer: { url: string; quoteId: string; expiresAt: string } | null = null;
      if (mode === 'relayer') {
        const url = relayerUrlFor(chainId);
        if (!url) return { ok: false, refused: 'no relayer', reason: `No privacy relayer is configured for ${chainName(chainId)} (set OMEGA_PRIVACY_RELAYER_URL_${chainId}). Use mode "self" with a fresh account, or the public exit.` };
        let q;
        try {
          q = z
            .object({ quoteId: z.string().max(80), chainId: z.number(), minFee: z.string().regex(/^\d{1,78}$/), feeRecipient: z.string().regex(/^0x[0-9a-fA-F]{40}$/), processor: z.string().regex(/^0x[0-9a-fA-F]{40}$/), expiresAt: z.string().max(40) })
            .passthrough()
            .parse(await getJson(`${url}/v1/quote?pool=${pool}`));
        } catch (e) {
          return { ok: false, refused: 'relayer unavailable', reason: `The relayer at ${new URL(url).origin} gave no valid quote (${(e as Error).message.slice(0, 80)}).` };
        }
        if (q.chainId !== chainId) return { ok: false, refused: 'relayer chain mismatch', reason: `The relayer quoted chain ${q.chainId}, not ${chainId}.` };
        relay = { processor: getAddress(q.processor), feeRecipient: getAddress(q.feeRecipient), fee: BigInt(q.minFee) };
        if (relay.fee * 100n > value * BigInt(RELAY_FEE_CAP_PCT)) return { ok: false, refused: 'relay fee too high', reason: `The relayer asks ${f(relay.fee)}, more than ${RELAY_FEE_CAP_PCT}% of ${f(value)}. Use mode "self" instead.` };
        relayer = { url, quoteId: q.quoteId, expiresAt: q.expiresAt };
      } else {
        if (!i.account || !isAddress(i.account, { strict: false })) throw new PrivacyToolError('mode "self" needs account: the address that will send the withdrawal (it pays the gas and becomes its public sender).');
        const me = getAddress(i.account);
        relay = { processor: me, feeRecipient: me, fee: 0n };
      }
      const built: BuiltAction = { kind: 'withdraw', adapter: recipient, data: '0x', withdrawn: value };
      const w = withdrawalFor(built, relay);
      const asp = await aspSet(rc, st, pool, true);
      if ('problem' in asp) return { ok: false, refused: 'approved list unavailable', reason: `${asp.problem} The public exit (omega_privacy_ragequit_build) does not need it.` };
      if (!asp.labels.includes(BigInt(note.label!))) return { ok: false, refused: 'not approved yet', reason: 'The pool’s approval service (ASP) has not approved this deposit yet, so it cannot be withdrawn privately. Try later, or use the public exit (omega_privacy_ragequit_build).' };
      let tree;
      try {
        tree = await readPoolTree(rc, pool, st.fromBlock);
      } catch {
        return { ok: false, refused: 'pool tree unavailable', reason: `The pool's deposits could not be read.${logHint(chainId)}` };
      }
      const scope = (await readScope(rc, pool)) as bigint;
      const ctx = computeShieldedContext(chainId, pool, scope, w);
      const changePq = quantum ? newPqSeed() : null;
      const ch = newSecrets();
      const change = changePq ? { ...ch, precommitment: quantumPrecommitment(ch.nullifier, ch.secret, authKeyHashOfSeed(changePq)) } : ch;
      let req;
      try {
        req = proofRequest({ note, leaves: tree.leaves, aspLabels: asp.labels, withdrawn: value, context: ctx, change, ...(quantum ? { pq: { authKeyHash: authKeyHashOfSeed(note.pq!.seed as Hex), newAuthKeyHash: authKeyHashOfSeed(changePq!) } } : {}) });
      } catch (e) {
        return { ok: false, refused: 'note not in the pool tree', reason: (e as Error).message.slice(0, 200) };
      }
      const p = await prove({ chainId, circuit: req.circuit, input: withdrawInput(req) });
      if (!contextMatches(chainId, pool, scope, w, p.publicSignals)) throw new PrivacyToolError('The proof is bound to a different withdrawal than the one built; nothing was built.');
      if (p.publicSignals[2] !== value.toString() || p.publicSignals[4] !== asp.root.toString()) throw new PrivacyToolError('The proof withdraws a different amount or uses a different approved list; nothing was built.');
      const data = quantum
        ? quantumWithdrawCalldata(w, p.proof, p.publicSignals, signAuth(note.pq!.seed as Hex, withdrawAuthMessage(chainId, pool, scope, p.publicSignals)))
        : withdrawCalldata(w, p.proof, p.publicSignals);
      const common = {
        ok: true,
        mode,
        note: publicNote(note),
        withdrawal: { amount: f(value), recipient, recipientGets: f(value - relay.fee), relayFee: f(relay.fee), processor: w.processor },
        anonymitySet: tree.deposits,
        aspSource: asp.source,
        poolCall: { to: pool, data, value: '0', chainId, from: w.processor, note: 'The exact pool.withdraw call; run omega_analyze_transaction on it if you like.' },
      };
      if (mode === 'relayer') {
        const body = relayerJobBody({ chainId, pool, w, proof: p.proof, publicSignals: p.publicSignals, quoteId: relayer!.quoteId });
        return {
          ...common,
          relayer: { ...relayer!, request: { method: 'POST', url: `${relayer!.url}/v1/jobs`, headers: { 'content-type': 'application/json', 'idempotency-key': `omega-mcp-${note.id}` }, body } },
          sent: false,
          howToSend: `Nothing was sent. To withdraw, POST relayer.request.body to ${relayer!.url}/v1/jobs before the quote expires (${relayer!.expiresAt}); the relayer pays the gas and sends pool.withdraw. The request holds only public data (proof and public signals), no secret. Afterwards mark the note spent in the Omega app.`,
        };
      }
      const sim = await simulate(rc, w.processor, pool, data);
      if (sim.status === 'reverted') return { ok: false, refused: 'simulation reverted', reason: sim.reason };
      return {
        ...common,
        transactions: [{ step: 1, description: `Private withdrawal of ${f(value)} from ${pool} to ${recipient}`, to: pool, data, value: '0', chainId, from: w.processor }],
        simulation: sim,
        warning: SELF_RELAY_WARNING,
        howToSend: `Sign and send from ${w.processor} on chain ${chainId}, unchanged. Afterwards mark the note spent in the Omega app.`,
      };
    },
  };
}

export type PrivacyTools = ReturnType<typeof createPrivacyTools>;
