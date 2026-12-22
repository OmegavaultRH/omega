import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { omegaDeployment, privacyPoolKeys } from './deployments.ts';
import { REMOTE_CHAINS, remoteChain, remoteChainsWith, remoteFeatureDeployed, type RemoteFeature } from './remoteChains.ts';
import { UNISWAP_V3_DEPLOYMENTS } from './uniswap.ts';

const ROOT = path.resolve(__dirname, '../../..');
const strip = (o: unknown): unknown => (Array.isArray(o) ? o.map(strip) : o && typeof o === 'object' ? Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith('_')).map(([k, v]) => [k, strip(v)])) : o);
const config = (file: string) => strip(JSON.parse(readFileSync(path.join(ROOT, file), 'utf8'))) as {
  chainId: number;
  chain?: { txGasCap: number; arbSys: boolean; slug: string };
  vaults?: { factory: 'staged' | 'single' };
  fees: { acrossSpokePool: string; routes: { inputs: string[] } };
  swapRouter: { weth: string; stableAssets: string[] };
};
const FEATURES: RemoteFeature[] = ['swap', 'vaults', 'privacy', 'agentWallets', 'agentWalletsV2', 'fees'];

describe('remote chains', () => {
  it('match their deploy configs (WETH, USDC, Across, gas cap, vault factory, ArbSys)', () => {
    for (const c of REMOTE_CHAINS) {
      const cfg = config(c.config);
      expect(cfg.chainId).toBe(c.chainId);
      expect(c.weth.toLowerCase()).toBe(cfg.swapRouter.weth.toLowerCase());
      expect(cfg.swapRouter.stableAssets.map((a) => a.toLowerCase())).toEqual([c.usdc.address.toLowerCase()]);
      expect(cfg.fees.routes.inputs.map((a) => a.toLowerCase())).toEqual(['native', c.weth.toLowerCase(), c.usdc.address.toLowerCase()]);
      expect(c.acrossSpokePool.toLowerCase()).toBe(cfg.fees.acrossSpokePool.toLowerCase());
      expect(c.vaultFactory).toBe(cfg.vaults?.factory ?? 'staged');
      if (cfg.chain) {
        expect(c.txGasCap).toBe(BigInt(cfg.chain.txGasCap));
        expect(c.shieldedBridgeOut).toBe(cfg.chain.arbSys);
        expect(c.slug).toBe(cfg.chain.slug);
      }
      // Ethereum joins the Uniswap table with its Omega core (uniswap.ts).
      if (c.chainId !== 1) expect(UNISWAP_V3_DEPLOYMENTS[c.chainId]?.weth).toBe(c.weth.toLowerCase());
      else expect(UNISWAP_V3_DEPLOYMENTS[1]).toBeUndefined();
      expect(privacyPoolKeys(c.chainId)).toEqual(['privacyPoolEth', 'privacyPoolUsdc', 'quantumPoolEth', 'quantumPoolUsdc']);
      expect(c.caip2).toBe(`eip155:${c.chainId}`);
      expect(c.usdc.eip712Version).toBe('2');
      expect(c.usdc.eip712Name).toBe(c.chainId === 130 ? 'USDC' : 'USD Coin');
    }
  });

  it('offer nothing on OP Mainnet and Unichain until their deployments files exist', () => {
    for (const id of [10, 130]) {
      for (const f of FEATURES) expect(remoteFeatureDeployed(id, f)).toBe(false);
      expect(omegaDeployment(id, 'swapRouter')).toBeUndefined();
    }
  });

  it('Arbitrum One: core, privacy pools and agent wallets are live (contracts/deployments/42161/, 2026-12-22)', () => {
    for (const f of ['fees', 'swap', 'vaults', 'privacy', 'agentWallets', 'agentWalletsV2'] as const) expect(remoteFeatureDeployed(42161, f), f).toBe(true);
    expect(omegaDeployment(42161, 'privacyPoolRegistry')).toBe('0xD120FD46D3E2FfD218f78836b59951cCd2fb39a1');
    expect(omegaDeployment(42161, 'privacyPoolEth')).toBe('0x9019C091cC20C63292Bbc1459A6e8d86100ef60C');
    expect(omegaDeployment(42161, 'privacyPoolUsdc')).toBe('0x1a473FDAB4fc715CC6CA31E0dc40D91235b73b90');
    // v2 at nonce 54 lands on Base's v2 address; v1 at 55 does not match Base's v1.
    expect(omegaDeployment(42161, 'agentWalletFactoryV2')).toBe('0x245A47aE8cF9538638A0BFFC1717ffBD99d5BA14');
    expect(omegaDeployment(42161, 'agentWalletFactoryV2')).toBe(omegaDeployment(8453, 'agentWalletFactoryV2'));
    expect(omegaDeployment(42161, 'agentWalletFactory')).toBe('0x71F38C389782BC5eFf04345e5342A9198b8cB841');
    expect(omegaDeployment(42161, 'swapRouter')).toBe('0x9875eB96892b579C0965026B3669DCa0e7312716');
    expect(omegaDeployment(42161, 'vaultFactory')).toBe('0xb5f35AA91708c4F545b3510ADAeb8b334f443A69');
    expect(omegaDeployment(42161, 'mldsaVerifier')).toBe('0x18cCF3206be1892B6943A1e4cE6ccE3f1C37c804');
  });

  it('Ethereum: the 2026-12-18 fee contracts do not count as the remote-chain core', () => {
    expect(omegaDeployment(1, 'l1FeeConfig')).toBeDefined();
    for (const f of FEATURES) expect(remoteFeatureDeployed(1, f)).toBe(false);
  });

  it('Base: swaps, vaults and privacy follow its deployments file', () => {
    expect(remoteFeatureDeployed(8453, 'swap')).toBe(!!omegaDeployment(8453, 'swapRouter'));
    expect(remoteFeatureDeployed(8453, 'vaults')).toBe(!!omegaDeployment(8453, 'vaultFactoryStaged'));
    expect(remoteChainsWith('swap').map((c) => c.chainId)).toEqual([...(remoteFeatureDeployed(8453, 'swap') ? [8453] : []), 42161]);
  });

  it('unknown chains have no remote features', () => {
    expect(remoteChain(4663)).toBeUndefined();
    for (const f of FEATURES) expect(remoteFeatureDeployed(4663, f)).toBe(false);
  });
});
