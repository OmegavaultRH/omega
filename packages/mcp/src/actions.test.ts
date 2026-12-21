import { describe, expect, it } from 'vitest';
import { explorerApprovalLogs, knownContractName, parseAddress, parseUnlockTime, recentCounterparties } from './actions.ts';
import { createTools, ToolError } from './tools.ts';

// No network: every refusal below happens before the first RPC or HTTP request. The RPC URL points nowhere so a
// request that slipped through would fail loudly instead of reaching a real node.
const tools = createTools({ rpcUrl: 'http://127.0.0.1:9', fetchFn: async () => { throw new Error('no network in unit tests'); } });
const A = '0x1111111111111111111111111111111111111111';
const B = '0x2222222222222222222222222222222222222222';
const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';

describe('inputs', () => {
  it('accepts plain and checksummed addresses and refuses a mistyped checksum', () => {
    expect(parseAddress(USDG.toLowerCase())).toBe(USDG);
    expect(parseAddress(USDG)).toBe(USDG);
    expect(() => parseAddress('0x5Fc5360D0400a0Fd4f2af552ADD042D716F1d168', 'to')).toThrow(/checksum/);
    for (const bad of ['', '0x123', 'vitalik.eth', `${USDG}00`]) expect(() => parseAddress(bad)).toThrow(ToolError);
  });
  it('parses unlock times in seconds or ISO with a zone, and refuses milliseconds', () => {
    expect(parseUnlockTime('1814356800')).toBe(1814356800n);
    expect(parseUnlockTime('2027-06-30T12:00:00Z')).toBe(1814356800n);
    expect(parseUnlockTime('2027-06-30T14:00:00+02:00')).toBe(1814356800n);
    expect(() => parseUnlockTime('1814356800000')).toThrow(/milliseconds/);
    for (const bad of ['tomorrow', '2027-06-30', '2027-06-30T12:00:00', '-5']) expect(() => parseUnlockTime(bad)).toThrow(ToolError);
  });
  it('names the contracts Omega knows and nothing else', () => {
    expect(knownContractName('0x000000000022d473030f116ddee9f6b43ac78ba3')).toBe('permit2');
    expect(knownContractName('0x4925669B7F9eF4B11FaB16e80d25d1768b10990B')).toMatch(/Omega/);
    expect(knownContractName('0xD29C85F15DF544bA632C9E25829fd29d767d7978')).toMatch(/Across SpokePool/);
    expect(knownContractName(B)).toBeUndefined();
  });
});

describe('refusals before any network call', () => {
  it('bridge: unknown destination, asset not offered there, bad amount, burn recipient', async () => {
    await expect(tools.bridgeQuote({ account: A, destinationChainId: 999999, asset: 'ETH', amount: '1' })).rejects.toThrow(/not one of them/);
    await expect(tools.bridgeQuote({ account: A, destinationChainId: 43114, asset: 'ETH', amount: '1' })).rejects.toThrow(/USDG/); // Avalanche takes USDC only
    await expect(tools.bridgeQuote({ account: A, destinationChainId: 8453, asset: 'PEPE', amount: '1' })).rejects.toThrow(/not offered/);
    await expect(tools.bridgeQuote({ account: A, destinationChainId: 8453, asset: 'ETH', amount: '1e18' })).rejects.toThrow(/not an amount/);
    await expect(tools.bridgeQuote({ account: A, destinationChainId: 8453, asset: 'ETH', amount: '1', recipient: '0x000000000000000000000000000000000000dEaD' })).rejects.toThrow(/burn/);
    await expect(tools.bridgeBuild({ account: '0x5Fc5360D0400a0Fd4f2af552ADD042D716F1d168', destinationChainId: 1, asset: 'ETH', amount: '1' })).rejects.toThrow(/checksum/);
  });
  it('send: blocks burn addresses and token contracts as recipients', async () => {
    const r1 = (await tools.sendBuild({ account: A, to: '0x0000000000000000000000000000000000000000', token: 'ETH', amount: '1' })) as { ok: boolean; refused: string };
    expect(r1).toMatchObject({ ok: false, refused: 'recipient blocked' });
    const r2 = (await tools.sendBuild({ account: A, to: '0x000000000000000000000000000000000000dEaD', token: 'USDG', amount: '1' })) as { ok: boolean };
    expect(r2.ok).toBe(false);
    const r3 = (await tools.sendBuild({ account: A, to: USDG, token: 'USDG', amount: '1' })) as { reason: string };
    expect(r3.reason).toMatch(/USDG contract itself/);
    const r4 = (await tools.sendBuild({ account: A, to: '0xb08eFB3599B2fab3Df19CeF1009524fd168A8fa4', token: 'ETH', amount: '1' })) as { reason: string };
    expect(r4.reason).toMatch(/OMEGA token contract/);
    await expect(tools.sendBuild({ account: A, to: B, token: 'PEPE', amount: '1' })).rejects.toThrow(/by name/);
    await expect(tools.sendBuild({ account: A, to: B, token: 'ETH', amount: '0' })).rejects.toThrow(/more than zero/);
  });
  it('revoke: needs 1..20 pairs with valid addresses', async () => {
    await expect(tools.revokeBuild({ owner: A, approvals: [] })).rejects.toThrow(/at least one/);
    await expect(tools.revokeBuild({ owner: A, approvals: Array.from({ length: 21 }, () => ({ token: USDG, spender: B })) })).rejects.toThrow(/At most 20/);
    await expect(tools.revokeBuild({ owner: A, approvals: [{ token: 'USDG', spender: B }] })).rejects.toThrow(/not an address/);
  });
  it('hoodlock: missing inputs, native ETH, bad unlock time, bad action and lock id', async () => {
    await expect(tools.hoodlockBuild({ account: A, action: 'lock', token: 'OMEGA', amount: '1' })).rejects.toThrow(/unlockTime/);
    await expect(tools.hoodlockBuild({ account: A, action: 'lock', token: 'ETH', amount: '1', unlockTime: '2030-01-01T00:00:00Z' })).rejects.toThrow(/WETH/);
    await expect(tools.hoodlockBuild({ account: A, action: 'lock', token: 'OMEGA', amount: '1', unlockTime: '1893456000000' })).rejects.toThrow(/milliseconds/);
    await expect(tools.hoodlockBuild({ account: A, action: 'extend' })).rejects.toThrow(/lockId/);
    await expect(tools.hoodlockBuild({ account: A, action: 'withdraw', lockId: '-1' })).rejects.toThrow(/lockId/);
    await expect(tools.hoodlockBuild({ account: A, action: 'burn' as never, lockId: '1' })).rejects.toThrow(/lock, extend or withdraw/);
  });
  it('stealth: refuses anything that is not a meta-address or an account', async () => {
    await expect(tools.stealthSendBuild({ account: A, recipient: 'st:eth:0x1234', token: 'ETH', amount: '1' })).rejects.toThrow(/meta-address/);
    await expect(tools.stealthSendBuild({ account: A, recipient: 'hello', token: 'ETH', amount: '1' })).rejects.toThrow(ToolError);
  });
  it('vault: refuses a non-address', async () => {
    await expect(tools.vaultRead({ vault: 'my vault' })).rejects.toThrow(/not an address/);
  });
});

describe('explorer helpers (stubbed HTTP)', () => {
  const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
  it('builds the address book only from transfers the account itself sent', async () => {
    const fetchFn = async (url: string) =>
      ok({
        result: url.includes('txlist')
          ? [
              { from: A, to: B, input: '0x' },
              { from: '0x2222aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2222', to: A, input: '0x' }, // incoming (a poisoner): ignored
              { from: A, to: '0x3333333333333333333333333333333333333333', input: '0xa9059cbb' }, // a contract call: ignored
            ]
          : [{ from: A, to: '0x4444444444444444444444444444444444444444', tokenSymbol: 'USDG' }],
      });
    const r = await recentCounterparties(fetchFn, A);
    expect(r.ok).toBe(true);
    expect(r.book.map((e) => e.address).sort()).toEqual([B, '0x4444444444444444444444444444444444444444']);
  });
  it('reports an unavailable explorer instead of guessing', async () => {
    const r = await recentCounterparties(async () => ({ ok: false, status: 403, json: async () => ({}) }), A);
    expect(r.ok).toBe(false);
    expect(r.book).toEqual([]);
    expect(r.error).toMatch(/403/);
    await expect(explorerApprovalLogs(async () => ({ ok: false, status: 403, json: async () => ({}) }), A)).rejects.toThrow(/403/);
  });
  it('pages approval logs and de-duplicates them', async () => {
    const log = (n: number) => ({ address: USDG, topics: ['0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925'], blockNumber: String(n), transactionHash: `0x${String(n).padStart(64, '0')}`, logIndex: '0x0' });
    const r = await explorerApprovalLogs(async () => ok({ result: [log(1), log(2), log(2)] }), A);
    expect(r.complete).toBe(true);
    expect(r.logs).toHaveLength(2);
  });
});
