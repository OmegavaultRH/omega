import { noteTitle } from '../glass/ShellParts.tsx';
import { useState } from 'react';
import { BalanceRows, Button, Field, type BalanceLine } from '@omega/design';
import { type Holding } from '@omega/domain';
import { PageHeader, Section, Freshness, Note, QueryView, Link, StateWord, FeatureStamp, JOB_STATE_WORD } from '../app/ui.tsx';
import { useView, useNow, useJobs } from '../app/hooks.ts';
import { useVaultRecords, useVaultState, useWalletHoldings } from '../data/hooks.ts';
import { summarizeHoldings, symbolOf, fmtRaw, vaultHolding } from '../flows/overview.ts';
import { updateSettings, ENV_INFO } from '../state/settings.ts';
import { isPending } from '../jobs/jobStore.ts';
import { OmegaTokenCard } from '../components/OmegaTokenCard.tsx';
import { HomeHero } from '../glass/HomeHero.tsx';
import { AssetIcon, TokenChip } from '../components/TokenPicture.tsx';
import { ConnectWalletPrompt } from '../components/ConnectWalletPrompt.tsx';
import { ChainTokens, NetworkBalances, NetworkSwitch, NotOnNetwork, useNetworkView } from '../components/Networks.tsx';
import { VIEW_NETWORK, isRemoteView, remoteViews } from '../flows/multichain.ts';
import { vaultsMissingOn } from '../flows/writeGate.ts';

/** assetId is `chainId:address|native`. */
const tokenOf = (id: string) => {
  const i = id.indexOf(':');
  return { chainId: Number(id.slice(0, i)), address: id.slice(i + 1), symbol: symbolOf(id) };
};

export default function Overview() {
  const v = useView();
  const netView = useNetworkView();
  /** The one network other than Robinhood Chain this view shows, if any. */
  const remote = isRemoteView(netView) ? VIEW_NETWORK[netView] : undefined;
  const now = useNow(5000);
  const holdings = useWalletHoldings(v.chainId, v.account);
  const vaults = useVaultRecords(v.chainId).filter((x) => x.address);
  const [vaultIdx, setVaultIdx] = useState(0);
  const vault = vaults[vaultIdx];
  const vstate = useVaultState(vault);
  // Only the connected account's, and not ones whose status is unknown (owner 2026-12-17).
  const me = v.account?.toLowerCase();
  const pending = useJobs().filter((j) => isPending(j.job) && j.job.state !== 'unknown' && !!me && j.job.material.from.toLowerCase() === me);
  const [watch, setWatch] = useState('');
  const [watchErr, setWatchErr] = useState<string | null>(null);

  const all: Holding[] = [...(holdings.data ?? []), ...(vault && vstate.data ? [vaultHolding(v.chainId, vault.address as `0x${string}`, vstate.data.balance, vstate.data.block, vstate.source ?? 'rpc')] : [])];
  const view = summarizeHoldings(all);
  // Only columns that hold something (a vault column once you have a vault).
  const cols = { vault: !!vault, private: view.totals.some((t) => t.byBucket.private > 0n), lp: view.totals.some((t) => t.byBucket.lp > 0n) };
  const native = holdings.data?.find((h) => h.assetId.endsWith(':native'));
  const ageS = holdings.updatedAt ? Math.round((now - holdings.updatedAt) / 1000) : undefined;
  const ethIcon = <AssetIcon asset={{ chainId: v.chainId, address: 'native', symbol: 'ETH' }} size={26} trusted />;
  const walletLine: BalanceLine = !v.account ? { balance: undefined, disconnected: true } : native ? { balance: { raw: native.raw, decimals: 18, symbol: 'ETH' }, icon: ethIcon, ...(ageS !== undefined ? { ageSeconds: ageS } : {}), stale: (ageS ?? 0) > 120 } : { balance: holdings.status === 'error' ? { unknown: true, symbol: 'ETH' } : 'unknown' };
  const vaultLine: BalanceLine = !vault ? { balance: undefined, none: true } : vstate.data ? { balance: { raw: vstate.data.balance, decimals: 18, symbol: 'ETH' }, icon: ethIcon } : { balance: { unknown: true, symbol: 'ETH' }, icon: ethIcon };

  return (
    <div className="w-page">
      <PageHeader
        kicker={`Home · 01 · ${ENV_INFO[v.env].short}`}
        title="Overview"
      />
      <HomeHero />
      <NetworkSwitch />
      {v.account && netView !== 'robinhood' ? (
        <Section title={remote ? `ETH on ${remote.name}` : 'ETH on every network'} aside={v.accountSource === 'watched' ? <span className="om-micro">Viewing only</span> : undefined}>
          <NetworkBalances view={netView} homeChainId={v.chainId} account={v.account} />
        </Section>
      ) : null}
      {v.account && netView !== 'robinhood'
        ? (remote ? [remote] : remoteViews().map((x) => VIEW_NETWORK[x])).map((n) => (
            <Section key={n.chainId} title={`Your tokens on ${n.name}`}>
              <ChainTokens chainId={n.chainId} account={v.account!} />
            </Section>
          ))
        : null}
      {v.account && remote && vaultsMissingOn(remote.chainId) ? <NotOnNetwork network={remote} op="vault_deposit" testId={netView === 'base' ? 'base-home-note' : `${netView}-home-note`} /> : null}
      {remote && v.account ? null : !v.account ? (
        <div className="w-split w-sec">
          <ConnectWalletPrompt />
          <form
            className="w-stack"
            onSubmit={(e) => {
              e.preventDefault();
              if (!/^0x[0-9a-fA-F]{40}$/.test(watch.trim())) return setWatchErr('That doesn’t look like an address. It should start with 0x and be 42 characters long.');
              setWatchErr(null);
              updateSettings({ watched: watch.trim() });
            }}
          >
            <Field label="Or view any address (view only)" {...(watchErr ? { error: watchErr } : {})}>
              {(c) => <input {...c} className="om-input" value={watch} onChange={(e) => setWatch(e.target.value)} placeholder="0x…" spellCheck={false} autoComplete="off" />}
            </Field>
            <div>
              <Button type="submit" variant="outline">
                Look at this address
              </Button>
            </div>
          </form>
        </div>
      ) : (
        <>
          {v.wrongNetwork ? (
            <Note k="Network" tone="warn" testId="wrong-network-note">
              Your wallet is on another network (chain {v.walletChainId}). Switch it to chain {v.chainId} before you send.
            </Note>
          ) : null}
          {vault ? (
            <Section title="Your vault and your wallet" aside={vaults.length > 1 ? (
              <div className="w-seg" role="group" aria-label="Selected vault">
                {vaults.map((x, i) => (
                  <button key={x.id} type="button" aria-pressed={vaultIdx === i} onClick={() => setVaultIdx(i)}>
                    {x.label}
                  </button>
                ))}
              </div>
            ) : null}>
              <BalanceRows vault={vaultLine} wallet={walletLine} decimals={6} />
              <Freshness q={vstate} label="Vault" now={now} />
            </Section>
          ) : (
            <Link to="/vaults" className="g-cta-line" data-testid="vault-cta">
              <span className="g-cta-line__t">
                <b>Keep savings in a quantum-resistant vault</b>
                <small>Only your device key can move it.</small>
              </span>
              <span className="g-cta-line__go">Create vault →</span>
            </Link>
          )}
          <Section title={netView === 'all' ? 'Your tokens on Robinhood Chain' : 'Your tokens'} aside={<Freshness q={holdings} now={now} staleAfterMs={120_000} />}>
            <QueryView q={holdings} label="wallet balances" rows={4}>
              {() =>
                view.error ? (
                  <Note k="Can’t show this" tone="warn">{view.error}</Note>
                ) : (
                  <div className="w-table-wrap">
                    <table className="w-table">
                      <thead>
                        <tr>
                          <th>Token</th>
                          <th className="num">Wallet</th>
                          {cols.vault ? <th className="num">Vault</th> : null}
                          {cols.private ? <th className="num">Private</th> : null}
                          {cols.lp ? <th className="num">Pool positions</th> : null}
                          <th className="num">Total owned</th>
                        </tr>
                      </thead>
                      <tbody>
                        {view.totals.filter((t) => t.owned > 0n || t.assetId.endsWith(':native')).map((t) => (
                          <tr key={t.assetId}>
                            <td>
                              <TokenChip asset={tokenOf(t.assetId)} size={24} tag />
                            </td>
                            <td className="num">{fmtRaw(t.byBucket.wallet, t.decimals)}</td>
                            {cols.vault ? <td className="num">{fmtRaw(t.byBucket.vault, t.decimals)}</td> : null}
                            {cols.private ? <td className="num">{fmtRaw(t.byBucket.private, t.decimals)}</td> : null}
                            {cols.lp ? <td className="num">{fmtRaw(t.byBucket.lp, t.decimals)}</td> : null}
                            <td className="num">
                              <b>{fmtRaw(t.owned, t.decimals)}</b>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )
              }
            </QueryView>
          </Section>
        </>
      )}
      {pending.length ? (
        <Section title="On its way" aside={<Link to="/activity" className="om-link">Activity</Link>}>
          <ul className="w-stack">
            {pending.map((j) => (
              <li key={j.job.id} className="w-row">
                <span className="om-stamp om-stamp--pending om-stamp--sm">{JOB_STATE_WORD[j.job.state] ?? j.job.state}</span> {noteTitle(j.meta.title)} <Link to={`/review/${j.job.id}`} className="om-link">Open</Link>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      {remote ? null : (
        <Section title="$OMEGA" aside={<Link to="/rewards" className="om-link">Rewards</Link>}>
          <OmegaTokenCard compact />
        </Section>
      )}
    </div>
  );
}
