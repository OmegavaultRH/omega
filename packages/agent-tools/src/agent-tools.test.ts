import { describe, expect, it } from 'vitest';
import { DynamicStructuredTool } from '@langchain/core/tools';
import { OMEGA_TOOL_DEFINITIONS, ToolError, UNSIGNED_TOOL_NAMES, type OmegaTools } from '@omega/mcp';
import { createOmegaAgentTools, OMEGA_AGENT_INSTRUCTIONS, OmegaAgentToolError, runOmegaTool } from './index.ts';
import { createOmegaAiSdkTools, toAiSdkTools } from './ai-sdk.ts';
import { createOmegaLangChainTools } from './langchain.ts';

const D = '0x000000000000000000000000000000000000dEaD';

function stub(calls: string[], opts: { signer?: boolean } = {}): OmegaTools {
  return new Proxy({}, {
    get: (_t, k: string) => {
      if (k === 'agentSignerEnabled') return () => opts.signer === true;
      return async (...a: unknown[]) => {
        calls.push(`${k}:${JSON.stringify(a)}`);
        if (k === 'swapQuote') throw new ToolError('No route: test');
        if (k === 'balances') throw new Error('rpc down\n    at stack');
        return { ok: true, tool: k };
      };
    },
  }) as unknown as OmegaTools;
}

describe('framework-neutral tools', () => {
  it('are the MCP server’s definitions, not copies: same names, descriptions and schema objects', () => {
    const tools = createOmegaAgentTools({ tools: stub([]) });
    expect(tools.map((t) => t.name)).toEqual(UNSIGNED_TOOL_NAMES);
    for (const t of tools) {
      const d = OMEGA_TOOL_DEFINITIONS.find((x) => x.name === t.name)!;
      expect(t.description).toBe(d.description);
      expect(t.kind).toBe(d.kind);
      for (const [k, v] of Object.entries(d.inputSchema)) expect(t.inputSchema.shape[k], `${t.name}.${k}`).toBe(v);
      expect(t.jsonSchema.type).toBe('object');
    }
    expect(OMEGA_AGENT_INSTRUCTIONS).toMatch(/never sign or send/);
  });

  it('JSON Schema carries properties, required fields and descriptions', () => {
    const swap = createOmegaAgentTools({ tools: stub([]), only: ['omega_swap_build'] })[0]!;
    const js = swap.jsonSchema as { properties: Record<string, { description?: string }>; required: string[] };
    expect(js.required.sort()).toEqual(['account', 'amount', 'tokenIn', 'tokenOut']);
    expect(js.properties.account!.description).toMatch(/sign and receive/);
  });

  it('validates input before the tool runs, passes it through, and reports errors without stacks', async () => {
    const calls: string[] = [];
    const tools = createOmegaAgentTools({ tools: stub(calls) });
    const by = (n: string) => tools.find((t) => t.name === n)!;
    await expect(by('omega_swap_quote').execute({ tokenIn: 'ETH', tokenOut: 'USDG', amount: '1', slippageBps: 900 })).rejects.toThrow(OmegaAgentToolError);
    await expect(by('omega_vault_read').execute(undefined)).rejects.toThrow(/vault/);
    expect(calls).toEqual([]);
    expect(await by('omega_swap_build').execute({ account: D, tokenIn: 'ETH', tokenOut: 'OMEGA', amount: '0.1' })).toEqual({ ok: true, tool: 'swapBuild' });
    expect(calls.at(-1)).toContain('"tokenOut":"OMEGA"');
    await expect(by('omega_swap_quote').execute({ tokenIn: 'ETH', tokenOut: 'USDG', amount: '1' })).rejects.toThrow('No route: test');
    expect(await runOmegaTool(by('omega_balances'), { owner: D })).toEqual({ error: 'Could not complete this: rpc down' });
  });

  it('offers the signing tools only when asked AND the local signer is on', () => {
    expect(createOmegaAgentTools({ tools: stub([], { signer: true }) })).toHaveLength(21);
    expect(createOmegaAgentTools({ tools: stub([], { signer: false }), signer: true })).toHaveLength(21);
    const all = createOmegaAgentTools({ tools: stub([], { signer: true }), signer: true });
    expect(all).toHaveLength(30);
    // The local privacy tools (a notes file on this machine) only on request.
    expect(createOmegaAgentTools({ tools: stub([]), local: true }).filter((t) => t.kind === 'local').map((t) => t.name)).toEqual(['omega_privacy_notes', 'omega_privacy_ragequit_build', 'omega_privacy_withdraw_build']);
    expect(all.filter((t) => t.kind === 'sign').map((t) => t.name)).toEqual(['omega_agent_key_create', 'omega_agent_execute', 'omega_agent_propose', 'omega_agent_proposal_cancel', 'omega_strategy_create', 'omega_strategy_list', 'omega_strategy_status', 'omega_strategy_cancel', 'omega_pay_request']);
    // The real tools read the environment they are given: no signer without OMEGA_AGENT_SIGNER=1.
    expect(createOmegaAgentTools({ env: {}, signer: true })).toHaveLength(21);
  });

  it('`only` picks tools by name and refuses unknown names', () => {
    expect(createOmegaAgentTools({ tools: stub([]), only: ['omega_overview', 'omega_token_risk'] }).map((t) => t.name)).toEqual(['omega_overview', 'omega_token_risk']);
    expect(() => createOmegaAgentTools({ tools: stub([]), only: ['omega_drain'] })).toThrow(/Unknown Omega tool/);
  });
});

describe('AI SDK adapter', () => {
  it('is a tool set keyed by name with description, zod inputSchema and execute', async () => {
    const calls: string[] = [];
    const set = createOmegaAiSdkTools({ tools: stub(calls) });
    expect(Object.keys(set)).toEqual(UNSIGNED_TOOL_NAMES);
    const quote = set.omega_swap_quote!;
    expect(quote.inputSchema.safeParse({ tokenIn: 'ETH', tokenOut: 'USDG', amount: '1' }).success).toBe(true);
    expect(await quote.execute({ tokenIn: 'ETH', tokenOut: 'USDG', amount: '1' })).toEqual({ error: 'No route: test' });
    expect(await set.omega_overview!.execute({})).toEqual({ ok: true, tool: 'overview' });
    expect(toAiSdkTools([])).toEqual({});
  });
});

describe('LangChain.js adapter', () => {
  it('builds DynamicStructuredTools that validate input and return JSON strings', async () => {
    const calls: string[] = [];
    const tools = createOmegaLangChainTools({ tools: stub(calls) });
    expect(tools).toHaveLength(21);
    expect(tools.every((t) => t instanceof DynamicStructuredTool)).toBe(true);
    const build = tools.find((t) => t.name === 'omega_swap_build')!;
    expect(JSON.parse(await build.invoke({ account: D, tokenIn: 'ETH', tokenOut: 'OMEGA', amount: '0.1' }))).toEqual({ ok: true, tool: 'swapBuild' });
    const quote = tools.find((t) => t.name === 'omega_swap_quote')!;
    expect(JSON.parse(await quote.invoke({ tokenIn: 'ETH', tokenOut: 'USDG', amount: '1' }))).toEqual({ error: 'No route: test' });
    const n = calls.length;
    await expect(quote.invoke({ tokenIn: 'ETH', tokenOut: 'USDG', amount: '1', slippageBps: 900 } as never)).rejects.toThrow();
    expect(calls.length).toBe(n);
  });
});
