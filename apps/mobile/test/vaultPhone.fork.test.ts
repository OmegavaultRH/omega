/**
 * Script-level fork test for the phone vault actions (opt-in: OMEGA_MOBILE_FORK=1 pnpm --dir apps/mobile vitest run
 * test/vaultPhone.fork.test.ts). A fresh LOCAL anvil fork of Robinhood Chain 4663 (port OMEGA_MOBILE_FORK_PORT, default
 * 8821) holding the LIVE Omega contracts (no deploy; apps/web/e2e/omega-exec.mjs LIVE mode). Real ML-DSA-65 keys;
 * synthetic wallets only (anvil impersonation: no private key exists). Every phone step runs the MOBILE code the screens
 * call (src/lib/vaultPhone.ts, src/lib/pairingFlow.ts, src/lib/vaultSetup.ts) and is checked by its decode-back checks
 * and the local screening before it is sent. Nothing is sent to a real network.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { encodeFunctionData, keccak256, parseAbi, toHex, getAddress } from 'viem';
import { hexToBytes } from '@noble/hashes/utils.js';
import { createReadClient, resolveOmegaFee } from '@omega/chain';
import { mldsaKeygen, openContainer, possessionDigest, recoveryPhase, ROLE_DEVICE, ROLE_RECOVERY, signVaultDigest, toBase64Url, wipe } from '@omega/crypto';
import { acceptOffer, PairingApprover, respondToOffer } from '../src/lib/pairingFlow';
import { createDeviceKey, createRecovery } from '../src/lib/vaultSetup';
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
  parseKitText,
  planPhoneWithdraw,
  readPhoneVaultState,
  revokeBlocker,
  screenPhoneVaultTx,
  startPhoneRecovery,
  type BuiltTx,
  type VaultCheck,
} from '../src/lib/vaultPhone';

const RUN = process.env.OMEGA_MOBILE_FORK === '1';
const PORT = Number(process.env.OMEGA_MOBILE_FORK_PORT ?? 8821);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const TMP = path.join(os.tmpdir(), 'omega-mobile-fork');

// Synthetic wallets (no key exists; anvil auto-impersonation on the LOCAL fork only).
const OWNER = '0x000000000000000000000000000000000000e3f1'; // the website wallet that created the vault
const PHONE_WALLET = '0x000000000000000000000000000000000000e3f2'; // the phone's built-in wallet (sends the phone's steps)
const TO = '0x000000000000000000000000000000000000e3f3'; // withdrawal recipient (fresh, 0 ETH)
const DEVICE_PASS = 'device passphrase A1';
const PHONE_PASS = 'phone passphrase 22';
const KIT_PASS = 'recovery passphrase long one';

const FACTORY_ABI = parseAbi(['function createVault(((bytes pubkey, bytes signature) device, (bytes pubkey, bytes signature) recovery, bytes32 challengeHash, uint64 recoveryDelay, bytes32 userSalt) p) returns (address vault)', 'function predictVault(bytes32,bytes32,uint64,bytes32) view returns (address)']);
const VAULT_ABI = parseAbi(['function isDeviceActive(bytes32) view returns (bool)', 'function activeDeviceCount() view returns (uint32)', 'function deviceEpoch() view returns (uint64)', 'function pendingRecovery() view returns (bytes32, uint64)', 'function recoveryNonce() view returns (uint256)']);
const hx = (b: Uint8Array) => toHex(b);

type Exec = {
  rpc: (url: string, m: string, p?: unknown[]) => Promise<any>;
  call: (url: string, to: string, abi: unknown, fn: string, args?: unknown[]) => Promise<any>;
  balance: (url: string, a: string) => Promise<bigint>;
  startExecFork: (o: Record<string, unknown>) => Promise<{ url: string; contracts: Record<string, string>; forkBlock: number }>;
};

describe.skipIf(!RUN)('phone vault actions on a fork of 4663 (LIVE contracts)', () => {
  const procs: { kill: (s: string) => void; pid?: number }[] = [];
  let x: Exec;
  let url = '';
  let c: Record<string, string> = {};
  const log: string[] = [];
  const note = (m: string) => (log.push(m), console.log(`  · ${m}`));

  /** Send from an impersonated synthetic wallet; gas estimated on the fork (ML-DSA checks cost ~7.2M gas each). */
  async function send(from: string, tx: { to: string; data: string; value?: bigint }) {
    const gas = BigInt(await x.rpc(url, 'eth_estimateGas', [{ from, to: tx.to, data: tx.data, value: toHex(tx.value ?? 0n) }]));
    const hash = await x.rpc(url, 'eth_sendTransaction', [{ from, to: tx.to, data: tx.data, value: toHex(tx.value ?? 0n), gas: toHex((gas * 12n) / 10n) }]);
    for (let i = 0; i < 200; i++) {
      const r = await x.rpc(url, 'eth_getTransactionReceipt', [hash]);
      if (r) {
        if (r.status !== '0x1') throw new Error(`tx to ${tx.to} reverted`);
        return r;
      }
      await new Promise((res) => setTimeout(res, 100));
    }
    throw new Error('no receipt');
  }
  /** The phone review: every decode-back check passes and the local analyzer does not block; then it is sent. */
  async function phoneSend(label: string, tx: BuiltTx, checks: VaultCheck[]) {
    const failed = checks.filter((k) => !k.ok);
    expect(failed, `${label}: failed checks ${JSON.stringify(failed)}`).toEqual([]);
    expect(allChecksPass(checks)).toBe(true);
    const report = screenPhoneVaultTx(PHONE_WALLET, tx);
    expect(report.verdict, `${label}: screening ${report.verdict}`).not.toBe('block');
    return send(PHONE_WALLET, tx);
  }
  const rc = () => createReadClient(4663, { rpcUrl: url, timeoutMs: 60_000, retryCount: 0 });

  beforeAll(async () => {
    mkdirSync(TMP, { recursive: true });
    const p = path.resolve(HERE, '../../web/e2e/omega-exec.mjs');
    x = (await import(/* @vite-ignore */ p)) as Exec;
    const f = await x.startExecFork({ procs, tmp: TMP, port: PORT, warm: false, live: true, touch: [OWNER, PHONE_WALLET, TO], log: note });
    url = f.url;
    c = f.contracts;
    for (const a of [OWNER, PHONE_WALLET]) await x.rpc(url, 'anvil_setBalance', [a, toHex(100n * 10n ** 18n)]);
  }, 300_000);
  afterAll(() => {
    for (const p of procs) {
      try {
        p.kill('SIGTERM');
      } catch {}
    }
  });

  it('website vault → phone linked → phone withdraws (exact fee) → phone adds and removes a device → phone recovery (cancel, restart, finish)', async () => {
    const t0 = Date.now();
    // ---- 1. A vault created on the website side: device key A + recovery kit, through the LIVE factory. ----
    const A = createDeviceKey({ passphrase: DEVICE_PASS, chainId: 4663 });
    const kit = createRecovery({ passphrase: KIT_PASS, chainId: 4663 });
    const delay = 2n * 86_400n;
    const userSalt = keccak256(new TextEncoder().encode(`mobile-fork-${Date.now()}`));
    const challengeHash = keccak256(new TextEncoder().encode(`mobile-fork-challenge-${Date.now()}`));
    const predicted = (await x.call(url, c.vaultFactory!, FACTORY_ABI, 'predictVault', [A.keyHash, kit.recoveryKeyHash, delay, userSalt])).toLowerCase() as `0x${string}`;
    const domain = { chainId: 4663, vault: predicted };
    const pop = (container: Uint8Array, pass: string, role: 1 | 2, keyHash: `0x${string}`) => {
      const { seed } = openContainer(container, pass, { role: role === 1 ? ROLE_DEVICE : ROLE_RECOVERY });
      const kp = mldsaKeygen(seed);
      try {
        return { pubkey: hx(kp.publicKey), signature: hx(signVaultDigest(kp.secretKey, hexToBytes(possessionDigest(domain, role, keyHash, challengeHash).slice(2)))) };
      } finally {
        wipe(seed, kp.secretKey);
      }
    };
    await send(OWNER, { to: c.vaultFactory!, data: encodeFunctionData({ abi: FACTORY_ABI, functionName: 'createVault', args: [{ device: pop(A.container, DEVICE_PASS, 1, A.keyHash), recovery: pop(kit.container, KIT_PASS, 2, kit.recoveryKeyHash), challengeHash, recoveryDelay: delay, userSalt }] }) });
    const vault = predicted;
    await send(OWNER, { to: vault, data: '0x', value: 5n * 10n ** 17n });
    note(`vault ${vault} created through the live factory ${c.vaultFactory}, 0.5 ETH deposited`);

    // ---- 2. The phone is linked as a second device (phone = the NEW device; website A approves). ----
    const approverA = new PairingApprover({ chainId: 4663, vault, approverKeyHash: A.keyHash });
    let st = (await readPhoneVaultState(rc(), vault, { factories: [c.vaultFactory!.toLowerCase() as `0x${string}`] }))!;
    expect(st.isOmegaVault).toBe(true);
    const offerA = approverA.start(st.chainNow);
    const ctx = acceptOffer(offerA.qr, { nowSeconds: st.chainNow + 2n, expectedVault: vault });
    const phone = respondToOffer(ctx.offer, 'Test phone', { passphrase: PHONE_PASS });
    let v = null;
    for (const fr of phone.frames) v = approverA.addFrame(fr, st.chainNow + 3n);
    expect(v!.sas).toBe(phone.sas);
    const enrollPhone = approverA.approve({ sasConfirmed: true, typedCode: phone.sas, nonce: st.nonce, nowSeconds: st.chainNow + 4n });
    const sigA = await containerSigner(A.container, DEVICE_PASS, domain)(enrollPhone);
    const txLink = buildPhoneEnrollTx(4663, vault, enrollPhone, sigA, { publicKey: v!.response.publicKey, possessionSignature: v!.response.possessionSignature });
    await send(OWNER, txLink);
    st = (await readPhoneVaultState(rc(), vault, { phoneKeyHash: phone.keyHash }))!;
    expect(st.phoneActive).toBe(true);
    expect(st.activeDeviceCount).toBe(2);
    note(`phone key ${phone.keyHash.slice(0, 10)}… linked (code ${phone.sas} on both screens); 2 active devices`);

    // ---- 3. The phone approves a withdrawal: 0.1 ETH + the live VAULT_WITHDRAW fee to the payments sink. ----
    const phoneSign = containerSigner(phone.container, PHONE_PASS, domain);
    const fee = await resolveOmegaFee(rc(), 'VAULT_WITHDRAW');
    expect(fee.deployed).toBe(true);
    expect(fee.charger?.toLowerCase()).toBe(c.paymentsFeeSink);
    const amount = 10n ** 17n;
    const plan = planPhoneWithdraw({ chainId: 4663, vault, deviceKeyHash: phone.keyHash, asset: null, amount, recipient: TO, nonce: st.nonce, expiry: st.chainNow + 900n }, { bps: fee.bps, deployed: fee.deployed, sink: fee.charger!.toLowerCase() as `0x${string}` });
    const expectedFee = (amount * BigInt(fee.bps)) / 10_000n;
    expect(plan.actions.length).toBe(expectedFee > 0n ? 2 : 1);
    const sinkBefore = await x.balance(url, c.paymentsFeeSink!);
    const vaultBefore = await x.balance(url, vault);
    for (const [i, a] of plan.actions.entries()) {
      const proof = await phoneSign(a);
      const tx = buildPhoneTransferTx(4663, vault, a, proof);
      await phoneSend(`withdraw step ${i + 1}`, tx, checkPhoneTransferTx(tx, vault, { amount: a.amount, recipient: a.recipient, asset: null, nonce: a.nonce, signerKeyHash: phone.keyHash }));
    }
    const got = await x.balance(url, TO);
    const sinkGot = (await x.balance(url, c.paymentsFeeSink!)) - sinkBefore;
    const vaultPaid = vaultBefore - (await x.balance(url, vault));
    // The Omega fee comes out of the amount: the vault pays exactly the amount typed.
    expect(got).toBe(amount - expectedFee);
    expect(sinkGot).toBe(expectedFee);
    expect(vaultPaid).toBe(amount);
    note(`phone withdrew ${amount} wei: ${amount - expectedFee} → ${TO}, Omega fee ${fee.bps} bps = ${expectedFee} wei → payments sink ${c.paymentsFeeSink} (exact); vault paid ${vaultPaid}`);

    // ---- 4. The phone approves a THIRD device (phone = approver), then removes it again. ----
    st = (await readPhoneVaultState(rc(), vault))!;
    const approverPhone = new PairingApprover({ chainId: 4663, vault, approverKeyHash: phone.keyHash });
    const offerP = approverPhone.start(st.chainNow);
    const third = respondToOffer(acceptOffer(offerP.qr, { nowSeconds: st.chainNow + 1n }).offer, 'Third browser', { passphrase: 'third device pass' });
    const vp = approverPhone.addText(third.text, st.chainNow + 2n)!;
    const enroll3 = approverPhone.approve({ sasConfirmed: true, typedCode: third.sas, nonce: st.nonce, nowSeconds: st.chainNow + 3n });
    const tx3 = buildPhoneEnrollTx(4663, vault, enroll3, await phoneSign(enroll3), { publicKey: vp.response.publicKey, possessionSignature: vp.response.possessionSignature });
    await phoneSend('phone approves a new device', tx3, checkPhoneEnrollTx(tx3, vault, { newKeyHash: vp.newDeviceKeyHash, challengeHash: vp.challengeHash, nonce: st.nonce, signerKeyHash: phone.keyHash }));
    expect(Number(await x.call(url, vault, VAULT_ABI, 'activeDeviceCount'))).toBe(3);
    note(`phone approved a third device ${third.keyHash.slice(0, 10)}… (code ${third.sas}); 3 active devices`);
    st = (await readPhoneVaultState(rc(), vault))!;
    expect(revokeBlocker(st, true)).toBeNull();
    const rv = buildPhoneRevokeAction({ deviceKeyHash: phone.keyHash, revokeKeyHash: third.keyHash, nonce: st.nonce, expiry: st.chainNow + 900n });
    const txR = buildPhoneRevokeTx(4663, vault, rv, await phoneSign(rv));
    await phoneSend('phone removes a device', txR, checkPhoneRevokeTx(txR, vault, { revokeKeyHash: third.keyHash, nonce: st.nonce, signerKeyHash: phone.keyHash }));
    expect(await x.call(url, vault, VAULT_ABI, 'isDeviceActive', [third.keyHash])).toBe(false);
    expect(Number(await x.call(url, vault, VAULT_ABI, 'activeDeviceCount'))).toBe(2);
    note('phone removed the third device (REVOKE_DEVICE); 2 active devices');

    // ---- 5. Recovery FROM THE PHONE: a new phone (all devices "lost") starts with the kit text; the linked phone
    //         cancels it; the new phone starts again; the clock moves past the delay; finish. ----
    const kitText = `omgk:${toBase64Url(kit.container)}`;
    st = (await readPhoneVaultState(rc(), vault))!;
    const r1 = startPhoneRecovery({ chainId: 4663, state: st, kit: parseKitText(kitText), kitPassphrase: KIT_PASS, devicePassphrase: 'new phone passphrase' });
    await phoneSend('phone starts recovery', r1.tx, r1.checks);
    st = (await readPhoneVaultState(rc(), vault))!;
    expect(st.pending.newDeviceKeyHash).toBe(r1.device.keyHash);
    const ph = recoveryPhase(st.pending, st.chainNow);
    expect(ph.kind).toBe('waiting');
    const n1 = st.recoveryNonce;
    note(`new phone started recovery → ${r1.device.keyHash.slice(0, 10)}… (${ph.kind === 'waiting' ? `${ph.secondsLeft} s left` : ph.kind})`);
    const cancel = buildPhoneCancelRecoveryAction({ deviceKeyHash: phone.keyHash, pendingNewDeviceKeyHash: st.pending.newDeviceKeyHash, nonce: st.nonce, expiry: st.chainNow + 900n });
    const txC = buildPhoneCancelRecoveryTx(4663, vault, cancel, await phoneSign(cancel));
    await phoneSend('linked phone cancels recovery', txC, checkPhoneCancelRecoveryTx(txC, vault, { pendingKeyHash: st.pending.newDeviceKeyHash, nonce: st.nonce, signerKeyHash: phone.keyHash }));
    expect((await x.call(url, vault, VAULT_ABI, 'pendingRecovery'))[1]).toBe(0n);
    note('linked phone cancelled it (CANCEL_RECOVERY)');
    st = (await readPhoneVaultState(rc(), vault))!;
    const r2 = startPhoneRecovery({ chainId: 4663, state: st, kit: parseKitText(kitText), kitPassphrase: KIT_PASS, devicePassphrase: 'new phone passphrase' });
    await phoneSend('phone starts recovery again', r2.tx, r2.checks);
    st = (await readPhoneVaultState(rc(), vault))!;
    expect(st.recoveryNonce).toBe(n1 + 1n);
    const jump = Number(st.pending.executeAfter - st.chainNow) + 60;
    await x.rpc(url, 'evm_increaseTime', [jump]);
    await x.rpc(url, 'evm_mine', []);
    st = (await readPhoneVaultState(rc(), vault))!;
    expect(recoveryPhase(st.pending, st.chainNow).kind).toBe('ready');
    const txF = buildPhoneFinalizeRecoveryTx(4663, vault);
    await phoneSend('phone finishes recovery', txF, checkPhoneFinalizeRecoveryTx(txF, vault, st));
    const epoch = await x.call(url, vault, VAULT_ABI, 'deviceEpoch');
    const count = Number(await x.call(url, vault, VAULT_ABI, 'activeDeviceCount'));
    expect(epoch).toBe(1n);
    expect(count).toBe(1);
    expect(await x.call(url, vault, VAULT_ABI, 'isDeviceActive', [r2.device.keyHash])).toBe(true);
    expect(await x.call(url, vault, VAULT_ABI, 'isDeviceActive', [phone.keyHash])).toBe(false);
    expect(await x.call(url, vault, VAULT_ABI, 'isDeviceActive', [r1.device.keyHash])).toBe(false);
    note(`recovery nonce ${n1} → ${n1 + 1n}; clock +${jump} s; finished: epoch ${epoch}, ${count} active device (the recovered phone key ${r2.device.keyHash.slice(0, 10)}…); old keys inactive`);
    note(`total ${Math.round((Date.now() - t0) / 1000)} s; vault ${getAddress(vault)}`);
  }, 600_000);
});
