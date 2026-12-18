/**
 * Red-team regression tests for the web app: handoff link forgery, review
 * permissions, untrusted text in routes and help links, prototype pollution through JSON.
 */
import { describe, expect, it } from 'vitest';
import { encodeFunctionData, erc20Abi, parseAbi } from 'viem';
import { analyzeTransaction, MAX_UINT256 } from '@omega/security';
import { checkExtensionId, grantedPermissions, parseHandoffFragment, validateHandoff } from './handoff.ts';
import { matchPath } from '../lib/router.ts';
import { resolveDocLink } from '../lib/markdown.tsx';
import { load } from '../lib/persist.ts';
import { buildCsp } from '../../csp.config.ts';
import { z } from 'zod';

const USER = '0x1111111111111111111111111111111111111111' as const;
const TOKEN = '0x5fc5360d0400a0fd4f2af552add042d716f1d168' as const;
const ATTACKER = '0xbadbadbadbadbadbadbadbadbadbadbadbadbad0' as const;
const EXT = 'b'.repeat(32);
const ABI = parseAbi(['function multicall(bytes[] data) returns (bytes[])', 'function setApprovalForAll(address operator, bool approved)', 'function increaseAllowance(address spender, uint256 addedValue) returns (bool)']);

describe('RT-W1: the handoff review lists every permission the transaction grants', () => {
  const analyze = (data: `0x${string}`) => analyzeTransaction({ from: USER, to: TOKEN, data }, { chainId: 4663, now: 0 });
  it('approval hidden in a multicall', () => {
    const appr = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ATTACKER, MAX_UINT256] });
    const p = grantedPermissions(analyze(encodeFunctionData({ abi: ABI, functionName: 'multicall', args: [[appr]] })));
    expect(p.join(' ')).toMatch(/Unlimited token approval to 0xbadbad/);
  });
  it('setApprovalForAll and increaseAllowance', () => {
    expect(grantedPermissions(analyze(encodeFunctionData({ abi: ABI, functionName: 'setApprovalForAll', args: [ATTACKER, true] })))).toHaveLength(1);
    expect(grantedPermissions(analyze(encodeFunctionData({ abi: ABI, functionName: 'increaseAllowance', args: [ATTACKER, 5n] })))).toHaveLength(1);
  });
  it('a revoke grants nothing', () => {
    expect(grantedPermissions(analyze(encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [ATTACKER, 0n] })))).toEqual([]);
  });
});

describe('RT-W2: forged handoff links', () => {
  it('fragment injection attempts are refused', () => {
    const t = 'a'.repeat(32);
    for (const h of [
      `#job=job_abcdef12&t=${t}&ext=${EXT}&ext=${'c'.repeat(32)}`.replace(`&ext=${EXT}&`, '&ext=' + 'C'.repeat(32) + '&'), // uppercase id
      `#job=job_abcdef12%26t%3D${t}&ext=${EXT}`,
      `#job=<img src=x onerror=alert(1)>&t=${t}&ext=${EXT}`,
      `#job=job_abcdef12&t=${t.toUpperCase()}&ext=${EXT}`,
      `#job=job_abcdef12&t=${t}&ext=${EXT}%00`,
    ]) expect(parseHandoffFragment(h), h).toBeNull();
  });
  it('duplicate parameters resolve to the first value and must still pass the allow-list', () => {
    const p = parseHandoffFragment(`#job=job_abcdef12&t=${'a'.repeat(32)}&ext=${EXT}&ext=${'c'.repeat(32)}`)!;
    expect(p.ext).toBe(EXT);
    expect(checkExtensionId('c'.repeat(32), [EXT]).ok).toBe(false);
  });
  it('an extension answer with __proto__ keys is refused by the strict schema and pollutes nothing', () => {
    const raw = JSON.parse(`{"jobId":"job_abcdef12","tx":{"to":"${TOKEN}","data":"0x","value":"0","chainId":4663,"__proto__":{"polluted":1}},"from":"${USER}","summary":"x","expiresAt":9,"reviewedDigest":""}`);
    const r = validateHandoff(raw, { jobId: 'job_abcdef12', token: 'a'.repeat(32), ext: EXT }, 0);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(r.ok).toBe(false);
  });
});

describe('RT-W3: untrusted text in URLs and help links', () => {
  it('a malformed percent-escape in a wildcard route does not throw (white-screen) but simply does not match', () => {
    expect(() => matchPath('/help/*', '/help/%E0%A4%A')).not.toThrow();
    expect(matchPath('/help/*', '/help/%E0%A4%A')).toBeNull();
    expect(matchPath('/help/*', '/help/user/getting-started')).toEqual({ '*': 'user/getting-started' });
  });
  it('help links never yield script or data URLs', () => {
    for (const href of ['javascript:alert(1)', 'JAVASCRIPT:alert(1)', ' javascript:alert(1)', 'data:text/html,<script>1</script>', 'vbscript:x', '//evil.example/x', 'java\tscript:alert(1)']) {
      const r = resolveDocLink(href, 'user/x');
      expect(r.href, href).not.toMatch(/^\s*(javascript|data|vbscript):/i);
      expect(r.href.startsWith('//'), href).toBe(false);
    }
  });
  it('persisted JSON with __proto__ cannot pollute Object.prototype', () => {
    const store = new Map([['omega.web.v1.x', '{"__proto__":{"polluted":true},"a":"b"}']]);
    load('x', z.record(z.string(), z.unknown()), {}, { getItem: (k) => store.get(k) ?? null, setItem: () => undefined, removeItem: () => undefined });
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe('RT-W4: production CSP has no runtime code loading', () => {
  it('script-src is self only; no eval, no remote origins, no wildcards', () => {
    const csp = buildCsp('production', 'https://api.example.test; script-src *');
    const script = csp.split('; ').find((d) => d.startsWith('script-src'))!;
    expect(script).toBe("script-src 'self'");
    expect(csp).not.toMatch(/unsafe-eval|wasm-unsafe-eval|\*/);
    expect(csp).not.toContain('api.example.test; script-src');
  });
});
