/**
 * Gas balance watch for the relay signer and the ASP postman.
 *   ok    balance >= warnWei
 *   low   minWei <= balance < warnWei   (still works; top up soon)
 *   empty balance < minWei              (the relay refuses new jobs: `relay_balance_low`; the postman stops publishing)
 * Each status change writes one structured log line `balance_alert` (role, from, to, address, balanceWei) and, when
 * RELAYER_ALERT_WEBHOOK_URL is set, POSTs the same as JSON ({ text, content, ... }: Slack and Discord both accept it).
 * /v1/health shows the current status of each role.
 */
import { publicValue, type Logger } from './log.ts';

export type BalanceStatus = 'ok' | 'low' | 'empty' | 'unknown';
export type Role = 'signer' | 'postman';

export interface BalanceThresholds {
  warnWei: bigint;
  minWei: bigint;
}

export function classify(balance: bigint, t: BalanceThresholds): Exclude<BalanceStatus, 'unknown'> {
  if (balance < t.minWei) return 'empty';
  if (balance < t.warnWei) return 'low';
  return 'ok';
}

export interface BalanceTarget {
  role: Role;
  address: `0x${string}`;
  read: () => Promise<bigint>;
}

export interface BalanceReport {
  role: Role;
  address: string;
  status: BalanceStatus;
  balanceWei: string | null;
  checkedAt: string | null;
}

export type AlertSender = (payload: Record<string, string>) => Promise<void>;

export function webhookSender(url: string, fetchImpl: typeof fetch = fetch): AlertSender {
  return async (payload) => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 10_000);
    try {
      await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: ctl.signal });
    } finally {
      clearTimeout(t);
    }
  };
}

export function createBalanceMonitor(targets: BalanceTarget[], t: BalanceThresholds, log: Logger, opts: { alert?: AlertSender; now?: () => number } = {}) {
  if (t.minWei > t.warnWei) throw new Error('RELAYER_BALANCE_MIN_WEI must not exceed RELAYER_BALANCE_WARN_WEI');
  const now = opts.now ?? Date.now;
  const state = new Map<Role, BalanceReport>(
    targets.map((x) => [x.role, { role: x.role, address: x.address, status: 'unknown', balanceWei: null, checkedAt: null }]),
  );

  async function check(): Promise<BalanceReport[]> {
    for (const x of targets) {
      const prev = state.get(x.role)!;
      let next: BalanceReport;
      try {
        const b = await x.read();
        next = { ...prev, status: classify(b, t), balanceWei: b.toString(), checkedAt: new Date(now()).toISOString() };
      } catch {
        // RPC failure: keep the last known status, do not alert on it (the RPC probe in monitoring covers that).
        continue;
      }
      state.set(x.role, next);
      if (next.status !== prev.status) {
        const severity = next.status === 'empty' ? 'critical' : next.status === 'low' ? 'warning' : 'info';
        if (prev.status !== 'unknown' || next.status !== 'ok') {
          log('balance_alert', { role: x.role, from: prev.status, to: next.status, severity, address: publicValue(x.address), balanceWei: publicValue(next.balanceWei!) });
          const text =
            next.status === 'ok'
              ? `OMEGA relay: ${x.role} balance is OK again (${x.address}).`
              : `OMEGA relay: ${x.role} gas balance is ${next.status.toUpperCase()} (${next.balanceWei} wei) at ${x.address}. ${next.status === 'empty' ? 'New jobs are refused until it is topped up.' : 'Top it up soon.'}`;
          if (opts.alert) {
            await opts.alert({ text, content: text, event: 'balance_alert', role: x.role, status: next.status, severity, address: x.address, balanceWei: next.balanceWei! }).catch(() => log('alert_webhook_failed', { role: x.role }));
          }
        }
      }
    }
    return reports();
  }

  const reports = (): BalanceReport[] => [...state.values()].map((r) => ({ ...r }));
  const status = (role: Role): BalanceStatus => state.get(role)?.status ?? 'unknown';

  return { check, reports, status };
}
export type BalanceMonitor = ReturnType<typeof createBalanceMonitor>;
