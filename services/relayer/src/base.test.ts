/**
 * Base (8453) relayer instance: the real Base privacy deployments file (contracts/deployments/8453/privacy.json), the
 * USDC pool's fee asset known from its key, and the per-transaction gas cap of Base (2^24). No network.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { getAddress } from 'viem';
import { boot, CHAIN_TX_GAS_CAP, StartRefused } from './boot.ts';
import { resolveAllowlists } from './deployments.ts';
import { createLogger } from './log.ts';
import type { WalletRpc } from './wallet.ts';

const FILE = new URL('../../../contracts/deployments/8453/privacy.json', import.meta.url);
const dep = JSON.parse(readFileSync(FILE, 'utf8')) as { contracts: Record<string, string> };
const C = dep.contracts;
// anvil dev account #1 (public test key, valid on local chains only)
const DEV_KEY_1 = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const DEV_1 = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8';

describe('Base privacy deployments file', () => {
  it('relays the classical ETH and USDC pools, watches all four, takes the adapters and the start block', () => {
    const l = resolveAllowlists({}, dep);
    expect(l.relayPools).toEqual([getAddress(C.privacyPoolEth!), getAddress(C.privacyPoolUsdc!)]);
    expect(l.officialPools.map((p) => [p.source, p.kind])).toEqual([
      ['privacyPoolEth', 'classical'],
      ['privacyPoolUsdc', 'classical'],
      ['quantumPoolEth', 'quantum'],
      ['quantumPoolUsdc', 'quantum'],
    ]);
    // No ShieldedBridgeAdapter on Base: the zero address is skipped.
    expect(new Set(l.adapters)).toEqual(new Set([C.shieldedSwapAdapter, C.shieldedSendAdapter, C.shieldedBatchSwap].map((a) => getAddress(a!))));
    expect(l.swapAdapters).toEqual([getAddress(C.shieldedSwapAdapter!)]);
    expect(l.deploymentStartBlock).toBe(73_155_731n);
  });
});

describe('Base live boot', () => {
  const env = (over: Record<string, string> = {}): Record<string, string | undefined> => ({
    RELAYER_MODE: 'live',
    RELAYER_CHAIN_ID: '8453',
    RELAYER_RPC_URL: 'http://127.0.0.1:1',
    RELAYER_DEPLOYMENT_FILE: FILE.pathname,
    RELAYER_PUBLIC_JOBS: 'true',
    RELAYER_CLIENT_IP_HEADER: 'x-real-ip',
    RELAYER_PROCESSOR: DEV_1,
    RELAYER_FEE_RECIPIENT: DEV_1,
    RELAYER_MIN_FEES: '{"privacyPoolEth":"10000000000000","privacyPoolUsdc":"50000"}',
    RELAYER_ETH_USD_PRICE: '5000',
    RELAYER_SIGNER_KEY: DEV_KEY_1,
    RELAYER_ALLOW_DEV_KEYS: 'true',
    ...over,
  });
  const rpc = (chainId: number) => ({ getChainId: async () => chainId }) as unknown as WalletRpc;
  const refused = async (e: Record<string, string | undefined>, chainId = 8453) => {
    try {
      await boot(e, { log: createLogger(() => undefined), walletRpc: rpc(chainId) });
    } catch (x) {
      if (x instanceof StartRefused) return x.reason;
      return `error: ${(x as Error).message}`;
    }
    return 'started';
  };

  it('caps a Base transaction at 2^24 gas', async () => {
    expect(CHAIN_TX_GAS_CAP[8453]).toBe(16_777_216);
    expect(await refused(env({ RELAYER_MAX_GAS_PER_TX: '16777217' }))).toBe('gas_cap_above_chain_limit');
    expect(await refused(env({ RELAYER_MAX_GAS_PER_TX: '30000000' }))).toBe('gas_cap_above_chain_limit');
  });

  it('accepts the Base settings (USDC fee asset from the deployment key, 12M gas cap) up to the RPC check', async () => {
    // Every earlier refusal (fee asset, fees, gas cap, keys) passed: the RPC answering another chain is the first stop.
    expect(await refused(env({ RELAYER_MAX_GAS_PER_TX: '12000000' }), 4663)).toBe('rpc_chain_mismatch');
    expect(await refused(env({ RELAYER_MAX_GAS_PER_TX: '16777216' }), 4663)).toBe('rpc_chain_mismatch');
  });

  it('needs a fee for the USDC pool in public mode', async () => {
    expect(await refused(env({ RELAYER_MIN_FEES: '{"privacyPoolEth":"10000000000000"}' }))).toBe('fee_required');
  });
});
