/**
 * Live READ-ONLY cross-check against the deployed OmegaVaultFactoryStaged on Base (eth_call on the public RPC).
 * Skipped unless OMEGA_LIVE=1. Never signs or sends anything.
 *   OMEGA_LIVE=1 pnpm vitest run packages/chain/src/stagedVault.live.test.ts
 */
import { describe, expect, it } from 'vitest';
import { keccak256, toBytes, type Hex } from 'viem';
import { createReadClient } from './read.ts';
import { readStage, readStagedPossessionDigest, STAGE_TTL_SECONDS, STAGED_CHALLENGE_TYPEHASH, STAGED_VAULT_FACTORY_ABI, stagedChallengeHash, stagedPossessionDigest, stagedVaultFactoryFor, type StagedVaultParams } from './stagedVault.ts';
import { omegaDeployment } from './deployments.ts';

const LIVE = process.env.OMEGA_LIVE === '1';
const h = (s: string) => keccak256(toBytes(s));

describe.skipIf(!LIVE)('OmegaVaultFactoryStaged on Base (live, read-only)', () => {
  const rc = createReadClient(8453, { timeoutMs: 20_000 });
  const factory = stagedVaultFactoryFor(8453)!;
  const creator = '0x000000000000000000000000000000000000c0de' as const;
  const params: StagedVaultParams = { deviceKeyHash: h('omega test device'), recoveryKeyHash: h('omega test recovery'), challenge: h('omega test challenge'), recoveryDelay: 7n * 86_400n, userSalt: h('omega test salt') };

  it('constants and verifier', async () => {
    const r = <T>(functionName: 'STAGE_TTL' | 'STAGED_CHALLENGE_TYPEHASH' | 'verifier') => rc.client.readContract({ address: factory, abi: STAGED_VAULT_FACTORY_ABI, functionName }) as Promise<T>;
    expect(Number(await r<bigint>('STAGE_TTL'))).toBe(STAGE_TTL_SECONDS);
    expect(await r<Hex>('STAGED_CHALLENGE_TYPEHASH')).toBe(STAGED_CHALLENGE_TYPEHASH);
    expect((await r<string>('verifier')).toLowerCase()).toBe(omegaDeployment(8453, 'mldsaVerifier')!.toLowerCase());
  }, 60_000);

  it('the app digest equals the deployed factory possessionDigest for both roles', async () => {
    const vault = (await rc.client.readContract({ address: factory, abi: STAGED_VAULT_FACTORY_ABI, functionName: 'predictVault', args: [params.deviceKeyHash, params.recoveryKeyHash, params.recoveryDelay, params.userSalt] })).toLowerCase() as `0x${string}`;
    expect(await rc.client.readContract({ address: factory, abi: STAGED_VAULT_FACTORY_ABI, functionName: 'stagedChallengeHash', args: [creator, params.challenge] })).toBe(stagedChallengeHash(creator, params.challenge));
    for (const role of [1, 2] as const) {
      const onchain = await readStagedPossessionDigest(rc, factory, creator, params, role);
      const local = stagedPossessionDigest({ chainId: 8453, vault, creator, params, role });
      console.log(`[live] role ${role}: factory ${onchain} app ${local}`);
      expect(local).toBe(onchain);
    }
    const st = await readStage(rc, factory, creator, params);
    expect(st.provenRoles).toBe(0);
  }, 60_000);
});
