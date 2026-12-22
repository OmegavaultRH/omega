import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createOmegaMcpServer } from './server.ts';
import { formatToolError, LOCAL_TOOL_NAMES, OMEGA_TOOL_DEFINITIONS, omegaToolDefinitions, UNSIGNED_TOOL_NAMES } from './definitions.ts';
import { ToolError, type OmegaTools } from './tools.ts';

const tools = new Proxy({}, { get: () => async () => ({ ok: true }) }) as unknown as OmegaTools;

async function list(opts: { signer?: boolean; hosted?: boolean }) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createOmegaMcpServer({ tools, ...opts }).connect(b);
  const c = new Client({ name: 'test', version: '0' });
  await c.connect(a);
  return { c, names: (await c.listTools()).tools.map((t) => t.name) };
}

describe('tool definitions', () => {
  it('one table: unique names, every tool has a kind, only the local signer tools are kind sign', () => {
    const names = OMEGA_TOOL_DEFINITIONS.map((d) => d.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toHaveLength(33);
    expect(OMEGA_TOOL_DEFINITIONS.filter((d) => d.kind === 'sign').map((d) => d.name)).toEqual(['omega_agent_key_create', 'omega_agent_execute', 'omega_agent_propose', 'omega_agent_proposal_cancel', 'omega_strategy_create', 'omega_strategy_list', 'omega_strategy_status', 'omega_strategy_cancel', 'omega_pay_request']);
    expect(UNSIGNED_TOOL_NAMES).toHaveLength(21);
    // Local tools read a notes file on this machine: never hosted, offered by the local server without the signer.
    expect(LOCAL_TOOL_NAMES).toEqual(['omega_privacy_notes', 'omega_privacy_ragequit_build', 'omega_privacy_withdraw_build']);
    for (const n of LOCAL_TOOL_NAMES) expect(UNSIGNED_TOOL_NAMES).not.toContain(n);
    // Local reads of the strategy file are offered only with the signer, but do not sign or touch the chain.
    const localReads = ['omega_strategy_list', 'omega_strategy_status'];
    for (const d of OMEGA_TOOL_DEFINITIONS) {
      expect(() => z.object(d.inputSchema), d.name).not.toThrow();
      expect(d.annotations.readOnlyHint, d.name).toBe(d.kind !== 'sign' || localReads.includes(d.name));
    }
    expect(omegaToolDefinitions().map((d) => d.name)).toEqual([...UNSIGNED_TOOL_NAMES, ...LOCAL_TOOL_NAMES]);
    expect(omegaToolDefinitions({ local: false }).map((d) => d.name)).toEqual(UNSIGNED_TOOL_NAMES);
    expect(omegaToolDefinitions({ hosted: true, signer: true }).map((d) => d.name)).toEqual(UNSIGNED_TOOL_NAMES);
    expect(omegaToolDefinitions({ signer: true })).toHaveLength(33);
  });

  it('the MCP server registers exactly the table', async () => {
    expect((await list({})).names).toEqual([...UNSIGNED_TOOL_NAMES, ...LOCAL_TOOL_NAMES]);
    expect((await list({ signer: true })).names).toEqual(OMEGA_TOOL_DEFINITIONS.map((d) => d.name));
  });

  it('a hosted server never offers the signing or local tools, even when asked to', async () => {
    const { c, names } = await list({ hosted: true, signer: true });
    expect(names).toEqual(UNSIGNED_TOOL_NAMES);
    expect(c.getInstructions()).toMatch(/hosted Omega server/);
    expect(c.getInstructions()).not.toMatch(/signer is ON/);
  });

  it('formats errors without stacks', () => {
    expect(formatToolError(new ToolError('refused: x'))).toBe('refused: x');
    expect(formatToolError(new Error('rpc down\n  at x'))).toBe('Could not complete this: rpc down');
    expect(formatToolError('plain')).toBe('Could not complete this: plain');
  });
});
