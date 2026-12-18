import { describe, expect, it } from 'vitest';
import { classify, createBalanceMonitor } from './balance.ts';
import { createLogger } from './log.ts';

const ADDR = '0x00000000000000000000000000000000000c0001';
const T = { warnWei: 1000n, minWei: 100n };

describe('balance thresholds and alerts', () => {
  it('classifies ok / low / empty', () => {
    expect(classify(1000n, T)).toBe('ok');
    expect(classify(999n, T)).toBe('low');
    expect(classify(100n, T)).toBe('low');
    expect(classify(99n, T)).toBe('empty');
    expect(() => createBalanceMonitor([], { warnWei: 1n, minWei: 2n }, createLogger(() => undefined))).toThrow(/MIN/);
  });

  it('logs one structured alert line and calls the webhook on each crossing, not on every poll', async () => {
    const lines: string[] = [];
    const hooks: Record<string, string>[] = [];
    let bal = 5000n;
    let fail = false;
    const m = createBalanceMonitor([{ role: 'signer', address: ADDR, read: async () => (fail ? Promise.reject(new Error('rpc')) : bal) }], T, createLogger((l) => lines.push(l)), { alert: async (p) => void hooks.push(p) });
    expect(m.status('signer')).toBe('unknown');
    await m.check();
    expect(m.status('signer')).toBe('ok');
    expect(lines.filter((l) => l.includes('balance_alert'))).toHaveLength(0); // unknown → ok is not an alert
    bal = 500n;
    await m.check();
    await m.check();
    bal = 50n;
    await m.check();
    fail = true;
    await m.check(); // RPC failure keeps the last status
    expect(m.status('signer')).toBe('empty');
    fail = false;
    bal = 2000n;
    await m.check();
    const alerts = lines.filter((l) => l.includes('balance_alert')).map((l) => JSON.parse(l) as Record<string, string>);
    expect(alerts.map((a) => [a.from, a.to, a.severity])).toEqual([
      ['ok', 'low', 'warning'],
      ['low', 'empty', 'critical'],
      ['empty', 'ok', 'info'],
    ]);
    expect(alerts[1]!.address).toBe(ADDR); // the address to top up is shown in full
    expect(alerts[1]!.balanceWei).toBe('50');
    expect(hooks.map((h) => h.status)).toEqual(['low', 'empty', 'ok']);
    expect(hooks[1]!.text).toMatch(/EMPTY/);
    expect(m.reports()[0]).toMatchObject({ role: 'signer', status: 'ok', balanceWei: '2000' });
  });

  it('a failing webhook never breaks the check', async () => {
    const lines: string[] = [];
    const m = createBalanceMonitor([{ role: 'postman', address: ADDR, read: async () => 1n }], T, createLogger((l) => lines.push(l)), { alert: async () => Promise.reject(new Error('down')) });
    await expect(m.check()).resolves.toHaveLength(1);
    expect(lines.some((l) => l.includes('alert_webhook_failed'))).toBe(true);
  });
});
