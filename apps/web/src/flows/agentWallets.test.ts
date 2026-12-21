/** Agent wallets, owner side in the web app: assets per network, the owner's wallets, preparing a transaction, the MCP snippet. */
import { describe, expect, it } from 'vitest';
import { encodeErrorResult, getAddress, type Address } from 'viem';
import { AGENT_ETH_ASSET, AGENT_GAS_LIMIT_CAP, AGENT_WALLET_ABI, buildAgentOwnerTx } from '@omega/chain';
import { agentAssets, forgetAgentWallet, knownAgentWallets, knownAgentWalletsStore, mcpSnippet, ownerAgentWallets, prepareOwnerTx, rememberAgentWallet } from './agentWallets.ts';

const OWNER = getAddress('0x1111111111111111111111111111111111111111');
const WALLET = getAddress('0x4444444444444444444444444444444444444444');
const W2 = getAddress('0x6666666666666666666666666666666666666666');

describe('assets per network', () => {
  it('Base: ETH, USDC, WETH; Robinhood Chain: ETH and its verified tokens (no USDC there)', () => {
    expect(agentAssets(8453).map((a) => a.symbol)).toEqual(['ETH', 'USDC', 'WETH']);
    const rh = agentAssets(4663).map((a) => a.symbol);
    expect(rh.slice(0, 3)).toEqual(['ETH', 'WETH', 'USDG']);
    expect(rh).not.toContain('USDC');
    expect(agentAssets(8453)[0]).toEqual({ address: AGENT_ETH_ASSET, symbol: 'ETH', decimals: 18 });
  });
});

describe('wallets this browser knows', () => {
  it('remembers per network and owner, once, and forgets', () => {
    knownAgentWalletsStore.set([]);
    rememberAgentWallet(8453, OWNER, WALLET, 1);
    rememberAgentWallet(8453, OWNER.toLowerCase(), WALLET.toLowerCase(), 2);
    rememberAgentWallet(4663, OWNER, W2, 3);
    expect(knownAgentWallets(knownAgentWalletsStore.get(), 8453, OWNER)).toEqual([WALLET]);
    expect(knownAgentWallets(knownAgentWalletsStore.get(), 4663, OWNER)).toEqual([W2]);
    expect(knownAgentWallets(knownAgentWalletsStore.get(), 8453, W2)).toEqual([]);
    forgetAgentWallet(8453, OWNER, WALLET);
    expect(knownAgentWallets(knownAgentWalletsStore.get(), 8453, OWNER)).toEqual([]);
    knownAgentWalletsStore.set([]);
  });
});

describe('ownerAgentWallets', () => {
  it('factory events plus the known ones, without duplicates', async () => {
    const client = { getBlockNumber: async () => 143_437_200n, getLogs: async () => [{ args: { wallet: WALLET, owner: OWNER } }] };
    expect(await ownerAgentWallets(client as never, 4663, OWNER, [WALLET, W2])).toEqual({ wallets: [WALLET, W2], searchError: null });
  });
  it('a network that refuses the search: the known wallets and a note', async () => {
    const client = { getBlockNumber: async () => 73_389_700n, getLogs: async () => Promise.reject(Object.assign(new Error('x'), { shortMessage: 'request limit reached' })) };
    expect(await ownerAgentWallets(client as never, 8453, OWNER, [W2])).toEqual({ wallets: [W2], searchError: 'request limit reached' });
  });
});

describe('prepareOwnerTx', () => {
  const pause = buildAgentOwnerTx(8453, WALLET, { kind: 'pause' });
  it('simulates from the owner and sets a gas limit below the cap', async () => {
    let asked: { account?: Address; to?: Address } = {};
    const client = { estimateGas: async (q: { account: Address; to: Address }) => ((asked = q), 40_000n) };
    const p = await prepareOwnerTx(client as never, OWNER, pause);
    expect(asked).toMatchObject({ account: OWNER, to: WALLET });
    expect(p).toMatchObject({ chainId: 8453, to: WALLET, data: pause.data, value: 0n, gas: 82_000n, gasEstimate: 40_000n });
    expect(p.gas! < AGENT_GAS_LIMIT_CAP).toBe(true);
  });
  it('a revert comes back in plain words before the wallet opens', async () => {
    const data = encodeErrorResult({ abi: AGENT_WALLET_ABI, errorName: 'NotOwner' });
    const client = { estimateGas: async () => Promise.reject(Object.assign(new Error('execution reverted'), { cause: { data } })) };
    await expect(prepareOwnerTx(client as never, OWNER, pause)).rejects.toThrow(/This would fail: only the wallet’s owner can do this\. Nothing was sent\./);
  });
});

describe('the MCP snippet', () => {
  it('npx @omegavaultrh/mcp with the signer on, and the wallet named for the agent', () => {
    const s = mcpSnippet(8453, WALLET.toLowerCase());
    const j = JSON.parse(s.config) as { mcpServers: { omega: { command: string; args: string[]; env: Record<string, string> } } };
    expect(j.mcpServers.omega.command).toBe('npx');
    expect(j.mcpServers.omega.args).toEqual(['-y', '@omegavaultrh/mcp']);
    expect(j.mcpServers.omega.env.OMEGA_AGENT_SIGNER).toBe('1');
    expect(s.instruction).toContain(WALLET);
    expect(s.instruction).toContain('Base (chain 8453)');
    expect(mcpSnippet(4663, WALLET).instruction).toContain('Robinhood Chain (chain 4663)');
  });
});
