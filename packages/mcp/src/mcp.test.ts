import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createOmegaMcpServer } from './server.ts';
import { clampSlippage, parseAmount, pinnedTokens, resolveToken, toJson, ToolError, type OmegaTools } from './tools.ts';

const fakeSdk = { chainId: 4663, readClient: { client: {} } } as never;

describe('token identity', () => {
  it('names only the four pinned tokens', async () => {
    expect(pinnedTokens().map((t) => t.symbol)).toEqual(['ETH', 'WETH', 'USDG', 'OMEGA']);
    expect((await resolveToken(fakeSdk, '$omega')).address).toBe('0xb08eFB3599B2fab3Df19CeF1009524fd168A8fa4');
    expect((await resolveToken(fakeSdk, 'eth')).address).toBe('native');
    expect((await resolveToken(fakeSdk, '0x5fc5360d0400a0fd4f2af552add042d716f1d168')).symbol).toBe('USDG');
  });
  it('refuses any other symbol and a mistyped checksum', async () => {
    await expect(resolveToken(fakeSdk, 'PEPE')).rejects.toThrow(/by name/);
    await expect(resolveToken(fakeSdk, 'USDC')).rejects.toThrow(ToolError);
    await expect(resolveToken(fakeSdk, '0x5Fc5360D0400a0Fd4f2af552ADD042D716F1d168')).rejects.toThrow(/checksum/);
  });
});

describe('inputs', () => {
  it('parses decimal amounts exactly and refuses the rest', () => {
    expect(parseAmount('0.05', 18)).toBe(50_000_000_000_000_000n);
    expect(parseAmount('1000', 6)).toBe(1_000_000_000n);
    for (const bad of ['0', '-1', '1e18', '1,5', 'abc', '']) expect(() => parseAmount(bad, 18)).toThrow(ToolError);
  });
  it('bounds slippage to 1..500 bps, default 50', () => {
    expect(clampSlippage(undefined)).toBe(50);
    expect(clampSlippage(500)).toBe(500);
    for (const bad of [0, 501, 1.5]) expect(() => clampSlippage(bad)).toThrow(ToolError);
  });
  it('serializes bigint as decimal strings', () => {
    expect(toJson({ a: 10n ** 30n, b: [1n] })).toEqual({ a: '1000000000000000000000000000000', b: ['1'] });
  });
});

describe('MCP server', () => {
  const calls: string[] = [];
  const tools = new Proxy({}, { get: (_t, k: string) => async (...a: unknown[]) => { calls.push(`${k}:${JSON.stringify(a)}`); if (k === 'swapQuote') throw new ToolError('No route: test'); if (k === 'balances') throw new Error('rpc down\nstack'); return { ok: k }; } }) as unknown as OmegaTools;

  async function client(signer = false) {
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createOmegaMcpServer({ tools, signer }).connect(b);
    const c = new Client({ name: 'test', version: '0' });
    await c.connect(a);
    return c;
  }

  it('lists twenty-four read-only tools with instructions (no signer by default): twenty-one, plus three local privacy tools', async () => {
    const c = await client();
    const { tools: list } = await c.listTools();
    expect(list.map((t) => t.name).sort()).toEqual([
      'omega_agent_proposal_build',
      'omega_agent_proposal_status',
      'omega_agent_wallet_build',
      'omega_agent_wallet_proposals',
      'omega_agent_wallet_read',
      'omega_analyze_transaction',
      'omega_approvals_scan',
      'omega_balances',
      'omega_bridge_build',
      'omega_bridge_quote',
      'omega_hoodlock_build',
      'omega_hoodlock_locks',
      'omega_overview',
      'omega_privacy_notes',
      'omega_privacy_ragequit_build',
      'omega_privacy_withdraw_build',
      'omega_revoke_build',
      'omega_send_build',
      'omega_stealth_send_build',
      'omega_swap_build',
      'omega_swap_quote',
      'omega_token_info',
      'omega_token_risk',
      'omega_vault_read',
    ]);
    expect(list.every((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === false)).toBe(true);
    expect(c.getInstructions()).toMatch(/never sign or send/);
    expect(c.getInstructions()).not.toMatch(/signer is ON/);
  });

  it('adds the signing, strategy and paid-request tools only when the operator enabled the signer', async () => {
    const c = await client(true);
    const { tools: list } = await c.listTools();
    expect(list).toHaveLength(33);
    const signing = list.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name).sort();
    expect(signing).toEqual(['omega_agent_execute', 'omega_agent_key_create', 'omega_agent_proposal_cancel', 'omega_agent_propose', 'omega_pay_request', 'omega_strategy_cancel', 'omega_strategy_create']);
    expect(list.map((t) => t.name)).toEqual(expect.arrayContaining(['omega_strategy_list', 'omega_strategy_status']));
    expect(c.getInstructions()).toMatch(/omega_pay_request/);
    expect(c.getInstructions()).toMatch(/signer is ON/);
    const D = '0x000000000000000000000000000000000000dEaD';
    const r = await c.callTool({ name: 'omega_agent_execute', arguments: { agentWallet: D, transaction: { to: D, data: '0x' } } });
    expect(r.isError).toBeFalsy();
    expect(calls.at(-1)!.startsWith('agentExecute:')).toBe(true);
  });

  it('passes agentWallet and the agent wallet tools their arguments', async () => {
    const c = await client();
    const D = '0x000000000000000000000000000000000000dEaD';
    const cases: [string, Record<string, unknown>, string, string][] = [
      ['omega_swap_build', { account: D, tokenIn: 'ETH', tokenOut: 'OMEGA', amount: '0.001', agentWallet: D }, 'swapBuild', '"agentWallet"'],
      ['omega_bridge_build', { account: D, destinationChainId: 8453, asset: 'ETH', amount: '0.01', recipient: D, agentWallet: D }, 'bridgeBuild', '"agentWallet"'],
      ['omega_send_build', { account: D, to: D, token: 'ETH', amount: '0.01', agentWallet: D }, 'sendBuild', '"agentWallet"'],
      ['omega_agent_wallet_read', { wallet: D, chainId: 8453 }, 'agentWalletRead', '"chainId":8453'],
      ['omega_agent_wallet_build', { action: 'create', owner: D, agent: D, caps: [{ asset: 'ETH', perTx: '0.01', perPeriod: '0.05' }] }, 'agentWalletBuild', '"perTx":"0.01"'],
    ];
    for (const [name, args, method, has] of cases) {
      const r = await c.callTool({ name, arguments: args });
      expect(r.isError, name).toBeFalsy();
      expect(calls.at(-1)!.startsWith(`${method}:`), name).toBe(true);
      expect(calls.at(-1), name).toContain(has);
    }
    const n = calls.length;
    for (const args of [{ wallet: D, chainId: 137 }, { wallet: 'x' }]) expect((await c.callTool({ name: 'omega_agent_wallet_read', arguments: args })).isError).toBe(true);
    expect((await c.callTool({ name: 'omega_agent_wallet_build', arguments: { action: 'drain', owner: D } })).isError).toBe(true);
    expect((await c.callTool({ name: 'omega_agent_execute', arguments: { agentWallet: D, transaction: { to: D, data: '0x' } } })).isError).toBe(true);
    expect(calls.length).toBe(n);
  });

  it('passes arguments through and reports errors plainly', async () => {
    const c = await client();
    const ok = await c.callTool({ name: 'omega_swap_build', arguments: { account: '0x000000000000000000000000000000000000dEaD', tokenIn: 'ETH', tokenOut: 'OMEGA', amount: '0.1' } });
    expect(ok.isError).toBeFalsy();
    expect(calls.at(-1)).toContain('"tokenOut":"OMEGA"');
    const e1 = await c.callTool({ name: 'omega_swap_quote', arguments: { tokenIn: 'ETH', tokenOut: 'USDG', amount: '1' } });
    expect(e1.isError).toBe(true);
    expect((e1.content as { text: string }[])[0]!.text).toBe('No route: test');
    const e2 = await c.callTool({ name: 'omega_balances', arguments: { owner: '0x000000000000000000000000000000000000dEaD' } });
    expect((e2.content as { text: string }[])[0]!.text).toBe('Could not complete this: rpc down');
  });

  it('passes the new tools their arguments', async () => {
    const c = await client();
    const D = '0x000000000000000000000000000000000000dEaD';
    const cases: [string, Record<string, unknown>, string][] = [
      ['omega_bridge_quote', { account: D, destinationChainId: 8453, asset: 'ETH', amount: '0.01' }, 'bridgeQuote'],
      ['omega_bridge_build', { account: D, destinationChainId: 1, asset: 'USDG', amount: '5', recipient: D }, 'bridgeBuild'],
      ['omega_send_build', { account: D, to: D, token: 'USDG', amount: '1', knownRecipients: [D] }, 'sendBuild'],
      ['omega_approvals_scan', { owner: D, source: 'rpc', blocks: 5000 }, 'approvalsScan'],
      ['omega_revoke_build', { owner: D, approvals: [{ token: D, spender: D }] }, 'revokeBuild'],
      ['omega_hoodlock_build', { account: D, action: 'withdraw', lockId: '7' }, 'hoodlockBuild'],
      ['omega_stealth_send_build', { account: D, recipient: D, token: 'ETH', amount: '0.1' }, 'stealthSendBuild'],
      ['omega_vault_read', { vault: D }, 'vaultRead'],
    ];
    for (const [name, args, method] of cases) {
      const r = await c.callTool({ name, arguments: args });
      expect(r.isError, name).toBeFalsy();
      expect(calls.at(-1)!.startsWith(`${method}:`), name).toBe(true);
    }
    expect(calls.at(-1)).toContain('"vault":"0x000000000000000000000000000000000000dEaD"');
  });

  it('rejects malformed arguments to the new tools before they run', async () => {
    const c = await client();
    const n = calls.length;
    const D = '0x000000000000000000000000000000000000dEaD';
    const bad: [string, Record<string, unknown>][] = [
      ['omega_bridge_quote', { account: D, destinationChainId: 8453, asset: 'DOGE', amount: '1' }],
      ['omega_bridge_build', { account: D, destinationChainId: -1, asset: 'ETH', amount: '1' }],
      ['omega_send_build', { account: 'me', to: D, token: 'ETH', amount: '1' }],
      ['omega_approvals_scan', { owner: D, source: 'graph' }],
      ['omega_revoke_build', { owner: D, approvals: [] }],
      ['omega_hoodlock_build', { account: D, action: 'unlock' }],
      ['omega_hoodlock_build', { account: D, action: 'withdraw', lockId: 'one' }],
      ['omega_stealth_send_build', { account: D, recipient: 'x', token: 'ETH', amount: '1' }],
      ['omega_vault_read', {}],
    ];
    for (const [name, args] of bad) expect((await c.callTool({ name, arguments: args })).isError, name).toBe(true);
    expect(calls.length).toBe(n);
  });

  it('rejects malformed arguments before any tool runs', async () => {
    const c = await client();
    const n = calls.length;
    const r = await c.callTool({ name: 'omega_swap_quote', arguments: { tokenIn: 'ETH', tokenOut: 'USDG', amount: '1', slippageBps: 900 } });
    expect(r.isError).toBe(true);
    expect(calls.length).toBe(n);
  });
});
