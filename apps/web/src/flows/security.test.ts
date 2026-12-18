import { describe, expect, it } from 'vitest';
import { analyze, ANALYZER_FIXTURES, checkPoisoning, explorerApprovalLogs, groupFindings, LOOKALIKE_ROUTER, parseAnalyzerInput, registryBook, revokeMaterial } from './security.ts';
import { decodeFunctionData, erc20Abi } from 'viem';

const now = 1_900_000_000_000;

describe('security center', () => {
  it('malicious fixture: unlimited approval (confirmed) + lookalike router (heuristic) → high risk', () => {
    const p = parseAnalyzerInput(ANALYZER_FIXTURES.malicious.input);
    if (!p.ok) throw new Error(p.error);
    const r = analyze(p.tx, { chainId: 4663, now, book: registryBook() });
    expect(r.verdict).toBe('high_risk');
    expect(r.verdictText).toBe('High risk indicators found');
    expect(r.caveat).toBeNull();
    const g = groupFindings(r.findings);
    expect(g.confirmed.map((f) => f.category)).toContain('unlimited_approval');
    expect(g.heuristic.map((f) => f.category)).toContain('address_poisoning');
    expect(r.findings.find((f) => f.category === 'address_poisoning')!.evidence.address).toBe(LOOKALIKE_ROUTER);
  });

  it('benign fixture is never called safe: best case is "no known risk" with the caveat, here "review"', () => {
    const p = parseAnalyzerInput(ANALYZER_FIXTURES.benign.input);
    if (!p.ok) throw new Error(p.error);
    const r = analyze(p.tx, { chainId: 4663, now, book: registryBook() });
    expect(r.verdict).toBe('review');
    expect(r.findings.some((f) => f.category === 'unlimited_approval')).toBe(false);
    expect(JSON.stringify(r, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toMatch(/\bsafe\b/i);
  });

  it('unknown function is reported as unknown, not as harmless', () => {
    const p = parseAnalyzerInput(ANALYZER_FIXTURES.unknown.input);
    if (!p.ok) throw new Error(p.error);
    const r = analyze(p.tx, { chainId: 4663, now, book: [] });
    expect(r.findings.some((f) => f.category === 'unknown_call' && f.basis === 'unknown')).toBe(true);
    expect(r.verdict).not.toBe('no_known_risk');
  });

  it('flags wallet on another network as evidence', () => {
    const p = parseAnalyzerInput(ANALYZER_FIXTURES.benign.input);
    if (!p.ok) throw new Error(p.error);
    const r = analyze(p.tx, { chainId: 4663, walletChainId: 1, now, book: [] });
    expect(r.findings.some((f) => f.category === 'wrong_chain' && f.basis === 'evidence')).toBe(true);
  });

  it('validates pasted input strictly', () => {
    expect(parseAnalyzerInput({ kind: 'calldata', to: '0x12', data: '0x' })).toMatchObject({ ok: false });
    expect(parseAnalyzerInput({ kind: 'calldata', to: '0x1111111111111111111111111111111111111111', data: '0xabc' })).toMatchObject({ ok: false });
    expect(parseAnalyzerInput({ kind: 'calldata', to: '0x1111111111111111111111111111111111111111', data: '0x', value: '1.5' })).toMatchObject({ ok: false });
    expect(parseAnalyzerInput({ kind: 'calldata', to: '0x1111111111111111111111111111111111111111', data: ' 0xab cd ', value: '7' })).toMatchObject({ ok: true, tx: { data: '0xabcd', value: 7n } });
  });

  it('address poisoning: lookalike of a registry contract is flagged; exact match is known', () => {
    const r = checkPoisoning(LOOKALIKE_ROUTER, registryBook());
    expect(r.valid).toBe(true);
    expect(r.lookalikes[0]?.similarTo.label).toBe('swapRouter02 (registry)');
    expect(checkPoisoning('0xcaf681a66d020601342297493863e78c959e5cb2', registryBook()).known?.label).toBe('swapRouter02 (registry)');
    expect(checkPoisoning('nope').valid).toBe(false);
  });

  it('revoke builds a real approve(spender, 0)', () => {
    const { tx, material } = revokeMaterial('0x1111111111111111111111111111111111111111', 4663, { token: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', spender: '0xcaf681a66d020601342297493863e78c959e5cb2', kind: 'erc20', current: 1n, unlimited: false, lastApproval: { block: 1n, tx: '0x' } });
    const d = decodeFunctionData({ abi: erc20Abi, data: tx.data });
    expect(d.functionName).toBe('approve');
    expect([String(d.args[0]).toLowerCase(), d.args[1]]).toEqual(['0xcaf681a66d020601342297493863e78c959e5cb2', 0n]);
    expect(tx.value).toBe(0n);
    expect(material).toMatchObject({ amountRaw: '0', recipient: '0xcaf681a66d020601342297493863e78c959e5cb2' });
  });
});

describe('explorerApprovalLogs (Blockscout approval history)', () => {
  const OWNER = '0x542298e710b32b49883577883b75b39ef18883ce' as const;
  const row = (block: number, li: number) => ({ address: '0x5fc5360d0400a0fd4f2af552add042d716f1d168', blockNumber: `0x${block.toString(16)}`, logIndex: `0x${li.toString(16)}`, transactionHash: `0x${String(block).padStart(64, '0')}`, topics: ['0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925', `0x${OWNER.slice(2).padStart(64, '0')}`, `0x${'1'.padStart(64, '0')}`, null] });
  const reply = (status: number, result: unknown[]) => new Response(JSON.stringify({ status: '1', message: 'OK', result }), { status });
  it('pages from the last block, drops repeats, retries a 429', async () => {
    const urls: string[] = [];
    const pages = [reply(429, []), reply(200, Array.from({ length: 1000 }, (_, i) => row(100 + Math.floor(i / 10), i % 10))), reply(200, [row(199, 9), row(250, 0)])];
    const f = (async (u: string) => (urls.push(u), pages.shift()!)) as unknown as typeof fetch;
    const r = await explorerApprovalLogs(OWNER, f, 1);
    expect(r.complete).toBe(true);
    expect(r.logs).toHaveLength(1001);
    expect(urls[0]).toContain('fromBlock=0&');
    expect(urls[2]).toContain('fromBlock=199&');
    expect(urls[0]).toContain(`topic1=0x${OWNER.slice(2).padStart(64, '0')}`);
  });
  it('a long rate limit is not retried: it says when to come back', async () => {
    let calls = 0;
    const f = (async () => (calls++, new Response('{}', { status: 429, headers: { 'x-ratelimit-reset': '521802' } }))) as unknown as typeof fetch;
    await expect(explorerApprovalLogs(OWNER, f, 1)).rejects.toMatchObject({ minutes: 9 });
    expect(calls).toBe(1);
  });
  it('throws when the explorer keeps refusing', async () => {
    const f = (async () => reply(429, [])) as unknown as typeof fetch;
    await expect(explorerApprovalLogs(OWNER, f, 1)).rejects.toThrow(/429/);
  });
});
