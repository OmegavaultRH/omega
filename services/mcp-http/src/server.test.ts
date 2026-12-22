/** The hosted MCP server with a real MCP client over Streamable HTTP (in-process server on an ephemeral port, stub tools). */
import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ToolError, UNSIGNED_TOOL_NAMES } from '@omega/mcp';
import { D, start, stubTools } from './testkit.ts';

async function connect(base: string) {
  const c = new Client({ name: 'test', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp')));
  return c;
}

describe('hosted MCP over Streamable HTTP', () => {
  it('initializes, lists only the read and unsigned-build tools, with the hosted instructions', async () => {
    const calls: string[] = [];
    const c = await connect(await start({ tools: stubTools(calls) }));
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...UNSIGNED_TOOL_NAMES].sort());
    expect(tools).toHaveLength(21);
    expect(tools.every((t) => t.annotations?.readOnlyHint === true)).toBe(true);
    expect(c.getInstructions()).toMatch(/hosted Omega server: it has no signing tools/);
    expect(c.getInstructions()).not.toMatch(/signer is ON/);
    await c.close();
  });

  it('calls a tool and returns its JSON; refusals and failures come back as tool errors without a stack', async () => {
    const calls: string[] = [];
    const tools = stubTools(calls, {
      swapQuote: () => {
        throw new ToolError('No route: test');
      },
      balances: () => {
        throw new Error('rpc down\n    at secret/stack.ts:1');
      },
    });
    const c = await connect(await start({ tools }));
    const ok = await c.callTool({ name: 'omega_swap_build', arguments: { account: D, tokenIn: 'ETH', tokenOut: 'OMEGA', amount: '0.1' } });
    expect(ok.isError).toBeFalsy();
    expect(JSON.parse((ok.content as { text: string }[])[0]!.text)).toEqual({ ok: true, tool: 'swapBuild' });
    expect(calls.at(-1)).toContain('"tokenOut":"OMEGA"');
    const e1 = await c.callTool({ name: 'omega_swap_quote', arguments: { tokenIn: 'ETH', tokenOut: 'USDG', amount: '1' } });
    expect((e1.content as { text: string }[])[0]!.text).toBe('No route: test');
    const e2 = await c.callTool({ name: 'omega_balances', arguments: { owner: D } });
    expect((e2.content as { text: string }[])[0]!.text).toBe('Could not complete this: rpc down');
    await c.close();
  });

  it('answers /health with no data, and / with what it is', async () => {
    const base = await start({ tools: stubTools([]), allowedHosts: ['mcp.omegavault.tech'] });
    const h = await fetch(base + '/health');
    expect(h.status).toBe(200);
    expect(h.headers.get('cache-control')).toBe('no-store');
    expect(await h.json()).toEqual({ status: 'ok', version: '0.4.0', tools: 21 });
    // "/" honours the host allowlist; /health does not (the platform calls it with its own host name).
    expect((await fetch(base + '/')).status).toBe(421);
    const info = await (await start({ tools: stubTools([]) })).toString();
    const r = await fetch(info + '/');
    const j = (await r.json()) as { endpoint: string; signing: boolean; tools: string[] };
    expect(j.endpoint).toBe('/mcp');
    expect(j.signing).toBe(false);
    expect(j.tools).not.toContain('omega_agent_execute');
  });
});
