/** Vaults on Base: the write gate admits only the staged factory's two functions and the vault's own, with a gas limit below 2^24. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { encodeFunctionData, hexToBytes, type Hex } from 'viem';
import { buildCancelStageTx, buildSubmitProofTx, STAGED_GAS, stagedVaultFactoryFor, TX_GAS_CAP, type StagedVaultParams } from '@omega/chain';
import { VAULT_ADMIN_ABI } from '@omega/security';
import { baseVaultsOpen, baseVaultTxRule, evaluateWrite, vaultsMissingOn, withVaultGas } from './writeGate.ts';
import { buildVaultTransferTx, vaultCreationMode, vaultFactoryFor, vaultFactoriesFor } from './vault.ts';

const fx = JSON.parse(readFileSync(new URL('../../../../contracts/test/vault/vectors/staged-factory-fixture.json', import.meta.url), 'utf8')) as Record<string, string | number>;
const P: StagedVaultParams = { deviceKeyHash: fx.deviceKeyHash as Hex, recoveryKeyHash: fx.recoveryKeyHash as Hex, challenge: fx.challenge as Hex, recoveryDelay: BigInt(fx.recoveryDelay as number), userSalt: fx.userSalt as Hex };
const FACTORY = stagedVaultFactoryFor(8453)!;
const VAULT = '0x00000000000000000000000000000000000a11ce';
const device = { publicKey: hexToBytes(fx.devicePk as Hex), signature: hexToBytes(fx.deviceSig as Hex) };
const w = { connected: true, chainId: 8453 };
const gate = (tx: Parameters<typeof baseVaultTxRule>[0], kind: 'vault_action' | 'vault_create' = 'vault_action') => evaluateWrite({ kind, environment: 'mainnet', txChainId: 8453, wallet: w, liveAck: true, ...(tx ? { tx } : {}) });
const transfer = () =>
  buildVaultTransferTx(8453, VAULT, { actionType: 1, deviceKeyHash: P.deviceKeyHash, asset: '0x0000000000000000000000000000000000000000', amount: 10n, recipient: '0x0000000000000000000000000000000000000b0b', target: '0x0000000000000000000000000000000000000000', dataHash: `0x${'0'.repeat(64)}`, extra: `0x${'0'.repeat(64)}`, maxFee: 0n, feeRecipient: '0x0000000000000000000000000000000000000000', nonce: 0n, expiry: 2_000_000_000n }, device);

describe('vaults on Base: factory and creation mode', () => {
  it('Base creates vaults through the staged factory; Robinhood Chain keeps createVault', () => {
    expect(vaultCreationMode(8453)).toBe('staged');
    expect(vaultCreationMode(4663)).toBe('one_tx');
    expect(vaultCreationMode(31337)).toBe('one_tx');
    expect(vaultFactoryFor(8453, null)).toBe(FACTORY);
    expect(vaultFactoriesFor(8453, null)).toEqual([FACTORY]);
    expect(vaultFactoryFor(4663, null)).not.toBe(FACTORY);
    expect(vaultFactoriesFor(4663, null)).not.toContain(FACTORY);
    expect(baseVaultsOpen('local')).toBe(true);
  });
  it('the home screen of the Base view does not say vaults are missing there once they are open (production too)', () => {
    expect(baseVaultsOpen('production')).toBe(true);
    expect(vaultsMissingOn(8453, 'production')).toBe(false);
    expect(vaultsMissingOn(8453, 'local')).toBe(false);
    for (const other of [1, 10, 130]) expect(vaultsMissingOn(other, 'production')).toBe(true);
    // Arbitrum One's vault factory (single-transaction createVault) is in its deployments file: vaults are open there.
    expect(vaultsMissingOn(42161, 'production')).toBe(false);
  });
});

describe('write gate · vault transactions on Base', () => {
  it('both submitProof steps and cancelStage on the deployed factory pass, with their gas below the cap', () => {
    const s1 = buildSubmitProofTx({ factory: FACTORY, chainId: 8453, params: P, role: 1, proof: device, completes: false });
    const s2 = { ...s1, gas: STAGED_GAS.secondProof };
    const c = buildCancelStageTx({ factory: FACTORY, chainId: 8453, params: P });
    for (const tx of [s1, s2, c]) {
      expect(tx.gas < TX_GAS_CAP).toBe(true);
      expect(gate(tx)).toMatchObject({ allowed: true, mode: 'live_user_signed' });
    }
    expect(baseVaultTxRule(s1)).toMatchObject({ ok: true, fn: 'submitProof', op: 'vault_deposit' });
  });
  it('refuses a missing tx, a missing or capped gas limit, ETH, another contract or function', () => {
    const s1 = buildSubmitProofTx({ factory: FACTORY, chainId: 8453, params: P, role: 1, proof: device, completes: false });
    expect(gate(undefined)).toMatchObject({ allowed: false });
    expect(gate({ ...s1, gas: undefined })).toMatchObject({ allowed: false, reason: expect.stringMatching(/gas limit/i) });
    expect(gate({ ...s1, gas: TX_GAS_CAP })).toMatchObject({ allowed: false, reason: expect.stringMatching(/cap/) });
    expect(gate({ ...s1, gas: 20_000_000n })).toMatchObject({ allowed: false });
    expect(gate({ ...s1, value: 1n })).toMatchObject({ allowed: false });
    // createVault (one transaction, about 18.6M gas) is never sent on Base.
    expect(gate({ ...s1, data: `0x12345678${s1.data.slice(10)}` as Hex })).toMatchObject({ allowed: false });
    // A factory function sent to some other address is not a vault function either.
    expect(gate({ ...s1, to: VAULT })).toMatchObject({ allowed: false });
    // A vault function sent to the factory is refused.
    expect(gate({ ...withVaultGas('vault_action', transfer()), to: FACTORY })).toMatchObject({ allowed: false });
  });
  it('vault calls get a fixed gas limit below the cap and pass; nothing changes off Base', () => {
    const t = withVaultGas('vault_action', transfer());
    expect(t.gas).toBe(STAGED_GAS.vaultSigned);
    expect(gate(t)).toMatchObject({ allowed: true });
    expect(baseVaultTxRule(t)).toMatchObject({ ok: true, op: 'protected_withdrawal', fn: 'transfer' });
    const fin = withVaultGas('vault_action', { chainId: 8453, to: VAULT as `0x${string}`, data: encodeFunctionData({ abi: VAULT_ADMIN_ABI, functionName: 'finalizeRecovery' }), value: 0n });
    expect(fin.gas).toBe(STAGED_GAS.vaultPlain);
    expect(baseVaultTxRule(fin)).toMatchObject({ ok: true, op: 'recovery' });
    expect(gate(fin)).toMatchObject({ allowed: true });
    // initiateRecovery checks two ML-DSA-65 signatures (about 14.6M gas): the larger limit, still below the cap.
    const init = withVaultGas('vault_action', { chainId: 8453, to: VAULT as `0x${string}`, data: encodeFunctionData({ abi: VAULT_ADMIN_ABI, functionName: 'initiateRecovery', args: [{ newDeviceKeyHash: P.deviceKeyHash, challengeHash: P.challenge, recoveryNonce: 0n, expiry: 1n }, { pubkey: '0x', signature: '0x' }, { pubkey: '0x', signature: '0x' }] }), value: 0n });
    expect(init.gas).toBe(STAGED_GAS.vaultTwoProofs);
    expect(STAGED_GAS.vaultTwoProofs < TX_GAS_CAP).toBe(true);
    expect(gate(init)).toMatchObject({ allowed: true });
    // Robinhood Chain: no gas set by the app (the wallet estimates), and the 4663 rules are unchanged.
    const rh = transfer();
    expect(withVaultGas('vault_action', { ...rh, chainId: 4663 }).gas).toBeUndefined();
    expect(withVaultGas('swap', rh).gas).toBeUndefined();
  });
  it('Mainnet environment and a wallet on Base are required', () => {
    const t = withVaultGas('vault_action', transfer());
    expect(evaluateWrite({ kind: 'vault_action', environment: 'testnet', txChainId: 8453, wallet: w, liveAck: true, tx: t })).toMatchObject({ allowed: false, block: 'wrong_environment' });
    expect(evaluateWrite({ kind: 'vault_action', environment: 'mainnet', txChainId: 8453, wallet: { connected: true, chainId: 4663 }, liveAck: true, tx: t })).toMatchObject({ allowed: false, block: 'wrong_network' });
    expect(evaluateWrite({ kind: 'vault_action', environment: 'mainnet', txChainId: 8453, wallet: w, tx: t })).toMatchObject({ allowed: false, block: 'live_ack_required' });
  });
});
