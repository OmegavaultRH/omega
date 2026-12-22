/**
 * Fork test for the privacy pools on the phone, step by step as a user does it (opt-in):
 *
 *   OMEGA_MOBILE_FORK=1 npx vitest run test/privacyPhone.fork.test.ts        (in apps/mobile; needs Foundry's anvil)
 *
 * A fresh LOCAL anvil fork of Robinhood Chain 4663 (port OMEGA_MOBILE_PRIVACY_FORK_PORT, default 8823) with the LIVE
 * privacy contracts (contracts/deployments/4663/privacy.json through @omega/chain). The fork reads from
 * OMEGA_FORK_UPSTREAM when it is set (a private 4663 RPC with archive state, never committed or printed), else from the
 * public RPC (throttled, with retries). Nothing is sent to a real network, and no Omega service is called (the network is
 * built without the relayer, so the approved list is read from the chain).
 *
 * The app's own code runs: the built-in wallet (src/wallet/service.ts) and its prepare / sign / send (src/wallet/tx.ts),
 * the pools as the phone reads them (src/privacy/network.ts), the pinned keys (phoneKeys.ts), the notes file
 * (notes.ts over a sealed file), the deposit / exit steps of the screens (flows.ts, intents.ts) and the phone prover:
 * the shared prover hands each job to the app's prover host (proverHost.ts), which makes the key files ready through
 * the key cache (keyCache.ts, files checked against the pinned list) and injects the request into the prover page. Here
 * the page is played by Node with snarkjs (test/privacyTestDevice.ts), with the same request and files as the WebView.
 * Every proof is then checked by the pool's on-chain verifier.
 *
 * Steps: wallet from 24 words → notes file → deposit ETH into the ETH privacy pool (note sealed first, leaf recorded
 * from the receipt) → emergency exit (ragequit proof made through the phone prover, sent by the wallet) → a second
 * deposit, the pool's approval list updated on the fork (impersonating its ASP postman) → private withdrawal of part of
 * the note to a fresh address, sent from the wallet (withdraw proof through the phone prover; the change note lands) →
 * Quantum Privacy Pool: deposit with a one-time ML-DSA key and an emergency exit signed with it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { forkBlock } from '../../../tests/fork/forkBlock.ts';
import { encodeFunctionData, getAddress, parseAbi, toHex, type Hex } from 'viem';
import type { ReadClient } from '@omega/chain';

const H = vi.hoisted(() => ({ rc: null as unknown }));
// The web-preview path of the secure-storage modules (memory only): the same code the app runs, minus the Keychain.
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('expo-secure-store', () => ({ WHEN_UNLOCKED_THIS_DEVICE_ONLY: 0 }));
// Every read and send of the app goes to the local fork.
vi.mock('../src/chain/reads', async (orig) => {
  const m = (await orig()) as Record<string, unknown>;
  const rc = () => {
    if (!H.rc) throw new Error('fork not started');
    return H.rc;
  };
  return { ...m, readClient: rc, readClientFor: (id: number) => (id === 4663 ? rc() : (() => { throw new Error(`no fork for chain ${id}`); })()) };
});

import { createReadClient } from '@omega/chain';
import { analyzeTransaction } from '@omega/security';
import { buildWithdraw, depositLabels, exitPathOf, isNoteSpent, merkleRoot, poolOf, prepareAction, proveAction, setPrivacyRuntime, settleAction, type Note, type PoolInfo, type ShieldedNetwork, type VaultContents } from '@omega/privacy';
import { importWallet, type WalletAuth } from '../src/wallet/service';
import { newMnemonic } from '../src/wallet/seedWallet';
import { prepareTx, signAndSend, type TxIntent } from '../src/wallet/tx';
import { getState } from '../src/state/store';
import { loadPhoneNetwork } from '../src/privacy/network';
import { phoneProvingKeys } from '../src/privacy/phoneKeys';
import { KeyCache } from '../src/privacy/keyCache';
import { phoneProverWorker } from '../src/privacy/proverHost';
import { fileSealedBackend, notes, notesStore, saveNotes, setNotesBackend, type TextFile } from '../src/privacy/notes';
import { markExited, prepareExit, privateBalances, settleDeposit, startDeposit } from '../src/privacy/flows';
import { selfWithdrawIntent } from '../src/privacy/intents';
import { diskFs, nodePage } from './privacyTestDevice';

const RUN = process.env.OMEGA_MOBILE_FORK === '1';
const PORT = Number(process.env.OMEGA_MOBILE_PRIVACY_FORK_PORT ?? 8823);
const PUBLIC_RPC = 'https://rpc.mainnet.chain.robinhood.com';
const UPSTREAM = process.env.OMEGA_FORK_UPSTREAM || PUBLIC_RPC;
const PRIVATE = !!process.env.OMEGA_FORK_UPSTREAM;
const WALLET_PASSWORD = 'fork wallet password 1';
const AUTH: WalletAuth = { password: WALLET_PASSWORD };
const FAST = { kind: 'scrypt', log2N: 10, r: 8, p: 1 } as const;
const TO = getAddress('0x000000000000000000000000000000000000c0de'); // private withdrawal recipient (synthetic)
const ASP_ABI = parseAbi(['function ASP_POSTMAN() view returns (address)', 'function setAspRoot(uint256 root, bytes32 metadata)']);

/** Never print the private upstream. */
const redact = (s: string) => (PRIVATE ? s.split(UPSTREAM).join('<upstream>') : s);

describe.skipIf(!RUN)('privacy pools on the phone, on a fork of 4663: deposit → emergency exit → private withdrawal → quantum pool', () => {
  let anvil: ChildProcess | null = null;
  let anvilErr = '';
  const url = `http://127.0.0.1:${PORT}`;
  const note = (m: string) => console.log(`  · ${m}`);
  let wallet: `0x${string}`;
  let net: ShieldedNetwork;
  const proofs: { circuit: string; ms: number }[] = [];

  async function rpc<T = any>(method: string, params: unknown[] = [], target = url): Promise<T> {
    for (let i = 0; ; i++) {
      try {
        const r = (await fetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).then((x) => x.json())) as { result?: T; error?: { message: string } };
        if (r.error) throw new Error(`${method}: ${r.error.message}`);
        return r.result as T;
      } catch (e) {
        if (i >= 6) throw new Error(redact(e instanceof Error ? e.message : String(e)));
        await new Promise((res) => setTimeout(res, 2_000 * (i + 1)));
      }
    }
  }
  const rc = (): ReadClient => H.rc as ReadClient;
  const balance = async (a: string) => BigInt(await rpc<string>('eth_getBalance', [a, 'latest']));
  const contents = (): VaultContents => {
    const s = notesStore.get();
    if (s.status !== 'unlocked') throw new Error(`notes are ${s.status}`);
    return s.contents;
  };
  const noteOf = (id: string): Note => contents().notes.find((n) => n.id === id)!;

  /** The sign sheet (src/ui/sign.tsx): screening not high risk, prepare + simulate, hold to sign, until the receipt. */
  async function walletSends(label: string, intent: TxIntent) {
    const report = analyzeTransaction({ from: intent.from, to: intent.to, ...(intent.data ? { data: intent.data } : {}), value: intent.value ?? 0n }, { chainId: intent.chainId, walletChainId: intent.chainId, addressBook: [], now: Date.now() });
    expect(report.verdict, `${label}: screening`).not.toBe('high_risk');
    const prep = await prepareTx(intent);
    expect(prep.simulation, `${label}: simulation`).toEqual({ ok: true });
    const out = await signAndSend(prep, AUTH, () => undefined);
    if (out.stage !== 'confirmed') throw new Error(`${label}: ${out.stage} ${'reason' in out ? out.reason : ''}`);
    const r = await rc().client.getTransactionReceipt({ hash: out.hash });
    return { hash: out.hash, fee: r.gasUsed * r.effectiveGasPrice };
  }

  beforeAll(async () => {
    const bin = process.env.ANVIL_BIN ?? path.join(os.homedir(), '.foundry/bin/anvil');
    const head = BigInt(await rpc<string>('eth_blockNumber', [], UPSTREAM));
    const block = forkBlock(4663, UPSTREAM) ?? head - 5n; // tests/fork-blocks.json (pinned from OMEGA_FORK_UPSTREAM)
    const cups = Number(process.env.OMEGA_FORK_CUPS ?? (PRIVATE ? 0 : 60));
    const limit = cups > 0 ? ['--compute-units-per-second', String(cups)] : ['--no-rate-limit'];
    anvil = spawn(bin, ['--fork-url', UPSTREAM, '--fork-block-number', block.toString(), '--port', String(PORT), '--host', '127.0.0.1', '--retries', '40', '--fork-retry-backoff', '2000', '--timeout', '60000', ...limit, '--silent'], { stdio: ['ignore', 'ignore', 'pipe'] });
    anvil.stderr?.on('data', (d: Buffer) => (anvilErr = (anvilErr + d.toString()).slice(-4000)));
    anvil.on('exit', (code) => code && console.error(`anvil exited with ${code}: ${redact(anvilErr).slice(-500)}`));
    for (let i = 0; ; i++) {
      try {
        const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }) }).then((x) => x.json());
        if (Number((r as { result: string }).result) !== 4663) throw new Error('the fork is not chain 4663');
        break;
      } catch (e) {
        if (i > 120 || (e instanceof Error && /not chain/.test(e.message))) throw new Error(`anvil fork did not start: ${redact(anvilErr).slice(-300)}`);
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    // EIP-2935 block-hash history: seed the next slots locally so mining never waits on the upstream.
    const HISTORY = '0x0000f90827f1c53a10cb7a02335b175320002935';
    const from = BigInt(await rpc<string>('eth_blockNumber'));
    const zero = `0x${'0'.repeat(64)}`;
    for (let i = 0; i < 2000; i += 500) {
      const body = [];
      for (let j = i; j < i + 500; j++) body.push({ jsonrpc: '2.0', id: j, method: 'anvil_setStorageAt', params: [HISTORY, `0x${((from + BigInt(j)) % 393168n).toString(16).padStart(64, '0')}`, zero] });
      await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    }
    H.rc = createReadClient(4663, { rpcUrl: url, timeoutMs: 120_000, retryCount: 4 });
    note(`fork of 4663 at block ${block} (${PRIVATE ? 'private upstream' : 'public RPC, throttled'}), port ${PORT}`);

    // The phone's wallet, funded on the fork. The account's EIP-7702 code (if any upstream) is cleared.
    await importWallet(WALLET_PASSWORD, 'mnemonic', newMnemonic(24), { biometric: false });
    wallet = getState().wallet!.accounts[0]!.address as `0x${string}`;
    for (const a of [wallet, TO]) await rpc('anvil_setCode', [a, '0x']);
    await rpc('anvil_setBalance', [wallet, toHex(10n ** 19n)]);

    // The phone prover: the app's host and key cache, the page played by Node.
    const keys = phoneProvingKeys(4663);
    const { cfs, dir } = diskFs();
    const cache = new KeyCache(cfs);
    setPrivacyRuntime({
      proverWorker: () => {
        const w = phoneProverWorker({ cache, keys: () => keys, page: nodePage(dir) });
        const post = w.postMessage.bind(w);
        const t0 = Date.now();
        // Timing only (the job itself goes through unchanged).
        (w as unknown as { postMessage: (j: { circuit: string }) => void }).postMessage = (j) => {
          const set = (w as unknown as { onmessage: ((e: { data: { t: string } }) => void) | null }).onmessage;
          (w as unknown as { onmessage: unknown }).onmessage = (e: { data: { t: string } }) => {
            if (e.data.t === 'proved') proofs.push({ circuit: j.circuit, ms: Date.now() - t0 });
            set?.(e);
          };
          post(j as never);
        };
        return w;
      },
    });
    net = await loadPhoneNetwork(rc(), 4663, () => keys, null);
    expect(net.deployed, net.notDeployedReason).toBe(true);
    expect(net.relayer).toBeNull();
    note(`pools read on chain: ${net.pools.map((p) => `${p.label} (fee ${p.vettingFeeBps} bps, min ${p.minDeposit})`).join('; ')}`);

    // The notes file (sealed text in "storage").
    let stored: string | null = null;
    const file: TextFile = { read: async () => stored, write: async (v) => void (stored = v), remove: async () => void (stored = null) };
    setNotesBackend(fileSealedBackend(file), FAST);
    await notes.load();
    await notes.create('fork notes passphrase');
  }, 600_000);

  afterAll(() => {
    anvil?.kill('SIGTERM');
  });

  const ethPool = (): PoolInfo => net.pools.find((p) => p.kind !== 'quantum' && p.symbol === 'ETH')!;

  /** app/pool/deposit.tsx: seal the note, the wallet sends pool.deposit, the leaf is recorded from the receipt. */
  async function deposit(pool: PoolInfo, amount: bigint) {
    const { noteId, tx } = await startDeposit(net, pool, wallet, amount, saveNotes);
    expect(noteOf(noteId).status).toBe('pending');
    const poolBefore = await balance(pool.address);
    const sent = await walletSends(`deposit into ${pool.label}`, tx.intent);
    expect(await settleDeposit(rc(), noteId, sent.hash, () => contents(), saveNotes)).toBe('unspent');
    const n = noteOf(noteId);
    expect(n).toMatchObject({ status: 'unspent', depositor: wallet });
    expect(n.label && n.commitment && n.leafIndex !== undefined).toBeTruthy();
    expect(await balance(pool.address)).toBe(poolBefore + amount);
    note(`deposit ${amount} wei into ${pool.label}: leaf ${n.leafIndex}, note value ${n.value} after the ${pool.vettingFeeBps} bps fee (${sent.hash.slice(0, 12)}…)`);
    return n;
  }

  /** app/pool/exit.tsx: the exit proof through the phone prover, the wallet sends it, the note is closed. */
  async function exit(n: Note, pool: PoolInfo) {
    expect(exitPathOf(n, contents().notes).kind).toBe('ragequit');
    const tx = await prepareExit(rc(), net, n, contents().notes, wallet, pool);
    const before = await balance(wallet);
    const sent = await walletSends(`emergency exit from ${pool.label}`, tx.intent);
    await markExited(n.id, sent.hash, saveNotes);
    expect(noteOf(n.id).status).toBe('exited');
    expect(await isNoteSpent(rc(), n)).toBe(true);
    expect(await balance(wallet)).toBe(before + BigInt(n.value) - sent.fee);
    note(`emergency exit of ${n.value} wei back to the wallet (${sent.hash.slice(0, 12)}…)`);
  }

  it('deposit ETH, then the emergency exit with a ragequit proof made through the phone prover', async () => {
    const pool = ethPool();
    const amount = pool.minDeposit > 10n ** 16n ? pool.minDeposit : 10n ** 16n;
    const n = await deposit(pool, amount);
    expect(privateBalances(net, contents()).find((b) => b.pool.address === pool.address)?.unspent).toBe(BigInt(n.value));
    await exit(n, pool);
    expect(proofs.filter((p) => p.circuit === 'ragequit_main')).toHaveLength(1);
    // A second exit of the same note is refused by the screens (the note is closed).
    await expect(prepareExit(rc(), net, noteOf(n.id), contents().notes, wallet, pool)).rejects.toThrow(/Already exited/);
  }, 600_000);

  it('private withdrawal of part of a note, sent from the wallet, with a withdraw proof through the phone prover', async () => {
    const pool = ethPool();
    const n = await deposit(pool, 2n * 10n ** 16n);
    // The pool's approval service on the fork: its postman publishes the root of every deposit label so far.
    const postman = await rc().client.readContract({ address: pool.address, abi: ASP_ABI, functionName: 'ASP_POSTMAN' });
    const root = merkleRoot(await depositLabels(rc(), pool.address, net.fromBlock));
    await rpc('anvil_impersonateAccount', [postman]);
    await rpc('anvil_setBalance', [postman, toHex(10n ** 18n)]);
    const h = await rpc<Hex>('eth_sendTransaction', [{ from: postman, to: pool.address, data: encodeFunctionData({ abi: ASP_ABI, functionName: 'setAspRoot', args: [root, `0x${'00'.repeat(32)}`] }) }]);
    expect((await rc().client.waitForTransactionReceipt({ hash: h })).status).toBe('success');
    await rpc('anvil_stopImpersonatingAccount', [postman]);
    note(`approval list on the fork: root ${root.toString().slice(0, 12)}… set by the pool's postman`);

    // app/pool/withdraw.tsx: review (self), prove, the wallet sends pool.withdraw, the outcome is recorded.
    const half = BigInt(n.value) / 2n;
    const built = buildWithdraw({ net, note: n, amount: half, recipient: TO });
    const prep = await prepareAction(rc(), net, n, built, { mode: 'self', account: wallet });
    expect(prep.analysis.verdict).not.toBe('high_risk');
    expect(prep.review.publicRows.length).toBeGreaterThan(0);
    const steps: string[] = [];
    const proved = await proveAction(rc(), net, prep, saveNotes, (s) => steps.push(s));
    expect(proved.aspSource).toBe('chain');
    expect(proved.changeNoteId).not.toBeNull();
    expect(noteOf(proved.changeNoteId!).status).toBe('pending');
    const toBefore = await balance(TO);
    const tx = selfWithdrawIntent(net.chainId, wallet, prep.source, proved.call, half, TO);
    const sent = await walletSends('private withdrawal', tx.intent);
    await settleAction(rc(), net, prep, proved, sent.hash, saveNotes);
    expect(await balance(TO)).toBe(toBefore + half);
    expect(noteOf(n.id).status).toBe('spent');
    const change = noteOf(proved.changeNoteId!);
    expect(change).toMatchObject({ status: 'unspent', value: (BigInt(n.value) - half).toString() });
    const w = proofs.find((p) => p.circuit === 'withdraw_main');
    note(`private withdrawal of ${half} wei to ${TO} (${sent.hash.slice(0, 12)}…); change note ${change.value} wei at leaf ${change.leafIndex}; withdraw proof ${w?.ms ?? '?'} ms in Node`);
    // The change note keeps the emergency exit of its deposit.
    await exit(change, pool);
  }, 900_000);

  it('Quantum Privacy Pool: deposit with a one-time ML-DSA key, emergency exit signed with it', async () => {
    const q = net.pools.find((p) => p.kind === 'quantum' && p.symbol === 'ETH');
    if (!q) return note('no ETH Quantum Privacy Pool active on this fork: skipped');
    const amount = q.minDeposit > 10n ** 16n ? q.minDeposit : 10n ** 16n;
    const n = await deposit(q, amount);
    expect(n.pq?.seed).toMatch(/^0x[0-9a-f]{64}$/);
    expect(poolOf(net, n.pool)?.kind).toBe('quantum');
    const before = proofs.length;
    await exit(n, q);
    expect(proofs.length).toBe(before); // signed with the note's key, no proof
  }, 600_000);

  it('summary', () => {
    note(`proofs through the phone prover path: ${proofs.map((p) => `${p.circuit} ${p.ms} ms`).join(', ')}`);
    expect(proofs.length).toBeGreaterThanOrEqual(2);
  });
});
