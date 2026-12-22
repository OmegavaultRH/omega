/**
 * Network view controls for the multichain wallet (docs/multichain): the network switch, ETH by network with one honest
 * total, and the note shown when an operation exists only on another network.
 */
import type { ReactNode } from 'react';
import { Button, describeAge } from '@omega/design';
import { ROBINHOOD, capabilityCell, formatUnits, type Capability, type NetworkInfo } from '@omega/domain';
import { Note, QueryView, Freshness } from '../app/ui.tsx';
import { useWalletHoldings } from '../data/hooks.ts';
import { summarizeHoldings, fmtRaw, symbolOf as symbolFor } from '../flows/overview.ts';
import { TokenChip } from './TokenPicture.tsx';
import { useNow, useSettings } from '../app/hooks.ts';
import { useQuery } from '../data/queryCache.ts';
import { readClient } from '../data/clients.ts';
import { updateSettings } from '../state/settings.ts';
import { VIEW_NETWORK, combineNetworkBalances, effectiveView, offeredViews, readNativeBalance, viewChainIds, webNetworks, type NetworkRead, type NetworkView } from '../flows/multichain.ts';

const VIEW_LABEL: Record<NetworkView, string> = { robinhood: ROBINHOOD.name, base: VIEW_NETWORK.base.name, arbitrum: VIEW_NETWORK.arbitrum.name, optimism: VIEW_NETWORK.optimism.name, unichain: VIEW_NETWORK.unichain.name, ethereum: VIEW_NETWORK.ethereum.name, all: 'All networks' };

/** The network view to use now (a saved view this build does not offer falls back to Robinhood Chain). */
export function useNetworkView(): NetworkView {
  return effectiveView(useSettings().networkView);
}

/** True when this build offers more than the home network. */
export const multichainOffered = (): boolean => webNetworks().length > 1;

export function NetworkSwitch({ views = offeredViews(), value, onChange, label = 'Network' }: { views?: readonly NetworkView[]; value?: NetworkView; onChange?: (v: NetworkView) => void; label?: string }) {
  const saved = useNetworkView();
  const current = value ?? saved;
  if (!multichainOffered()) return null;
  return (
    <div className="w-seg" role="group" aria-label={label} data-testid="network-switch">
      {views.map((v) => (
        <button key={v} type="button" aria-pressed={current === v} data-network={v} onClick={() => (onChange ? onChange(v) : updateSettings({ networkView: v }))}>
          {VIEW_LABEL[v]}
        </button>
      ))}
    </div>
  );
}

/** Up to six networks per view (Robinhood Chain and the five others), so a fixed number of hooks per render. */
type Read = NonNullable<ReturnType<typeof useNativeRead>>;
function Reads({ chainIds, account, children }: { chainIds: number[]; account: `0x${string}`; children: (reads: Read[]) => ReactNode }) {
  const a = useNativeRead(chainIds[0], account);
  const b = useNativeRead(chainIds[1], account);
  const c = useNativeRead(chainIds[2], account);
  const d = useNativeRead(chainIds[3], account);
  const e = useNativeRead(chainIds[4], account);
  const f = useNativeRead(chainIds[5], account);
  return <>{children([a, b, c, d, e, f].filter((x): x is Read => !!x))}</>;
}
function useNativeRead(chainId: number | undefined, account: `0x${string}`) {
  const q = useQuery(chainId === undefined ? null : `wallet:native:${chainId}:${account.toLowerCase()}`, async () => {
    const rc = readClient(chainId!);
    const b = await readNativeBalance(rc, account);
    return { data: b, source: rc.provider, block: b.block };
  }, { refetchMs: 30_000, maxAgeMs: 20_000, timeoutMs: 10_000 });
  if (chainId === undefined) return null;
  return { chainId, status: q.status, ...(q.data ? { raw: q.data.raw } : {}), ...(q.updatedAt !== undefined ? { updatedAt: q.updatedAt } : {}), ...(q.error ? { error: q.error } : {}), refetch: q.refetch, ...(q.source ? { source: q.source } : {}) };
}

const eth = (raw: bigint) => formatUnits(raw, 18, { fixedDecimals: 6 });
const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** ETH on each network in the view, each with its own freshness, and one total that says what it leaves out. */
export function NetworkBalances({ view, homeChainId, account }: { view: NetworkView; homeChainId: number; account: `0x${string}` }) {
  const now = useNow(5000);
  return (
    <Reads chainIds={viewChainIds(view, homeChainId)} account={account}>
      {(reads) => {
        const t = combineNetworkBalances(reads, now);
        return (
          <div className="w-stack">
          <div>
            <Button variant="outline" size="sm" onClick={() => reads.forEach((r) => r.refetch())} data-testid="network-refresh">
              Refresh balances
            </Button>
          </div>
          <div className="w-table-wrap" data-testid="network-balances">
            <table className="w-table">
              <thead>
                <tr>
                  <th>Network</th>
                  <th className="num">ETH</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {t.rows.map((r, i) => (
                  <tr key={r.chainId} data-network-row={r.chainId} data-state={r.state}>
                    <td>
                      <b>{r.name}</b>
                    </td>
                    <td className="num">{r.state === 'loading' ? '…' : r.raw === undefined ? '—' : r.state === 'unavailable' ? <s title="Last known balance, not current">{eth(r.raw)}</s> : eth(r.raw)}</td>
                    <td>
                      {r.state === 'current' ? (
                        <span className="w-fresh om-data">Updated {describeAge(Math.round((now - (r.updatedAt ?? now)) / 1000))} ago</span>
                      ) : r.state === 'stale' ? (
                        <span className="w-fresh om-data is-stale">Out of date: updated at {clock(r.updatedAt!)}</span>
                      ) : r.state === 'loading' ? (
                        <span className="w-fresh om-data">Loading</span>
                      ) : (
                        <span className="w-row">
                          <span className="w-fresh om-data is-stale" data-testid="network-unavailable">
                            Can’t reach {r.name}{r.updatedAt ? `. Last balance from ${clock(r.updatedAt)}` : ''}
                          </span>{' '}
                          <Button variant="outline" size="sm" onClick={() => reads[i]!.refetch()} data-testid={`retry-${r.chainId}`}>
                            Retry
                          </Button>
                        </span>
                      )}
                    </td>
                  </tr>
                ))}
                {t.rows.length > 1 ? (
                  <tr data-testid="network-total" data-complete={String(t.complete)}>
                    <td>
                      <b>Total</b>
                    </td>
                    <td className="num">
                      <b>{eth(t.total)}</b>
                    </td>
                    <td>
                      <span className={t.complete ? 'w-fresh om-data' : 'w-fresh om-data is-stale'}>
                        {t.complete ? 'All networks current' : [t.missing.length ? `Leaves out ${t.missing.join(', ')}` : '', t.outdated.length ? `Includes an older balance on ${t.outdated.join(', ')}` : ''].filter(Boolean).join('. ')}
                      </span>
                    </td>
                  </tr>
                ) : null}
              </tbody>
            </table>
          </div>
          </div>
        );
      }}
    </Reads>
  );
}

/** Shown instead of an operation the chosen network does not offer. Never offers a public fallback. */
export function NotOnNetwork({ network, op, testId = 'not-on-network' }: { network: NetworkInfo; op: Capability; testId?: string }) {
  const cell = capabilityCell('web', network, op);
  return (
    <div className="w-stack" data-testid={testId}>
      <Note k={`Not on ${network.name}`} tone="warn">
        {cell.reason}
      </Note>
      <div>
        <Button variant="outline" onClick={() => updateSettings({ networkView: 'robinhood' })}>
          Show Robinhood Chain
        </Button>
      </div>
    </div>
  );
}

/** Wallet tokens on one network (verified list for that network), with freshness. */
export function ChainTokens({ chainId, account }: { chainId: number; account: `0x${string}` }) {
  const now = useNow(5000);
  const holdings = useWalletHoldings(chainId, account);
  const view = summarizeHoldings(holdings.data ?? []);
  return (
    <div className="w-stack" data-testid={`tokens-${chainId}`}>
      <Freshness q={holdings} now={now} staleAfterMs={120_000} />
      <QueryView q={holdings} label="wallet balances" rows={3}>
        {() => (
          <div className="w-table-wrap">
            <table className="w-table">
              <thead>
                <tr>
                  <th>Token</th>
                  <th className="num">Wallet</th>
                </tr>
              </thead>
              <tbody>
                {view.totals.map((t) => {
                  const i = t.assetId.indexOf(':');
                  const address = t.assetId.slice(i + 1);
                  return (
                    <tr key={t.assetId} data-asset={t.assetId}>
                      <td>
                        <TokenChip asset={{ chainId, address, symbol: symbolFor(t.assetId) }} size={24} tag />
                      </td>
                      <td className="num">{fmtRaw(t.byBucket.wallet, t.decimals)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </QueryView>
    </div>
  );
}
