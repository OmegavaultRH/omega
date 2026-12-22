import { describe, expect, it } from 'vitest';
import { encodeFunctionData, toFunctionSelector } from 'viem';
import { AGENT_WALLET_V2_ABI, AGENT_WALLET_V2_CHECK, AGENT_WALLET_V2_SPOKE_POOLS, PRIVACY_POOL_DEPOSIT_SELECTOR, agentWalletV2DefaultRules } from './agentWalletV2.ts';
import { omegaDeployment } from './deployments.ts';

const lc = (a: string) => a.toLowerCase();
/** `forge inspect OmegaAgentWalletFactoryV2 methodIdentifiers`: createWallet(address,bytes32,((address,uint64)[],(address,uint128,uint128,uint32)[],(address,bytes4,(uint8,bool,uint8,uint8)[])[],address[],address[],uint256[])). */
const CREATE_WALLET_SELECTOR = 'f81f10c5';

describe('agent wallet v2 default rules', () => {
  it('pins the SpokePool depositor to the wallet, the recipient to an allowlisted address and the message to empty (4663 and 8453)', () => {
    for (const chainId of [4663, 8453]) {
      const { rules, spenders } = agentWalletV2DefaultRules(chainId);
      const spoke = AGENT_WALLET_V2_SPOKE_POOLS[chainId]!;
      const sr = rules.filter((r) => lc(r.target) === lc(spoke));
      expect(sr.map((r) => r.selector).sort()).toEqual(['0x7b939232', '0xad5425c6']);
      expect(toFunctionSelector('function depositV3(address,address,address,address,uint256,uint256,uint256,address,uint32,uint32,uint32,bytes)')).toBe('0x7b939232');
      for (const r of sr) {
        expect(r.checks).toEqual([
          { kind: AGENT_WALLET_V2_CHECK.self, inTuple: false, arg: 0, field: 0 },
          { kind: AGENT_WALLET_V2_CHECK.listed, inTuple: false, arg: 1, field: 0 },
          { kind: AGENT_WALLET_V2_CHECK.zero, inTuple: true, arg: 11, field: 0 },
          { kind: AGENT_WALLET_V2_CHECK.zero, inTuple: false, arg: 7, field: 0 },
        ]);
      }
      expect(spenders.map(lc)).toContain(lc(spoke));
    }
    expect(AGENT_WALLET_V2_SPOKE_POOLS[4663]).toBe('0xD29C85F15DF544bA632C9E25829fd29d767d7978');
  });

  it('allows deposits into every Omega privacy pool only with an owner note; ERC-20 pools are spenders', () => {
    const want: Record<number, string[]> = {
      4663: ['privacyPoolEth', 'privacyPoolUsdg', 'quantumPoolEth', 'quantumPoolUsdg'],
      8453: ['privacyPoolEth', 'privacyPoolUsdc', 'quantumPoolEth', 'quantumPoolUsdc'],
    };
    for (const chainId of [4663, 8453]) {
      const { rules, spenders, labels } = agentWalletV2DefaultRules(chainId);
      for (const key of want[chainId]!) {
        const pool = omegaDeployment(chainId, key)!;
        expect(pool).toMatch(/^0x[0-9a-fA-F]{40}$/);
        const r = rules.find((x) => lc(x.target) === lc(pool));
        expect(r?.selector).toBe(PRIVACY_POOL_DEPOSIT_SELECTOR);
        expect(r?.checks).toEqual([{ kind: AGENT_WALLET_V2_CHECK.note, inTuple: false, arg: 2, field: 0 }]);
        expect(spenders.map(lc).includes(lc(pool))).toBe(!key.endsWith('Eth'));
        expect(labels[lc(pool)]).toMatch(/privacy pool/);
      }
    }
    expect(PRIVACY_POOL_DEPOSIT_SELECTOR).toBe(toFunctionSelector('function deposit(address,uint256,uint256)'));
  });

  it('keeps v1 swap, Across contract and send rules (Across recipient LISTED in v2)', () => {
    const r4663 = agentWalletV2DefaultRules(4663);
    const router = r4663.rules.filter((r) => lc(r.target) === lc('0x87fAC6d157bbBfA79ff2Eaa1e09122e4cbB1058b'));
    expect(router).toHaveLength(2);
    for (const r of router) expect(r.checks).toEqual([{ kind: AGENT_WALLET_V2_CHECK.self, inTuple: true, arg: 0, field: 8 }]);
    const across = r4663.rules.find((r) => lc(r.target) === lc('0x4925669B7F9eF4B11FaB16e80d25d1768b10990B'));
    expect(across?.checks).toEqual([
      { kind: AGENT_WALLET_V2_CHECK.listed, inTuple: false, arg: 0, field: 0 },
      { kind: AGENT_WALLET_V2_CHECK.zero, inTuple: false, arg: 6, field: 0 },
    ]);
    const send = r4663.rules.find((r) => lc(r.target) === lc('0xF18d216AEF44a8694242787539A1e3BBFB1Ff30b'));
    expect(send?.checks).toEqual([{ kind: AGENT_WALLET_V2_CHECK.recipient, inTuple: false, arg: 2, field: 0 }]);
    expect(r4663.rules.length).toBeLessThanOrEqual(32);
    const r8453 = agentWalletV2DefaultRules(8453);
    expect(r8453.rules.filter((r) => lc(r.target) === lc('0x8d8C7234DCbD26C1F80730FE79EDEF5A3ee946C3'))).toHaveLength(2);
    expect(agentWalletV2DefaultRules(1).rules.length).toBeLessThan(r8453.rules.length);
  });

  it('encodes a factory call with the v2 policy', () => {
    const { rules, spenders } = agentWalletV2DefaultRules(8453);
    const data = encodeFunctionData({
      abi: AGENT_WALLET_V2_ABI,
      functionName: 'createWallet',
      args: ['0x0000000000000000000000000000000000000001', `0x${'00'.repeat(32)}`, { agents: [], caps: [], rules, spenders, recipients: [], notes: [1n] }],
    });
    expect(data.slice(0, 10)).toBe('0x' + CREATE_WALLET_SELECTOR);
  });
});
