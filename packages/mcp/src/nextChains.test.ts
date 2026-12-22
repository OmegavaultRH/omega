/**
 * Agent wallets, x402 and strategies on the next remote chains (Arbitrum One 42161, OP Mainnet 10, Ethereum 1): known
 * to every tool, offered by none until Omega's factory (or swap router) is in the chain's deployments file. Arbitrum
 * One's agent wallet factories went live on 2026-12-22 (contracts/deployments/42161/); OP Mainnet's and Ethereum's
 * files have none yet, so there every tool refuses with "not deployed on <name> yet"; an operator override
 * (OMEGA_AGENT_WALLET_FACTORY[_V2]_<chainId>, the same switch as before the Base record existed) opens them.
 */
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPublicClient, custom, getAddress, type Address } from 'viem';
import { describe, expect, it } from 'vitest';
import { remoteFeatureDeployed } from '@omega/chain';
import { createAgentTools } from './agentTools.ts';
import { AGENT_CHAINS, remoteRpcEnv, remoteRpcUrl } from './agentWallet.ts';
import { STRATEGY_TOKENS, strategyToken } from './strategyMarket.ts';
import { choosePaymentOption, createPayTool, networkChainId, parsePaymentRequired, PAY_CHAIN_IDS, PAY_TOKENS } from './x402.ts';
import { StrategyStore } from './strategyStore.ts';

const OWNER = getAddress('0x1111111111111111111111111111111111111111');
const AGENT = getAddress('0x2222222222222222222222222222222222222222');
const WALLET = getAddress('0x3333333333333333333333333333333333333333');
const FACTORY = getAddress('0x4444444444444444444444444444444444444444');
const PAYEE = getAddress('0x6666666666666666666666666666666666666666');
const NEXT = [
  { id: 42161, name: 'Arbitrum One', usdc: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', env: 'OMEGA_ARBITRUM_RPC_URL' },
  { id: 10, name: 'OP Mainnet', usdc: '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', env: 'OMEGA_OPTIMISM_RPC_URL' },
  { id: 1, name: 'Ethereum', usdc: '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', env: 'OMEGA_ETHEREUM_RPC_URL' },
] as const;

/** A chain that must never be asked: these tools refuse before any read. */
const untouchable = () => createPublicClient({ transport: custom({ request: async (a: { method: string }) => { throw new Error(`unexpected RPC call ${a.method}`); } }) });
/** Enough chain for building a create: a clock. */
const clock = () => createPublicClient({ transport: custom({ request: async (a: { method: string }) => (a.method === 'eth_chainId' ? '0xa4b1' : a.method === 'eth_blockNumber' ? '0x10' : a.method === 'eth_getBlockByNumber' ? { number: '0x10', timestamp: '0x6b49d200', hash: `0x${'11'.repeat(32)}`, transactions: [] } : a.method === 'eth_call' ? `0x${WALLET.slice(2).toLowerCase().padStart(64, '0')}` : null) }) });

describe('agent wallets on the next chains', () => {
  it('know Arbitrum One, OP Mainnet and Ethereum, with their public RPCs and env overrides', () => {
    for (const c of NEXT) {
      expect(AGENT_CHAINS[c.id]?.name).toBe(c.name);
      expect(remoteRpcEnv(c.id)).toBe(c.env);
      expect(remoteRpcUrl(c.id, {})).toBe(AGENT_CHAINS[c.id]!.defaultRpc);
      expect(remoteRpcUrl(c.id, { [c.env]: 'https://rpc.example/x' })).toBe('https://rpc.example/x');
    }
    expect(remoteRpcEnv(8453)).toBe('OMEGA_BASE_RPC_URL');
  });

  it('Arbitrum One builds from its deployments file: v2 at the same factory address as Base, v1 on request', async () => {
    expect(remoteFeatureDeployed(42161, 'agentWallets')).toBe(true);
    expect(remoteFeatureDeployed(42161, 'agentWalletsV2')).toBe(true);
    const t = createAgentTools({ clientFor: () => clock(), env: {} });
    const r = (await t.agentWalletBuild({ action: 'create', owner: OWNER, agent: AGENT, caps: [{ asset: 'ETH', perTx: '0.01', perPeriod: '0.05' }], chainId: 42161 })) as { version: number; factory: string; transactions: { to: Address; chainId: number }[] };
    expect([r.version, r.factory, r.transactions[0]!.to, r.transactions[0]!.chainId]).toEqual([2, '0x245A47aE8cF9538638A0BFFC1717ffBD99d5BA14', '0x245A47aE8cF9538638A0BFFC1717ffBD99d5BA14', 42161]);
    const v1 = (await t.agentWalletBuild({ action: 'create', owner: OWNER, agent: AGENT, version: 1, caps: [{ asset: 'ETH', perTx: '0.01', perPeriod: '0.05' }], chainId: 42161 })) as { version: number; transactions: { to: Address }[] };
    expect([v1.version, v1.transactions[0]!.to]).toEqual([1, '0x71F38C389782BC5eFf04345e5342A9198b8cB841']);
  });

  it('refuse every tool while the chain has no Omega factory in its deployments file (OP Mainnet, Ethereum)', async () => {
    const t = createAgentTools({ clientFor: () => untouchable(), env: {} });
    for (const c of NEXT.filter((n) => n.id !== 42161)) {
      expect(remoteFeatureDeployed(c.id, 'agentWallets')).toBe(false);
      expect(remoteFeatureDeployed(c.id, 'agentWalletsV2')).toBe(false);
      const msg = new RegExp(`not deployed on ${c.name} \\(${c.id}\\) yet`);
      await expect(t.agentWalletRead({ wallet: WALLET, chainId: c.id })).rejects.toThrow(msg);
      await expect(t.agentWalletBuild({ action: 'create', owner: OWNER, agent: AGENT, caps: [{ asset: 'ETH', perTx: '0.01', perPeriod: '0.05' }], chainId: c.id })).rejects.toThrow(msg);
      await expect(t.agentWalletBuild({ action: 'pause', owner: OWNER, wallet: WALLET, chainId: c.id })).rejects.toThrow(msg);
      await expect(t.agentWalletProposals({ wallet: WALLET, chainId: c.id })).rejects.toThrow(msg);
    }
  });

  it('open once a factory is known (operator override): a v2 create is built for that chain', async () => {
    const t = createAgentTools({ clientFor: () => clock(), env: { OMEGA_AGENT_WALLET_FACTORY_V2_42161: FACTORY } });
    const r = (await t.agentWalletBuild({ action: 'create', owner: OWNER, agent: AGENT, caps: [{ asset: 'ETH', perTx: '0.01', perPeriod: '0.05' }], chainId: 42161 })) as { transactions: { to: Address; data: `0x${string}`; chainId: number }[] };
    expect(r.transactions).toHaveLength(1);
    expect(r.transactions[0]!.chainId).toBe(42161);
    expect(r.transactions[0]!.to).toBe(FACTORY);
    expect(r.transactions[0]!.data.length).toBeGreaterThan(10);
    // The other next chains stay closed.
    await expect(t.agentWalletBuild({ action: 'create', owner: OWNER, agent: AGENT, caps: [{ asset: 'ETH', perTx: '0.01', perPeriod: '0.05' }], chainId: 10 })).rejects.toThrow(/not deployed on OP Mainnet \(10\) yet/);
  });
});

describe('x402 on the next chains', () => {
  it('reads USDC options on Arbitrum One, OP Mainnet and Ethereum with their EIP-712 domains', () => {
    for (const c of NEXT) {
      expect(PAY_CHAIN_IDS).toContain(c.id);
      expect(PAY_TOKENS[c.id]).toEqual({ address: getAddress(c.usdc), symbol: 'USDC', name: 'USD Coin', version: '2', decimals: 6 });
    }
    expect(PAY_TOKENS[130]).toMatchObject({ symbol: 'USDC', name: 'USDC', version: '2' });
    expect(networkChainId('unichain')).toBe(130);
    expect([networkChainId('arbitrum'), networkChainId('optimism'), networkChainId('ethereum'), networkChainId('eip155:42161')]).toEqual([42161, 10, 1, 42161]);
    const doc = { x402Version: 2, resource: { url: 'https://api.example.com/x' }, accepts: [
      { scheme: 'exact', network: 'eip155:42161', amount: '1000', asset: NEXT[0].usdc, payTo: PAYEE, extra: { name: 'USD Coin', version: '2' } },
      { scheme: 'exact', network: 'eip155:10', amount: '1000', asset: NEXT[0].usdc, payTo: PAYEE },
    ] };
    const c = choosePaymentOption(parsePaymentRequired({}, JSON.stringify(doc))!);
    expect(c.options.map((o) => o.chainId)).toEqual([42161]);
    expect(c.why.join(' ')).toMatch(/only USDC on Base/);
  });

  it('pays nothing on a chain without an Omega agent wallet factory', async () => {
    const doc = { x402Version: 2, resource: { url: 'https://api.example.com/x' }, accepts: [{ scheme: 'exact', network: 'eip155:42161', amount: '1000', asset: NEXT[0].usdc, payTo: PAYEE, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } }] };
    const dir = mkdtempSync(path.join(os.tmpdir(), 'omega-next-'));
    const env = { OMEGA_AGENT_SIGNER: '1', OMEGA_AGENT_PASSPHRASE: 'correct horse battery staple', OMEGA_AGENT_KEYSTORE_DIR: path.join(dir, 'keystore') };
    createAgentTools({ clientFor: () => untouchable(), env, kdf: { n: 1024, r: 8, p: 1 } }).agentKeyCreate();
    const store = new StrategyStore(path.join(dir, 'strategies.json'));
    const pay = createPayTool({
      env,
      clientFor: () => untouchable(),
      factoryFor: () => undefined,
      factoryV2For: () => undefined,
      store,
      exclusive: (fn) => fn(),
      fetch: async () => ({ status: 402, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(doc)), truncated: false }),
    });
    const r = (await pay.payRequest({ url: 'https://api.example.com/x', agentWallet: WALLET, maxAmount: '1' })) as { ok: boolean; reason: string };
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/not deployed on Arbitrum One yet/);
  });
});

describe('strategies on the next chains', () => {
  it('trade ETH, WETH and the chain’s USDC', () => {
    for (const c of [...NEXT.filter((n) => n.id !== 1), { id: 130, usdc: '0x078D782b760474a361dDA0AF3839290b0EF57AD6' }]) {
      expect(STRATEGY_TOKENS[c.id]).toEqual(['ETH', 'WETH', 'USDC']);
      expect(strategyToken(c.id, 'USDC').address).toBe(getAddress(c.usdc));
      expect(() => strategyToken(c.id, 'USDG')).toThrow(/trade only ETH, WETH, USDC/);
    }
    // Ethereum joins strategies with its core (no Uniswap table for chain 1 yet).
    expect(STRATEGY_TOKENS[1]).toBeUndefined();
  });
});
