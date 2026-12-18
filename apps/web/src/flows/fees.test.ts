import { describe, expect, it } from 'vitest';
import { defaultFeeTable } from '@omega/chain';
import { bridgeAppFee, feeConfigAddress, loadFeeTable, noticeLine, publicFeeRows } from './fees.ts';

describe('fees (app)', () => {
  it('4663 reads the deployed fee contract; a chain without one shows the approved starting values and charges no bridge fee', async () => {
    expect(feeConfigAddress(4663)?.toLowerCase()).toBe('0x63380b032f05cfe174beb0e70c843870c8f67ad2');
    const t = await loadFeeTable(46630);
    expect(t.source).toBe('approved-defaults');
    expect(publicFeeRows(t).map((r) => [r.key, r.now])).toEqual([
      ['SWAP_STANDARD', '0.30%'],
      ['SWAP_STABLE', '0.10%'],
      ['SWAP_SHIELDED', '0.50%'],
      ['POOL_DEPOSIT', '0.25%'],
      ['RELAY_MARGIN', '0.10%'],
      ['BRIDGE_FAST', '0.10%'],
      ['BRIDGE_OFFICIAL', '0.10%'],
      ['BRIDGE_ACROSS', '0.10%'],
      ['BRIDGE_XCHAIN', '0.10%'],
      ['STEALTH_SEND', '0.10%'],
      ['PUBLIC_SEND', '0.00%'],
      ['HOODLOCK_LOCK', '0.10%'],
      ['VAULT_CREATE', '0.00%'],
      ['VAULT_WITHDRAW', '0.10%'],
    ]);
    expect(bridgeAppFee(t)).toBeUndefined();
    expect(noticeLine(t)).toMatch(/^Fee changes are announced 48 hours ahead\./);
  });

  it('no Relay app fee while the recipient is an Omega fee-sink contract (it could never claim it)', () => {
    const t = { ...defaultFeeTable(4663), source: 'onchain' as const, feeRecipient: '0x187fd516686b65EdE81816F37dbA2091F4df2052' as const };
    expect(bridgeAppFee(t)).toBeUndefined();
  });

  it('bridge app fee only from a live table with a recipient', () => {
    const t = { ...defaultFeeTable(4663), source: 'onchain' as const, feeRecipient: '0x00000000000000000000000000000000000fee02' as const };
    expect(bridgeAppFee(t)).toEqual({ recipient: t.feeRecipient, bps: 10 });
    expect(bridgeAppFee({ ...t, feeRecipient: '0x0000000000000000000000000000000000000000' })).toBeUndefined();
    const zero = { ...t, rows: t.rows.map((r) => (r.product.key === 'BRIDGE_FAST' ? { ...r, bps: 0 } : r)) };
    expect(bridgeAppFee(zero)).toBeUndefined();
  });

  it('announced changes appear next to the fee', () => {
    const t = defaultFeeTable(4663);
    t.rows[0] = { ...t.rows[0]!, pending: { bps: 40, eta: 1_000_000 + 48 * 3600 } };
    const r = publicFeeRows(t, 1_000_000);
    expect(r[0]!.next).toMatch(/0.30% → 0.40% on .* \(in 2 d 0 h\)/);
    expect(r[1]!.next).toBeUndefined();
  });
});
