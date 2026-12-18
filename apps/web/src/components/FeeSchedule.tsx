/** Public fee schedule: current Omega fees and announced changes (Transparency page). Read-only. */
import { FREE_PRODUCTS, scheduledFeeChanges, type FeeTable } from '@omega/chain';
import { Note, QueryView } from '../app/ui.tsx';
import { useQuery } from '../data/queryCache.ts';
import { loadFeeTable, noticeLine, publicFeeRows } from '../flows/fees.ts';

export function useFeeTable(chainId: number) {
  return useQuery<FeeTable>(`fees:${chainId}`, async () => {
    const t = await loadFeeTable(chainId);
    return { data: t, source: t.source === 'onchain' ? `OmegaFeeConfig ${t.address}` : 'approved starting values (no fee contract on this network)' };
  }, { timeoutMs: 10_000, maxAgeMs: 60_000 });
}

export function FeeSchedule({ chainId }: { chainId: number }) {
  const q = useFeeTable(chainId);
  return (
    <QueryView q={q} label="fee table" rows={6}>
      {(t) => <FeeScheduleView t={t} />}
    </QueryView>
  );
}

export function FeeScheduleView({ t, nowSeconds = Math.floor(Date.now() / 1000) }: { t: FeeTable; nowSeconds?: number }) {
  const rows = publicFeeRows(t, nowSeconds);
  const sched = scheduledFeeChanges(t, nowSeconds);
  return (
    <div className="w-stack" data-testid="fee-schedule">
      <p data-testid="fee-notice">
        <strong>{noticeLine(t)}</strong>
      </p>
      <table className="w-table" aria-label="Omega fees">
        <thead>
          <tr>
            <th>What</th>
            <th>Fee now</th>
            <th>When it applies</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.key} data-testid={`fee-${r.key}`}>
              <td>{r.label}</td>
              <td className="data">
                {r.now}
                {r.next ? (
                  <>
                    <br />
                    <span className="w-fresh">Announced: {r.next}</span>
                  </>
                ) : null}
              </td>
              <td>{r.appliesTo}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="w-fresh">No Omega fee: {FREE_PRODUCTS.join(', ')}. Network (gas) costs and partner fees are separate and shown before you sign.</p>
      {sched.length === 0 ? <p className="w-fresh" data-testid="fee-none-scheduled">No fee changes are scheduled.</p> : null}
      {t.source === 'onchain' ? null : (
        <Note k="This network">These are the approved starting fees. The fee contract is not deployed on this network, so nothing is charged here. All fee income will go to the FeeCollector and be split 40 / 50 / 10.</Note>
      )}
    </div>
  );
}
