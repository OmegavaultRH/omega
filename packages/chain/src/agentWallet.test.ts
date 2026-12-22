/** Agent wallets, shared owner-side builders (web app and MCP): policy plan, owner transactions, deposits, gas, listing. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeFunctionData, erc20Abi, getAddress, toFunctionSelector, type Address } from 'viem';
import {
  AGENT_CREATE_WALLET_SELECTOR,
  AGENT_ETH_ASSET,
  AGENT_FACTORY_DEPLOY_BLOCK,
  AGENT_GAS_LIMIT_CAP,
  AGENT_OWNER_FUNCTIONS,
  AGENT_WALLET_ABI,
  AGENT_WALLET_FACTORY_ABI,
  AgentWalletError,
  agentGasLimit,
  agentLogRanges,
  agentWalletFactory,
  buildAgentDepositTx,
  buildAgentOwnerTx,
  buildCreateAgentWalletTx,
  capRemainingText,
  decodeAgentOwnerCall,
  defaultAgentRules,
  explainAgentRevert,
  findAgentWallets,
  parseAgentAddress,
  periodText,
  planAgentWallet,
  type AgentAssetInfo,
} from './agentWallet.ts';
import { TX_GAS_CAP } from './stagedVault.ts';
import { encodeErrorResult } from 'viem';

const OWNER = getAddress('0x1111111111111111111111111111111111111111');
const AGENT = getAddress('0x2222222222222222222222222222222222222222');
const OTHER = getAddress('0x3333333333333333333333333333333333333333');
const WALLET = getAddress('0x4444444444444444444444444444444444444444');
const ETH: AgentAssetInfo = { address: AGENT_ETH_ASSET, symbol: 'ETH', decimals: 18 };
const USDC: AgentAssetInfo = { address: getAddress('0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'), symbol: 'USDC', decimals: 6 };
const NOW = 1_800_000_000n;

const plan = (over: Partial<Parameters<typeof planAgentWallet>[0]> = {}) =>
  planAgentWallet({ chainId: 8453, owner: OWNER, agent: AGENT, caps: [{ asset: ETH, perTx: '0.01', perPeriod: '0.05' }, { asset: USDC, perTx: '', perPeriod: '' }], now: NOW, ...over });

describe('the factory on each chain', () => {
  it('is in the deployments file of Robinhood Chain and Base', () => {
    expect(agentWalletFactory(4663)).toBe('0xB388A3E05E052eaa1341B77E15a5cE6c83981515');
    expect(agentWalletFactory(8453)).toBe('0x9B45cD136775A84525Dc3b8657cdfbFcE62e779f');
    expect(agentWalletFactory(1)).toBeUndefined();
  });
  it('the search starts at the block that created each factory (agentwallet.json)', () => {
    for (const id of [4663, 8453]) {
      const j = JSON.parse(readFileSync(new URL(`../../../contracts/deployments/${id}/agentwallet.json`, import.meta.url), 'utf8')) as { contracts: Record<string, string>; transactions: { block: number; contractAddress: string }[] };
      const tx = j.transactions.find((t) => t.contractAddress.toLowerCase() === j.contracts.agentWalletFactory!.toLowerCase())!;
      expect(AGENT_FACTORY_DEPLOY_BLOCK[id]).toBe(BigInt(tx.block));
    }
  });
});

describe('planAgentWallet', () => {
  it('turns typed limits into the policy, with the default rules and the owner as the only recipient', () => {
    const p = plan();
    expect(p.owner).toBe(OWNER);
    expect(p.agent).toBe(AGENT);
    expect(p.policy.caps).toEqual([{ asset: AGENT_ETH_ASSET, perTx: 10n ** 16n, perPeriod: 5n * 10n ** 16n, period: 86_400 }]);
    expect(p.policy.recipients).toEqual([OWNER]);
    expect(p.policy.agents).toEqual([{ agent: AGENT, validUntil: NOW + 30n * 86_400n }]);
    const d = defaultAgentRules(8453);
    expect(p.policy.rules).toEqual(d.rules);
    expect(p.policy.spenders).toEqual(d.spenders);
    expect(p.summary[0]).toBe('ETH: at most 0.01 in one transaction and 0.05 every day.');
    expect(p.summary[1]).toBe('Besides sending to your recipients, the agent can only use the Omega swap router. Swapped tokens always come back to this wallet.');
    expect(plan({ chainId: 4663 }).summary[1]).toMatch(/the Omega swap router, the Omega Across contract and the Omega send contract\./);
    expect(p.summary.join(' ')).toMatch(/\(you\)/);
    expect(p.salt).toMatch(/^0x[0-9a-f]{64}$/);
  });
  it('one period for every asset; expiry and recipients as given', () => {
    const p = plan({ periodHours: 24 * 7, agentValidDays: 2, caps: [{ asset: USDC, perTx: '25', perPeriod: '100' }], recipients: [OTHER, OTHER.toLowerCase(), OWNER] });
    expect(p.policy.caps).toEqual([{ asset: USDC.address, perTx: 25_000_000n, perPeriod: 100_000_000n, period: 7 * 86_400 }]);
    expect(p.policy.recipients).toEqual([OTHER, OWNER]);
    expect(p.policy.agents[0]!.validUntil).toBe(NOW + 2n * 86_400n);
    expect(periodText(7 * 86_400)).toBe('week');
    expect(periodText(3_600)).toBe('hour');
    expect(periodText(30 * 86_400)).toBe('30 days');
    expect(periodText(6 * 3_600)).toBe('6 hours');
  });
  it('refuses in plain words', () => {
    const bad = (over: Partial<Parameters<typeof planAgentWallet>[0]>, msg: RegExp) => expect(() => plan(over)).toThrow(msg);
    bad({ caps: [{ asset: ETH, perTx: '', perPeriod: '' }] }, /at least one asset/);
    bad({ caps: [{ asset: ETH, perTx: '1', perPeriod: '0.5' }] }, /above the amount per/);
    bad({ caps: [{ asset: USDC, perTx: '1.0000001', perPeriod: '2' }] }, /at most 6 decimals/);
    bad({ caps: [{ asset: ETH, perTx: '-1', perPeriod: '2' }] }, /not an amount/);
    bad({ agent: OWNER }, /separate key/);
    bad({ agent: '0x22222222222222222222222222222222222222' }, /not an address/);
    bad({ agent: '0x0000000000000000000000000000000000000000' }, /zero address/);
    bad({ agent: '0xAb5801a7D398351b8bE11C439e05C5B3259aeC9C'.replace('A', 'a') }, /checksum/);
    bad({ periodHours: 0.5 }, /from 1 to 8760/);
    bad({ agentValidDays: 0 }, /more than 0/);
    bad({ chainId: 137 }, /Robinhood Chain \(4663\), Base \(8453\), Arbitrum One \(42161\)/);
    expect(() => plan()).not.toThrow(AgentWalletError);
  });
});

describe('owner transactions', () => {
  it('createWallet on the factory, no ETH, decodes back to the plan', () => {
    const p = plan();
    const tx = buildCreateAgentWalletTx(agentWalletFactory(8453)!, p);
    expect(tx).toMatchObject({ chainId: 8453, to: agentWalletFactory(8453), value: 0n });
    expect(tx.data.slice(0, 10)).toBe(AGENT_CREATE_WALLET_SELECTOR);
    const d = decodeFunctionData({ abi: AGENT_WALLET_FACTORY_ABI, data: tx.data });
    expect(d.functionName).toBe('createWallet');
    expect(d.args[0]).toBe(OWNER);
    expect(d.args[1]).toBe(p.salt);
    expect(d.args?.[2]?.caps[0]).toMatchObject({ asset: AGENT_ETH_ASSET, perTx: 10n ** 16n });
    expect(decodeAgentOwnerCall(tx.data)?.fn).toBe('createWallet');
  });
  it('each owner action is the exact wallet function, with no ETH', () => {
    const cases: [Parameters<typeof buildAgentOwnerTx>[2], string, unknown[]][] = [
      [{ kind: 'setCap', asset: USDC, perTx: 1n, perPeriod: 5n, period: 3600 }, 'setCap', [USDC.address, 1n, 5n, 3600]],
      [{ kind: 'removeCap', asset: USDC }, 'removeCap', [USDC.address]],
      [{ kind: 'setAgent', agent: OTHER, validUntil: NOW + 10n }, 'setAgent', [OTHER, NOW + 10n]],
      [{ kind: 'revokeAgent', agent: AGENT }, 'revokeAgent', [AGENT]],
      [{ kind: 'pause' }, 'setPaused', [true]],
      [{ kind: 'unpause' }, 'setPaused', [false]],
      [{ kind: 'setRecipient', recipient: OTHER, allowed: true }, 'setRecipient', [OTHER, true]],
      [{ kind: 'setRecipient', recipient: OTHER, allowed: false }, 'setRecipient', [OTHER, false]],
      [{ kind: 'withdraw', asset: ETH, to: OWNER, amount: 7n }, 'withdraw', [AGENT_ETH_ASSET, OWNER, 7n]],
    ];
    for (const [a, fn, args] of cases) {
      const tx = buildAgentOwnerTx(8453, WALLET, a);
      expect(tx.to).toBe(WALLET);
      expect(tx.value).toBe(0n);
      const d = decodeFunctionData({ abi: AGENT_WALLET_ABI, data: tx.data });
      expect(d.functionName).toBe(fn);
      expect(d.args).toEqual(args);
      expect(AGENT_OWNER_FUNCTIONS[tx.data.slice(0, 10)]).toBe(fn);
      expect(decodeAgentOwnerCall(tx.data)?.fn).toBe(fn);
      expect(tx.description.length).toBeGreaterThan(10);
    }
    expect(buildAgentOwnerTx(8453, WALLET, { kind: 'pause' }).description).toMatch(/every agent stops/);
    expect(buildAgentOwnerTx(8453, WALLET, { kind: 'withdraw', asset: USDC, to: OWNER, amount: 1_500_000n }).description).toBe(`Withdraw 1.5 USDC to ${OWNER}`);
  });
  it('only the owner functions are listed; execute is not', () => {
    expect(Object.values(AGENT_OWNER_FUNCTIONS).sort()).toEqual(['removeCap', 'revokeAgent', 'setAgent', 'setCap', 'setPaused', 'setRecipient', 'withdraw']);
    expect(AGENT_OWNER_FUNCTIONS[toFunctionSelector('function execute((address,uint256,bytes)[])')]).toBeUndefined();
  });
  it('refuses a cap above its period cap, a period out of range and a zero withdrawal', () => {
    expect(() => buildAgentOwnerTx(8453, WALLET, { kind: 'setCap', asset: ETH, perTx: 2n, perPeriod: 1n, period: 3600 })).toThrow(AgentWalletError);
    expect(() => buildAgentOwnerTx(8453, WALLET, { kind: 'setCap', asset: ETH, perTx: 1n, perPeriod: 1n, period: 60 })).toThrow(/1 to 8760/);
    expect(() => buildAgentOwnerTx(8453, WALLET, { kind: 'withdraw', asset: ETH, to: OWNER, amount: 0n })).toThrow(/above zero/);
  });
  it('deposits: plain ETH to the wallet, or transfer() of the token to the wallet', () => {
    expect(buildAgentDepositTx(8453, WALLET, ETH, 5n)).toMatchObject({ to: WALLET, data: '0x', value: 5n });
    const t = buildAgentDepositTx(8453, WALLET, USDC, 50_000_000n);
    expect(t.to).toBe(USDC.address);
    expect(t.value).toBe(0n);
    expect(decodeFunctionData({ abi: erc20Abi, data: t.data })).toMatchObject({ functionName: 'transfer', args: [WALLET, 50_000_000n] });
    expect(t.description).toBe(`Deposit 50 USDC into the agent wallet ${WALLET}`);
    expect(() => buildAgentDepositTx(8453, WALLET, ETH, 0n)).toThrow(/above zero/);
  });
  it('gas: the estimate with a margin, always below Base’s 2^24 cap', () => {
    expect(agentGasLimit(100_000n)).toBe(160_000n);
    expect(agentGasLimit(13_000_000n)).toBe(AGENT_GAS_LIMIT_CAP);
    expect(AGENT_GAS_LIMIT_CAP < TX_GAS_CAP).toBe(true);
    expect(() => agentGasLimit(AGENT_GAS_LIMIT_CAP)).toThrow(/above/);
  });
  it('explains owner-side reverts', () => {
    expect(explainAgentRevert(encodeErrorResult({ abi: AGENT_WALLET_ABI, errorName: 'NotOwner' }))).toMatch(/only the wallet’s owner/);
    expect(explainAgentRevert(encodeErrorResult({ abi: AGENT_WALLET_ABI, errorName: 'BadConfig' }))).toMatch(/refused this setting/);
  });
  it('parseAgentAddress', () => {
    expect(parseAgentAddress(` ${OWNER.toLowerCase()} `, 'x')).toBe(OWNER);
    expect(() => parseAgentAddress('nope', 'To')).toThrow(/To: “nope” is not an address/);
  });
});

describe('what is left of a cap', () => {
  const cap = { asset: USDC.address, perTx: 10_000_000n, perPeriod: 50_000_000n, period: 86_400, windowStart: NOW - 100n, spent: 20_000_000n, remainingPerTx: 10_000_000n, remainingInWindow: 30_000_000n, resetsAt: NOW + 86_300n, balance: 0n };
  it('inside the window: what the wallet says, with the reset time', () => {
    expect(capRemainingText(cap, USDC, NOW)).toEqual({ left: '30 USDC', resets: new Date(Number(NOW + 86_300n) * 1000).toISOString() });
  });
  it('after the window: the full period cap', () => {
    expect(capRemainingText(cap, USDC, NOW + 86_400n)).toEqual({ left: '50 USDC', resets: null });
  });
  it('no cap: the agent cannot move it', () => {
    expect(capRemainingText({ ...cap, perPeriod: 0n }, USDC, NOW).left).toMatch(/can’t move/);
  });
});

describe('findAgentWallets', () => {
  const W1 = getAddress('0x5555555555555555555555555555555555555555');
  const W2 = getAddress('0x6666666666666666666666666666666666666666');
  it('searches from the factory’s block, newest range first, keeps the owner’s wallets once', async () => {
    const calls: [bigint, bigint, unknown][] = [];
    const client = {
      getBlockNumber: async () => 143_437_179n + 25n,
      getLogs: async (q: { fromBlock: bigint; toBlock: bigint; args: unknown }) => {
        calls.push([q.fromBlock, q.toBlock, q.args]);
        return q.fromBlock === 143_437_179n ? [{ args: { wallet: W1, owner: OWNER } }] : [{ args: { wallet: W2, owner: OWNER } }, { args: { wallet: W1, owner: OWNER } }, { args: { wallet: W1, owner: OTHER } }];
      },
    };
    const r = await findAgentWallets(client as never, { chainId: 4663, owner: OWNER, factory: agentWalletFactory(4663)!, rangeSize: 10n });
    expect(calls.map((c) => [c[0], c[1]])).toEqual([
      [143_437_195n, 143_437_204n],
      [143_437_185n, 143_437_194n],
      [143_437_179n, 143_437_184n],
    ]);
    expect(calls[0]![2]).toEqual({ owner: OWNER });
    expect(r).toEqual([W2, W1]);
    expect(agentLogRanges(0n, 9n, 10n)).toEqual([[0n, 9n]]);
  });
  it('stops after maxRanges and passes a refused search on to the caller', async () => {
    let n = 0;
    const client = { getBlockNumber: async () => 73_389_600n + 1_000n, getLogs: async () => (n++, [] as { args: { wallet?: Address; owner?: Address } }[]) };
    await findAgentWallets(client as never, { chainId: 8453, owner: OWNER, factory: agentWalletFactory(8453)!, rangeSize: 10n, maxRanges: 3 });
    expect(n).toBe(3);
    const refusing = { getBlockNumber: async () => 73_389_700n, getLogs: async () => Promise.reject(new Error('request limit reached')) };
    await expect(findAgentWallets(refusing as never, { chainId: 8453, owner: OWNER, factory: agentWalletFactory(8453)! })).rejects.toThrow(/limit/);
  });
});
