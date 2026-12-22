/**
 * Fork test for the phone vault, step by step as a user does it on the phone (opt-in):
 *
 *   OMEGA_MOBILE_FORK=1 npx vitest run test/vaultPhone.fork.test.ts        (in apps/mobile; needs Foundry's anvil)
 *
 * A fresh LOCAL anvil fork of Robinhood Chain 4663 (port OMEGA_MOBILE_FORK_PORT, default 8821) with the LIVE contracts
 * (vaultFactoryV2 from contracts/deployments/4663/vaultfactory.json, the live fee config and payments fee address). The
 * fork reads from OMEGA_FORK_UPSTREAM when it is set (a private 4663 RPC with archive state, never committed or printed),
 * else from the public RPC (throttled, with retries). It is pinned to one block (OMEGA_FORK_BLOCK, else a few blocks
 * below the head). Nothing is sent to a real network.
 *
 * The app's own code runs, not a copy: the built-in wallet (src/wallet/service.ts, sealed in the web-preview memory
 * store), the device key in "secure storage" (src/platform/secureKeys.ts, same memory path) and its signer
 * (src/vault/session.ts), the backup words holder (src/vault/words.ts), the set-up and Activate review
 * (src/lib/vaultCreate.ts), the phone vault actions (src/lib/vaultPhone.ts) and the wallet's prepare / sign / send
 * (src/wallet/tx.ts). Only the RPC behind readClient() is pointed at the fork. The glue each screen adds is repeated
 * here in the same order (app/vault/create.tsx, app/vault/manage.tsx, app/vault/recover.tsx).
 *
 * Steps: wallet from 24 words → device key → vault set up with 24 NEW backup words (shown, three typed back, both proofs
 * kept) → Activate (createVault sent by the wallet) → deposit from the wallet → withdraw (the Omega fee out of the
 * amount) → the phone approves a second device and removes it → recovery started on a "new phone" with the typed
 * words (vault found from the words), cancelled by the linked phone, started again → wait → finish. Then a second
 * vault backed by the WALLET's own 24 words, recovery wait None, recovered with the wallet's words.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { forkBlock } from '../../../tests/fork/forkBlock.ts';
import { fileURLToPath } from 'node:url';
import { formatEther, keccak256, parseAbi, toHex, type Hex } from 'viem';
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
import { recoveryPhase } from '@omega/crypto';
import { analyzeTransaction, recoveryDelaySeconds } from '@omega/security';
import { importWallet } from '../src/wallet/service';
import { newMnemonic } from '../src/wallet/seedWallet';
import { prepareTx, signAndSend, type TxIntent } from '../src/wallet/tx';
import { createDeviceKey } from '../src/lib/vaultSetup';
import { loadDeviceContainer, storeDeviceContainer } from '../src/platform/secureKeys';
import { getState, session, setState, VaultCreateSchema } from '../src/state/store';
import { possessionDigest } from '@omega/crypto';
import { activationReview, prepareVaultCreate, type VaultBackup } from '../src/lib/vaultCreate';
import { wordCheckPositions } from '../src/lib/vaultWords';
import { vaultWords } from '../src/vault/words';
import { PHONE_VAULT_CHAIN, phoneAllowsNoDelay, phonePossession, phoneSigner, phoneVaultFactories, phoneVaultFactory, readVaultNow, readVaultWithdrawFee } from '../src/vault/phoneVault';
import {
  allChecksPass,
  buildPhoneCancelRecoveryAction,
  buildPhoneCancelRecoveryTx,
  buildPhoneEnrollTx,
  buildPhoneFinalizeRecoveryTx,
  buildPhoneRevokeAction,
  buildPhoneRevokeTx,
  buildPhoneTransferTx,
  checkPhoneCancelRecoveryTx,
  checkPhoneEnrollTx,
  checkPhoneFinalizeRecoveryTx,
  checkPhoneRevokeTx,
  checkPhoneTransferTx,
  containerSigner,
  findVaultByRecoveryKey,
  planPhoneWithdraw,
  planTotal,
  readPhoneVaultState,
  revokeBlocker,
  startPhoneRecovery,
  type ActionSigner,
  type BuiltTx,
  type VaultCheck,
} from '../src/lib/vaultPhone';
import { acceptOffer, PairingApprover, respondToOffer } from '../src/lib/pairingFlow';
import type { WalletAuth } from '../src/wallet/service';

const RUN = process.env.OMEGA_MOBILE_FORK === '1';
const PORT = Number(process.env.OMEGA_MOBILE_FORK_PORT ?? 8821);
const PUBLIC_RPC = 'https://rpc.mainnet.chain.robinhood.com';
const UPSTREAM = process.env.OMEGA_FORK_UPSTREAM || PUBLIC_RPC;
const PRIVATE = !!process.env.OMEGA_FORK_UPSTREAM;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const FACTORY_FILE = JSON.parse(readFileSync(path.resolve(HERE, '../../../contracts/deployments/4663/vaultfactory.json'), 'utf8')) as { contracts: { vaultFactoryV2: string } };
const FACTORY_V2 = FACTORY_FILE.contracts.vaultFactoryV2.toLowerCase() as `0x${string}`;

const WALLET_PASSWORD = 'fork wallet password 1';
const DEVICE_PASS = 'phone device passphrase';
const NEW_PHONE_PASS = 'new phone passphrase 2';
const TO = '0x000000000000000000000000000000000000e3f3' as const; // withdrawal recipient (synthetic, 0 ETH)
const AUTH: WalletAuth = { password: WALLET_PASSWORD };

const VAULT_ABI = parseAbi(['function isDeviceActive(bytes32) view returns (bool)', 'function activeDeviceCount() view returns (uint32)', 'function deviceEpoch() view returns (uint64)', 'function recoveryKeyHash() view returns (bytes32)', 'function nonce() view returns (uint256)']);
const FACTORY_ABI = parseAbi(['function isVault(address) view returns (bool)']);

/** Never print the private upstream. */
const redact = (s: string) => (PRIVATE ? s.split(UPSTREAM).join('<upstream>') : s);

describe.skipIf(!RUN)('phone vault on a fork of 4663: 24 words → device key → set-up → Activate → deposit → withdraw → recovery', () => {
  let anvil: ChildProcess | null = null;
  let anvilErr = '';
  const url = `http://127.0.0.1:${PORT}`;
  const note = (m: string) => console.log(`  · ${m}`);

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
  const read = <T,>(address: `0x${string}`, functionName: string, args: unknown[] = []) => rc().client.readContract({ address, abi: [...VAULT_ABI, ...FACTORY_ABI], functionName: functionName as never, args: args as never }) as Promise<T>;

  /**
   * The sign sheet (src/ui/sign.tsx) for one reviewed step: every decode-back check passed (the review blocks otherwise),
   * the wallet prepares (nonce, gas, fees) and simulates, the local screening is not high risk, then hold to sign:
   * signAndSend with the wallet password, until the receipt.
   */
  async function walletSends(label: string, intent: TxIntent, checks: VaultCheck[] = []) {
    if (checks.length) {
      const failed = checks.filter((k) => !k.ok);
      expect(failed, `${label}: failed checks ${JSON.stringify(failed)}`).toEqual([]);
      expect(allChecksPass(checks)).toBe(true);
    }
    const report = analyzeTransaction({ from: intent.from, to: intent.to, ...(intent.data ? { data: intent.data } : {}), value: intent.value ?? 0n }, { chainId: intent.chainId, walletChainId: intent.chainId, addressBook: [], now: Date.now() });
    expect(report.verdict, `${label}: screening`).not.toBe('high_risk');
    const prep = await prepareTx(intent);
    expect(prep.simulation, `${label}: simulation`).toEqual({ ok: true });
    const out = await signAndSend(prep, AUTH, () => undefined);
    if (out.stage !== 'confirmed') throw new Error(`${label}: ${out.stage} ${'reason' in out ? out.reason : ''}`);
    return { hash: out.hash, gas: prep.gas };
  }
  /** VaultStepsReview's stepFrom (src/ui/review.tsx): the intent for a built vault call. */
  const vaultIntent = (title: string, from: `0x${string}`, tx: BuiltTx): TxIntent => ({
    chainId: tx.chainId,
    from,
    to: tx.to,
    data: tx.data,
    value: tx.value,
    title,
    kind: 'vault_action',
    material: { chainId: tx.chainId, assetId: `${tx.chainId}:native`, amountRaw: '0', from: from.toLowerCase(), to: tx.to.toLowerCase(), valueRaw: tx.value.toString(), calldataHash: keccak256(tx.data) },
  });

  beforeAll(async () => {
    const bin = process.env.ANVIL_BIN ?? path.join(os.homedir(), '.foundry/bin/anvil');
    // Pin the fork to one recent block (the public RPC keeps old state for only minutes; a private RPC has archive state).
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
    // EIP-2935 block-hash history: mining block b writes slot (b-1) % 393168 of this system contract; seed the next slots
    // locally so mining never waits on the upstream (same fix as apps/extension/e2e/vaultFork.mjs).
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
  }, 300_000);
  afterAll(() => {
    anvil?.kill('SIGTERM');
    vaultWords.clear();
  });

  /** Vault set-up exactly as app/vault/create.tsx CreateVaultOnChain.create(), then Activate as app/vault/manage.tsx. */
  async function setUpAndActivate(wallet: `0x${string}`, src: { wallet: WalletAuth } | 'pending', days: number) {
    const factory = phoneVaultFactory()!;
    expect(factory, 'new vaults come from vaultFactoryV2').toBe(FACTORY_V2);
    const delay = recoveryDelaySeconds(days);
    if (delay === 0n) expect(phoneAllowsNoDelay(factory)).toBe(true);
    const recoveryKeyHash = await vaultWords.recoveryKey(PHONE_VAULT_CHAIN, src);
    const deviceKeyHash = getState().vault!.deviceKeyHash as `0x${string}`;
    const r = await prepareVaultCreate({
      rc: rc(),
      chainId: PHONE_VAULT_CHAIN,
      factory,
      deviceKeyHash,
      delaySeconds: delay,
      recoveryKeyHash,
      signDevice: (d, challengeHash) => phonePossession(possessionDigest(d, 1, deviceKeyHash, challengeHash), DEVICE_PASS),
      signRecovery: (d, challengeHash) => vaultWords.signPossession(d, challengeHash, src),
    });
    const backup: VaultBackup = src === 'pending' ? 'words' : 'wallet';
    // The kept set-up must pass the app's persisted-state schema, or it would be dropped on the next start.
    expect(VaultCreateSchema.safeParse(r.create).success).toBe(true);
    setState((s) => ({ vault: s.vault ? { ...s.vault, address: r.predicted, chainId: PHONE_VAULT_CHAIN, backup, recoveryDelayDays: days, create: r.create } : s.vault }));
    vaultWords.clear();
    note(`set-up signed on the phone (backup: ${backup}, wait ${days} d): vault ${r.predicted}, recovery key ${recoveryKeyHash.slice(0, 10)}…, both proofs kept`);

    // manage.tsx: no contract at the address yet → "Activate vault".
    const linked = getState().vault!;
    expect(await readPhoneVaultState(rc(), r.predicted, { factories: phoneVaultFactories() })).toBeNull();
    const a = await activationReview(rc(), { chainId: PHONE_VAULT_CHAIN, sender: wallet, predicted: linked.address!.toLowerCase() as `0x${string}`, deviceKeyHash: linked.deviceKeyHash as `0x${string}`, create: linked.create! as Parameters<typeof activationReview>[1]['create'], backup: linked.backup }, { simulate: true });
    const sent = await walletSends('Activate vault', vaultIntent('Create your vault', wallet, a.tx), a.checks);
    const vault = r.predicted;
    expect(await read<boolean>(FACTORY_V2, 'isVault', [vault])).toBe(true);
    expect(await read<boolean>(vault, 'isDeviceActive', [deviceKeyHash])).toBe(true);
    expect((await read<Hex>(vault, 'recoveryKeyHash')).toLowerCase()).toBe(recoveryKeyHash);
    const st = await readVaultNow(vault, deviceKeyHash);
    expect(st.isOmegaVault).toBe(true);
    expect(st.phoneActive).toBe(true);
    expect(st.recoveryDelay).toBe(delay);
    note(`Activate: createVault sent by the wallet (${sent.hash.slice(0, 12)}…, gas limit ${sent.gas}); the factory knows the vault, this phone's key is active, the recovery key is the words' key`);
    return { vault, deviceKeyHash, recoveryKeyHash };
  }

  /** app/vault/create.tsx step 1: a new device key, kept in secure storage, session unlocked. */
  async function newDeviceKey(label: string) {
    const r = createDeviceKey({ passphrase: DEVICE_PASS, chainId: PHONE_VAULT_CHAIN });
    await storeDeviceContainer(r.container, { requireBiometrics: false });
    r.container.fill(0);
    const now = Date.now();
    setState((s) => ({ vault: { deviceKeyHash: r.keyHash, deviceLabel: label, createdAt: now, kdf: 'Argon2id 19 MiB t=2', recoveryDelayDays: 7 }, devices: [...s.devices.filter((d) => !d.thisDevice), { keyHash: r.keyHash, label, addedAt: now, status: 'active-local', thisDevice: true }] }));
    session.unlock(now);
    setState({ locked: false }, false);
    return r.keyHash;
  }

  /** app/vault/recover.tsx go(): find the vault from the words, check them, start the recovery with a new phone key. */
  async function startRecovery(wallet: `0x${string}`, src: { wallet: WalletAuth } | { words: string }, expectVault: `0x${string}`) {
    const wordsHash = await vaultWords.recoveryKey(PHONE_VAULT_CHAIN, src);
    const found = await findVaultByRecoveryKey(rc(), PHONE_VAULT_CHAIN, phoneVaultFactories(), wordsHash);
    expect(found, 'the vault is found from the words alone').toBe(expectVault);
    const st = await readVaultNow(found!);
    expect(st.pending.executeAfter).toBe(0n);
    expect(wordsHash).toBe(st.recoveryKeyHash.toLowerCase());
    const r = await vaultWords.withPhrase(src, (m) => startPhoneRecovery({ chainId: PHONE_VAULT_CHAIN, state: st, devicePassphrase: NEW_PHONE_PASS, words: m }));
    await storeDeviceContainer(r.device.container, { requireBiometrics: false });
    r.device.container.fill(0);
    const sent = await walletSends('Start recovery', vaultIntent('Start recovery of your vault', wallet, r.tx), r.checks);
    const after = await readVaultNow(found!, r.device.keyHash);
    expect(after.pending.newDeviceKeyHash.toLowerCase()).toBe(r.device.keyHash.toLowerCase());
    expect(after.recoveryNonce).toBe(st.recoveryNonce + 1n);
    return { vault: found!, keyHash: r.device.keyHash, hash: sent.hash, after };
  }

  /**
   * Recovery on a "new phone" with the words; optionally a device that is still linked cancels the first attempt
   * (manage.tsx cancel()) and the new phone starts again. Then the wait passes and the new phone finishes.
   */
  async function recoverWith(wallet: `0x${string}`, src: { wallet: WalletAuth } | { words: string }, expectVault: `0x${string}`, linked?: { keyHash: `0x${string}`; sign: ActionSigner }) {
    if (linked) {
      const first = await startRecovery(wallet, src, expectVault);
      const s = first.after;
      const a = buildPhoneCancelRecoveryAction({ deviceKeyHash: linked.keyHash, pendingNewDeviceKeyHash: s.pending.newDeviceKeyHash, nonce: s.nonce, expiry: s.chainNow + 900n });
      const tx = buildPhoneCancelRecoveryTx(PHONE_VAULT_CHAIN, first.vault, a, await linked.sign(a));
      await walletSends('Cancel recovery', vaultIntent('Cancel the waiting recovery', wallet, tx), checkPhoneCancelRecoveryTx(tx, first.vault, { pendingKeyHash: s.pending.newDeviceKeyHash, nonce: s.nonce, signerKeyHash: linked.keyHash }));
      expect((await readVaultNow(first.vault)).pending.executeAfter).toBe(0n);
      note(`recovery started from the typed words (${first.keyHash.slice(0, 10)}…), then cancelled by the linked phone (CANCEL_RECOVERY)`);
    }
    const r = await startRecovery(wallet, src, expectVault);
    const found = r.vault;
    let after = r.after;
    const sent = { hash: r.hash };
    const ph = recoveryPhase(after.pending, after.chainNow);
    note(`recovery started from the words (${'words' in src ? 'typed' : 'the wallet’s'}), vault found from them: ${sent.hash.slice(0, 12)}…, new phone key ${r.keyHash.slice(0, 10)}… (${ph.kind === 'waiting' ? `${ph.secondsLeft} s to wait` : ph.kind})`);
    if (ph.kind === 'waiting') {
      const jump = Number(after.pending.executeAfter - after.chainNow) + 60;
      await rpc('evm_increaseTime', [jump]);
      await rpc('evm_mine');
      after = await readVaultNow(found, r.keyHash);
    }
    expect(recoveryPhase(after.pending, after.chainNow).kind).toBe('ready');
    const txF = buildPhoneFinalizeRecoveryTx(PHONE_VAULT_CHAIN, found);
    await walletSends('Finish recovery', vaultIntent('Finish recovery', wallet, txF), checkPhoneFinalizeRecoveryTx(txF, found, after));
    expect(await read<boolean>(found, 'isDeviceActive', [r.keyHash])).toBe(true);
    expect(Number(await read<number>(found, 'activeDeviceCount'))).toBe(1);
    return r.keyHash;
  }

  it('24-word wallet → device key → vault with NEW words → Activate → deposit → withdraw (fee out of the amount) → approve and remove a device → recovery with the typed words (cancelled once, then finished); then a vault backed by the wallet’s words (wait None)', async () => {
    const t0 = Date.now();
    // ---- 1. Built-in wallet from a 24-word phrase (wallet/import), funded on the fork only. ----
    const phrase = newMnemonic(24);
    await importWallet(WALLET_PASSWORD, 'mnemonic', phrase, { biometric: false });
    const w = getState().wallet!;
    expect(w.hasMnemonic).toBe(true);
    const wallet = w.selected as `0x${string}`;
    // A fresh address has no code; clear it anyway (some known test accounts carry an EIP-7702 delegation on 4663).
    for (const a of [wallet, TO]) await rpc('anvil_setCode', [a, '0x']);
    await rpc('anvil_setBalance', [wallet, toHex(10n ** 19n)]);
    note(`wallet ${wallet} imported from 24 words (sealed, memory store), 10 ETH on the fork`);

    // ---- 2. Device key on this phone. ----
    const deviceKey = await newDeviceKey('Fork phone');
    note(`device key ${deviceKey.slice(0, 10)}… made and kept in secure storage`);

    // ---- 3. Vault with 24 NEW backup words: shown, three typed back, then the set-up is signed and kept. ----
    const words = vaultWords.create();
    expect(words.length).toBe(24);
    await expect(vaultWords.recoveryKey(PHONE_VAULT_CHAIN, 'pending')).rejects.toThrow(/Type three/);
    const pos = wordCheckPositions(24, (n) => Math.floor(Math.random() * n));
    expect(vaultWords.check(pos.map((index) => ({ index, word: index === pos[0] ? 'wrong' : words[index]! })))).toBe(false);
    expect(vaultWords.check(pos.map((index) => ({ index, word: words[index]! })))).toBe(true);
    const A = await setUpAndActivate(wallet, 'pending', 2);
    expect(vaultWords.hasPending()).toBe(false);

    // ---- 4. Deposit: the wallet sends ETH to the vault address (Send tab). ----
    const dep = 2n * 10n ** 16n;
    await walletSends('Deposit', { chainId: 4663, from: wallet, to: A.vault, value: dep, title: 'Send ETH', kind: 'transfer', material: { chainId: 4663, assetId: '4663:native', amountRaw: dep.toString(), from: wallet.toLowerCase(), to: A.vault, valueRaw: dep.toString(), recipient: A.vault } });
    expect(await balance(A.vault)).toBe(dep);
    note(`deposit ${formatEther(dep)} ETH from the wallet`);

    // ---- 5. Withdraw 0.005 ETH to TO: the Omega fee comes out of the amount (manage.tsx withdraw()). ----
    const amount = 5n * 10n ** 15n;
    let st = await readVaultNow(A.vault, A.deviceKeyHash);
    const fee = await readVaultWithdrawFee();
    const plan = planPhoneWithdraw({ chainId: PHONE_VAULT_CHAIN, vault: A.vault, deviceKeyHash: A.deviceKeyHash, asset: null, amount, recipient: TO, nonce: st.nonce, expiry: st.chainNow + 900n }, fee, (v) => `${formatEther(v)} ETH`);
    expect(planTotal(plan)).toBe(amount);
    const sign = phoneSigner({ chainId: PHONE_VAULT_CHAIN, vault: A.vault }, DEVICE_PASS);
    const sinkBefore = fee.sink ? await balance(fee.sink) : 0n;
    for (const [i, a] of plan.actions.entries()) {
      const tx = buildPhoneTransferTx(PHONE_VAULT_CHAIN, A.vault, a, await sign(a));
      await walletSends(`withdraw step ${i + 1}`, vaultIntent(i === 0 ? 'Withdraw' : 'Pay the Omega fee', wallet, tx), checkPhoneTransferTx(tx, A.vault, { amount: a.amount, recipient: a.recipient, asset: null, nonce: a.nonce, signerKeyHash: A.deviceKeyHash }));
    }
    const expectedFee = fee.deployed ? (amount * BigInt(fee.bps)) / 10_000n : 0n;
    expect(await balance(TO)).toBe(amount - expectedFee);
    expect(await balance(A.vault)).toBe(dep - amount);
    if (fee.sink && expectedFee > 0n) expect((await balance(fee.sink)) - sinkBefore).toBe(expectedFee);
    st = await readVaultNow(A.vault, A.deviceKeyHash);
    expect(st.nonce).toBe(BigInt(plan.actions.length));
    note(`withdrew ${formatEther(amount)} ETH in ${plan.actions.length} signed step(s): ${formatEther(amount - expectedFee)} → recipient, Omega fee ${fee.bps} bps = ${expectedFee} wei → payments fee address; the vault paid exactly the amount typed`);

    // ---- 6. The phone approves a second device (pair/show: QR offer, 6-digit code), then removes it (devices). ----
    const approver = new PairingApprover({ chainId: PHONE_VAULT_CHAIN, vault: A.vault, approverKeyHash: A.deviceKeyHash });
    const offer = approver.start(st.chainNow);
    const other = respondToOffer(acceptOffer(offer.qr, { nowSeconds: st.chainNow + 1n }).offer, 'Second browser', { passphrase: 'second device pass' });
    const vp = approver.addText(other.text, st.chainNow + 2n)!;
    expect(vp.sas).toBe(other.sas);
    const enroll = approver.approve({ sasConfirmed: true, typedCode: other.sas, nonce: st.nonce, nowSeconds: st.chainNow + 3n });
    const txE = buildPhoneEnrollTx(PHONE_VAULT_CHAIN, A.vault, enroll, await sign(enroll), { publicKey: vp.response.publicKey, possessionSignature: vp.response.possessionSignature });
    await walletSends('Approve a new device', vaultIntent('Approve a new device', wallet, txE), checkPhoneEnrollTx(txE, A.vault, { newKeyHash: vp.newDeviceKeyHash, challengeHash: vp.challengeHash, nonce: st.nonce, signerKeyHash: A.deviceKeyHash }));
    st = await readVaultNow(A.vault, A.deviceKeyHash);
    expect(st.activeDeviceCount).toBe(2);
    expect(revokeBlocker(st, true)).toBeNull();
    const rv = buildPhoneRevokeAction({ deviceKeyHash: A.deviceKeyHash, revokeKeyHash: other.keyHash, nonce: st.nonce, expiry: st.chainNow + 900n });
    const txR = buildPhoneRevokeTx(PHONE_VAULT_CHAIN, A.vault, rv, await sign(rv));
    await walletSends('Remove a device', vaultIntent('Remove a device', wallet, txR), checkPhoneRevokeTx(txR, A.vault, { revokeKeyHash: other.keyHash, nonce: st.nonce, signerKeyHash: A.deviceKeyHash, activeDeviceCount: st.activeDeviceCount }));
    expect(await read<boolean>(A.vault, 'isDeviceActive', [other.keyHash])).toBe(false);
    expect(Number(await read<number>(A.vault, 'activeDeviceCount'))).toBe(1);
    note(`phone approved a second device ${other.keyHash.slice(0, 10)}… (code ${other.sas} on both screens), then removed it; 1 active device`);

    // ---- 7. Recovery on a "new phone" with the 24 words typed in (vault found from the words): the linked phone
    //         cancels the first attempt, the new phone starts again, the wait passes, finish. ----
    // The linked phone keeps its own key (the "new phone" here shares this test's secure storage).
    const linkedContainer = (await loadDeviceContainer({ requireBiometrics: false }))!;
    const linkedSign = containerSigner(linkedContainer, DEVICE_PASS, { chainId: PHONE_VAULT_CHAIN, vault: A.vault });
    const recoveredA = await recoverWith(wallet, { words: words.join(' ') }, A.vault, { keyHash: A.deviceKeyHash, sign: linkedSign });
    expect(await read<boolean>(A.vault, 'isDeviceActive', [A.deviceKeyHash])).toBe(false);
    expect(await read<bigint>(A.vault, 'deviceEpoch')).toBe(1n);
    note(`vault A recovered: key ${recoveredA.slice(0, 10)}… is the only device, the old key is inactive`);

    // ---- 8. Second vault backed by the WALLET's own 24 words, recovery wait None (vaultFactoryV2 only). ----
    await newDeviceKey('Fork phone 2');
    const B = await setUpAndActivate(wallet, { wallet: AUTH }, 0);
    expect(B.recoveryKeyHash).not.toBe(A.recoveryKeyHash);
    const recoveredB = await recoverWith(wallet, { wallet: AUTH }, B.vault);
    expect(await read<boolean>(B.vault, 'isDeviceActive', [B.deviceKeyHash])).toBe(false);
    note(`vault B (wallet's words, wait None) created and recovered at once with the wallet's words: key ${recoveredB.slice(0, 10)}…`);
    note(`total ${Math.round((Date.now() - t0) / 1000)} s`);
  }, 900_000);
});
