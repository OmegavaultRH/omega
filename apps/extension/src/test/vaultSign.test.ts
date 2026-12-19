import { describe, expect, it } from 'vitest';
import { buildVaultAction, possessionDigest, vaultAuthDigest, verifyVaultDigest } from '@omega/crypto';
import { buildVaultTransferTx, checkVaultTransferTx } from '@omega/security';
import { getAddress, hexToBytes, keccak256 } from 'viem';
import { makeApp, makeEnv } from './fakeEnv.ts';
import { call } from './helpers.ts';
import { MUTATING, NO_LEDGER_PAYLOAD } from '../shared/messages.ts';

const PASS = 'correct horse battery';
const VAULT = '0x1234567890abcdef1234567890abcdef12345678' as const;
const TO = '0x00000000000000000000000000000000000000a1' as const;

async function unlockedApp() {
  const fx = makeEnv();
  const app = makeApp(fx);
  await call(app, 'vault.create', { passphrase: PASS, label: 'Laptop' });
  await call(app, 'vault.unlock', { passphrase: PASS });
  const keyHash = (await call(app, 'state.get')).vault.keyHash as `0x${string}`;
  return { fx, app, keyHash };
}

const wire = (a: ReturnType<typeof buildVaultAction>) => ({ ...a, amount: a.amount.toString(), maxFee: a.maxFee.toString(), nonce: a.nonce.toString(), expiry: a.expiry.toString() });

describe('vault.signAction / vault.signPossession (device key signs typed vault structures)', () => {
  it('signs a TRANSFER for this vault that verifies under the device key, and the built transaction passes the read-back checks', async () => {
    const { app, keyHash } = await unlockedApp();
    const action = buildVaultAction('TRANSFER', { deviceKeyHash: keyHash, amount: 5n, recipient: TO, nonce: 3n, expiry: 2_000_000_000n });
    const r = await call(app, 'vault.signAction', { chainId: 4663, vault: VAULT, action: wire(action) });
    expect(Object.keys(r).sort()).toEqual(['digest', 'keyHash', 'publicKey', 'signature']);
    expect(keccak256(r.publicKey)).toBe(keyHash);
    expect(r.digest).toBe(vaultAuthDigest({ chainId: 4663, vault: VAULT.toLowerCase() as `0x${string}` }, action));
    expect(verifyVaultDigest(hexToBytes(r.publicKey), hexToBytes(r.digest), hexToBytes(r.signature))).toBe(true);
    const tx = buildVaultTransferTx(4663, VAULT.toLowerCase() as `0x${string}`, action, { publicKey: hexToBytes(r.publicKey), signature: hexToBytes(r.signature) });
    expect(checkVaultTransferTx(tx, VAULT.toLowerCase() as `0x${string}`, { amount: 5n, recipient: TO, nonce: 3n, asset: null }).every((c) => c.ok)).toBe(true);
  });

  it('binds the signature to the chain and the vault (domain)', async () => {
    const { app, keyHash } = await unlockedApp();
    const action = buildVaultAction('TRANSFER', { deviceKeyHash: keyHash, amount: 1n, recipient: TO, nonce: 0n, expiry: 2_000_000_000n });
    const a = await call(app, 'vault.signAction', { chainId: 4663, vault: VAULT, action: wire(action) });
    const b = await call(app, 'vault.signAction', { chainId: 46630, vault: VAULT, action: wire(action) });
    expect(a.digest).not.toBe(b.digest);
    expect(verifyVaultDigest(hexToBytes(a.publicKey), hexToBytes(b.digest), hexToBytes(a.signature))).toBe(false);
  });

  it('refuses an action naming another device key, an invalid action, and a locked key', async () => {
    const { app, keyHash } = await unlockedApp();
    const other = buildVaultAction('TRANSFER', { deviceKeyHash: `0x${'cd'.repeat(32)}`, amount: 1n, recipient: TO, nonce: 0n, expiry: 2_000_000_000n });
    await expect(call(app, 'vault.signAction', { chainId: 4663, vault: VAULT, action: wire(other) })).rejects.toMatchObject({ code: 'invalid_payload' });
    const ok = buildVaultAction('TRANSFER', { deviceKeyHash: keyHash, amount: 1n, recipient: TO, nonce: 0n, expiry: 2_000_000_000n });
    // TRANSFER with a target set is not a valid TRANSFER (field rules are checked again in the worker).
    await expect(call(app, 'vault.signAction', { chainId: 4663, vault: VAULT, action: { ...wire(ok), target: TO } })).rejects.toMatchObject({ code: 'invalid_payload' });
    // Unlimited approvals are refused by the same rules.
    await expect(call(app, 'vault.signAction', { chainId: 4663, vault: VAULT, action: { ...wire(ok), actionType: 2, target: '0x0000000000000000000000000000000000000000', amount: ((1n << 256n) - 1n).toString() } })).rejects.toMatchObject({ code: 'invalid_payload' });
    await call(app, 'vault.lock');
    await expect(call(app, 'vault.signAction', { chainId: 4663, vault: VAULT, action: wire(ok) })).rejects.toMatchObject({ code: 'locked' });
  });

  it('proves possession for a vault and challenge', async () => {
    const { app, keyHash } = await unlockedApp();
    const challenge = `0x${'11'.repeat(32)}` as const;
    const r = await call(app, 'vault.signPossession', { chainId: 4663, vault: VAULT, challengeHash: challenge });
    expect(r.keyHash).toBe(keyHash);
    const digest = possessionDigest({ chainId: 4663, vault: VAULT.toLowerCase() as `0x${string}` }, 1, keyHash, challenge);
    expect(verifyVaultDigest(hexToBytes(r.publicKey), hexToBytes(digest), hexToBytes(r.signature))).toBe(true);
  });

  it('never caches signatures in the request ledger and is not a page-reachable message', () => {
    expect(NO_LEDGER_PAYLOAD.has('vault.signAction')).toBe(true);
    expect(NO_LEDGER_PAYLOAD.has('vault.signPossession')).toBe(true);
    expect(MUTATING.has('vault.signAction')).toBe(false);
  });

  it('remembers vaults (public data only) and forgets them', async () => {
    const { app } = await unlockedApp();
    const address = VAULT.toLowerCase();
    let s = await call(app, 'vaults.save', { chainId: 4663, address, label: 'Main', origin: 'added' });
    expect(s.vaults).toHaveLength(1);
    expect(s.vaults[0]).toMatchObject({ chainId: 4663, address, label: 'Main', origin: 'added' });
    s = await call(app, 'vaults.save', { chainId: 4663, address, label: 'Renamed', origin: 'added' });
    expect(s.vaults).toHaveLength(1);
    expect(s.vaults[0].label).toBe('Renamed');
    s = await call(app, 'vaults.remove', { chainId: 4663, address: VAULT });
    expect(s.vaults).toHaveLength(0);
    // Stored addresses are lower-case only (one spelling per vault).
    await expect(call(app, 'vaults.save', { chainId: 4663, address: getAddress(VAULT), label: 'x', origin: 'added' })).rejects.toMatchObject({ code: 'invalid_payload' });
  });
});

describe('vault withdrawal, end to end in the worker (no chain): plan → device signatures → transactions → jobs', () => {
  it('creates the withdrawal and the Omega fee job exactly as the Take money out screen does', async () => {
    const { app, keyHash } = await unlockedApp();
    const { planVaultWithdraw, buildVaultTransferTx, checkVaultTransferTx, analyzeTransaction } = await import('@omega/security');
    const { encodeFunctionData: _e } = await import('viem');
    void _e;
    const vault = VAULT.toLowerCase() as `0x${string}`;
    const plan = planVaultWithdraw({ chainId: 4663, deviceKeyHash: keyHash, asset: null, amount: 5_000_000_000_000_000n, recipient: '0x000000000000000000000000000000000000dead', nonce: 0n, expiry: 2_000_000_000n }, { bps: 10, deployed: true, sink: '0x1111111111111111111111111111111111111111' });
    expect(plan.actions).toHaveLength(2);
    // Same sender as the e2e: the anvil test account (a wallet account is not needed to create a job).
    const from = getAddress('0x70997970c51812dc3a010c7d01b50e0d17dc79c8');
    for (const action of plan.actions) {
      const r = await call(app, 'vault.signAction', { chainId: 4663, vault: getAddress(vault), action: wire(action) });
      const tx = buildVaultTransferTx(4663, vault, action, { publicKey: hexToBytes(r.publicKey), signature: hexToBytes(r.signature) });
      const checks = checkVaultTransferTx(tx, vault, { amount: action.amount, recipient: action.recipient as `0x${string}`, nonce: action.nonce, asset: null });
      expect(checks.filter((c) => !c.ok)).toEqual([]);
      const a = analyzeTransaction({ from, to: tx.to, data: tx.data, value: tx.value }, { chainId: 4663, now: Date.now(), intent: { kind: 'other', recipient: tx.to } });
      const job = await call(app, 'jobs.create', {
        kind: 'vault_withdraw',
        idempotencyKey: `vault_withdraw_${action.nonce}_aaaaaaaaaaaa`,
        material: { chainId: 4663, from, to: getAddress(tx.to), assetId: '4663:native', amountRaw: action.amount.toString(), valueRaw: '0', calldataHash: keccak256(tx.data), recipient: getAddress(action.recipient) },
        tx: { to: getAddress(tx.to), data: tx.data, value: '0', chainId: 4663 },
        summary: 'Take 0.005 ETH out of your vault',
        display: { amount: '0.005 ETH', analysis: `${a.verdictText}`.slice(0, 400), checks: checks.map((c) => c.label).join(' · ').slice(0, 400) },
      });
      expect(job.job.kind).toBe('vault_withdraw');
    }
  });
});
