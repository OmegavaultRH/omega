/** Agent wallets: the write gate admits only the factory's createWallet, owner functions on the checked wallet and deposits into it. */
import { describe, expect, it } from 'vitest';
import { encodeFunctionData, erc20Abi, getAddress, type Hex } from 'viem';
import { AGENT_ETH_ASSET, AGENT_WALLET_ABI, TX_GAS_CAP, agentWalletFactory, agentWalletFactoryV2, buildAgentDepositTx, buildAgentOwnerTx, buildCreateAgentWalletTx, planAgentWallet } from '@omega/chain';
import { agentWalletsOpen, agentWalletTxRule, evaluateWrite, type GateTx } from './writeGate.ts';

const OWNER = getAddress('0x1111111111111111111111111111111111111111');
const AGENT = getAddress('0x2222222222222222222222222222222222222222');
const WALLET = getAddress('0x4444444444444444444444444444444444444444');
const OTHER_WALLET = getAddress('0x5555555555555555555555555555555555555555');
const USDC_BASE = { address: getAddress('0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'), symbol: 'USDC', decimals: 6 };
const USDG_4663 = { address: getAddress('0x5fc5360d0400a0fd4f2af552add042d716f1d168'), symbol: 'USDG', decimals: 6 };
const ETH = { address: AGENT_ETH_ASSET, symbol: 'ETH', decimals: 18 };
const GAS = 500_000n;

const create = (chainId: number) => buildCreateAgentWalletTx(agentWalletFactory(chainId)!, planAgentWallet({ chainId, owner: OWNER, agent: AGENT, caps: [{ asset: ETH, perTx: '0.01', perPeriod: '0.05' }], now: 1_800_000_000n }));
const gt = (t: { to: string; data: Hex; value: bigint }, gas: bigint | null = GAS): GateTx => ({ to: t.to, data: t.data, value: t.value, ...(gas !== null ? { gas } : {}) });
const gate = (chainId: number, tx: GateTx | undefined, over: Partial<Parameters<typeof evaluateWrite>[0]> = {}) =>
  evaluateWrite({ kind: 'agent_wallet', environment: 'mainnet', txChainId: chainId, wallet: { connected: true, chainId }, liveAck: true, agentWallet: WALLET, ...(tx ? { tx } : {}), ...over });

describe('agent wallets: where they are offered', () => {
  it('Robinhood Chain and Base, where the factory is deployed', () => {
    expect(agentWalletsOpen(4663)).toBe(true);
    expect(agentWalletsOpen(8453)).toBe(true);
    expect(agentWalletsOpen(1)).toBe(false);
    expect(agentWalletsOpen(31337)).toBe(false);
    expect(gate(1, gt(create(8453)))).toMatchObject({ allowed: false, block: 'not_deployed' });
  });
  it('Mainnet environment only, after the live acknowledgement, on the right network', () => {
    expect(gate(8453, gt(create(8453)))).toMatchObject({ allowed: true, mode: 'live_user_signed' });
    expect(gate(4663, gt(create(4663)))).toMatchObject({ allowed: true, mode: 'live_user_signed' });
    expect(gate(8453, gt(create(8453)), { environment: 'testnet' })).toMatchObject({ allowed: false, block: 'wrong_environment' });
    expect(gate(4663, gt(create(4663)), { environment: 'local' })).toMatchObject({ allowed: false, block: 'wrong_environment' });
    expect(gate(8453, gt(create(8453)), { liveAck: false })).toMatchObject({ allowed: false, block: 'live_ack_required' });
    expect(gate(8453, gt(create(8453)), { wallet: { connected: true, chainId: 4663 } })).toMatchObject({ allowed: false, block: 'wrong_network' });
    expect(gate(8453, gt(create(8453)), { wallet: { connected: false, chainId: null } })).toMatchObject({ allowed: false, block: 'disconnected' });
  });
});

describe('agentWalletTxRule', () => {
  it('createWallet on the deployed factory, with no ETH', () => {
    expect(agentWalletTxRule(gt(create(8453)), 8453, undefined)).toEqual({ ok: true, fn: 'createWallet' });
    expect(agentWalletTxRule({ ...gt(create(8453)), value: 1n }, 8453, undefined)).toMatchObject({ ok: false });
    // The same call to another address (a look-alike factory) is refused.
    expect(agentWalletTxRule({ ...gt(create(8453)), to: OTHER_WALLET }, 8453, WALLET)).toMatchObject({ ok: false });
    // The Robinhood Chain factory's call sent on Base is refused (another chain's factory).
    expect(agentWalletTxRule(gt(create(4663)), 8453, undefined)).toMatchObject({ ok: false });
    // Any other function on the factory.
    const predict = encodeFunctionData({ abi: [{ type: 'function', name: 'isWallet', inputs: [{ type: 'address' }], outputs: [{ type: 'bool' }], stateMutability: 'view' }], args: [WALLET] });
    expect(agentWalletTxRule({ to: agentWalletFactory(8453)!, data: predict, value: 0n, gas: GAS }, 8453, WALLET)).toMatchObject({ ok: false, reason: /createWallet/ });
  });
  it('every owner function on the wallet the page checked', () => {
    const actions: Parameters<typeof buildAgentOwnerTx>[2][] = [
      { kind: 'setCap', asset: USDC_BASE, perTx: 1n, perPeriod: 2n, period: 3600 },
      { kind: 'removeCap', asset: USDC_BASE },
      { kind: 'setAgent', agent: AGENT, validUntil: 2_000_000_000n },
      { kind: 'revokeAgent', agent: AGENT },
      { kind: 'pause' },
      { kind: 'unpause' },
      { kind: 'setRecipient', recipient: OWNER, allowed: true },
      { kind: 'withdraw', asset: ETH, to: OWNER, amount: 1n },
    ];
    for (const a of actions) {
      const t = gt(buildAgentOwnerTx(8453, WALLET, a));
      expect(agentWalletTxRule(t, 8453, WALLET)).toMatchObject({ ok: true });
      expect(gate(8453, t)).toMatchObject({ allowed: true });
      // Not for another wallet than the one the page checked, and not without one.
      expect(agentWalletTxRule(t, 8453, OTHER_WALLET)).toMatchObject({ ok: false });
      expect(agentWalletTxRule(t, 8453, undefined)).toMatchObject({ ok: false });
      // Never with ETH attached.
      expect(agentWalletTxRule({ ...t, value: 1n }, 8453, WALLET)).toMatchObject({ ok: false });
    }
  });
  it('never execute, ownerExecute or transferOwnership', () => {
    const execute = encodeFunctionData({ abi: AGENT_WALLET_ABI, functionName: 'execute', args: [[{ target: OWNER, value: 1n, data: '0x' }]] });
    expect(agentWalletTxRule({ to: WALLET, data: execute, value: 0n, gas: GAS }, 8453, WALLET)).toMatchObject({ ok: false });
    const ownerExecute = encodeFunctionData({ abi: [{ type: 'function', name: 'ownerExecute', inputs: [{ type: 'address' }, { type: 'uint256' }, { type: 'bytes' }], outputs: [{ type: 'bytes' }], stateMutability: 'nonpayable' }], args: [OWNER, 1n, '0x'] });
    expect(agentWalletTxRule({ to: WALLET, data: ownerExecute, value: 0n, gas: GAS }, 8453, WALLET)).toMatchObject({ ok: false });
    const transferOwnership = encodeFunctionData({ abi: [{ type: 'function', name: 'transferOwnership', inputs: [{ type: 'address' }], outputs: [], stateMutability: 'nonpayable' }], args: [OWNER] });
    expect(agentWalletTxRule({ to: WALLET, data: transferOwnership, value: 0n, gas: GAS }, 8453, WALLET)).toMatchObject({ ok: false });
  });
  it('deposits: plain ETH to the wallet, or transfer() of a verified token of the chain to the wallet', () => {
    expect(agentWalletTxRule(gt(buildAgentDepositTx(8453, WALLET, ETH, 5n)), 8453, WALLET)).toEqual({ ok: true, fn: 'deposit' });
    expect(agentWalletTxRule({ to: WALLET, data: '0x', value: 0n, gas: GAS }, 8453, WALLET)).toMatchObject({ ok: false });
    expect(agentWalletTxRule(gt(buildAgentDepositTx(8453, WALLET, USDC_BASE, 5n)), 8453, WALLET)).toEqual({ ok: true, fn: 'depositToken' });
    expect(agentWalletTxRule(gt(buildAgentDepositTx(4663, WALLET, USDG_4663, 5n)), 4663, WALLET)).toEqual({ ok: true, fn: 'depositToken' });
    // A token transfer to someone else, a token that is not on the chain's list, or USDC's Base address on Robinhood Chain.
    expect(agentWalletTxRule(gt(buildAgentDepositTx(8453, OTHER_WALLET, USDC_BASE, 5n)), 8453, WALLET)).toMatchObject({ ok: false });
    expect(agentWalletTxRule({ ...gt(buildAgentDepositTx(8453, WALLET, USDC_BASE, 5n)), to: OTHER_WALLET }, 8453, WALLET)).toMatchObject({ ok: false });
    expect(agentWalletTxRule(gt(buildAgentDepositTx(8453, WALLET, USDC_BASE, 5n)), 4663, WALLET)).toMatchObject({ ok: false });
    const approve = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [WALLET, 5n] });
    expect(agentWalletTxRule({ to: USDC_BASE.address, data: approve, value: 0n, gas: GAS }, 8453, WALLET)).toMatchObject({ ok: false });
  });
  it('Base: an explicit gas limit below 2^24 on every transaction; Robinhood Chain: below 2^24 when set', () => {
    expect(agentWalletTxRule(gt(create(8453), null), 8453, WALLET)).toMatchObject({ ok: false, reason: /gas limit/ });
    expect(agentWalletTxRule(gt(create(8453), TX_GAS_CAP), 8453, WALLET)).toMatchObject({ ok: false });
    expect(agentWalletTxRule(gt(create(8453), TX_GAS_CAP - 1n), 8453, WALLET)).toMatchObject({ ok: true });
    expect(agentWalletTxRule(gt(create(4663), null), 4663, WALLET)).toMatchObject({ ok: true });
    expect(agentWalletTxRule(gt(create(4663), TX_GAS_CAP), 4663, WALLET)).toMatchObject({ ok: false });
    expect(gate(8453, gt(create(8453), null))).toMatchObject({ allowed: false, block: 'not_deployed' });
    expect(gate(8453, undefined)).toMatchObject({ allowed: false });
  });
});

describe('agentWalletTxRule: v2 (OmegaAgentWalletFactoryV2)', () => {
  const V2 = getAddress('0x245A47aE8cF9538638A0BFFC1717ffBD99d5BA14');
  const create2 = (chainId: number) => buildCreateAgentWalletTx(V2, planAgentWallet({ chainId, owner: OWNER, agent: AGENT, caps: [{ asset: ETH, perTx: '0.01', perPeriod: '0.05' }], now: 1_800_000_000n, version: 2 }));
  const HASH = `0x${'ab'.repeat(32)}` as Hex;
  it('the v2 factory is in the deployments files (Base, Robinhood Chain): the gate takes it by default; without it the gate stays on v1 alone', () => {
    expect(agentWalletFactoryV2(8453)).toBe(V2);
    expect(agentWalletFactoryV2(4663)).toBe(getAddress('0x396d40bFE294d2be2002d31DC8C7bC285E4480E6'));
    expect(agentWalletTxRule(gt(create2(8453)), 8453, undefined)).toEqual({ ok: true, fn: 'createWalletV2' });
    // A network where only v1 is deployed (no v2 factory: '', since undefined would take the default): a create on
    // the v2 address is refused, the v1 create passes.
    const f1 = agentWalletFactory(8453);
    expect(agentWalletTxRule(gt(create2(8453)), 8453, undefined, f1, '')).toMatchObject({ ok: false });
    expect(agentWalletTxRule(gt(create(8453)), 8453, undefined, f1, '')).toEqual({ ok: true, fn: 'createWallet' });
  });
  it('createWallet on the v2 factory only with the v2 encoding; the v1 encoding on the v2 factory is refused, and the reverse', () => {
    const f1 = agentWalletFactory(8453);
    expect(agentWalletTxRule(gt(create2(8453)), 8453, undefined, f1, V2)).toEqual({ ok: true, fn: 'createWalletV2' });
    expect(agentWalletTxRule({ ...gt(create(8453)), to: V2 }, 8453, undefined, f1, V2)).toMatchObject({ ok: false, reason: /createWallet/ });
    expect(agentWalletTxRule({ ...gt(create2(8453)), to: f1! }, 8453, undefined, f1, V2)).toMatchObject({ ok: false, reason: /createWallet/ });
    expect(agentWalletTxRule({ ...gt(create2(8453)), value: 1n }, 8453, undefined, f1, V2)).toMatchObject({ ok: false });
    // Only the v2 factory, if v1 is not deployed.
    expect(agentWalletTxRule(gt(create2(8453)), 8453, undefined, undefined, V2)).toEqual({ ok: true, fn: 'createWalletV2' });
  });
  it('approve, reject and setNotes on the checked wallet, never elsewhere, never with ETH', () => {
    const f1 = agentWalletFactory(8453);
    const actions: Parameters<typeof buildAgentOwnerTx>[2][] = [
      { kind: 'approveProposal', hash: HASH, calls: [{ target: OWNER, value: 1n, data: '0x' }] },
      { kind: 'rejectProposal', hash: HASH },
      { kind: 'setNotes', notes: [123n, 456n], allowed: true },
    ];
    const fns = ['approveProposal', 'rejectProposal', 'setNotes'];
    actions.forEach((a, k) => {
      const t = gt(buildAgentOwnerTx(8453, WALLET, a));
      expect(agentWalletTxRule(t, 8453, WALLET, f1, V2)).toEqual({ ok: true, fn: fns[k] });
      expect(agentWalletTxRule(t, 8453, OTHER_WALLET, f1, V2)).toMatchObject({ ok: false });
      expect(agentWalletTxRule({ ...t, to: V2 }, 8453, V2, f1, V2)).toMatchObject({ ok: false });
      expect(agentWalletTxRule({ ...t, value: 1n }, 8453, WALLET, f1, V2)).toMatchObject({ ok: false });
    });
  });
});
