import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { decodeFunctionData, toFunctionSelector, type Abi } from 'viem';
import {
  FEE_PRODUCTS,
  OMEGA_FEE_CONFIG_ABI,
  buildCancelFee,
  buildSetFee,
  buildSetTimelock,
  buildZeroAll,
  defaultFeeTable,
  feeOf,
  formatBps,
  formatCountdown,
  parsePercentToBps,
  safeBatchJson,
  scheduledFeeChanges,
  SHIELDED_DEFAULT_MAX_FEE_BPS,
} from './fees.ts';

const feeProductAddOn = (k: string) => FEE_PRODUCTS.find((p) => p.key === k)?.addOn;

const CFG = '0x00000000000000000000000000000000000fee01' as const;

describe('governed fee table', () => {
  it('product ids equal keccak256(name) as computed by `cast keccak` (OmegaFeeConfig constants)', () => {
    const want: Record<string, string> = {
      SWAP_STANDARD: '0xb533b11610f659809e3d5f9fb3318f0c924aed7b2d9e304d9c3998b7dbfa2c19',
      SWAP_STABLE: '0xc4cccadd8e33fde8931e55c105cb5867640add0281f749f939cce9159eb180de',
      SWAP_SHIELDED: '0x521732709160584c58105938b3bdfca0a538fdabec74756a3e9147797d84b47e',
      POOL_DEPOSIT: '0xafdf78f2cfda65fc25fefb2e82418a7b9caa77037984217614fc4159e7b3206b',
      RELAY_MARGIN: '0x43d81a17e6913a430b5ef655c90342251813154e965a9f77326f103bb9804ed1',
      BRIDGE_FAST: '0xc425aa98cebfea5c2e8e18bb0efd1b889b54f6a4f7ea1c16cf154bb9c6d6145d',
      BRIDGE_OFFICIAL: '0x10d2e0043a26ed0c2d64642a669f1970bdf55243faaa407bec46cd3b740b7c49',
      BRIDGE_ACROSS: '0x28562f02e4baa47f7c682ac3d365d05389357a68e3857276bff6052d1b0bd135',
      BRIDGE_XCHAIN: '0x02ec43f7472b6d2daa8d1f515cdfe1fcafe127201b306b20243783c8712f2202',
      STEALTH_SEND: '0x7d0bfdd421ce20a82504e9200e58f554ae1c919485f21a3a78c1064f1a787c8b',
      PUBLIC_SEND: '0xf3db79b6051a9e92ea20379ab62d4acc8b2b8aff8d17f2d92cecb18ce7d9706f',
      HOODLOCK_LOCK: '0x85df78c41cbd674d8fef2c2c530ef7ecf3b7154b24370363f5655ae67e3b9ca7',
      VAULT_CREATE: '0x7643479fdccac6239159463cf9fee8b008d11832bdb453b53ee04471ff0913a9',
      VAULT_WITHDRAW: '0x1c6e63c580bd75a801dfddc4496cc54af960faccdbdcba328620f1acf6ffb3e2',
    };
    for (const p of FEE_PRODUCTS) expect(p.id).toBe(want[p.key]);
  });

  it('starting values match the approved list and the deploy config template', () => {
    expect(Object.fromEntries(FEE_PRODUCTS.map((p) => [p.key, p.startingBps]))).toEqual({ SWAP_STANDARD: 30, SWAP_STABLE: 10, SWAP_SHIELDED: 50, POOL_DEPOSIT: 25, RELAY_MARGIN: 10, BRIDGE_FAST: 10, BRIDGE_OFFICIAL: 10, BRIDGE_ACROSS: 10, BRIDGE_XCHAIN: 10, STEALTH_SEND: 10, PUBLIC_SEND: 0, HOODLOCK_LOCK: 10, VAULT_CREATE: 0, VAULT_WITHDRAW: 10 });
    const tpl = JSON.parse(readFileSync(new URL('../../../contracts/deploy/mainnet.config.template.json', import.meta.url), 'utf8'));
    // Products created with the table are in the core config; add-on products (BRIDGE_XCHAIN) come from their own
    // add-on config and are added to the deployed table by the fee owner.
    for (const p of FEE_PRODUCTS.filter((x) => !x.addOn)) expect(tpl.fees.starting[p.key]).toBe(p.startingBps);
    for (const p of FEE_PRODUCTS.filter((x) => !x.addOn)) expect(tpl.fees.starting[p.key]).toBeDefined();
    const xc = JSON.parse(readFileSync(new URL('../../../contracts/deploy/xchain.config.json', import.meta.url), 'utf8'));
    expect(feeProductAddOn('BRIDGE_XCHAIN')).toBeTruthy();
    expect(xc.fee.startingBps).toBe(FEE_PRODUCTS.find((p) => p.key === 'BRIDGE_XCHAIN')!.startingBps);
    expect(SHIELDED_DEFAULT_MAX_FEE_BPS).toEqual({ swap: 50, send: 10, bridge: 10 });
    for (const p of FEE_PRODUCTS) expect(p.startingBps).toBeLessThanOrEqual(100);
  });

  it('ABI selectors exist in the compiled OmegaFeeConfig (when built)', () => {
    const art = new URL('../../../contracts/out/OmegaFeeConfig.sol/OmegaFeeConfig.json', import.meta.url);
    if (!existsSync(art)) return;
    const compiled = JSON.parse(readFileSync(art, 'utf8')).abi as Abi;
    const sel = new Set(compiled.filter((x) => x.type === 'function').map((f) => toFunctionSelector(f as never)));
    for (const f of OMEGA_FEE_CONFIG_ABI.filter((x) => x.type === 'function')) expect(sel.has(toFunctionSelector(f as never)), f.name).toBe(true);
  });

  it('formatting and parsing', () => {
    expect(formatBps(30)).toBe('0.30%');
    expect(formatBps(0)).toBe('0.00%');
    expect(parsePercentToBps('0.25')).toBe(25);
    expect(parsePercentToBps('1%')).toBe(100);
    expect(parsePercentToBps(' 0.1 ')).toBe(10);
    expect(() => parsePercentToBps('1.01')).toThrow(/1.00%/);
    expect(() => parsePercentToBps('0.125')).toThrow();
    expect(() => parsePercentToBps('-1')).toThrow();
    expect(feeOf(10_000n, 30)).toBe(30n);
    expect(feeOf(333n, 30)).toBe(0n);
    expect(formatCountdown(0)).toBe('now');
    expect(formatCountdown(2 * 86_400 + 3600)).toBe('in 2 d 1 h');
    expect(formatCountdown(3 * 3600 + 120)).toBe('in 3 h 2 min');
  });

  it('builds (never sends) multisig calls with plain-language summaries', () => {
    const down = buildSetFee(CFG, 'SWAP_STANDARD', 30, 25, 48 * 3600, 1_000);
    expect(down.effect).toBe('immediate');
    expect(down.summary).toMatch(/0.30% → 0.25%.*as soon as/);
    const d = decodeFunctionData({ abi: OMEGA_FEE_CONFIG_ABI, data: down.data });
    expect(d.functionName).toBe('setFee');
    expect(d.args).toEqual([FEE_PRODUCTS[0]!.id, 25]);
    const up = buildSetFee(CFG, 'POOL_DEPOSIT', 25, 40, 48 * 3600, 1_000);
    expect(up.effect).toEqual({ queuedUntil: 1_000 + 48 * 3600 });
    expect(up.summary).toMatch(/Announced now/);
    expect(() => buildSetFee(CFG, 'POOL_DEPOSIT', 25, 101, 48 * 3600)).toThrow(/1.00%/);
    expect(buildZeroAll(CFG).summary).toMatch(/0.00%/);
    expect(decodeFunctionData({ abi: OMEGA_FEE_CONFIG_ABI, data: buildCancelFee(CFG, 'BRIDGE_FAST').data }).functionName).toBe('cancelFee');
    expect(() => buildSetTimelock(CFG, 48 * 3600, 3600)).toThrow(/24 hours/);
    expect(buildSetTimelock(CFG, 48 * 3600, 72 * 3600).effect).toBe('immediate');
    expect(buildSetTimelock(CFG, 72 * 3600, 48 * 3600).effect).not.toBe('immediate');
    const j = JSON.parse(safeBatchJson(4663, [down, up]));
    expect(j.chainId).toBe('4663');
    expect(j.transactions).toHaveLength(2);
    expect(j.transactions[0]).toMatchObject({ to: down.to, value: '0', data: down.data });
  });

  it('scheduled changes read in plain language, soonest first', () => {
    const t = defaultFeeTable(4663);
    expect(t.source).toBe('approved-defaults');
    t.rows[0]!.pending = { bps: 40, eta: 2_000_000 };
    t.rows[3]!.pending = { bps: 30, eta: 1_000_000 };
    const s = scheduledFeeChanges(t, 900_000);
    expect(s.map((x) => x.label)).toEqual(['Private balance deposit fee', 'Swap fee']);
    expect(s[0]!.text).toMatch(/0.25% → 0.30% on .* UTC \(in 1 d 3 h\)/);
    expect(scheduledFeeChanges(t, 3_000_000)[0]!.text).toMatch(/can apply now/);
  });
});
