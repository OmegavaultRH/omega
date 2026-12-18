import { describe, expect, it } from 'vitest';
import { encodeFunctionData, hexToBytes, keccak256, type Hex } from 'viem';
import { deviceKeyHash, mldsaKeygen, possessionDigest, signVaultDigest, vaultAuthDigest, verifyVaultDigest } from '@omega/crypto';
import {
  buildRevokeDeviceAction,
  buildRevokeDeviceTx,
  buildRotateRecoveryAction,
  buildRotateRecoveryTx,
  checkRevokeDeviceTx,
  checkRotateRecoveryTx,
  deviceLogStart,
  logRanges,
  readVaultDevices,
  revokeBlocker,
  screenVaultTx,
  VAULT_ADMIN_ABI,
  vaultStepFeeText,
} from './vaultActions.ts';
import { keyClient, setWorkerFactory, type WorkerLike } from '../vault/keyClient.ts';
import { runKeyOp } from '../vault/keyOps.ts';
import { OMEGA_DEPLOYMENTS, omegaDeployment } from '@omega/chain';

const CHAIN = 4663;
const VAULT = '0x00000000000000000000000000000000000a11ce' as const;
const DOMAIN = { chainId: CHAIN, vault: VAULT };
const NOW = 1_800_000_000n;
const A = mldsaKeygen(new Uint8Array(32).fill(1));
const B = mldsaKeygen(new Uint8Array(32).fill(2));
const R2 = mldsaKeygen(new Uint8Array(32).fill(9));
const AH = deviceKeyHash(A.publicKey);
const BH = deviceKeyHash(B.publicKey);
const R2H = deviceKeyHash(R2.publicKey);
const OLD_R = `0x${'ab'.repeat(32)}` as const;
const CH = `0x${'cd'.repeat(32)}` as const;
const allOk = (c: { ok: boolean }[]) => c.every((x) => x.ok);
const sign = (kp: typeof A, d: Hex) => signVaultDigest(kp.secretKey, hexToBytes(d));

describe('REVOKE_DEVICE (remove a device)', () => {
  const action = buildRevokeDeviceAction({ deviceKeyHash: AH, revokeKeyHash: BH, nonce: 4n, expiry: NOW + 900n });
  const sig = sign(A, vaultAuthDigest(DOMAIN, action));
  const tx = buildRevokeDeviceTx(CHAIN, VAULT, action, { publicKey: A.publicKey, signature: sig });

  it('signs exactly the key to remove and nothing else; the signature verifies', () => {
    expect(action.actionType).toBe(5);
    expect(action.dataHash).toBe(BH);
    expect(action.amount).toBe(0n);
    expect(action.maxFee).toBe(0n);
    expect(verifyVaultDigest(A.publicKey, hexToBytes(vaultAuthDigest(DOMAIN, action)), sig)).toBe(true);
    expect(tx.to).toBe(VAULT);
    expect(tx.value).toBe(0n);
    const checks = checkRevokeDeviceTx(tx, VAULT, { revokeKeyHash: BH, nonce: 4n, signerKeyHash: AH, activeDeviceCount: 2 });
    expect(allOk(checks)).toBe(true);
  });

  it('checks catch a swapped key, a stale nonce, a wrong vault and the last device', () => {
    expect(allOk(checkRevokeDeviceTx(tx, VAULT, { revokeKeyHash: AH, nonce: 4n, signerKeyHash: AH, activeDeviceCount: 2 }))).toBe(false);
    expect(allOk(checkRevokeDeviceTx(tx, VAULT, { revokeKeyHash: BH, nonce: 5n, signerKeyHash: AH, activeDeviceCount: 2 }))).toBe(false);
    expect(allOk(checkRevokeDeviceTx({ ...tx, to: '0x00000000000000000000000000000000000b0b00' }, VAULT, { revokeKeyHash: BH, nonce: 4n, signerKeyHash: AH, activeDeviceCount: 2 }))).toBe(false);
    expect(allOk(checkRevokeDeviceTx(tx, VAULT, { revokeKeyHash: BH, nonce: 4n, signerKeyHash: AH, activeDeviceCount: 1 }))).toBe(false);
    expect(allOk(checkRevokeDeviceTx({ ...tx, value: 1n }, VAULT, { revokeKeyHash: BH, nonce: 4n, signerKeyHash: AH, activeDeviceCount: 2 }))).toBe(false);
  });

  it('a non-zero fee in the auth is refused by the checks', () => {
    const data = encodeFunctionData({
      abi: VAULT_ADMIN_ABI,
      functionName: 'revokeDevice',
      args: [{ ...action, maxFee: 1n }, { pubkey: `0x${Buffer.from(A.publicKey).toString('hex')}`, signature: `0x${Buffer.from(sig).toString('hex')}`, fee: 1n }],
    });
    expect(allOk(checkRevokeDeviceTx({ ...tx, data }, VAULT, { revokeKeyHash: BH, nonce: 4n, signerKeyHash: AH, activeDeviceCount: 2 }))).toBe(false);
  });

  it('the vault’s own refusals are shown before anything is signed', () => {
    expect(revokeBlocker({ status: 'active' }, 2, true)).toBeNull();
    expect(revokeBlocker({ status: 'active' }, 1, true)).toMatch(/only device/);
    expect(revokeBlocker({ status: 'removed' }, 3, true)).toMatch(/not active/);
    expect(revokeBlocker(undefined, 3, true)).toMatch(/not active/);
    expect(revokeBlocker({ status: 'active' }, 3, false)).toMatch(/This browser’s key is not active/);
  });

  it('the local analyzer screens it; fee wording says none', () => {
    const r = screenVaultTx('0x000000000000000000000000000000000000e2e9', tx, { kind: 'other', recipient: VAULT });
    expect(r).toBeTruthy();
    expect(vaultStepFeeText('revoke')).toMatch(/^None/);
    expect(vaultStepFeeText('rotate')).toMatch(/^None/);
  });
});

describe('ROTATE_RECOVERY (replace the recovery kit)', () => {
  const delay = 7n * 86_400n;
  const action = buildRotateRecoveryAction({ deviceKeyHash: AH, newRecoveryKeyHash: R2H, delaySeconds: delay, challengeHash: CH, nonce: 2n, expiry: NOW + 900n });
  const sig = sign(A, vaultAuthDigest(DOMAIN, action));
  const pop = sign(R2, possessionDigest(DOMAIN, 2, R2H, CH));
  const tx = buildRotateRecoveryTx(CHAIN, VAULT, action, { publicKey: A.publicKey, signature: sig }, { publicKey: R2.publicKey, signature: pop });
  const expectOk = { newRecoveryKeyHash: R2H, oldRecoveryKeyHash: OLD_R, delaySeconds: delay, challengeHash: CH, nonce: 2n, signerKeyHash: AH } as const;

  it('binds the new key, the delay and the kit check; every check matches', () => {
    expect(action.actionType).toBe(8);
    expect(action.amount).toBe(delay);
    expect(action.dataHash).toBe(R2H);
    expect(action.extra).toBe(CH);
    expect(verifyVaultDigest(R2.publicKey, hexToBytes(possessionDigest(DOMAIN, 2, R2H, CH)), pop)).toBe(true);
    expect(allOk(checkRotateRecoveryTx(tx, VAULT, expectOk))).toBe(true);
  });

  it('refuses delays over 90 days and a recovery key that is not the signed one', () => {
    // No waiting time is allowed (owner 2026-12-17).
    expect(buildRotateRecoveryAction({ deviceKeyHash: AH, newRecoveryKeyHash: R2H, delaySeconds: 0n, challengeHash: CH, nonce: 2n, expiry: NOW + 900n }).amount).toBe(0n);
    expect(() => buildRotateRecoveryAction({ deviceKeyHash: AH, newRecoveryKeyHash: R2H, delaySeconds: 91n * 86_400n, challengeHash: CH, nonce: 2n, expiry: NOW + 900n })).toThrow(/0 and 90 days/);
    expect(() => buildRotateRecoveryTx(CHAIN, VAULT, action, { publicKey: A.publicKey, signature: sig }, { publicKey: B.publicKey, signature: pop })).toThrow(/does not match/);
  });

  it('checks catch another key, another delay, another challenge, the old kit again', () => {
    expect(allOk(checkRotateRecoveryTx(tx, VAULT, { ...expectOk, newRecoveryKeyHash: BH }))).toBe(false);
    expect(allOk(checkRotateRecoveryTx(tx, VAULT, { ...expectOk, delaySeconds: 2n * 86_400n }))).toBe(false);
    expect(allOk(checkRotateRecoveryTx(tx, VAULT, { ...expectOk, challengeHash: `0x${'ee'.repeat(32)}` }))).toBe(false);
    expect(allOk(checkRotateRecoveryTx(tx, VAULT, { ...expectOk, oldRecoveryKeyHash: R2H }))).toBe(false);
    expect(allOk(checkRotateRecoveryTx(tx, VAULT, { ...expectOk, nonce: 3n }))).toBe(false);
  });
});

describe('device list reads', () => {
  it('starts at the block that created the live vault factory; splits ranges under the RPC limit', () => {
    const factory = omegaDeployment(4663, 'vaultFactory');
    const tx = OMEGA_DEPLOYMENTS[4663]?.transactions.find((t) => t.contractAddress?.toLowerCase() === factory?.toLowerCase());
    expect(tx).toBeTruthy();
    expect(deviceLogStart(4663, factory, 200_000_000n)).toBe(BigInt(tx!.block));
    expect(deviceLogStart(4663, undefined, 200_000_000n)).toBe(195_000_000n);
    expect(deviceLogStart(31337, undefined, 50n)).toBe(0n);
    expect(logRanges(0n, 12_000_000n)).toEqual([
      [0n, 4_999_999n],
      [5_000_000n, 9_999_999n],
      [10_000_000n, 12_000_000n],
    ]);
    expect(logRanges(7n, 7n)).toEqual([[7n, 7n]]);
  });

  it('status comes from the contract, not from the events alone', async () => {
    const keys = { [AH]: [1, 1n], [BH]: [2, 1n], [R2H]: [1, 0n] } as Record<string, [number, bigint]>;
    const client = {
      getBlock: async () => ({ number: 100n, timestamp: NOW }),
      getLogs: async () => [AH, BH, R2H].map((k, i) => ({ args: { keyHash: k }, blockNumber: BigInt(10 + i) })),
      readContract: async ({ functionName, args }: { functionName: string; args?: [Hex] }) => {
        if (functionName === 'deviceInfo') return keys[args![0]];
        if (functionName === 'activeDeviceCount') return 1;
        if (functionName === 'nonce') return 6n;
        if (functionName === 'deviceEpoch') return 1n;
        throw new Error(functionName);
      },
    };
    const d = await readVaultDevices({ client, provider: 'test' } as never, VAULT, 0n);
    expect(d.devices.map((x) => [x.keyHash, x.status])).toEqual([
      [AH, 'active'],
      [BH, 'removed'],
      [R2H, 'replaced_by_recovery'],
    ]);
    expect(d.activeDeviceCount).toBe(1);
    expect(d.nonce).toBe(6n);
  });
});

describe('key worker: new kit possession proof for rotation runs in the isolated session', () => {
  it('createRecovery + signPossession(role 2) give a proof over the new key hash', async () => {
    const made: string[] = [];
    setWorkerFactory((name) => {
      made.push(name);
      const w: WorkerLike = {
        onmessage: null,
        terminate: () => undefined,
        postMessage: (m: unknown) => {
          const { id, req } = m as { id: number; req: Parameters<typeof runKeyOp>[0] };
          queueMicrotask(() => w.onmessage?.({ data: { id, ok: true, result: runKeyOp(req) } } as MessageEvent));
        },
      };
      return w;
    });
    const kit = await keyClient.createRecovery('a long recovery passphrase', CHAIN);
    const p = await keyClient.signPossession(kit.container, 'a long recovery passphrase', DOMAIN, 2, CH);
    expect(p.keyHash).toBe(kit.recoveryKeyHash);
    expect(keccak256(p.publicKey)).toBe(kit.recoveryKeyHash);
    expect(verifyVaultDigest(p.publicKey, hexToBytes(possessionDigest(DOMAIN, 2, kit.recoveryKeyHash, CH)), p.signature)).toBe(true);
    expect(made.filter((n) => n === 'omega-recovery-session').length).toBe(2);
    setWorkerFactory(null);
  }, 120_000);
});
