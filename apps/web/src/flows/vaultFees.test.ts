/** Omega fees on vaults: client-layer, visible, device-signed. Synthetic values only. */
import { describe, expect, it } from 'vitest';
import { getAddress } from 'viem';
import { VAULT_ACTIONS } from '@omega/crypto';
import { decodeFunctionData } from 'viem';
import { buildVaultTransferTx, checkVaultTransferTx, planVaultWithdraw, VAULT_TRANSFER_ABI, vaultCreateFeeText, vaultFactoryFor, vaultStepsGate } from './vault.ts';

const KEY = `0x${'11'.repeat(32)}` as const;
const TO = '0x00000000000000000000000000000000000b0b0b' as const;
const SINK = '0x00000000000000000000000000000000000fee02' as const;
const base = { chainId: 4663, deviceKeyHash: KEY, asset: null, amount: 1_000_000n, recipient: TO, nonce: 7n, expiry: 1_900_000_000n };

describe('vault Omega fees', () => {
  it('withdrawal: one action and "None yet" before deployment', () => {
    const p = planVaultWithdraw(base, { bps: 10, deployed: false });
    expect(p.actions).toHaveLength(1);
    expect(p.actions[0]!.amount).toBe(1_000_000n);
    expect(p.omegaFee.text).toBe("None yet. 0.10% once Omega's fee contracts are live.");
  });

  it('withdrawal once live: a second TRANSFER of exactly the fee to the fee address, next nonce', () => {
    const p = planVaultWithdraw(base, { bps: 10, deployed: true, sink: SINK });
    expect(p.actions).toHaveLength(2);
    const [w, f] = p.actions;
    // The typed amount leaves the vault in total: the recipient gets it minus the fee.
    expect(w).toMatchObject({ actionType: VAULT_ACTIONS.TRANSFER, amount: 999_000n, nonce: 7n });
    expect(f).toMatchObject({ actionType: VAULT_ACTIONS.TRANSFER, amount: 1_000n, nonce: 8n, recipient: getAddress(SINK) });
    expect(p.lines.map((l) => l.label)).toEqual(['Omega fee', 'Signature 1', 'Signature 2']);
  });

  it('Max: the whole balance leaves the vault, fee included, nothing more', () => {
    const p = planVaultWithdraw({ ...base, amount: 100n * 10n ** 18n }, { bps: 10, deployed: true, sink: SINK });
    expect(p.actions.reduce((a, x) => a + x.amount, 0n)).toBe(100n * 10n ** 18n);
    expect(p.actions[1]!.amount).toBe(10n ** 17n);
  });

  it('creation: no money moves, so nothing is charged', () => {
    expect(vaultCreateFeeText(4663, 0n, 0, true)).toBe('None (0.00%)');
    expect(vaultCreateFeeText(4663, 0n, 10, true)).toMatch(/^None now/);
  });
});

describe('vault withdrawal transactions', () => {
  const VAULT = '0x00000000000000000000000000000000000a17a1' as const;
  const proof = { publicKey: new Uint8Array(1952).fill(1), signature: new Uint8Array(3309).fill(2) };

  it('builds vault.transfer for each signed action; the sender takes nothing; checks match', () => {
    const p = planVaultWithdraw(base, { bps: 10, deployed: true, sink: SINK });
    const [w, f] = p.actions.map((a) => buildVaultTransferTx(4663, VAULT, a, proof));
    expect(w!.to).toBe(VAULT);
    expect(w!.value).toBe(0n);
    const d = decodeFunctionData({ abi: VAULT_TRANSFER_ABI, data: f!.data });
    expect((d.args[0] as { amount: bigint }).amount).toBe(1_000n);
    expect((d.args[1] as { fee: bigint }).fee).toBe(0n);
    expect(checkVaultTransferTx(w!, VAULT, { amount: 999_000n, recipient: TO, nonce: 7n, asset: null }).every((c) => c.ok)).toBe(true);
    expect(checkVaultTransferTx(f!, VAULT, { amount: 1_000n, recipient: SINK, nonce: 8n, asset: null }).every((c) => c.ok)).toBe(true);
    const bad = checkVaultTransferTx(f!, VAULT, { amount: 1_000n, recipient: TO, nonce: 8n, asset: null });
    expect(bad.find((c) => c.label === 'Goes to the address shown')!.ok).toBe(false);
  });

  it('uses the devnet manifest on 31337 and the deployments file elsewhere (4663: the newest live factory)', () => {
    expect(vaultFactoryFor(31337, { factory: '0x00000000000000000000000000000000000FAC70' })).toBe('0x00000000000000000000000000000000000fac70');
    expect(vaultFactoryFor(31337, null)).toBeUndefined();
    expect(vaultFactoryFor(4663, null)).toBe('0x5ba37e1e0f05ccb07811c94ee0a69e72845ac152');
    expect(vaultFactoryFor(46630, null)).toBeUndefined();
  });
});

describe('withdrawal steps: the fee step waits for the withdrawal to be on chain', () => {
  const H = `0x${'ab'.repeat(32)}`;
  it('offers step 1 first, and step 2 only once step 1 is included (vault nonce n+1 exists)', () => {
    expect(vaultStepsGate([{ state: 'review' }, { state: 'review' }])).toEqual({ kind: 'review', index: 0 });
    expect(vaultStepsGate([{ state: 'authorizing' }, { state: 'review' }])).toEqual({ kind: 'review', index: 0 });
    // Sent but not yet included: never offer step 2 (its gas estimate would run against nonce n and fail).
    expect(vaultStepsGate([{ state: 'submitted', txHash: H }, { state: 'review' }])).toEqual({ kind: 'waiting', index: 0 });
    expect(vaultStepsGate([{ state: 'confirming', txHash: H }, { state: 'review' }])).toEqual({ kind: 'review', index: 1 });
    expect(vaultStepsGate([{ state: 'finalized', txHash: H }, { state: 'review' }])).toEqual({ kind: 'review', index: 1 });
  });
  it('is done once the last step is sent', () => {
    expect(vaultStepsGate([{ state: 'confirming', txHash: H }, { state: 'submitted', txHash: H }])).toEqual({ kind: 'done' });
    expect(vaultStepsGate([{ state: 'submitted', txHash: H }])).toEqual({ kind: 'done' });
  });
  it('stops when a sent step fails on chain: nothing after it is offered', () => {
    expect(vaultStepsGate([{ state: 'failed', txHash: H }, { state: 'review' }])).toEqual({ kind: 'stopped', index: 0 });
    expect(vaultStepsGate([{ state: 'dropped', txHash: H }, { state: 'review' }])).toEqual({ kind: 'stopped', index: 0 });
  });
  it('a wallet refusal before sending stays on that step (its review shows the error)', () => {
    expect(vaultStepsGate([{ state: 'failed' }, { state: 'review' }])).toEqual({ kind: 'review', index: 0 });
    expect(vaultStepsGate([{ state: 'rejected' }, { state: 'review' }])).toEqual({ kind: 'review', index: 0 });
  });
});
