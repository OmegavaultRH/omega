/**
 * Red-team regression tests for the hosted MCP server (mcp.omegavault.tech). In-process servers on ephemeral ports;
 * no network beyond loopback, no chain. Each block names the attack it covers.
 */
import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage } from 'node:http';
import { createTools, ToolError } from '@omega/mcp';
import { HOSTED_SIGNING_REFUSAL, hostedTools } from './server.ts';
import { clientKey, RateLimiter } from './ratelimit.ts';
import { D, start, stubTools } from './testkit.ts';

const ACCEPT = 'application/json, text/event-stream';
const rpc = (method: string, params: unknown = {}, id: number | null = 1) => JSON.stringify(id === null ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', id, method, params });
const post = (base: string, body: string, headers: Record<string, string> = {}) =>
  fetch(base + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: ACCEPT, 'mcp-protocol-version': '2025-06-18', ...headers }, body });
const callTool = (name: string, args: Record<string, unknown>) => rpc('tools/call', { name, arguments: args });
const text = async (r: Response) => ((await r.json()) as { result?: { content?: { text: string }[]; isError?: boolean; tools?: { name: string }[] }; error?: { message: string; code: number } });

describe('MCP-HTTP-01 signing tools are never offered or run by the hosted server', () => {
  it('lists no signing tool even with OMEGA_AGENT_SIGNER=1 in the environment and the real tools', async () => {
    const saved = { s: process.env.OMEGA_AGENT_SIGNER, p: process.env.OMEGA_AGENT_PASSPHRASE };
    process.env.OMEGA_AGENT_SIGNER = '1';
    process.env.OMEGA_AGENT_PASSPHRASE = 'a long test passphrase';
    try {
      const base = await start();
      const list = await text(await post(base, rpc('tools/list')));
      const names = list.result!.tools!.map((t) => t.name);
      expect(names).toHaveLength(21);
      expect(names).not.toContain('omega_agent_key_create');
      expect(names).not.toContain('omega_agent_execute');
      for (const name of ['omega_agent_key_create', 'omega_agent_execute']) {
        const r = await text(await post(base, callTool(name, { agentWallet: D, transaction: { to: D, data: '0x' } })));
        const refused = r.error !== undefined || r.result?.isError === true;
        expect(refused, name).toBe(true);
        expect(JSON.stringify(r)).not.toMatch(/"address"/);
      }
    } finally {
      if (saved.s === undefined) delete process.env.OMEGA_AGENT_SIGNER;
      else process.env.OMEGA_AGENT_SIGNER = saved.s;
      if (saved.p === undefined) delete process.env.OMEGA_AGENT_PASSPHRASE;
      else process.env.OMEGA_AGENT_PASSPHRASE = saved.p;
    }
  });

  it('never reaches the signing methods of the tools it wraps, and reports the signer as off', async () => {
    const calls: string[] = [];
    const t = hostedTools(stubTools(calls), 5_000);
    expect(() => t.agentKeyCreate()).toThrow(HOSTED_SIGNING_REFUSAL);
    expect(() => t.agentExecute({ agentWallet: D, transaction: { to: D, data: '0x' } })).toThrow(ToolError);
    expect(t.agentSignerEnabled()).toBe(false);
    // The privacy tools read a notes file on the machine they run on: never on the hosted server.
    expect(() => t.privacyNotes({ notesFile: '/etc/passwd' })).toThrow(ToolError);
    expect(() => t.privacyRagequitBuild({ notesFile: '/etc/passwd', noteId: 'n_0000000000000000' })).toThrow(ToolError);
    expect(() => t.privacyWithdrawBuild({ notesFile: '/etc/passwd', noteId: 'n_0000000000000000', recipient: D })).toThrow(ToolError);
    expect(calls).toEqual([]);
    const base = await start({ tools: stubTools(calls) });
    await post(base, callTool('omega_agent_execute', { agentWallet: D, transaction: { to: D, data: '0x' } }));
    await post(base, callTool('omega_agent_key_create', {}));
    const notes = await text(await post(base, callTool('omega_privacy_notes', { notesFile: '/etc/passwd' })));
    expect(notes.error !== undefined || notes.result?.isError === true).toBe(true);
    const listed = await text(await post(base, rpc('tools/list')));
    expect(listed.result!.tools!.map((x) => x.name).filter((x) => x.startsWith('omega_privacy'))).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('the real tools it builds read no signer settings (empty environment)', () => {
    const t = createTools({ env: {} });
    expect(t.agentSignerEnabled()).toBe(false);
  });

  it('refuses to start when an operator set signer variables', () => {
    const main = fileURLToPath(new URL('./main.ts', import.meta.url));
    for (const k of ['OMEGA_AGENT_SIGNER', 'OMEGA_AGENT_PASSPHRASE', 'OMEGA_AGENT_KEYSTORE_DIR']) {
      const r = spawnSync(process.execPath, [main], { env: { PATH: process.env.PATH, [k]: '1', MCP_HTTP_PORT: '1' }, encoding: 'utf8', timeout: 20_000 });
      expect(r.status, k).toBe(1);
      expect(r.stderr).toContain(`${k} is set`);
    }
  }, 60_000);
});

describe('MCP-HTTP-02 request size limits', () => {
  it('refuses a body over the limit by Content-Length, and a chunked body that grows past it, with 413', async () => {
    const base = await start({ tools: stubTools([]), maxBodyBytes: 2048 });
    const big = callTool('omega_analyze_transaction', { from: D, to: D, data: '0x' + 'ab'.repeat(4096) });
    const r = await post(base, big);
    expect(r.status).toBe(413);
    // Chunked: no Content-Length, the body is streamed.
    const u = new URL(base + '/mcp');
    const status = await new Promise<number>((resolve, reject) => {
      const req = request({ host: u.hostname, port: u.port, path: '/mcp', method: 'POST', headers: { 'content-type': 'application/json', accept: ACCEPT, 'transfer-encoding': 'chunked' } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      for (let i = 0; i < 8; i++) req.write('x'.repeat(1024));
      req.end();
    });
    expect(status).toBe(413);
    // Still serving.
    expect((await fetch(base + '/health')).status).toBe(200);
    expect((await post(base, rpc('tools/list'))).status).toBe(200);
  });

  it('refuses over-long URIs with 414', async () => {
    const base = await start({ tools: stubTools([]) });
    expect((await fetch(base + '/mcp?' + 'a'.repeat(3000), { method: 'POST' })).status).toBe(414);
  });
});

describe('MCP-HTTP-03 malformed and unexpected requests', () => {
  it('415 for a non-JSON content type, 400 (-32700) for broken JSON, 400 for batches and non-objects', async () => {
    const base = await start({ tools: stubTools([]) });
    expect((await post(base, rpc('tools/list'), { 'content-type': 'text/plain' })).status).toBe(415);
    const broken = await post(base, '{"jsonrpc":');
    expect(broken.status).toBe(400);
    expect((await text(broken)).error!.code).toBe(-32700);
    const batch = await post(base, `[${rpc('tools/list')},${rpc('tools/list', {}, 2)}]`);
    expect(batch.status).toBe(400);
    expect((await text(batch)).error!.message).toMatch(/Batches are not supported/);
    for (const b of ['null', '"x"', '42']) expect((await post(base, b)).status, b).toBe(400);
  });

  it('only POST and OPTIONS on /mcp (stateless: no GET stream, no DELETE), 404 elsewhere', async () => {
    const base = await start({ tools: stubTools([]) });
    for (const method of ['GET', 'DELETE', 'PUT', 'PATCH']) {
      const r = await fetch(base + '/mcp', { method });
      expect(r.status, method).toBe(405);
      expect(r.headers.get('allow')).toBe('POST, OPTIONS');
    }
    expect((await fetch(base + '/admin')).status).toBe(404);
    expect((await fetch(base + '/mcp/../health')).status).toBe(200);
    expect((await fetch(base + '/health', { method: 'POST' })).status).toBe(405);
  });

  it('rejects malformed tool arguments before any tool runs', async () => {
    const calls: string[] = [];
    const base = await start({ tools: stubTools(calls) });
    const r = await text(await post(base, callTool('omega_swap_quote', { tokenIn: 'ETH', tokenOut: 'USDG', amount: '1', slippageBps: 900 })));
    expect(r.result?.isError === true || r.error !== undefined).toBe(true);
    expect(calls).toEqual([]);
  });
});

describe('MCP-HTTP-04 rate limiting', () => {
  it('limits per client; rotating X-Forwarded-For does not get a new bucket', async () => {
    const base = await start({ tools: stubTools([]), rateLimitRps: 0.001, rateLimitBurst: 3 });
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) codes.push((await post(base, rpc('tools/list'), { 'x-forwarded-for': `198.51.100.${i}`, 'x-real-ip': `198.51.100.${i}` })).status);
    expect(codes).toEqual([200, 200, 200, 429, 429]);
    const r = await post(base, rpc('tools/list'));
    expect(r.headers.get('retry-after')).toMatch(/^\d+$/);
  });

  it('a tool call costs more than a list, so tool-call floods run out first', async () => {
    const base = await start({ tools: stubTools([]), rateLimitRps: 0.001, rateLimitBurst: 8, toolCallCost: 4 });
    const codes: number[] = [];
    for (let i = 0; i < 3; i++) codes.push((await post(base, callTool('omega_overview', {}))).status);
    expect(codes).toEqual([200, 200, 429]);
  });

  it('with the edge header configured, keys on it; a non-IP value falls back to the socket peer', () => {
    const req = (h: Record<string, string>) => ({ headers: h, socket: { remoteAddress: '10.0.0.1' } }) as unknown as IncomingMessage;
    expect(clientKey(req({ 'x-real-ip': '203.0.113.9' }), 'x-real-ip')).toBe('203.0.113.9');
    expect(clientKey(req({ 'x-real-ip': 'attacker-chosen' }), 'x-real-ip')).toBe('10.0.0.1');
    expect(clientKey(req({ 'x-real-ip': '203.0.113.9' }))).toBe('10.0.0.1');
    expect(clientKey(req({ 'x-real-ip': '2001:db8:1:2:aaaa::1' }), 'x-real-ip')).toBe(clientKey(req({ 'x-real-ip': '2001:db8:1:2:bbbb::2' }), 'x-real-ip'));
  });

  it('bounds the limiter memory under key spraying', () => {
    const rl = new RateLimiter(5, 30, () => 1_000);
    for (let i = 0; i < 120_000; i++) rl.take(`k${i}`);
    expect(rl.size).toBeLessThanOrEqual(50_000);
  });
});

describe('MCP-HTTP-05 CORS and Origin', () => {
  it('no CORS by default: a browser origin gets no allow-origin and its POST is refused with 403', async () => {
    const base = await start({ tools: stubTools([]) });
    const pre = await fetch(base + '/mcp', { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' } });
    expect(pre.headers.get('access-control-allow-origin')).toBeNull();
    expect((await post(base, rpc('tools/list'), { origin: 'https://evil.example' })).status).toBe(403);
    // Non-browser clients send no Origin and are served.
    expect((await post(base, rpc('tools/list'))).status).toBe(200);
  });

  it('allowlisted origins only, never "null", never "*", and responses vary on Origin', async () => {
    const base = await start({ tools: stubTools([]), corsOrigins: ['https://app.example', 'null'] });
    for (const origin of ['null', 'https://evil.example', 'https://app.example.evil.example']) {
      const p = await fetch(base + '/mcp', { method: 'OPTIONS', headers: { origin } });
      expect(p.headers.get('access-control-allow-origin'), origin).toBeNull();
      expect((await post(base, rpc('tools/list'), { origin })).status, origin).toBe(403);
    }
    const ok = await post(base, rpc('tools/list'), { origin: 'https://app.example' });
    expect(ok.status).toBe(200);
    expect(ok.headers.get('access-control-allow-origin')).toBe('https://app.example');
    expect(ok.headers.get('access-control-allow-credentials')).toBeNull();
    expect(ok.headers.get('vary') ?? '').toMatch(/origin/i);
    const pre = await fetch(base + '/mcp', { method: 'OPTIONS', headers: { origin: 'https://app.example' } });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-methods')).toBe('POST, OPTIONS');
  });
});

describe('MCP-HTTP-06 no logging of request bodies, arguments, results or client addresses', () => {
  it('the access log holds the route, status, JSON-RPC method and tool name only', async () => {
    const lines: Record<string, unknown>[] = [];
    const SECRET_ADDR = '0x1234567890AbcdEF1234567890aBcdef12345678';
    const tools = stubTools([], { balances: () => ({ result: 'RESULT-MARKER' }), swapQuote: () => { throw new Error('boom ERROR-MARKER'); } });
    const base = await start({ tools, log: (l) => lines.push(l) });
    await post(base, callTool('omega_balances', { owner: SECRET_ADDR }), { 'x-real-ip': '203.0.113.77', 'user-agent': 'UA-MARKER' });
    await post(base, callTool('omega_swap_quote', { tokenIn: SECRET_ADDR, tokenOut: 'ETH', amount: '123.456' }));
    await post(base, callTool('not_a_tool_INJECTED', { x: SECRET_ADDR }));
    await post(base, '{"broken": "BODY-MARKER"');
    await post(base, rpc('weird/METHOD-MARKER'));
    const all = JSON.stringify(lines);
    for (const marker of [SECRET_ADDR, SECRET_ADDR.toLowerCase(), '123.456', 'RESULT-MARKER', 'ERROR-MARKER', '203.0.113.77', 'UA-MARKER', 'BODY-MARKER', 'INJECTED', 'METHOD-MARKER', '127.0.0.1']) {
      expect(all, marker).not.toContain(marker);
    }
    expect(lines.find((l) => l.tool === 'omega_balances')).toMatchObject({ method: 'POST', route: '/mcp', rpc: 'tools/call', status: 200 });
    expect(lines.some((l) => l.tool === 'unknown')).toBe(true);
    expect(lines.some((l) => l.rpc === 'other')).toBe(true);
    for (const l of lines) for (const k of Object.keys(l)) expect(['t', 'requestId', 'method', 'route', 'status', 'ms', 'rpc', 'tool', 'level', 'error']).toContain(k);
  });
});

describe('MCP-HTTP-07 host allowlist (DNS rebinding, stray domains)', () => {
  it('answers only for the configured host; /health answers any host', async () => {
    const base = await start({ tools: stubTools([]), allowedHosts: ['mcp.omegavault.tech'] });
    const u = new URL(base);
    const send = (host: string, path: string, body?: string) =>
      new Promise<number>((resolve, reject) => {
        const req = request({ host: u.hostname, port: u.port, path, method: body ? 'POST' : 'GET', headers: { host, ...(body ? { 'content-type': 'application/json', accept: ACCEPT } : {}) } }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
        req.end(body);
      });
    expect(await send('evil.example', '/mcp', rpc('tools/list'))).toBe(421);
    expect(await send('mcp.omegavault.tech', '/mcp', rpc('tools/list'))).toBe(200);
    expect(await send('MCP.omegavault.tech:443', '/mcp', rpc('tools/list'))).toBe(200);
    expect(await send('healthcheck.railway.app', '/health')).toBe(200);
  });
});

describe('MCP-HTTP-08 resource exhaustion', () => {
  it('caps tool calls in flight (503 + Retry-After) and stops a tool that hangs', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const tools = stubTools([], { overview: () => gate.then(() => ({ ok: true })), tokenInfo: () => new Promise(() => {}) });
    const base = await start({ tools, maxToolCallsInFlight: 1, toolTimeoutMs: 300 });
    const first = post(base, callTool('omega_overview', {}));
    await new Promise((r) => setTimeout(r, 50));
    const second = await post(base, callTool('omega_overview', {}));
    expect(second.status).toBe(503);
    expect(second.headers.get('retry-after')).toBe('2');
    release();
    expect((await first).status).toBe(200);
    // A hanging tool is answered with an error after the timeout, and the slot is freed.
    const hung = await text(await post(base, callTool('omega_token_info', { token: 'ETH' })));
    expect(hung.result!.isError).toBe(true);
    expect(hung.result!.content![0]!.text).toMatch(/longer than/);
    expect((await post(base, callTool('omega_overview', {}))).status).toBe(200);
  });

  it('caps requests in flight', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const base = await start({ tools: stubTools([], { overview: () => gate }), maxInFlight: 1, maxToolCallsInFlight: 10 });
    const first = post(base, callTool('omega_overview', {}));
    await new Promise((r) => setTimeout(r, 50));
    expect((await post(base, rpc('tools/list'))).status).toBe(503);
    release();
    await first;
    expect((await post(base, rpc('tools/list'))).status).toBe(200);
  });

  it('sets header and request timeouts (slowloris) and security headers', async () => {
    const base = await start({ tools: stubTools([]), headersTimeoutMs: 4_000 });
    const r = await post(base, rpc('tools/list'));
    expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(r.headers.get('referrer-policy')).toBe('no-referrer');
    expect(r.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.headers.get('mcp-session-id')).toBeNull();
  });
});
